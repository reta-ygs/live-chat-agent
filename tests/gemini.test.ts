import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { loadRuntimeEnv } from '../src/geminiSecret.js';
import { GeminiDuplexSession } from '../src/providers/geminiDuplexSession.js';

const sockets = vi.hoisted(() => [] as Array<EventEmitter & { send: ReturnType<typeof vi.fn> }>);
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      super();
      sockets.push(this);
    }
  }};
});
vi.mock('google-auth-library', () => ({
  GoogleAuth: class { async getAccessToken() { return 'temporary'; } },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('loads the latest secret without mutating the environment or falling back on denial', async () => {
  const env = { GEMINI_SECRET_RESOURCE: 'projects/demo/secrets/live', GEMINI_API_KEY: 'old' };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    payload: { data: Buffer.from('new').toString('base64') },
  })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  expect((await loadRuntimeEnv(env)).GEMINI_API_KEY).toBe('new');
  expect(fetch).toHaveBeenCalledWith('https://secretmanager.googleapis.com/v1/projects/demo/secrets/live/versions/latest:access',
    expect.objectContaining({ headers: { Authorization: 'Bearer temporary' } }));
  expect(env.GEMINI_API_KEY).toBe('old');
  await expect(loadRuntimeEnv(env)).rejects.toThrow('Secret Manager');
});

function setup() {
  const onAudio = vi.fn();
  const onClose = vi.fn();
  const session = new GeminiDuplexSession({
    apiKey: 'key', model: 'gemini-live-duplex-1', voice: 'Aoede',
    systemInstruction: 'test', silenceDurationMs: 500, prefixPaddingMs: 100,
    allowInterruption: true, onAudio, onClose, onInterrupted: vi.fn(),
  });
  const connected = session.connect();
  const socket = sockets.at(-1)!;
  socket.emit('open');
  return { session, socket, connected, onAudio, onClose };
}

it('waits for Duplex setup, streams audio and limits video to one frame per second', async () => {
  const { session, socket, connected, onAudio, onClose } = setup();
  expect(session.isOpen()).toBe(false);
  socket.emit('message', '{"event_type":"interaction.created"}');
  await connected;
  session.sendAudioPcm(Buffer.from('a'));
  session.sendVideoFrame(Buffer.from('b'));
  session.sendVideoFrame(Buffer.from('c'));
  socket.emit('message', '{"event_type":"output.audio.append","data":"YQ=="}');
  expect(onAudio).toHaveBeenCalledWith(Buffer.from('a'));
  expect(() => session.sendText()).toThrow('text');
  session.close();
  socket.emit('close', 1000);
  expect(onClose).not.toHaveBeenCalled();
  expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
    expect.objectContaining({ event_type: 'interaction.create', store: false, model: 'gemini-live-duplex-1' }),
    { event_type: 'input.audio.append', data: 'YQ==' },
    { event_type: 'input.video.append', data: 'Yg==', mime_type: 'image/jpeg' },
    { event_type: 'interaction.cancel' },
  ]);
});

it('rejects stalled Duplex setup and ignores late events', async () => {
  vi.useFakeTimers();
  const { session, socket, connected } = setup();
  vi.advanceTimersByTime(15000);
  await expect(connected).rejects.toThrow('timed out');
  socket.emit('message', '{"event_type":"interaction.created"}');
  expect(session.isOpen()).toBe(false);
});
