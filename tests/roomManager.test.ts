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
  sendToolResponse: ReturnType<typeof vi.fn>;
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
    clearQueue = vi.fn();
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
  const generateContent = vi.fn();

  return {
    generateContent,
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
  Behavior: {
    NON_BLOCKING: 'NON_BLOCKING',
  },
  FunctionResponseScheduling: {
    WHEN_IDLE: 'WHEN_IDLE',
    SILENT: 'SILENT',
  },
  ThinkingLevel: {
    LOW: 'LOW',
    MEDIUM: 'MEDIUM',
    HIGH: 'HIGH',
  },
  Type: {
    OBJECT: 'OBJECT',
    STRING: 'STRING',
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
    models = {
      generateContent: mockState.generateContent,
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
    sendToolResponse: vi.fn(),
  };
}

describe('RoomManager.createRoom atomic rollback', () => {
  beforeEach(() => {
    mockState.createdRooms.length = 0;
    mockState.createdAudioSources.length = 0;
    mockState.createdLocalTracks.length = 0;
    mockState.liveConnect.mockReset();
    mockState.generateContent.mockReset();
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
      body: JSON.stringify({ title: 'Weekly sync', autoJoinAgent: true }),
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
      body: JSON.stringify({ title: 'Weekly sync', autoJoinAgent: true }),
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

    await expect(rooms.createRoom({ autoJoinAgent: true, title: 'Rollback Resilience' })).rejects.toThrow(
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

    await expect(rooms.createRoom({ autoJoinAgent: true, title: 'LiveKit Failure' })).rejects.toThrow(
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

    await expect(rooms.createRoom({ autoJoinAgent: true, title: 'Publish Failure' })).rejects.toThrow(
      'Failed to publish AI voice track',
    );

    expect(rooms.listRooms()).toEqual([]);
    expect(geminiSession.close).toHaveBeenCalledTimes(1);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(mockState.createdRooms[0].listenerCount(RoomEvent.Disconnected)).toBe(0);
    // Disconnect failed once and was retried cleanly.
    expect(mockState.createdRooms[0].disconnect).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to disconnect room during cleanup'),
      expect.any(Error),
    );
    expect(mockState.createdLocalTracks).toHaveLength(1);
    expect(mockState.createdLocalTracks[0].close).toHaveBeenCalledWith(false);
    expect(mockState.createdAudioSources).toHaveLength(1);
    expect(mockState.createdAudioSources[0].close).toHaveBeenCalledTimes(1);
  });

  it('cancels hung startup immediately on stopAll, blocks creation during shutdown, and closes late sessions', async () => {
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

    const createPromise = rooms.createRoom({ autoJoinAgent: true, title: 'In-flight shutdown' });

    await vi.waitFor(() => {
      expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
    });

    // Attach rejection handler before stopAll cancels the in-flight creation.
    const createResult = createPromise.catch((err: unknown) => err);

    const stopAllPromise = rooms.stopAll();
    // Creating a new room while stopAll is running must be rejected immediately.
    await expect(rooms.createRoom({ title: 'During shutdown', autoJoinAgent: false })).rejects.toThrow(
      'RoomManager is shutting down.',
    );

    // stopAll completes without waiting for the hung Gemini connect promise to settle.
    await stopAllPromise;

    const createError = await createResult;
    expect(createError).toBeInstanceOf(Error);
    expect(rooms.listRooms()).toEqual([]);
    expect(mockState.createdRooms[0].disconnect).toHaveBeenCalledTimes(1);

    // If the underlying SDK promise resolves later, the leaked session must be closed immediately.
    resolveConnect(geminiSession);
    await vi.waitFor(() => {
      expect(geminiSession.close).toHaveBeenCalledTimes(1);
    });

    // After stopAll completes, RoomManager can accept new rooms again (e.g. leadership re-acquired).
    const recovered = await rooms.createRoom({ title: 'After recovery', autoJoinAgent: false });
    expect(recovered.title).toBe('After recovery');
    expect(rooms.listRooms()).toHaveLength(1);
    await rooms.stopAll();
  });

  it('times out a stalled Gemini connect, rolls back the room, and closes any late session', async () => {
    vi.useFakeTimers();
    try {
      const config = createTestConfig();
      const rooms = new RoomManager(config);

      const lateSession = createMockGeminiSession();
      let resolveConnect!: (session: MockGeminiSession) => void;
      mockState.liveConnect.mockImplementationOnce(
        () =>
          new Promise<MockGeminiSession>((resolve) => {
            resolveConnect = resolve;
          }),
      );

      const createPromise = rooms.createRoom({ autoJoinAgent: true, title: 'Stalled Gemini' });
      const createRejection = expect(createPromise).rejects.toThrow(/Gemini Live timed out/);

      await vi.waitFor(() => {
        expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
      });

      await vi.advanceTimersByTimeAsync(15_000);
      await createRejection;

      expect(rooms.listRooms()).toEqual([]);

      // Late resolution after timeout must close the session immediately.
      resolveConnect(lateSession);
      await Promise.resolve();
      await Promise.resolve();
      expect(lateSession.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates concurrent joinAgent calls on the same room', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);
    const created = await rooms.createRoom({ title: 'Concurrent Join', autoJoinAgent: false });

    const geminiSession = createMockGeminiSession();
    let resolveConnect!: (session: MockGeminiSession) => void;
    mockState.liveConnect.mockImplementationOnce(
      () =>
        new Promise<MockGeminiSession>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const join1 = rooms.joinAgent(created.id);
    const join2 = rooms.joinAgent(created.id);

    await vi.waitFor(() => {
      expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
    });

    resolveConnect(geminiSession);
    const [res1, res2] = await Promise.all([join1, join2]);

    expect(res1.agentConnected).toBe(true);
    expect(res2.agentConnected).toBe(true);
    expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
    expect(mockState.createdRooms).toHaveLength(1);

    await rooms.stopAll();
  });

  it('cancels in-flight joinAgent when leaveAgent is called before startup finishes', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);
    const created = await rooms.createRoom({ title: 'Leave During Join', autoJoinAgent: false });

    const geminiSession = createMockGeminiSession();
    let resolveConnect!: (session: MockGeminiSession) => void;
    mockState.liveConnect.mockImplementationOnce(
      () =>
        new Promise<MockGeminiSession>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const joinPromise = rooms.joinAgent(created.id);
    const joinResult = joinPromise.catch((err: unknown) => err);

    await vi.waitFor(() => {
      expect(mockState.liveConnect).toHaveBeenCalledTimes(1);
    });

    const afterLeave = await rooms.leaveAgent(created.id);
    expect(afterLeave.agentConnected).toBe(false);

    const joinError = await joinResult;
    expect(joinError).toBeInstanceOf(Error);
    expect(rooms.getRoom(created.id)?.agentConnected).toBe(false);

    resolveConnect(geminiSession);
    await vi.waitFor(() => {
      expect(geminiSession.close).toHaveBeenCalledTimes(1);
    });
    expect(rooms.getRoom(created.id)?.agentConnected).toBe(false);

    await rooms.stopAll();
  });

  it('ignores stale callbacks from a previous agent session so lastError is not overwritten', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);
    const created = await rooms.createRoom({ title: 'Stale Callbacks', autoJoinAgent: false });

    let firstCallbacks: MockGeminiLiveConnectParams['callbacks'];
    const firstSession = createMockGeminiSession();
    mockState.liveConnect.mockImplementationOnce(async (params) => {
      firstCallbacks = params.callbacks;
      return firstSession;
    });

    await rooms.joinAgent(created.id);
    const firstRoom = mockState.createdRooms[0];

    await rooms.leaveAgent(created.id);

    const secondSession = createMockGeminiSession();
    mockState.liveConnect.mockResolvedValueOnce(secondSession);
    await rooms.joinAgent(created.id);

    expect(rooms.getRoom(created.id)?.agentConnected).toBe(true);
    expect(rooms.getRoom(created.id)?.lastError).toBeUndefined();

    // Trigger stale callbacks from the first session.
    firstCallbacks?.onerror?.(new Error('stale gemini error'));
    firstCallbacks?.onclose?.({ code: 1006, reason: 'stale close' });
    firstRoom.emit(RoomEvent.Disconnected, 'stale disconnect');

    // Newer session must remain connected with no false error.
    expect(rooms.getRoom(created.id)?.agentConnected).toBe(true);
    expect(rooms.getRoom(created.id)?.lastError).toBeUndefined();

    await rooms.stopAll();
  });

  it('blocks new joinAgent calls while deleteRoom is awaiting active agent stop', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    const firstSession = createMockGeminiSession();
    mockState.liveConnect.mockResolvedValueOnce(firstSession);
    const created = await rooms.createRoom({ autoJoinAgent: true, title: 'Delete Race' });

    let resolveDisconnect!: () => void;
    mockState.createdRooms[0].disconnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDisconnect = resolve;
        }),
    );

    const deletePromise = rooms.deleteRoom(created.id);

    // While deleteRoom is awaiting disconnect, joinAgent must fail and not start a replacement.
    await expect(rooms.joinAgent(created.id)).rejects.toThrow('Room not found.');
    expect(mockState.liveConnect).toHaveBeenCalledTimes(1);

    resolveDisconnect();
    await deletePromise;
    expect(rooms.listRooms()).toEqual([]);
  });

  it('wires enabled offload settings into the Gemini session and exposes state in summaries', async () => {
    const config = loadConfig({
      GEMINI_API_KEY: 'test-gemini-key',
      LIVEKIT_URL: 'wss://example.livekit.cloud',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret123456789012345678901234567890',
      OFFLOAD_ENABLED: 'true',
      OFFLOAD_REASONING_EFFORT: 'high',
      OFFLOAD_WEB_SEARCH: 'false',
    });
    const rooms = new RoomManager(config);
    mockState.liveConnect.mockResolvedValueOnce(createMockGeminiSession());

    const created = await rooms.createRoom({ title: 'Offload Room', autoJoinAgent: true });
    const params = mockState.liveConnect.mock.calls[0][0] as MockGeminiLiveConnectParams & {
      config?: {
        systemInstruction?: { parts?: Array<{ text?: string }> };
        tools?: Array<{ functionDeclarations?: Array<{ name?: string; behavior?: string }> }>;
      };
    };
    expect(params.config?.tools?.[0].functionDeclarations?.map((tool) => tool.name)).toEqual([
      'offload_deep_thinking',
      'cancel_deep_thinking',
    ]);
    expect(params.config?.tools?.[0].functionDeclarations?.[0].behavior).toBe('NON_BLOCKING');
    const instructions = params.config?.systemInstruction?.parts?.[0]?.text ?? '';
    expect(instructions).toContain('offload_deep_thinking');
    expect(instructions).toContain('cancel_deep_thinking');

    expect(created.agents[0].offload).toMatchObject({
      enabled: true,
      provider: 'auto',
      reasoningEffort: 'high',
      webSearch: false,
    });
    expect(created.agents[0].offloadState).toMatchObject({
      status: 'idle',
      generation: 0,
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    });

    await rooms.stopAll();
  });

  it('marks an active offload as cancelled when the agent stops', async () => {
    const config = loadConfig({
      GEMINI_API_KEY: 'test-gemini-key',
      LIVEKIT_URL: 'wss://example.livekit.cloud',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret123456789012345678901234567890',
      OFFLOAD_ENABLED: 'true',
    });
    const rooms = new RoomManager(config);
    mockState.generateContent.mockImplementationOnce((request: {
      config?: { abortSignal?: AbortSignal };
    }) => new Promise((_resolve, reject) => {
      request.config?.abortSignal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));
    mockState.liveConnect.mockResolvedValueOnce(createMockGeminiSession());

    const created = await rooms.createRoom({ title: 'Stop Offload', autoJoinAgent: true });
    const params = mockState.liveConnect.mock.calls[0][0] as MockGeminiLiveConnectParams;
    params.callbacks?.onmessage?.({
      toolCall: {
        functionCalls: [{
          id: 'call-1',
          name: 'offload_deep_thinking',
          args: { request: '調べて' },
        }],
      },
    });
    expect(rooms.getRoom(created.id)?.agents[0].offloadState?.status).toBe('thinking');

    const stopped = await rooms.leaveAgent(created.id);
    expect(stopped.agents[0].offloadState?.status).toBe('cancelled');

    await rooms.stopAll();
  });

  it('rejects malformed offload settings before creating a room', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);

    await expect(rooms.createRoom({
      title: 'Invalid Offload',
      autoJoinAgent: false,
      offload: { enabled: 'yes' },
    })).rejects.toThrow('Invalid offload settings');
    expect(rooms.listRooms()).toEqual([]);
  });

  it('fails closed when a cross-provider offload backend credential is unavailable', async () => {
    const config = createTestConfig();
    const rooms = new RoomManager(config);
    const created = await rooms.createRoom({
      title: 'Cross Backend',
      autoJoinAgent: false,
      offload: { enabled: true, provider: 'openai' },
    });

    await expect(rooms.joinAgent(created.id)).rejects.toThrow('offload backend "openai"');
    expect(rooms.getRoom(created.id)?.agentConnected).toBe(false);
    expect(mockState.liveConnect).not.toHaveBeenCalled();
    await rooms.stopAll();
  });

});
