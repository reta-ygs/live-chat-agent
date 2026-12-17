import crypto from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import {
  buildSystemInstruction,
  getApiKeyForProvider,
  getModelForProvider,
  isBotMode,
  isRecordingFormat,
  isVoiceProvider,
  resolveVoiceForProvider,
  type AppConfig,
  type BotMode,
  type RecordingFormat,
  type VoiceName,
  type VoiceProvider,
} from './config.js';
import { LiveKitAgentSession } from './livekit/agentSession.js';
import {
  RecordingService,
  type RecordingInfo,
  type RecordingObjectStream,
  type StoredRecording,
} from './livekit/recordingService.js';
import { createRealtimeProvider } from './providers/index.js';

export interface CreateRoomRequest {
  title?: string;
  provider?: VoiceProvider;
  voice?: string;
  mode?: BotMode;
  botName?: string;
  customPrompt?: string;
  enableScreenVision?: boolean;
  autoJoinAgent?: boolean;
}

export interface RoomSummary {
  id: string;
  roomName: string;
  title: string;
  joinUrl: string;
  createdAt: string;
  provider: VoiceProvider;
  model: string;
  voice: VoiceName;
  mode: BotMode;
  botName: string;
  agentConnected: boolean;
  muted: boolean;
  screenVisionEnabled: boolean;
  supportsScreenVision: boolean;
  activeRecording?: RecordingInfo;
  recordings: RecordingInfo[];
  lastError?: string;
}

interface ManagedRoom {
  id: string;
  roomName: string;
  title: string;
  createdAt: string;
  provider: VoiceProvider;
  model: string;
  voice: VoiceName;
  mode: BotMode;
  botName: string;
  customPrompt?: string;
  enableScreenVision: boolean;
  agent: LiveKitAgentSession | null;
  pendingAgent: LiveKitAgentSession | null;
  pendingJoin: Promise<RoomSummary> | null;
  joinCancelled: boolean;
  deleting: boolean;
  activeRecording: RecordingInfo | null;
  recordings: RecordingInfo[];
  lastError?: string;
}

export class RoomManager {
  private readonly config: AppConfig;
  private readonly recorder: RecordingService;
  private readonly rooms = new Map<string, ManagedRoom>();
  private readonly inFlightCreations = new Set<Promise<unknown>>();
  private readonly inFlightDeletions = new Set<Promise<void>>();
  private stoppingCount = 0;

  constructor(config: AppConfig) {
    this.config = config;
    this.recorder = new RecordingService(config);
  }

  isLiveKitConfigured(): boolean {
    return Boolean(
      this.config.livekitUrl && this.config.livekitApiKey && this.config.livekitApiSecret,
    );
  }

  isRecordingConfigured(): boolean {
    return this.recorder.isConfigured();
  }

  listRooms(): RoomSummary[] {
    return Array.from(this.rooms.values()).map((r) => this.toSummary(r));
  }

  getRoom(id: string): RoomSummary | null {
    const room = this.rooms.get(id);
    return room ? this.toSummary(room) : null;
  }

  getPublicRoomInfo(id: string): { id: string; title: string; livekitUrl: string } | null {
    const room = this.rooms.get(id);
    if (!room) return null;
    return {
      id: room.id,
      title: room.title,
      livekitUrl: this.config.livekitUrl,
    };
  }

