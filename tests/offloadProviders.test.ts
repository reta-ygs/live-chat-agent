import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OffloadBridge } from '../src/offload/types.js';

const wsSockets = vi.hoisted(() => [] as Array<EventEmitter & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
}>);

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: class extends EventEmitter {
      static OPEN = 1;
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        super();
        wsSockets.push(this);
      }
    },
  };
});

const geminiMocks = vi.hoisted(() => ({
  connectParams: [] as Array<{
    config?: Record<string, unknown>;
    callbacks?: { onmessage?: (message: unknown) => void };
  }>,
  session: {
    sendToolResponse: vi.fn(),
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    close: vi.fn(),
  },
}));

vi.mock('@google/genai', () => ({
  ActivityHandling: {
    START_OF_ACTIVITY_INTERRUPTS: 'START_OF_ACTIVITY_INTERRUPTS',
    NO_INTERRUPTION: 'NO_INTERRUPTION',
  },
  Behavior: { NON_BLOCKING: 'NON_BLOCKING' },
  EndSensitivity: { END_SENSITIVITY_LOW: 'END_SENSITIVITY_LOW' },
  FunctionResponseScheduling: { WHEN_IDLE: 'WHEN_IDLE' },
  GoogleGenAI: class {
    live = {
      connect: vi.fn((params: {
        config?: Record<string, unknown>;
        callbacks?: { onmessage?: (message: unknown) => void };
      }) => {
        geminiMocks.connectParams.push(params);
        return Promise.resolve(geminiMocks.session);
      }),
    };
  },
  Modality: { AUDIO: 'AUDIO' },
  StartSensitivity: { START_SENSITIVITY_LOW: 'START_SENSITIVITY_LOW' },
  Type: { OBJECT: 'OBJECT', STRING: 'STRING' },
}));

import { GeminiLiveSession } from '../src/providers/geminiLiveSession.js';
import { OpenAIRealtimeSession } from '../src/providers/openaiRealtimeSession.js';

function providerOptions(overrides: Record<string, unknown> = {}) {
  return {
    apiKey: 'front-key',
    model: 'front-model',
    voice: 'voice',
    systemInstruction: 'system',
    allowInterruption: true,
    silenceDurationMs: 500,
    prefixPaddingMs: 100,
    onAudio: vi.fn(),
    onInterrupted: vi.fn(),
    ...overrides,
  };
}

function offloadBridge(overrides: Partial<OffloadBridge> = {}): OffloadBridge {
  return {
    start: vi.fn().mockReturnValue({ accepted: true, generation: 1, message: 'accepted' }),
    cancel: vi.fn(),
    ...overrides,
  };
}

function sentEvents(socket: (typeof wsSockets)[number]): Array<Record<string, unknown>> {
  return socket.send.mock.calls.map(([value]) => JSON.parse(String(value)) as Record<string, unknown>);
}

async function connectOpenAi(options: Record<string, unknown>) {
  const session = new OpenAIRealtimeSession(providerOptions(options) as ConstructorParameters<typeof OpenAIRealtimeSession>[0]);
  const connected = session.connect();
  const socket = wsSockets.at(-1)!;
  socket.emit('open');
  socket.emit('message', JSON.stringify({ type: 'session.updated' }));
  await connected;
  return { session, socket };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  wsSockets.length = 0;
  geminiMocks.connectParams.length = 0;
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('OpenAIRealtimeSession offload tools', () => {
  it('registers offload function tools only when offload is enabled', async () => {
    const enabled = await connectOpenAi({ offload: offloadBridge() });
    const update = sentEvents(enabled.socket)[0];
    const sessionConfig = update.session as { tools?: Array<{ name?: string }>; tool_choice?: string };
    expect(sessionConfig.tools?.map((tool) => tool.name)).toEqual([
      'offload_deep_thinking',
      'cancel_deep_thinking',
    ]);
    expect(sessionConfig.tool_choice).toBe('auto');

    const disabled = await connectOpenAi({});
    const disabledUpdate = sentEvents(disabled.socket)[0];
    expect((disabledUpdate.session as { tools?: unknown }).tools).toBeUndefined();
  });

  it('immediately acknowledges function completion and starts asynchronous backend work', async () => {
    const offload = offloadBridge();
    const { socket } = await connectOpenAi({ offload });
    socket.send.mockClear();

    socket.emit('message', JSON.stringify({
      type: 'response.function_call_arguments.done',
      call_id: 'call-1',
      name: 'offload_deep_thinking',
      arguments: JSON.stringify({ request: '2 つの設計案を比較して' }),
    }));

    expect(offload.start).toHaveBeenCalledWith('2 つの設計案を比較して', 'call-1');
    const events = sentEvents(socket);
    expect(events[0]).toEqual({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: 'call-1',
        output: JSON.stringify({ status: 'accepted', message: 'accepted' }),
      },
    });
    expect(events[1]).toEqual({ type: 'response.create' });
  });

  it('injects a completed result at an idle boundary with conversation.item.create and response.create', async () => {
    const { session, socket } = await connectOpenAi({ offload: offloadBridge() });
    socket.send.mockClear();

    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '比較結果', outcome: 'completed' });
    vi.advanceTimersByTime(1);

    const events = sentEvents(socket);
    expect(events[0].type).toBe('conversation.item.create');
    expect(events[0].item).toMatchObject({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text' }],
    });
    expect(JSON.stringify(events[0].item)).toContain('比較結果');
    expect(events[1]).toEqual({ type: 'response.create' });
  });

  it('waits for user speech and active responses to finish before injecting results', async () => {
    const { session, socket } = await connectOpenAi({ offload: offloadBridge() });
    socket.send.mockClear();

    socket.emit('message', JSON.stringify({ type: 'response.created' }));
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '遅れて届く結果', outcome: 'completed' });
    vi.advanceTimersByTime(1_000);
    expect(sentEvents(socket)).toEqual([]);

    socket.emit('message', JSON.stringify({ type: 'response.done' }));
    vi.advanceTimersByTime(299);
    expect(sentEvents(socket)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sentEvents(socket).map((event) => event.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);

    socket.emit('message', JSON.stringify({ type: 'response.created' }));
    socket.emit('message', JSON.stringify({ type: 'response.done' }));
    socket.send.mockClear();
    socket.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    session.deliverOffloadResult({ generation: 2, callId: 'call-2', text: '次の結果', outcome: 'completed' });
    vi.advanceTimersByTime(1_000);
    expect(sentEvents(socket)).toEqual([]);
    socket.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    vi.advanceTimersByTime(300);
    expect(sentEvents(socket).map((event) => event.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('drops a pending result when the model cancels the offload task', async () => {
    const offload = offloadBridge();
    const { session, socket } = await connectOpenAi({ offload });
    socket.send.mockClear();

    socket.emit('message', JSON.stringify({ type: 'response.created' }));
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '古い結果', outcome: 'completed' });
    socket.emit('message', JSON.stringify({
      type: 'response.function_call_arguments.done',
      call_id: 'cancel-call',
      name: 'cancel_deep_thinking',
      arguments: '{}',
    }));
    expect(offload.cancel).toHaveBeenCalled();

    socket.emit('message', JSON.stringify({ type: 'response.done' }));
    vi.advanceTimersByTime(1_000);
    expect(sentEvents(socket).some((event) => JSON.stringify(event).includes('古い結果'))).toBe(false);
  });
});

