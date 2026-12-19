import type { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp } from '../src/server.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createRealtimeProvider } from '../src/providers/index.js';
import { PcmMixer } from '../src/livekit/pcmMixer.js';

type MockSocket = EventEmitter & {
  url: string;
  options: { headers: Record<string, string> };
  sent: object[];
  close: ReturnType<typeof vi.fn>;
};

const sockets = vi.hoisted(() => [] as MockSocket[]);
const livekit = vi.hoisted(() => ({ rooms: [] as EventEmitter[], capture: vi.fn() }));
vi.mock('@livekit/rtc-node', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Room: class extends EventEmitter {
      localParticipant = { publishTrack: vi.fn() };
      async connect() { livekit.rooms.push(this); }
      async disconnect() {}
    },
    AudioSource: class {
      captureFrame = livekit.capture;
      async close() {}
    },
    AudioStream: class {
      constructor(private track: ReadableStream) {}
      getReader() { return this.track.getReader(); }
    },
    AudioFrame: class { constructor(readonly data: Int16Array) {} },
    LocalAudioTrack: { createAudioTrack: () => ({ close: vi.fn() }) },
    RoomEvent: { TrackSubscribed: 'track', Disconnected: 'disconnected' },
    TrackKind: { KIND_AUDIO: 1, KIND_VIDEO: 2 },
    TrackPublishOptions: class {},
    TrackSource: { SOURCE_MICROPHONE: 1 },
  };
});

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    sent: object[] = [];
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
  livekit.rooms.length = 0;
  livekit.capture.mockReset();
  sockets.length = 0;
  vi.useRealTimers();
});

function setup() {
  const onAudio = vi.fn();
  const onClose = vi.fn();
  const session = createRealtimeProvider('openai-live', {
    apiKey: 'test-key', model: 'gpt-live-1.2', voice: 'shida',
    systemInstruction: '日本語で回答してください。', speechEagerness: 'low',
    silenceDurationMs: 500, prefixPaddingMs: 100,
    allowInterruption: true, onAudio, onClose, onInterrupted: vi.fn(),
  });
  const connected = session.connect();
  const socket = sockets.at(-1)!;
  socket.emit('open');
  const receive = (event: object) => socket.emit('message', Buffer.from(JSON.stringify(event)));
  return { session, socket, connected, receive, onAudio, onClose };
}

it('streams duplex audio only after session.started and waits for session.closed', async () => {
  const { session, socket, connected, receive, onAudio, onClose } = setup();
  expect(socket.url).toBe('wss://api.openai.com/v1/live/sessions');
  expect(socket.options.headers).toEqual({ Authorization: 'Bearer test-key' });
  expect(session.supportsVideoFrames).toBe(false);
  expect(() => session.sendText('hello')).toThrow('audio only');
  const pcm = Buffer.from([1, 2, 3, 4]);
  session.sendAudioPcm(pcm);
  expect(socket.sent).toHaveLength(1);
  expect(socket.sent[0]).toMatchObject({
    type: 'session.start',
    session: {
      model: 'gpt-live-1.2', store: false, speech_eagerness: 'low',
      instructions: expect.stringContaining('日本語で回答してください。'),
      audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'shida' } },
      delegation: { type: 'responses', responses: { model: 'gpt-6-luna' } },
    },
  });
  expect(session.isOpen()).toBe(false);
  receive({ type: 'session.started' });
  await connected;
  expect(session.isOpen()).toBe(true);
  session.sendAudioPcm(pcm);
  expect(socket.sent[1]).toEqual({ type: 'session.input_audio.append', audio: 'AQIDBA==' });
  const output = { type: 'session.output_audio.delta', delta: 'AQIDBA==' };
  receive(output);
  expect(onAudio).toHaveBeenCalledWith(pcm);
  session.close();
  session.close();
  receive(output);
  session.sendAudioPcm(pcm);
  expect(onAudio).toHaveBeenCalledTimes(1);
  expect(socket.sent.slice(2)).toEqual([{ type: 'session.close' }]);
  expect(socket.close).not.toHaveBeenCalled();
  receive({ type: 'session.closed' });
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it('fails stalled or cancelled startup and ignores late events', async () => {
  vi.useFakeTimers();
  const stalled = setup();
  vi.advanceTimersByTime(15000);
  await expect(stalled.connected).rejects.toThrow('timed out');
  stalled.receive({ type: 'session.started' });
  expect(stalled.session.isOpen()).toBe(false);
  const cancelled = setup();
  cancelled.session.close();
  await expect(cancelled.connected).rejects.toThrow('cancelled');
  expect(vi.getTimerCount()).toBe(0);
});

