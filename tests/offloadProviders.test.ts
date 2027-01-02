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
  FunctionResponseScheduling: { WHEN_IDLE: 'WHEN_IDLE', SILENT: 'SILENT' },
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

  it('acknowledges completed function calls and starts asynchronous backend work', async () => {
    const offload = offloadBridge();
    const { socket } = await connectOpenAi({ offload });
    socket.send.mockClear();

    socket.emit('message', JSON.stringify({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-call-1',
      call_id: 'call-1',
      name: 'offload_deep_thinking',
      arguments: JSON.stringify({ request: '2 つの設計案を比較して' }),
    }));
    expect(offload.start).not.toHaveBeenCalled();
    expect(sentEvents(socket)).toEqual([]);

    socket.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'resp-call-1', status: 'completed' },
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

  it('does not start or cancel backend work when the tool-calling response is cancelled', async () => {
    const offload = offloadBridge();
    const { socket } = await connectOpenAi({ offload });
    socket.send.mockClear();

    for (const name of ['offload_deep_thinking', 'cancel_deep_thinking']) {
      socket.emit('message', JSON.stringify({
        type: 'response.function_call_arguments.done',
        response_id: 'resp-cancelled-' + name,
        call_id: 'call-' + name,
        name,
        arguments: JSON.stringify({ request: '中断された依頼' }),
      }));
      socket.emit('message', JSON.stringify({
        type: 'response.done',
        response: { id: 'resp-cancelled-' + name, status: 'cancelled' },
      }));
    }

    expect(offload.start).not.toHaveBeenCalled();
    expect(offload.cancel).not.toHaveBeenCalled();
    expect(sentEvents(socket)).toEqual([]);
  });

  it('acknowledges a completed call immediately but waits for speech to finish before speaking', async () => {
    const offload = offloadBridge();
    const { socket } = await connectOpenAi({ offload });
    socket.send.mockClear();

    socket.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    socket.emit('message', JSON.stringify({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-speaking-call',
      call_id: 'call-speaking',
      name: 'offload_deep_thinking',
      arguments: JSON.stringify({ request: '発話中に確定する依頼' }),
    }));
    socket.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'resp-speaking-call', status: 'completed' },
    }));

    expect(offload.start).toHaveBeenCalledWith('発話中に確定する依頼', 'call-speaking');
    expect(sentEvents(socket).map((event) => event.type)).toEqual(['conversation.item.create']);
    socket.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    expect(sentEvents(socket).map((event) => event.type)).toEqual(['conversation.item.create']);
    vi.advanceTimersByTime(300);
    expect(sentEvents(socket).map((event) => event.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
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
      response_id: 'resp-cancel-call',
      call_id: 'cancel-call',
      name: 'cancel_deep_thinking',
      arguments: '{}',
    }));
    expect(offload.cancel).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'resp-cancel-call', status: 'completed' },
    }));
    expect(offload.cancel).toHaveBeenCalled();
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
      inputAudioTranscription?: Record<string, unknown>;
      tools?: Array<{ functionDeclarations?: Array<{ name?: string; behavior?: string }> }>;
    };
    expect(config.inputAudioTranscription).toEqual({});
    expect(config.tools?.[0].functionDeclarations?.map((tool) => tool.name)).toEqual([
      'offload_deep_thinking',
      'cancel_deep_thinking',
    ]);
    expect(config.tools?.[0].functionDeclarations?.[0].behavior).toBe('NON_BLOCKING');

    await connectGemini();
    const disabledConfig = toolParams()?.config as { inputAudioTranscription?: unknown; tools?: unknown };
    expect(disabledConfig.inputAudioTranscription).toBeUndefined();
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
    expect(geminiMocks.session.sendToolResponse).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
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
        functionCalls: [{ id: 'call-2', name: 'offload_deep_thinking', args: { request: '調べて' } }],
      },
    });
    vi.mocked(offload.cancel).mockClear();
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

  it('keeps completed Gemini results locally queued and invalidates them on explicit cancellation', async () => {
    const offload = offloadBridge();
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'offload_deep_thinking', args: { request: '調べて' } }],
      },
    });
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '取り消す結果', outcome: 'completed' });
    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'cancel-call', name: 'cancel_deep_thinking', args: {} }],
      },
    });
    vi.advanceTimersByTime(2_000);

    const calls = geminiMocks.session.sendToolResponse.mock.calls.map(([payload]) => payload.functionResponses);
    expect(calls[0]).toMatchObject({
      id: 'call-1',
      name: 'offload_deep_thinking',
      scheduling: 'SILENT',
    });
    expect(calls[1]).toMatchObject({
      id: 'cancel-call',
      name: 'cancel_deep_thinking',
    });
    expect(JSON.stringify(calls)).not.toContain('取り消す結果');
  });

  it('closes a superseded Gemini call with a silent terminal response and ignores its stale result', async () => {
    const start = vi.fn()
      .mockReturnValueOnce({ accepted: true, generation: 1, message: 'accepted' })
      .mockReturnValueOnce({ accepted: true, generation: 2, message: 'accepted' });
    const offload = offloadBridge({ start });
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'offload_deep_thinking', args: { request: '最初の依頼' } }],
      },
    });
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '古い結果', outcome: 'completed' });
    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-2', name: 'offload_deep_thinking', args: { request: '新しい依頼' } }],
      },
    });

    expect(geminiMocks.session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: expect.objectContaining({
        id: 'call-1',
        scheduling: 'SILENT',
      }),
    });

    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '古い結果', outcome: 'completed' });
    session.deliverOffloadResult({ generation: 2, callId: 'call-2', text: '新しい結果', outcome: 'completed' });
    vi.advanceTimersByTime(300);

    const payloads = geminiMocks.session.sendToolResponse.mock.calls.map(([payload]) => payload.functionResponses);
    expect(JSON.stringify(payloads)).not.toContain('古い結果');
    expect(JSON.stringify(payloads)).toContain('新しい結果');
  });

  it('waits for a Gemini turn boundary before injecting a completed result', async () => {
    const offload = offloadBridge();
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'offload_deep_thinking', args: { request: '調べて' } }],
      },
    });
    onmessage?.({
      serverContent: {
        modelTurn: { parts: [{ text: '少し調べますね' }] },
      },
    });
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '境界待ちの結果', outcome: 'completed' });
    vi.advanceTimersByTime(2_000);
    expect(geminiMocks.session.sendToolResponse).not.toHaveBeenCalled();

    onmessage?.({
      serverContent: {
        turnComplete: true,
      },
    });
    vi.advanceTimersByTime(300);
    expect(geminiMocks.session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: expect.objectContaining({
        id: 'call-1',
        scheduling: 'WHEN_IDLE',
      }),
    });
  });


  it('holds a completed result while input speech is active and cancellation prevents the stale send', async () => {
    const offload = offloadBridge();
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'offload_deep_thinking', args: { request: '調べて' } }],
      },
    });
    onmessage?.({
      serverContent: {
        interimInputTranscription: { text: 'やっぱり中止して' },
      },
    });
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '取消対象の結果', outcome: 'completed' });
    vi.advanceTimersByTime(400);
    expect(geminiMocks.session.sendToolResponse).not.toHaveBeenCalled();

    onmessage?.({
      serverContent: {
        inputTranscription: { text: 'やっぱり中止して' },
      },
    });
    vi.advanceTimersByTime(400);
    expect(geminiMocks.session.sendToolResponse).not.toHaveBeenCalled();

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'cancel-call', name: 'cancel_deep_thinking', args: {} }],
      },
    });
    vi.advanceTimersByTime(2_000);

    const calls = geminiMocks.session.sendToolResponse.mock.calls.map(([payload]) => payload.functionResponses);
    expect(calls[0]).toMatchObject({
      id: 'call-1',
      scheduling: 'SILENT',
    });
    expect(calls[1]).toMatchObject({
      id: 'cancel-call',
      name: 'cancel_deep_thinking',
    });
    expect(JSON.stringify(calls)).not.toContain('取消対象の結果');
  });

  it('does not report cancellation success after a Gemini result was already sent', async () => {
    const offload = offloadBridge();
    const session = await connectGemini(offload);
    const onmessage = toolParams()?.callbacks?.onmessage;

    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'offload_deep_thinking', args: { request: '調べて' } }],
      },
    });
    session.deliverOffloadResult({ generation: 1, callId: 'call-1', text: '送信済みの結果', outcome: 'completed' });
    vi.advanceTimersByTime(300);
    expect(JSON.stringify(geminiMocks.session.sendToolResponse.mock.calls)).toContain('送信済みの結果');

    vi.mocked(offload.cancel).mockClear();
    onmessage?.({
      toolCall: {
        functionCalls: [{ id: 'cancel-call', name: 'cancel_deep_thinking', args: {} }],
      },
    });

    expect(offload.cancel).not.toHaveBeenCalled();
    const last = geminiMocks.session.sendToolResponse.mock.calls.at(-1)?.[0].functionResponses;
    expect(last).toMatchObject({
      id: 'cancel-call',
      name: 'cancel_deep_thinking',
    });
    expect(last.response.error).toContain('キャンセル対象');
    expect(JSON.stringify(last.response)).not.toContain('キャンセルしました');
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
