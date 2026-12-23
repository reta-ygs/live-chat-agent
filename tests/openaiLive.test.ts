import type { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp } from '../src/server.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createRealtimeProvider } from '../src/providers/index.js';
import { LiveKitAgentSession } from '../src/livekit/agentSession.js';
import { PcmMixer } from '../src/livekit/pcmMixer.js';

type MockSocket = EventEmitter & {
  url: string;
  options: { headers: Record<string, string> };
  sent: object[];
  close: ReturnType<typeof vi.fn>;
};

const sockets = vi.hoisted(() => [] as MockSocket[]);
const livekit = vi.hoisted(() => ({
  rooms: [] as EventEmitter[], capture: vi.fn(), clear: vi.fn(), connect: vi.fn(),
  mic: { kind: 1, setSubscribed: vi.fn() },
  camera: { kind: 2, setSubscribed: vi.fn() },
}));
vi.mock('@livekit/rtc-node', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Room: class extends EventEmitter {
      localParticipant = { publishTrack: vi.fn() };
      remoteParticipants = new Map([['speaker', { trackPublications: [livekit.mic, livekit.camera] }]]);
      async connect(...args: unknown[]) {
        livekit.connect(...args);
        livekit.rooms.push(this);
      }
      async disconnect() {}
    },
    AudioSource: class {
      queuedDuration = 0;
      clearQueue = livekit.clear;
      captureFrame = livekit.capture;
      async close() {}
    },
    AudioStream: class {
      constructor(private track: ReadableStream) {}
      getReader() { return this.track.getReader(); }
    },
    AudioFrame: class { constructor(readonly data: Int16Array) {} },
    LocalAudioTrack: { createAudioTrack: () => ({ close: vi.fn() }) },
    RoomEvent: {
      TrackPublished: 'published', TrackSubscribed: 'track', Disconnected: 'disconnected',
      Reconnected: 'reconnected',
    },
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
  vi.clearAllMocks();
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

it('resolves fresh credentials for each Live join without exposing them to the admin API', async () => {
  const config = loadConfig({
    GEMINI_API_KEY: 'test',
    OPENAI_IDENTITY_PROVIDER_ID: 'provider',
    OPENAI_SERVICE_ACCOUNT_ID: 'account',
    OPENAI_IDENTITY_TOKEN_FILE: '/identity/token',
    LIVEKIT_URL: 'wss://example.test',
    LIVEKIT_API_KEY: 'test',
    LIVEKIT_API_SECRET: 'test-only',
  });
  const exchange = vi.fn().mockResolvedValueOnce('first-join-token').mockResolvedValueOnce('second-join-token');
  expect(config.openaiCredential).toBeTypeOf('function');
  config.openaiCredential = exchange;
  const manager = new RoomManager(config);
  const app = createAdminApp(config, manager);
  const options = await (await app.request('/api/config')).json();
  expect(options).toMatchObject({
    defaultProvider: 'gemini',
    availableProviders: ['gemini', 'gemini-duplex', 'openai', 'openai-live'],
  });
  const room = await manager.createRoom({ provider: 'openai-live', autoJoinAgent: false });
  expect(exchange).not.toHaveBeenCalled();
  for (const key of ['first-join-token', 'second-join-token']) {
    const joining = manager.joinAgent(room.id);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets.shift()!;
    expect(socket.options.headers.Authorization).toBe('Bearer ' + key);
    socket.emit('open');
    socket.emit('message', '{"type":"session.started"}');
    await joining;
    expect(await (await app.request('/api/rooms')).text()).not.toContain(key);
    await manager.leaveAgent(room.id);
    socket.emit('message', '{"type":"session.closed"}');
  }
  expect(exchange).toHaveBeenCalledTimes(2);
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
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
  await vi.advanceTimersByTimeAsync(20);
  expect(livekit.capture).toHaveBeenCalledTimes(1);
  await manager.leaveAgent(room.id);
  expect(socket.sent[3]).toEqual({ type: 'session.close' });
  socket.emit('message', '{"type":"session.closed"}');
  await vi.advanceTimersByTimeAsync(40);
  expect(socket.sent).toHaveLength(4);
});

it.each([
  ['gemini', 16000], ['gemini-duplex', 16000], ['openai', 24000],
] as const)('mixes simultaneous human and allowed peer audio for %s on one clock', async (name, rate) => {
  vi.useFakeTimers();
  const provider = {
    provider: name, inputSampleRate: rate, supportsVideoFrames: false,
    connect: vi.fn(async () => {}), sendAudioPcm: vi.fn(), sendText: vi.fn(), close: vi.fn(), isOpen: () => true,
  };
  const agent = new LiveKitAgentSession({
    provider, token: 'test', livekitUrl: 'wss://example.test',
    enableScreenVision: false, screenVisionIntervalMs: 500, allowInterruption: true,
  });
  await agent.start();
  const attach = (identity: string) => {
    let controller!: ReadableStreamDefaultController;
    const track = new ReadableStream({ start(c) { controller = c; } });
    livekit.rooms[0].emit('track', Object.assign(track, { kind: 1 }), { source: 1 }, { identity });
    return controller;
  };
  const human = attach('guest-test');
  const peer = attach('ai-agent-other');
  const frame = (level: number) => ({ data: new Int16Array(rate / 50).fill(level) });
  agent.setListening(true);
  for (let i = 0; i < 4; i++) {
    human.enqueue(frame(2000));
    await vi.advanceTimersByTimeAsync(20);
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(provider.sendAudioPcm).toHaveBeenCalledTimes(4);
  expect(livekit.clear).not.toHaveBeenCalled();
  human.enqueue(frame(100));
  peer.enqueue(frame(800));
  await vi.advanceTimersByTimeAsync(20);
  expect(provider.sendAudioPcm).toHaveBeenCalledTimes(5);
  expect(provider.sendAudioPcm.mock.lastCall![0]).toEqual(Buffer.from(frame(900).data.buffer));
  agent.setListening(false);
  human.enqueue(frame(100));
  peer.enqueue(frame(800));
  await vi.advanceTimersByTimeAsync(20);
  expect(provider.sendAudioPcm.mock.lastCall![0]).toEqual(Buffer.from(frame(100).data.buffer));
  human.close();
  peer.close();
  await agent.stop();
});

it('only sends peer audio after opt-in and fresh human speech, and flushes it on opt-out', async () => {
  vi.useFakeTimers();
  const provider = {
    provider: 'openai-live' as const, inputSampleRate: 24000 as const, supportsVideoFrames: false,
    connect: vi.fn(async () => {}), sendAudioPcm: vi.fn(), sendText: vi.fn(), close: vi.fn(), isOpen: () => true,
  };
  const agent = new LiveKitAgentSession({
    provider, token: 'test', livekitUrl: 'wss://example.test',
    enableScreenVision: false, screenVisionIntervalMs: 500, allowInterruption: true,
  });
  await agent.start();
  function attach(identity: string) {
    let controller!: ReadableStreamDefaultController;
    const track = new ReadableStream({ start(c) { controller = c; } });
    livekit.rooms[0].emit('track', Object.assign(track, { kind: 1 }), { source: 1 }, { identity });
    return controller;
  }
  const peer = attach('ai-agent-room-other');
  const human = attach('guest-test');
  const frame = { data: new Int16Array(480).fill(1800) };
  const checkPeer = async (expected: number) => {
    peer.enqueue(frame);
    await vi.advanceTimersByTimeAsync(20);
    expect(provider.sendAudioPcm.mock.lastCall![0].readInt16LE()).toBe(expected);
  };
  await checkPeer(0);
  agent.setListening(true);
  for (let i = 0; i < 5; i++) await checkPeer(0);
  expect(livekit.clear).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) {
    human.enqueue(frame);
    await vi.advanceTimersByTimeAsync(20);
  }
  await vi.advanceTimersByTimeAsync(440);
  await checkPeer(1800);
  peer.enqueue(frame);
  await vi.advanceTimersByTimeAsync(1);
  agent.setListening(false);
  await checkPeer(0);
  agent.setListening(true);
  await checkPeer(0);
  expect(livekit.clear).toHaveBeenCalledOnce();
  human.close();
  peer.close();
  await agent.stop();
});

it.each([true, false])('handles sustained microphone input with interruption=%s', async allowInterruption => {
  vi.useFakeTimers();
  const provider = {
    provider: 'openai-live' as const, inputSampleRate: 24000 as const, supportsVideoFrames: false,
    connect: vi.fn(async () => {}), sendAudioPcm: vi.fn(), sendText: vi.fn(), close: vi.fn(), isOpen: () => true,
  };
  const agent = new LiveKitAgentSession({
    provider, token: 'test', livekitUrl: 'wss://example.test',
    enableScreenVision: false, screenVisionIntervalMs: 500, allowInterruption,
  });
  await agent.start();
  const room = livekit.rooms[0];
  expect(livekit.connect).toHaveBeenCalledWith('wss://example.test', 'test', expect.objectContaining({ autoSubscribe: false }));
  expect(livekit.mic.setSubscribed).toHaveBeenCalledWith(true);
  expect(livekit.camera.setSubscribed).not.toHaveBeenCalled();
  const newMic = { kind: 1, setSubscribed: vi.fn() };
  room.emit('published', livekit.camera);
  room.emit('published', newMic);
  expect(livekit.camera.setSubscribed).not.toHaveBeenCalled();
  expect(newMic.setSubscribed).toHaveBeenCalledWith(true);
  room.emit('reconnected');
  expect(livekit.mic.setSubscribed).toHaveBeenCalledTimes(2);

  let controller!: ReadableStreamDefaultController;
  const track = new ReadableStream({ start(c) { controller = c; } });
  room.emit('track', Object.assign(track, { kind: 1 }), { source: 1 }, { identity: 'speaker' });
  const feed = async (level: number) => {
    controller.enqueue({ data: new Int16Array(480).fill(level) });
    await vi.advanceTimersByTimeAsync(20);
  };
  for (const level of [2000, 100, 2000, 2000, 2000]) await feed(level);
  expect(livekit.clear).not.toHaveBeenCalled();
  await feed(2000);
  await feed(2000);
  expect(livekit.clear).toHaveBeenCalledTimes(allowInterruption ? 1 : 0);
  expect(provider.sendAudioPcm).toHaveBeenCalledTimes(7);
  expect(provider.sendAudioPcm.mock.lastCall![0].readInt16LE()).toBe(2000);
  for (const level of [0, 0, 0, 0, 0, 0, 2000, 0, 0]) await feed(level);
  agent.enqueuePcm24k(Buffer.alloc(960, 1));
  await vi.advanceTimersByTimeAsync(100);
  expect(livekit.capture).toHaveBeenCalledTimes(allowInterruption ? 0 : 1);
  agent.enqueuePcm24k(Buffer.alloc(960, 2));
  await vi.advanceTimersByTimeAsync(40);
  expect(livekit.capture.mock.lastCall![0].data[0]).toBe(514);
  agent.setMuted(true);
  expect(livekit.clear).toHaveBeenCalledTimes(allowInterruption ? 2 : 1);
  controller.close();
  await agent.stop();
  expect(vi.getTimerCount()).toBe(0);
});
