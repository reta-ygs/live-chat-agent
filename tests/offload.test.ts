import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedOffloadSettings } from '../src/config.js';
import { createOffloadBackendRunner } from '../src/offload/backend.js';
import { OffloadController } from '../src/offload/controller.js';
import type { OffloadResult } from '../src/offload/types.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function createController(options: {
  backendResults: Array<Promise<string>>;
  states?: Array<{ status: string; generation: number }>;
  delivered: OffloadResult[];
  timeoutMs?: number;
}) {
  const runBackend = vi.fn(() => options.backendResults.shift() ?? Promise.resolve('unused'));
  const controller = new OffloadController({
    provider: 'openai',
    model: 'gpt-test',
    timeoutMs: options.timeoutMs ?? 1_000,
    runBackend,
    deliver: (result) => options.delivered.push(result),
    onState: options.states
      ? (state) => options.states?.push({ status: state.status, generation: state.generation })
      : undefined,
  });
  return { controller, runBackend };
}

describe('OffloadController', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects empty and overlong requests without starting backend work', () => {
    const delivered: OffloadResult[] = [];
    const { controller, runBackend } = createController({ backendResults: [], delivered });

    expect(controller.start('   ').accepted).toBe(false);
    expect(controller.start('x'.repeat(12_001)).accepted).toBe(false);
    expect(runBackend).not.toHaveBeenCalled();
    expect(controller.snapshot().status).toBe('idle');
  });

  it('drops stale results when a newer generation starts', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const delivered: OffloadResult[] = [];
    const states: Array<{ status: string; generation: number }> = [];
    const { controller } = createController({ backendResults: [first.promise, second.promise], delivered, states });

    expect(controller.start('最初の調査', 'call-1').generation).toBe(1);
    expect(controller.start('新しい調査', 'call-2').generation).toBe(2);
    first.resolve('古い結果');
    await flushPromises();
    expect(delivered).toEqual([]);

    second.resolve('新しい結果');
    await flushPromises();
    expect(delivered).toEqual([
      expect.objectContaining({ generation: 2, callId: 'call-2', text: '新しい結果', outcome: 'completed' }),
    ]);
    expect(controller.snapshot()).toMatchObject({ status: 'completed', generation: 2 });
    expect(states).toContainEqual({ status: 'thinking', generation: 1 });
    expect(states).toContainEqual({ status: 'thinking', generation: 2 });
    expect(states).toContainEqual({ status: 'completed', generation: 2 });
  });

  it('cancels active work and does not deliver cancellation as content', async () => {
    const pending = deferred<string>();
    const delivered: OffloadResult[] = [];
    const { controller } = createController({ backendResults: [pending.promise], delivered });

    controller.start('途中で止める調査', 'call-1');
    controller.cancel('call-1');
    expect(controller.snapshot()).toMatchObject({ status: 'cancelled', generation: 1 });
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    pending.reject(abort);
    await flushPromises();
    expect(delivered).toEqual([]);
  });

  it('marks backend timeouts as errors without exposing implementation details', async () => {
    vi.useFakeTimers();
    const delivered: OffloadResult[] = [];
    const never = new Promise<string>(() => {});
    const { controller } = createController({ backendResults: [never], delivered, timeoutMs: 25 });

    controller.start('時間のかかる調査', 'call-timeout');
    await vi.advanceTimersByTimeAsync(30);

    expect(controller.snapshot()).toMatchObject({ status: 'error', generation: 1 });
    expect(controller.snapshot().detail).toContain('タイムアウト');
    expect(delivered).toEqual([
      expect.objectContaining({ generation: 1, callId: 'call-timeout', outcome: 'error' }),
    ]);
  });

  it('surfaces ordinary backend failures as sanitized error results', async () => {
    const delivered: OffloadResult[] = [];
    const { controller } = createController({
      backendResults: [Promise.reject(new Error('upstream secret detail'))],
      delivered,
    });

    controller.start('失敗する調査', 'call-error');
    await flushPromises();

    expect(controller.snapshot().status).toBe('error');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].outcome).toBe('error');
    expect(delivered[0].text).toBe('バックエンドの思考・調査に失敗しました');
  });
});

function resolvedSettings(overrides: Partial<ResolvedOffloadSettings> = {}): ResolvedOffloadSettings {
  return {
    enabled: true,
    provider: 'auto',
    backendProvider: 'openai',
    backendModel: 'gpt-test',
    credential: 'test-key',
    reasoningEffort: 'medium',
    webSearch: true,
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe('createOffloadBackendRunner OpenAI backend', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the Responses API with web search and resolves a callable credential per request', async () => {
    const credential = vi.fn()
      .mockResolvedValueOnce('token-one')
      .mockResolvedValueOnce('token-two');
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
      output: [{ type: 'message', content: [{ type: 'output_text', text: '調査結果' }] }],
    }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);

    const runner = createOffloadBackendRunner(resolvedSettings({ credential }));
    await expect(runner('比較して', new AbortController().signal)).resolves.toBe('調査結果');
    await runner('もう一度', new AbortController().signal);

    expect(credential).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect((firstInit.headers as Record<string, string>).Authorization).toBe('Bearer token-one');
    expect((secondInit.headers as Record<string, string>).Authorization).toBe('Bearer token-two');
    const body = JSON.parse(String(firstInit.body));
    expect(body).toMatchObject({
      model: 'gpt-test',
      store: false,
      input: '比較して',
      reasoning: { effort: 'medium' },
      tools: [{ type: 'web_search' }],
    });
  });

  it('omits web search when disabled and does not include upstream response bodies in errors', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response('secret upstream body', { status: 500 })));
    vi.stubGlobal('fetch', fetchMock);
    const runner = createOffloadBackendRunner(resolvedSettings({ webSearch: false }));

    await expect(runner('調べて', new AbortController().signal)).rejects.toThrow('HTTP 500');
    await expect(runner('調べて', new AbortController().signal)).rejects.not.toThrow('secret upstream body');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.tools).toBeUndefined();
  });
});