  async createRoom(req: CreateRoomRequest): Promise<RoomSummary> {
    if (this.stoppingCount > 0) {
      throw new Error('RoomManager is shutting down.');
    }
    if (!this.isLiveKitConfigured()) {
      throw new Error('LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET must be configured.');
    }

    const provider =
      req.provider && isVoiceProvider(req.provider) ? req.provider : this.config.defaultProvider;
    const apiKey = getApiKeyForProvider(provider, this.config);
    if (!apiKey) {
      throw new Error(`API key for provider "${provider}" is not configured.`);
    }

    const mode: BotMode = req.mode && isBotMode(req.mode) ? req.mode : 'casual';
    const voice = resolveVoiceForProvider(provider, req.voice, this.config);
    const model = getModelForProvider(provider, this.config);
    const id = crypto.randomBytes(12).toString('base64url');
    const roomName = `meet-${id}`;
    const title = req.title?.trim() || `Meeting ${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}`;
    const botName = req.botName?.trim() || this.config.defaultBotName;

    const managed: ManagedRoom = {
      id,
      roomName,
      title,
      createdAt: new Date().toISOString(),
      provider,
      model,
      voice,
      mode,
      botName,
      customPrompt: req.customPrompt?.trim() || undefined,
      enableScreenVision: Boolean(req.enableScreenVision),
      agent: null,
      pendingAgent: null,
      pendingJoin: null,
      joinCancelled: false,
      deleting: false,
      activeRecording: null,
      recordings: [],
    };

    this.rooms.set(id, managed);

    const startupPromise = (async (): Promise<RoomSummary> => {
      try {
        if (req.autoJoinAgent !== false) {
          await this.joinAgent(id);
        }
        return this.toSummary(managed);
      } catch (err) {
        try {
          await this.deleteRoom(id);
        } catch (cleanupErr) {
          console.error('[RoomManager] Rollback cleanup failed during createRoom:', cleanupErr);
        }
        if (this.rooms.get(id) === managed) {
          this.rooms.delete(id);
        }
        throw err;
      }
    })();

    const tracked = startupPromise.finally(() => {
      this.inFlightCreations.delete(tracked);
    });
    this.inFlightCreations.add(tracked);

    return await tracked;
  }

  async issueParticipantToken(
    id: string,
    participantName: string,
  ): Promise<{ token: string; livekitUrl: string; roomName: string }> {
    const room = this.rooms.get(id);
    if (!room) {
      throw new Error('Room not found.');
    }
    const cleanName = participantName.trim().slice(0, 48) || 'Guest';
    const identity = `guest-${crypto.randomBytes(4).toString('hex')}`;

    const at = new AccessToken(this.config.livekitApiKey, this.config.livekitApiSecret, {
      identity,
      name: cleanName,
      ttl: '6h',
    });
    at.addGrant({
      room: room.roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    return {
      token: await at.toJwt(),
      livekitUrl: this.config.livekitUrl,
      roomName: room.roomName,
    };
  }

  async joinAgent(id: string): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room || room.deleting) throw new Error('Room not found.');
    if (room.agent) return this.toSummary(room);
    if (room.pendingJoin) return await room.pendingJoin;

    const apiKey = getApiKeyForProvider(room.provider, this.config);
    if (!apiKey) {
      throw new Error(`API key for provider "${room.provider}" is not configured.`);
    }

    room.joinCancelled = false;

    let joinPromise!: Promise<RoomSummary>;
    joinPromise = this.runAgentJoin(id, room, apiKey).finally(() => {
      if (room.pendingJoin === joinPromise) {
        room.pendingJoin = null;
      }
    });
    room.pendingJoin = joinPromise;
    return await joinPromise;
  }

