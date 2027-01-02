import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const rooms: Array<EventEmitter & {
    name: string;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    localParticipant: { publishTrack: ReturnType<typeof vi.fn> };
    remoteParticipants: Map<string, unknown>;
  }> = [];
  const localTracks: unknown[] = [];

  class MockRoom extends EventEmitter {
    name = 'visualizer-room';
    connect = vi.fn(async () => {});
    disconnect = vi.fn(async () => {});
    localParticipant = { publishTrack: vi.fn(async () => {}) };
    remoteParticipants = new Map<string, unknown>();

    constructor() {
      super();
      rooms.push(this as never);
    }
  }

  class MockLocalAudioTrack {
    static createAudioTrack() {
      const track = { close: vi.fn(async () => {}) };
      localTracks.push(track);
      return track;
    }
  }

  return { rooms, localTracks, MockRoom, MockLocalAudioTrack };
});

vi.mock('@livekit/rtc-node', () => ({
  AudioStream: class {},
  Room: mockState.MockRoom,
  RoomEvent: {
    TrackSubscribed: 'trackSubscribed',
    TrackPublished: 'trackPublished',
    Reconnected: 'reconnected',
    Disconnected: 'disconnected',
  },
  TrackKind: {
    KIND_AUDIO: 1,
    KIND_VIDEO: 2,
  },
}));

const analyzerMocks = vi.hoisted(() => ({
  createVisualizerAnalyzer: vi.fn(() => ({
    backend: 'gemini',
    transcribe: vi.fn(async () => ''),
    analyze: vi.fn(async () => ({})),
  })),
}));

vi.mock('../src/visualizer/analysis.js', () => ({
  createVisualizerAnalyzer: analyzerMocks.createVisualizerAnalyzer,
  visualizerBackendForProvider: (provider: string) => provider.startsWith('openai') ? 'openai' : 'gemini',
}));

import { loadConfig } from '../src/config.js';
import { RoomManager } from '../src/roomManager.js';

function createTestConfig() {
  return loadConfig({
    GEMINI_API_KEY: 'test-gemini-key',
    OPENAI_API_KEY: 'test-openai-key',
    LIVEKIT_URL: 'wss://example.livekit.cloud',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'devsecret123456789012345678901234567890',
  });
}


type InternalSlot = {
  id: string;
  mode: string;
  agent: { stop(): Promise<void> } | null;
  pendingAgent: unknown;
  pendingJoin: Promise<void> | null;
  pendingReplacement?: unknown;
  joinCancelled: boolean;
  muted: boolean;
  offloadState: unknown;
};

function injectVoiceSlot(
  manager: RoomManager,
  roomId: string,
  slotId: string,
  agent: InternalSlot['agent'],
): InternalSlot {
  const rooms = (manager as unknown as {
    rooms: Map<string, { defaults: Record<string, unknown>; agents: Map<string, InternalSlot> }>;
  }).rooms;
  const room = rooms.get(roomId);
  if (!room) throw new Error('missing test room');
  const slot = {
    ...room.defaults,
    id: slotId,
    agent,
    pendingAgent: null,
    pendingJoin: null,
    joinCancelled: false,
    muted: false,
    offloadState: { status: 'idle', generation: 0, updatedAt: new Date().toISOString() },
  } as InternalSlot;
  room.agents.set(slotId, slot);
  return slot;
}

