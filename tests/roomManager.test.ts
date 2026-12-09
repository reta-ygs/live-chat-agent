import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

interface MockGeminiLiveConnectParams {
  callbacks?: {
    onopen?: () => void;
    onmessage?: (message: unknown) => void;
    onerror?: (event: unknown) => void;
    onclose?: (event: { code: number; reason: string }) => void;
  };
}

interface MockGeminiSession {
  close: ReturnType<typeof vi.fn>;
  sendRealtimeInput: ReturnType<typeof vi.fn>;
  sendClientContent: ReturnType<typeof vi.fn>;
}

const mockState = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const createdRooms: MockRoom[] = [];
  const createdAudioSources: MockAudioSource[] = [];
  const createdLocalTracks: MockLocalAudioTrack[] = [];

  class MockRoom extends EventEmitter {
    name = 'mock-room';
    connect = vi.fn(async () => {});
    disconnect = vi.fn(async () => {});
    localParticipant = {
      publishTrack: vi.fn(async () => {}),
    };

    constructor() {
      super();
      createdRooms.push(this);
    }
  }

  class MockAudioSource {
    captureFrame = vi.fn(async () => {});
    close = vi.fn(async () => {});

    constructor(_sampleRate: number, _numChannels: number) {
      createdAudioSources.push(this);
    }
  }

  class MockLocalAudioTrack {
    close = vi.fn(async (_closeSource?: boolean) => {});

    static createAudioTrack(_name: string, _source: MockAudioSource): MockLocalAudioTrack {
      const track = new MockLocalAudioTrack();
      createdLocalTracks.push(track);
      return track;
    }
  }

  const liveConnect = vi.fn<(params: MockGeminiLiveConnectParams) => Promise<MockGeminiSession>>();

  return {
    createdRooms,
    createdAudioSources,
    createdLocalTracks,
    MockRoom,
    MockAudioSource,
    MockLocalAudioTrack,
    liveConnect,
  };
});

vi.mock('@google/genai', () => ({
  ActivityHandling: {
    START_OF_ACTIVITY_INTERRUPTS: 'START_OF_ACTIVITY_INTERRUPTS',
    NO_INTERRUPTION: 'NO_INTERRUPTION',
  },
  EndSensitivity: {
    END_SENSITIVITY_LOW: 'END_SENSITIVITY_LOW',
  },
  Modality: {
    AUDIO: 'AUDIO',
  },
  StartSensitivity: {
    START_SENSITIVITY_LOW: 'START_SENSITIVITY_LOW',
  },
  GoogleGenAI: class {
    live = {
      connect: mockState.liveConnect,
    };
  },
}));

vi.mock('@livekit/rtc-node', () => ({
  AudioFrame: class {},
  AudioSource: mockState.MockAudioSource,
  AudioStream: class {},
  LocalAudioTrack: mockState.MockLocalAudioTrack,
  Room: mockState.MockRoom,
  RoomEvent: {
    TrackSubscribed: 'trackSubscribed',
    Disconnected: 'disconnected',
  },
  TrackKind: {
    KIND_AUDIO: 1,
    KIND_VIDEO: 2,
  },
  TrackPublishOptions: class {
    constructor(_opts: unknown) {}
  },
  TrackSource: {
    SOURCE_MICROPHONE: 1,
    SOURCE_SCREENSHARE: 3,
  },
  VideoBufferType: {
    RGBA: 1,
  },
  VideoStream: class {},
}));

import { RoomEvent } from '@livekit/rtc-node';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp } from '../src/server.js';

function createTestConfig() {
  return loadConfig({
    GEMINI_API_KEY: 'test-gemini-key',
    LIVEKIT_URL: 'wss://example.livekit.cloud',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'devsecret123456789012345678901234567890',
  });
}

function createMockGeminiSession(): MockGeminiSession {
  return {
    close: vi.fn(),
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
  };
}