it('does not expose server error payloads and notifies the room once on disconnect', async () => {
  const rejected = setup();
  rejected.receive({ type: 'error', error: { message: 'private' } });
  await expect(rejected.connected).rejects.toThrow(/^GPT-Live rejected the request\.$/);
  const active = setup();
  active.receive({ type: 'session.started' });
  await active.connected;
  active.receive({ type: 'session.closed' });
  active.socket.emit('close', 1000);
  expect(active.onClose).toHaveBeenCalledTimes(1);
  expect(active.session.isOpen()).toBe(false);
});

it('mixes overlapping tracks on one clock, clips safely and drops stale data', () => {
  const mixer = new PcmMixer(2);
  const a = {}, b = {};
  function next() {
    const frame = mixer.mix();
    return [frame.readInt16LE(), frame.readInt16LE(2)];
  }
  mixer.push(a, Int16Array.of(30000));
  mixer.push(a, Int16Array.of(-30000, 10, 20));
  mixer.push(b, Int16Array.of(10000, -10000, 4));
  expect(next()).toEqual([32767, -32768]);
  expect(next()).toEqual([14, 20]);
  expect(next()).toEqual([0, 0]);
  mixer.push(a, Int16Array.from({ length: 12 }, (_, i) => i));
  expect(next()).toEqual([2, 3]);
  mixer.remove(a);
  expect(next()).toEqual([0, 0]);
});

it.each([
  ['assistant', 'low', 'shida'],
  ['facilitator', 'medium', 'harema'],
  ['casual', 'medium', 'harema'],
])('connects a %s meeting with a single mixed audio stream', async (mode, eagerness, voice) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  livekit.capture.mockResolvedValue(undefined);
  const config = loadConfig({
    GEMINI_API_KEY: 'test-gemini',
    OPENAI_API_KEY: 'test-openai',
    LIVEKIT_URL: 'wss://example.test',
    LIVEKIT_API_KEY: 'test',
    LIVEKIT_API_SECRET: 'test-only',
  });
  const manager = new RoomManager(config);
  const app = createAdminApp(config, manager);
  const creation = app.request('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'openai-live', mode, voice, customPrompt: '設計レビュー' }),
  });
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0];
  socket.emit('open');
  expect(socket.options.headers.Authorization).toBe('Bearer test-openai');
  expect(socket.sent[0]).toMatchObject({
    session: {
      audio: { output: { voice } }, speech_eagerness: eagerness,
      instructions: expect.stringContaining('設計レビュー'),
    },
  });
  socket.emit('message', '{"type":"session.started"}');
  const response = await creation;
  expect(response.status).toBe(201);
  const room = await response.json();
  expect(room.agentConnected).toBe(true);
  expect(() => manager.sendText(room.id, 'test')).toThrow('text input');
  for (const level of [100, 50]) {
    const track = new ReadableStream({
      start(controller) { controller.enqueue({ data: new Int16Array(480).fill(level) }); },
    });
    livekit.rooms[0].emit('track', Object.assign(track, { kind: 1 }), {}, { identity: String(level) });
  }
  const delta = Buffer.alloc(960, 1).toString('base64');
  socket.emit('message', JSON.stringify({ type: 'session.output_audio.delta', delta }));
  await vi.advanceTimersByTimeAsync(20);
  expect(socket.sent).toHaveLength(2);
  expect(socket.sent[1]).toEqual({
    type: 'session.input_audio.append',
    audio: Buffer.from(new Int16Array(480).fill(150).buffer).toString('base64'),
  });
  expect(livekit.capture).toHaveBeenCalledTimes(1);
  await manager.leaveAgent(room.id);
  expect(socket.sent[2]).toEqual({ type: 'session.close' });
  socket.emit('message', '{"type":"session.closed"}');
  await vi.advanceTimersByTimeAsync(40);
  expect(socket.sent).toHaveLength(3);
});