  private async runAgentJoin(
    id: string,
    room: ManagedRoom,
    apiKey: string,
  ): Promise<RoomSummary> {
    let agentSession: LiveKitAgentSession | null = null;
    try {
      const at = new AccessToken(this.config.livekitApiKey, this.config.livekitApiSecret, {
        identity: `ai-agent-${room.id}`,
        name: room.botName,
        ttl: '6h',
      });
      at.addGrant({
        room: room.roomName,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
      });
      const token = await at.toJwt();

      if (this.rooms.get(id) !== room || room.deleting) {
        throw new Error('Room not found.');
      }
      if (room.joinCancelled) {
        throw new Error('Agent join was cancelled.');
      }

      const provider = createRealtimeProvider(room.provider, {
        apiKey,
        model: room.model,
        voice: room.voice,
        systemInstruction: buildSystemInstruction(room.mode, room.customPrompt),
        allowInterruption: this.config.allowInterruption,
        silenceDurationMs: this.config.silenceDurationMs,
        prefixPaddingMs: this.config.prefixPaddingMs,
        onAudio: (pcm24k) => {
          agentSession?.enqueuePcm24k(pcm24k);
        },
        onInterrupted: () => {
          agentSession?.interruptPlayback();
        },
        onError: (err) => {
          if (
            this.rooms.get(id) === room &&
            (room.agent === agentSession || room.pendingAgent === agentSession)
          ) {
            room.lastError = err instanceof Error ? err.message : String(err);
          }
        },
        onClose: (reason) => {
          const isCurrentRoom = this.rooms.get(id) === room;
          if (isCurrentRoom && room.agent === agentSession) {
            room.lastError = `AI provider closed: ${reason}`;
            void this.leaveAgent(id).catch(() => {});
          } else if (isCurrentRoom && room.pendingAgent === agentSession) {
            room.lastError = `AI provider closed: ${reason}`;
            void agentSession?.stop().catch(() => {});
          } else {
            void agentSession?.stop().catch(() => {});
          }
        },
      });

      agentSession = new LiveKitAgentSession({
        livekitUrl: this.config.livekitUrl,
        token,
        provider,
        enableScreenVision: room.enableScreenVision,
        screenVisionIntervalMs: this.config.screenVisionIntervalMs,
        onDisconnected: (reason) => {
          if (
            this.rooms.get(id) === room &&
            (room.agent === agentSession || room.pendingAgent === agentSession)
          ) {
            room.lastError = `LiveKit disconnected: ${reason}`;
            if (room.agent === agentSession) {
              room.agent = null;
            }
          }
        },
      });

      room.pendingAgent = agentSession;
      room.lastError = undefined;

      try {
        await agentSession.start();
      } catch (err) {
        try {
          await agentSession.stop();
        } catch (stopErr) {
          console.error('[RoomManager] Failed to stop agent after startup error:', stopErr);
        }
        throw err;
      }

      if (this.rooms.get(id) !== room || room.deleting) {
        try {
          await agentSession.stop();
        } catch (stopErr) {
          console.error('[RoomManager] Failed to stop agent after room removal:', stopErr);
        }
        throw new Error('Room not found.');
      }

      if (room.joinCancelled || room.pendingAgent !== agentSession) {
        try {
          await agentSession.stop();
        } catch (stopErr) {
          console.error('[RoomManager] Failed to stop cancelled agent:', stopErr);
        }
        throw new Error('Agent join was cancelled.');
      }

      room.agent = agentSession;
      room.pendingAgent = null;
      return this.toSummary(room);
    } finally {
      if (agentSession && room.pendingAgent === agentSession) {
        room.pendingAgent = null;
      }
    }
  }

  async leaveAgent(id: string): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    room.joinCancelled = true;
    const agent = room.agent;
    room.agent = null;
    const pendingAgent = room.pendingAgent;
    room.pendingAgent = null;
    const pendingJoin = room.pendingJoin;