describe('visualizer mode LiveKit participation', () => {
  beforeEach(() => {
    mockState.rooms.length = 0;
    mockState.localTracks.length = 0;
    analyzerMocks.createVisualizerAnalyzer.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('joins without creating or publishing a LocalAudioTrack', async () => {
    const manager = new RoomManager(createTestConfig());
    const room = await manager.createRoom({
      title: '可視化テスト',
      provider: 'gemini',
      mode: 'visualizer',
      autoJoinAgent: true,
    });

    expect(room.mode).toBe('visualizer');
    expect(room.agentConnected).toBe(true);
    expect(room.muted).toBe(true);
    expect(room.model).toBe('gemini-2.5-flash + gemini-2.5-flash');
    expect(analyzerMocks.createVisualizerAnalyzer).toHaveBeenCalledTimes(1);
    expect(mockState.rooms).toHaveLength(1);
    expect(mockState.localTracks).toHaveLength(0);
    expect(mockState.rooms[0].localParticipant.publishTrack).not.toHaveBeenCalled();
    const token = mockState.rooms[0].connect.mock.calls[0][1] as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
      video?: { canPublish?: boolean; canSubscribe?: boolean };
    };
    expect(payload.video?.canPublish).toBe(false);
    expect(payload.video?.canSubscribe).toBe(true);
    expect(manager.getBoardSnapshot(room.id)?.active).toBe(true);

    await manager.stopAll();
    expect(manager.getBoardSnapshot(room.id)).toBeNull();
  });

  it('allows only one visualizer slot per room and rejects interactive operations', async () => {
    const manager = new RoomManager(createTestConfig());
    const room = await manager.createRoom({
      provider: 'gemini',
      mode: 'visualizer',
      autoJoinAgent: true,
    });
    const agentId = room.agents[0].id;

    await expect(manager.addAgent(room.id, { provider: 'gemini', mode: 'visualizer' }))
      .rejects.toThrow('1人まで');
    expect(() => manager.sendText(room.id, 'hello', agentId)).toThrow('interactive text');
    expect(() => manager.setScreenVision(room.id, true, agentId)).toThrow('video frames');
    expect(() => manager.setMuted(room.id, false, agentId)).not.toThrow();

    await manager.stopAll();
  });

  it('normalizes OpenAI Live visualizer settings without rejecting its hidden voice value', async () => {
    const manager = new RoomManager(createTestConfig());
    const room = await manager.createRoom({
      provider: 'openai-live',
      voice: 'shida',
      mode: 'visualizer',
      autoJoinAgent: true,
    });

    expect(room.provider).toBe('openai');
    expect(room.mode).toBe('visualizer');
    expect(room.model).toBe('gpt-4o-mini-transcribe + gpt-4.1-mini');
    expect(analyzerMocks.createVisualizerAnalyzer).toHaveBeenCalledWith(
      'openai', 'test-openai-key', expect.anything(),
    );

    await manager.stopAll();
  });


  it('reserves a visualizer switch while the previous voice session is stopping', async () => {
    const manager = new RoomManager(createTestConfig());
    const room = await manager.createRoom({ provider: 'gemini', autoJoinAgent: false });
    let releaseStop!: () => void;
    const stopPromise = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stop = vi.fn(() => stopPromise);
    const slot = injectVoiceSlot(manager, room.id, 'voice-a', { stop });

    const switching = manager.joinAgent(room.id, 'voice-a', {
      provider: 'gemini',
      mode: 'visualizer',
    });
    const switchingError = switching.then(() => null, (err: unknown) => err);
    expect(stop).toHaveBeenCalledTimes(1);

    await expect(manager.addAgent(room.id, { provider: 'gemini', mode: 'visualizer' }))
      .rejects.toThrow('1人まで');
    injectVoiceSlot(manager, room.id, 'voice-b', null);
    await expect(manager.joinAgent(room.id, 'voice-b', { provider: 'gemini', mode: 'visualizer' }))
      .rejects.toThrow('1人まで');

    const leaving = manager.leaveAgent(room.id, 'voice-a');
    releaseStop();
    expect(await switchingError).toMatchObject({ message: expect.stringContaining('cancelled') });
    await leaving;
    expect(slot.pendingReplacement).toBeUndefined();
    expect(slot.mode).toBe('casual');

    const added = await manager.addAgent(room.id, { provider: 'gemini', mode: 'visualizer' });
    expect(added.agents.some(agent => agent.mode === 'visualizer')).toBe(true);
    await manager.stopAll();
  });

  it('releases the visualizer switch reservation after success or failure', async () => {
    const manager = new RoomManager(createTestConfig());
    const room = await manager.createRoom({ provider: 'gemini', autoJoinAgent: false });
    const successfulSlot = injectVoiceSlot(manager, room.id, 'voice-success', {
      stop: vi.fn(async () => {}),
    });

    await manager.joinAgent(room.id, 'voice-success', { provider: 'gemini', mode: 'visualizer' });
    expect(successfulSlot.mode).toBe('visualizer');
    expect(successfulSlot.pendingReplacement).toBeUndefined();

    await manager.leaveAgent(room.id, 'voice-success', true);
    const failingSlot = injectVoiceSlot(manager, room.id, 'voice-failure', {
      stop: vi.fn(async () => { throw new Error('stop failed'); }),
    });
    await expect(manager.joinAgent(room.id, 'voice-failure', { provider: 'gemini', mode: 'visualizer' }))
      .rejects.toThrow('stop failed');
    expect(failingSlot.mode).toBe('casual');
    expect(failingSlot.pendingReplacement).toBeUndefined();

    const added = await manager.addAgent(room.id, { provider: 'gemini', mode: 'visualizer' });
    expect(added.agents.some(agent => agent.mode === 'visualizer')).toBe(true);
    await manager.stopAll();
  });

});