describe('RoomManager.createRoom atomic rollback', () => {
  beforeEach(() => {
    mockState.createdRooms.length = 0;
    mockState.createdAudioSources.length = 0;
    mockState.createdLocalTracks.length = 0;
    mockState.liveConnect.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rolls back the room when Gemini closes the socket before setup completes and allows clean retry', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);
    const adminApp = createAdminApp(config, rooms);

    // Simulate @google/genai v3 behavior: socket opens, closes before setupComplete, and live.connect rejects.
    mockState.liveConnect.mockImplementationOnce(async (params) => {
      params.callbacks?.onopen?.();
      params.callbacks?.onclose?.({ code: 1008, reason: 'policy violation' });
      throw new Error('WebSocket closed before Gemini setup completed');
    });

    const failedRes = await adminApp.request('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Weekly sync' }),
    });

    expect(failedRes.status).toBe(400);
    expect(await failedRes.json()).toEqual({
      error: 'WebSocket closed before Gemini setup completed',
    });

    // No orphaned room should remain in the registry, /api/rooms, or /healthz.
    expect(rooms.listRooms()).toEqual([]);
    const listAfterFailure = await adminApp.request('/api/rooms');
    expect(await listAfterFailure.json()).toEqual({ rooms: [] });
    const healthAfterFailure = await adminApp.request('/healthz');
    expect(await healthAfterFailure.json()).toMatchObject({ activeRooms: 0 });

    // Room listeners must be cleaned up on startup failure.
    expect(mockState.createdRooms).toHaveLength(1);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.Disconnected)).toBe(0);
    expect(mockState.createdAudioSources).toHaveLength(0);

    // Retrying creation succeeds and leaves exactly one room (no duplicates).
    const retrySession = createMockGeminiSession();
    mockState.liveConnect.mockResolvedValueOnce(retrySession);

    const retryRes = await adminApp.request('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Weekly sync' }),
    });

    expect(retryRes.status).toBe(201);
    const created = (await retryRes.json()) as { id: string; title: string; agentConnected: boolean };
    expect(created.title).toBe('Weekly sync');
    expect(created.agentConnected).toBe(true);
    expect(rooms.listRooms()).toHaveLength(1);
    expect(rooms.listRooms()[0].id).toBe(created.id);

    await rooms.stopAll();
  });

  it('removes the room and preserves the original error even when rollback cleanup throws', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    vi.spyOn(rooms, 'joinAgent').mockRejectedValueOnce(new Error('Agent startup failed'));
    vi.spyOn(rooms, 'deleteRoom').mockRejectedValueOnce(new Error('Secondary rollback failure'));

    await expect(rooms.createRoom({ title: 'Rollback Resilience' })).rejects.toThrow(
      'Agent startup failed',
    );
    expect(rooms.listRooms()).toEqual([]);
  });

  it('closes the AI provider and removes LiveKit listeners if room.connect rejects after provider.connect succeeds', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    const geminiSession = createMockGeminiSession();
    mockState.liveConnect.mockImplementationOnce(async () => {
      // Room instance is constructed before start() invokes provider.connect().
      mockState.createdRooms[0].connect.mockRejectedValueOnce(
        new Error('LiveKit connection refused'),
      );
      return geminiSession;
    });

    await expect(rooms.createRoom({ title: 'LiveKit Failure' })).rejects.toThrow(
      'LiveKit connection refused',
    );

    expect(rooms.listRooms()).toEqual([]);
    expect(geminiSession.close).toHaveBeenCalledTimes(1);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.Disconnected)).toBe(0);
    expect(mockState.createdRooms[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('cleans up provider, room, local track, and audio source without masking the original error when publishTrack rejects', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    const geminiSession = createMockGeminiSession();
    geminiSession.close.mockImplementation(() => {
      throw new Error('secondary provider close error');
    });

    mockState.liveConnect.mockImplementationOnce(async () => {
      const lkRoom = mockState.createdRooms[0];
      lkRoom.localParticipant.publishTrack.mockRejectedValueOnce(
        new Error('Failed to publish AI voice track'),
      );
      lkRoom.disconnect.mockRejectedValueOnce(new Error('secondary disconnect error'));
      return geminiSession;
    });

    await expect(rooms.createRoom({ title: 'Publish Failure' })).rejects.toThrow(
      'Failed to publish AI voice track',
    );

    expect(rooms.listRooms()).toEqual([]);
    expect(geminiSession.close).toHaveBeenCalledTimes(1);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.Disconnected)).toBe(0);
    expect(mockState.createdRooms[0].disconnect).toHaveBeenCalledTimes(1);
    expect(mockState.createdLocalTracks).toHaveLength(1);
    expect(mockState.createdLocalTracks[0].close).toHaveBeenCalledWith(false);
    expect(mockState.createdAudioSources).toHaveLength(1);
    expect(mockState.createdAudioSources[0].close).toHaveBeenCalledTimes(1);
  });

  it('stops the started agent and rejects cleanly if stopAll deletes the room during in-flight startup', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    const geminiSession = createMockGeminiSession();
    let resolveConnect!: (session: MockGeminiSession) => void;
    mockState.liveConnect.mockImplementationOnce(
      () =>
        new Promise<MockGeminiSession>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const createPromise = rooms.createRoom({ title: 'In-flight shutdown' });

    // Wait until live.connect has been invoked and the room is pending startup.
    await vi.waitFor(() => {
      expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
    });

    await rooms.stopAll();
    resolveConnect(geminiSession);

    await expect(createPromise).rejects.toThrow('Room not found.');
    expect(rooms.listRooms()).toEqual([]);
    expect(geminiSession.close).toHaveBeenCalledTimes(1);
    expect(mockState.createdRooms[0].disconnect).toHaveBeenCalledTimes(1);
  });
});