describe('GeminiLiveSession offload tools', () => {
  async function connectGemini(offload?: OffloadBridge) {
    const session = new GeminiLiveSession(providerOptions(offload ? { offload } : {}) as ConstructorParameters<typeof GeminiLiveSession>[0]);
    await session.connect();
    return session;
  }

  function toolParams() {
    return geminiMocks.connectParams.at(-1);
  }

  it('declares non-blocking offload tools only when offload is enabled', async () => {
    await connectGemini(offloadBridge());
    const config = toolParams()?.config as {
      tools?: Array<{ functionDeclarations?: Array<{ name?: string; behavior?: string }> }>;
    };
    expect(config.tools?.[0].functionDeclarations?.map((tool) => tool.name)).toEqual([
      'offload_deep_thinking',
      'cancel_deep_thinking',
    ]);
    expect(config.tools?.[0].functionDeclarations?.[0].behavior).toBe('NON_BLOCKING');

    await connectGemini();
    const disabledConfig = toolParams()?.config as { tools?: unknown };
    expect(disabledConfig.tools).toBeUndefined();
  });

  it('starts backend work from toolCall and schedules the result with WHEN_IDLE', async () => {
    const offload = offloadBridge();
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;
    expect(onmessage).toBeTypeOf('function');

    onmessage?.({
      toolCall: {
        functionCalls: [{
          id: 'call-1',
          name: 'offload_deep_thinking',
          args: { request: '最新情報を調べて' },
        }],
      },
    });
    expect(offload.start).toHaveBeenCalledWith('最新情報を調べて', 'call-1');
    expect(geminiMocks.session.sendToolResponse).not.toHaveBeenCalled();

    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '調査結果', outcome: 'completed' });
    expect(geminiMocks.session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: expect.objectContaining({
        id: 'call-1',
        name: 'offload_deep_thinking',
        scheduling: 'WHEN_IDLE',
      }),
    });
    const responsePayload = geminiMocks.session.sendToolResponse.mock.calls[0][0].functionResponses.response;
    expect(responsePayload.output).toContain('調査結果');
  });

  it('handles cancellation notifications and explicit cancellation tool calls', async () => {
    const offload = offloadBridge();
    await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({ toolCallCancellation: { ids: ['call-1'] } });
    expect(offload.cancel).toHaveBeenCalledWith('call-1');

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'cancel-call', name: 'cancel_deep_thinking', args: {} }],
      },
    });
    expect(offload.cancel).toHaveBeenCalledWith();
    expect(geminiMocks.session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: expect.objectContaining({
        id: 'cancel-call',
        name: 'cancel_deep_thinking',
      }),
    });
  });

  it('returns invalid offload requests as WHEN_IDLE tool errors', async () => {
    const offload = offloadBridge({
      start: vi.fn().mockReturnValue({ accepted: false, message: 'empty' }),
    });
    await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'bad-call', name: 'offload_deep_thinking', args: { request: '' } }],
      },
    });
    expect(geminiMocks.session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: expect.objectContaining({
        id: 'bad-call',
        scheduling: 'WHEN_IDLE',
        response: { error: 'empty' },
      }),
    });
  });
});
