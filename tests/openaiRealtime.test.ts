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

function pcm(ms: number, amplitude = 1000): Buffer {
  const samples = Math.round(24000 * ms / 1000);
  const buffer = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index++) buffer.writeInt16LE(amplitude, index * 2);
  return buffer;
}

function sendInput(session: OpenAIRealtimeSession, ms: number, amplitude = 1000): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 20) {
    session.sendAudioPcm(pcm(Math.min(20, ms - elapsed), amplitude));
  }
}

function eventsOfType(socket: MockSocket, type: string): Record<string, any>[] {
  return socket.sent.filter(event => event.type === type);
}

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
  expect(socket.sent).toHaveLength(1);
});

it('does not cancel or discard playback when a short voiced backchannel is closed late', async () => {
  vi.useFakeTimers();
  const { session, socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 200);
  sendInput(session, 400, 0);
  await vi.advanceTimersByTimeAsync(900);
  receive({ type: 'input_audio_buffer.speech_stopped' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(eventsOfType(socket, 'response.cancel')).toHaveLength(0);
});

it('sends response.cancel only after voiced speech reaches the backchannel threshold', async () => {
  const { session, socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 780);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(eventsOfType(socket, 'response.cancel')).toHaveLength(0);
  sendInput(session, 20);
  expect(onInterrupted).toHaveBeenCalledTimes(1);
  expect(eventsOfType(socket, 'response.cancel')).toEqual([{ type: 'response.cancel' }]);
  receive({ type: 'input_audio_buffer.speech_stopped' });
  sendInput(session, 800);
  expect(eventsOfType(socket, 'response.cancel')).toHaveLength(1);
});

it('resets the sustained-speech measurement after an input gap', async () => {
  vi.useFakeTimers();
  const { session, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 700);
  await vi.advanceTimersByTimeAsync(200);
  sendInput(session, 100);
  expect(onInterrupted).not.toHaveBeenCalled();
  sendInput(session, 700);
  expect(onInterrupted).toHaveBeenCalledTimes(1);
});

it('honors the configured sustained-speech threshold', async () => {
  const { session, connected, receive, onInterrupted } = setup({ openaiInterruptMs: 1000 });
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 800);
  expect(onInterrupted).not.toHaveBeenCalled();
  sendInput(session, 200);
  expect(onInterrupted).toHaveBeenCalledTimes(1);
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

it('discards late audio from an interrupted response without dropping the replacement response', async () => {
  const { session, socket, connected, receive, onAudio } = setup();
  await connected;
  receive({ type: 'response.created', response: { id: 'resp-old' } });
  receive({
    type: 'response.output_audio.delta', response_id: 'resp-old', item_id: 'item-old',
    content_index: 0, delta: pcm(20).toString('base64'),
  });
  expect(onAudio).toHaveBeenCalledTimes(1);
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 800);
  expect(eventsOfType(socket, 'response.cancel')).toEqual([
    { type: 'response.cancel', response_id: 'resp-old' },
  ]);
  receive({
    type: 'response.output_audio.delta', response_id: 'resp-old', item_id: 'item-old',
    content_index: 0, delta: pcm(20).toString('base64'),
  });
  expect(onAudio).toHaveBeenCalledTimes(1);
  receive({ type: 'response.done', response: { id: 'resp-old' } });
  receive({ type: 'response.created', response: { id: 'resp-new' } });
  receive({
    type: 'response.output_audio.delta', response_id: 'resp-new', item_id: 'item-new',
    content_index: 0, delta: pcm(20).toString('base64'),
  });
  expect(onAudio).toHaveBeenCalledTimes(2);
});

it('truncates interrupted assistant audio at the locally played position', async () => {
  const { session, socket, connected, receive, onInterrupted } = setup();
  await connected;
  receive({ type: 'response.created', response: { id: 'resp-audio' } });
  receive({
    type: 'response.output_audio.delta', response_id: 'resp-audio', item_id: 'item-audio',
    content_index: 0, delta: Buffer.alloc(48000).toString('base64'),
  });
  onInterrupted.mockReturnValue(600);
  session.sendText('いったん止めて');
  expect(socket.sent.map(event => event.type)).toEqual([
    'session.update',
    'response.cancel',
    'conversation.item.truncate',
    'conversation.item.create',
    'response.create',
  ]);
  expect(socket.sent[2]).toEqual({
    type: 'conversation.item.truncate',
    item_id: 'item-audio',
    content_index: 0,
    audio_end_ms: 400,
  });
  expect(socket.sent[1]).toEqual({ type: 'response.cancel', response_id: 'resp-audio' });
});

it('does not send response.cancel when sustained speech starts while no response is active', async () => {
  const { session, socket, connected, receive } = setup();
  await connected;
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 1000);
  expect(eventsOfType(socket, 'response.cancel')).toHaveLength(0);
});

it('does not interrupt automatically when interruption is disabled', async () => {
  const { session, socket, connected, receive, onInterrupted } = setup({ allowInterruption: false });
  await connected;
  receive({ type: 'response.created' });
  receive({ type: 'input_audio_buffer.speech_started' });
  sendInput(session, 1000);
  expect(onInterrupted).not.toHaveBeenCalled();
  expect(eventsOfType(socket, 'response.cancel')).toHaveLength(0);
});