    if (agent) {
      try {
        await agent.stop();
      } catch (err) {
        console.error('[RoomManager] Failed to stop active agent:', err);
      }
    }
    if (pendingAgent && pendingAgent !== agent) {
      try {
        await pendingAgent.stop();
      } catch (err) {
        console.error('[RoomManager] Failed to stop pending agent:', err);
      }
    }
    if (pendingJoin) {
      await pendingJoin.catch(() => {});
    }
    return this.toSummary(room);
  }

  setMuted(id: string, muted: boolean): RoomSummary {
    const room = this.rooms.get(id);
    if (!room?.agent) throw new Error('AI agent is not active in this room.');
    room.agent.setMuted(muted);
    return this.toSummary(room);
  }

  setScreenVision(id: string, enabled: boolean): RoomSummary {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    room.enableScreenVision = enabled;
    room.agent?.setScreenVision(enabled);
    return this.toSummary(room);
  }

  sendText(id: string, text: string): void {
    const room = this.rooms.get(id);
    if (!room?.agent) throw new Error('AI agent is not active in this room.');
    if (room.provider === 'gemini-duplex') throw new Error('Duplex does not support text input.');
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Text cannot be empty.');
    room.agent.sendText(trimmed);
  }

  async startRecording(id: string, rawFormat?: string): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    if (room.activeRecording) {
      throw new Error('Recording is already active for this room.');
    }
    const format: RecordingFormat = isRecordingFormat(rawFormat) ? rawFormat : 'mp4';
    const info = await this.recorder.startRecording(room.roomName, format);
    room.activeRecording = info;
    room.recordings.unshift(info);
    return this.toSummary(room);
  }

  async stopRecording(id: string): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    const rec = room.activeRecording;
    if (!rec) return this.toSummary(room);
    await this.recorder.stopRecording(rec.egressId);
    rec.status = 'stopped';
    rec.stoppedAt = new Date().toISOString();
    room.activeRecording = null;
    return this.toSummary(room);
  }

  async listStoredRecordings(): Promise<StoredRecording[]> {
    return await this.recorder.listStoredRecordings();
  }

  async getRecordingObject(key: string, range?: string): Promise<RecordingObjectStream> {
    return await this.recorder.getRecordingObject(key, range);
  }

  async deleteStoredRecording(key: string): Promise<void> {
    await this.recorder.deleteStoredRecording(key);
  }

  async deleteRoom(id: string): Promise<void> {
    const room = this.rooms.get(id);
    if (!room) return;
    room.deleting = true;
    room.joinCancelled = true;
    if (this.rooms.get(id) === room) {
      this.rooms.delete(id);
    }

    const deletePromise = (async () => {
      if (room.activeRecording) {
        const rec = room.activeRecording;
        room.activeRecording = null;
        try {
          await this.recorder.stopRecording(rec.egressId);
          rec.status = 'stopped';
          rec.stoppedAt = new Date().toISOString();
        } catch (err) {
          console.error('[RoomManager] Failed to stop recording during room deletion:', err);
        }
      }
      const agent = room.agent;
      room.agent = null;
      const pendingAgent = room.pendingAgent;
      room.pendingAgent = null;
      const pendingJoin = room.pendingJoin;

      if (agent) {
        try {
          await agent.stop();
        } catch (err) {
          console.error('[RoomManager] Failed to stop active agent during room deletion:', err);
        }
      }
      if (pendingAgent && pendingAgent !== agent) {
        try {
          await pendingAgent.stop();
        } catch (err) {
          console.error('[RoomManager] Failed to stop pending agent during room deletion:', err);
        }
      }
      if (pendingJoin) {
        await pendingJoin.catch(() => {});
      }
    })();

    const tracked = deletePromise.finally(() => {
      this.inFlightDeletions.delete(tracked);
    });
    this.inFlightDeletions.add(tracked);
    await tracked;
  }

  async stopAll(): Promise<void> {
    this.stoppingCount += 1;
    try {
      while (
        this.rooms.size > 0 ||
        this.inFlightCreations.size > 0 ||
        this.inFlightDeletions.size > 0
      ) {
        for (const id of Array.from(this.rooms.keys())) {
          await this.deleteRoom(id);
        }
        if (this.inFlightCreations.size > 0) {
          await Promise.allSettled(Array.from(this.inFlightCreations));
        }
        if (this.inFlightDeletions.size > 0) {
          await Promise.allSettled(Array.from(this.inFlightDeletions));
        }
      }
    } finally {
      this.stoppingCount -= 1;
    }
  }

  private toSummary(room: ManagedRoom): RoomSummary {
    return {
      id: room.id,
      roomName: room.roomName,
      title: room.title,
      joinUrl: `${this.config.publicBaseUrl}/r/${room.id}`,
      createdAt: room.createdAt,
      provider: room.provider,
      model: room.model,
      voice: room.voice,
      mode: room.mode,
      botName: room.botName,
      agentConnected: room.agent !== null,
      muted: room.agent?.isMuted() ?? false,
      screenVisionEnabled: room.agent?.isScreenVisionEnabled() ?? room.enableScreenVision,
      supportsScreenVision: room.provider !== 'openai',
      activeRecording: room.activeRecording ?? undefined,
      recordings: room.recordings,
      lastError: room.lastError,
    };
  }
}
