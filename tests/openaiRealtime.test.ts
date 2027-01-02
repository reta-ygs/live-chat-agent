import type { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { OpenAIRealtimeSession } from '../src/providers/openaiRealtimeSession.js';
import type { RealtimeProviderOptions } from '../src/providers/types.js';

type MockSocket = EventEmitter & {
  url: string;
  options: { headers: Record<string, string> };
  sent: Record<string, any>[];
  close: ReturnType<typeof vi.fn>;
};

const sockets = vi.hoisted(() => [] as MockSocket[]);
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    sent: Record<string, any>[] = [];
    close = vi.fn();

    constructor(readonly url: string, readonly options: MockSocket['options']) {
      super();
      sockets.push(this);
    }

    send(message: string) {
      this.sent.push(JSON.parse(message));
    }
  }};
});

afterEach(() => {
  sockets.length = 0;
  vi.clearAllMocks();
  vi.useRealTimers();
});

function setup(overrides: Partial<RealtimeProviderOptions> = {}) {
  const onAudio = vi.fn();
  const onInterrupted = vi.fn();
  const session = new OpenAIRealtimeSession({
    apiKey: 'test-key', model: 'gpt-realtime', voice: 'marin',
    systemInstruction: '日本語で回答してください。',
    silenceDurationMs: 800, prefixPaddingMs: 250,
    allowInterruption: true,
    openaiInterruptPreset: 'backchannel',
    openaiInterruptMs: 800,
    openaiSemanticEagerness: 'low',
    onAudio, onInterrupted,
    ...overrides,
  });
  const connected = session.connect();
  const socket = sockets.at(-1)!;
  socket.emit('open');
  const receive = (event: object) => socket.emit('message', Buffer.from(JSON.stringify(event)));
  receive({ type: 'session.updated' });
  return { session, socket, connected, receive, onAudio, onInterrupted };
}

it('uses semantic VAD with low eagerness and no server-side interruption by default', async () => {
  const { socket, connected } = setup();
  await connected;
  expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime');
  expect(socket.options.headers).toEqual({ Authorization: 'Bearer test-key' });
  expect(socket.sent[0]).toMatchObject({
    type: 'session.update',
    session: {
      audio: {
        input: {
          turn_detection: {
            type: 'semantic_vad',
            eagerness: 'low',
            create_response: true,
            interrupt_response: false,
          },
        },
      },
    },
  });
});

it('keeps the immediate preset on server VAD with immediate interruption', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive, onInterrupted } = setup({ openaiInterruptPreset: 'immediate' });
  await connected;
  expect(socket.sent[0]).toMatchObject({
    session: {
      audio: {
        input: {
          turn_detection: {
            type: 'server_vad',
            prefix_padding_ms: 250,
            silence_duration_ms: 800,
            interrupt_response: true,
          },
        },
      },
    },
  });
  receive({ type: 'input_audio_buffer.speech_started' });
  expect(onInterrupted).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(2000);
  expect(socket.sent).toHaveLength(1);
});

it('does not cancel the response for a short backchannel', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  await vi.advanceTimersByTimeAsync(700);
  receive({ type: 'input_audio_buffer.speech_stopped' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(socket.sent).toHaveLength(1);
});

it('sends response.cancel only after sustained speech in the backchannel preset', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  await vi.advanceTimersByTimeAsync(799);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(socket.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(onInterrupted).toHaveBeenCalledTimes(1);
  expect(socket.sent[1]).toEqual({ type: 'response.cancel' });
  receive({ type: 'input_audio_buffer.speech_stopped' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(socket.sent.filter(event => event.type === 'response.cancel')).toHaveLength(1);
});

it('honors the configured sustained-speech threshold', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive, onInterrupted } = setup({ openaiInterruptMs: 1000 });
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  await vi.advanceTimersByTimeAsync(800);
  expect(onInterrupted).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(onInterrupted).toHaveBeenCalledTimes(1);
  expect(socket.sent[1]).toEqual({ type: 'response.cancel' });
});

it('treats a manual text instruction as an interruption before creating the response', async () => {
  const { session, socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  session.sendText('いったん止めて別の論点を整理して');
  expect(onInterrupted).toHaveBeenCalledTimes(1);
  expect(socket.sent.map(event => event.type)).toEqual([
    'session.update',
    'response.cancel',
    'conversation.item.create',
    'response.create',
  ]);
});

it('clears a pending sustained interruption when text manually interrupts first', async () => {
  vi.useFakeTimers();
  const { session, socket, connected, receive } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  session.sendText('手動で切り替えて');
  await vi.advanceTimersByTimeAsync(2000);
  expect(socket.sent.filter(event => event.type === 'response.cancel')).toHaveLength(1);
});

it('does not send response.cancel when sustained speech starts while no response is active', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive } = setup();
  await connected;
  receive({ type: 'input_audio_buffer.speech_started' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(socket.sent).toHaveLength(1);
});

it('does not interrupt automatically when interruption is disabled', async () => {
  vi.useFakeTimers();
  const { socket, connected, receive, onInterrupted } = setup({ allowInterruption: false });
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(socket.sent).toHaveLength(1);
});
