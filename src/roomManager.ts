import crypto from 'node:crypto';
import type { ProviderCredential } from './openaiCredential.js';
import { AccessToken } from 'livekit-server-sdk';
import {
  buildSystemInstruction,
  getProviderCredential,
  getModelForProvider,
  isBotMode,
  isOpenAIInterruptPreset,
  isRecordingFormat,
  isVoiceProvider,
  normalizeOffloadSettings,
  resolveOffloadSettings,
  resolveVoiceForProvider,
  supportsScreenVision,
  supportsTextInput,
  type AppConfig,
  type BotMode,
  type OpenAIInterruptPreset,
  type RecordingFormat,
  type OffloadSettings,
  type VoiceName,
  type VoiceProvider,
} from './config.js';
import type { RecordingAttempt, RecordingSummary } from './livekit/recordingAttempt.js';
import { LiveKitAgentSession } from './livekit/agentSession.js';
import { LiveKitVisualizerSession } from './livekit/visualizerSession.js';
import {
  RecordingService,
  type RecordingInfo,
  type RecordingObjectStream,
  type StoredRecording,
} from './livekit/recordingService.js';
import { createOffloadBackendRunner } from './offload/backend.js';
import { OffloadController } from './offload/controller.js';
import {
  CANCEL_OFFLOAD_TOOL_NAME,
  initialOffloadState,
  OFFLOAD_TOOL_NAME,
  type OffloadBridge,
  type OffloadStateSummary,
} from './offload/types.js';
import { createRealtimeProvider } from './providers/index.js';
import type { RealtimeProvider } from './providers/types.js';
import { createVisualizerAnalyzer, visualizerBackendForProvider } from './visualizer/analysis.js';
import { ConversationBoard, type BoardSnapshot } from './visualizer/board.js';

const RECORDING_DRAIN_MS = 12_000;
const FINISH_TIMEOUT_MS = 90_000;

export interface AgentRequest {
  listenToAgents?: boolean;
  provider?: VoiceProvider;
  openaiInterruptPreset?: OpenAIInterruptPreset;
  voice?: string;
  mode?: BotMode;
  botName?: string;
  customPrompt?: string;
  enableScreenVision?: boolean;
  offload?: unknown;
}

export interface CreateRoomRequest extends AgentRequest {
  title?: string;
  autoJoinAgent?: boolean;
}

type FinishPhase = 'stopping' | 'saving' | 'review' | 'missing' | 'failed';

interface RoomFinish {
  phase: FinishPhase;
  deadline: number;
  authorized: () => boolean;
  busy: boolean;
}

export interface AgentSummary extends AgentSettings {
  id: string;
  connected: boolean;
  joining: boolean;
  leaving: boolean;
  muted: boolean;
  supportsScreenVision: boolean;
  supportsTextInput: boolean;
  offloadState?: OffloadStateSummary;
  lastError?: string;
}

export interface RoomSummary {
  agents: AgentSummary[];
  finishPhase?: FinishPhase;
  id: string;
  roomName: string;
  title: string;
  joinUrl: string;
  createdAt: string;
  provider: VoiceProvider;
  openaiInterruptPreset: OpenAIInterruptPreset;
  model: string;
  voice: VoiceName;
  mode: BotMode;
  botName: string;
  agentConnected: boolean;
  muted: boolean;
  screenVisionEnabled: boolean;
  supportsScreenVision: boolean;
  supportsTextInput: boolean;
  activeRecording?: RecordingInfo;
  recordingAttempt?: RecordingSummary;
  recordings: RecordingInfo[];
  lastError?: string;
}

interface AgentSettings {
  provider: VoiceProvider;
  openaiInterruptPreset: OpenAIInterruptPreset;
  model: string;
  voice: VoiceName;
  mode: BotMode;
  botName: string;
  customPrompt?: string;
  enableScreenVision: boolean;
  listenToAgents: boolean;
  offload: OffloadSettings;
}

type ManagedAgentSession = LiveKitAgentSession | LiveKitVisualizerSession;

function effectiveAgentMode(slot: { mode: BotMode; pendingReplacement?: AgentSettings }): BotMode {
  return slot.pendingReplacement?.mode ?? slot.mode;
}

interface ManagedAgent extends AgentSettings {
  id: string;
  agent: ManagedAgentSession | null;
  pendingAgent: ManagedAgentSession | null;
  pendingJoin: Promise<void> | null;
  pendingReplacement?: AgentSettings;
  stopping?: Promise<void>;
  joinCancelled: boolean;
  muted: boolean;
  offloadRuntime?: object;
  offloadState?: OffloadStateSummary;
  lastError?: string;
}

interface ManagedRoom {
  id: string;
  roomName: string;
  title: string;
  createdAt: string;
  defaults: AgentSettings;
  agents: Map<string, ManagedAgent>;
  visualizerBoard: ConversationBoard;
  deleting: boolean;
  finish?: RoomFinish;
  recording?: RecordingAttempt;
  recordingHistory: Map<string, string>;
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
  private shutdownDeadline?: number;
  private readonly unresolved = new Map<string, { roomId: string; attempt: RecordingAttempt }>();
  private readonly deletionByRoom = new Map<string, string>();
  private readonly drains = new Map<RecordingAttempt, Promise<void>>();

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

  getBoardSnapshot(id: string): BoardSnapshot | null {
    const room = this.rooms.get(id);
    return room ? room.visualizerBoard.snapshot() : null;
  }

  subscribeBoard(id: string, listener: (snapshot: BoardSnapshot) => void): (() => void) | null {
    const room = this.rooms.get(id);
    return room ? room.visualizerBoard.subscribe(listener) : null;
  }

  setBoardTopic(id: string, topic: string): BoardSnapshot {
    const room = this.activeRoom(id);
    room.visualizerBoard.setTopic(topic);
    this.requestBoardUpdateIfActive(room);
    return room.visualizerBoard.snapshot();
  }

  setBoardGoal(id: string, goal: string): BoardSnapshot {
    const room = this.activeRoom(id);
    room.visualizerBoard.setGoal(goal);
    this.requestBoardUpdateIfActive(room);
    return room.visualizerBoard.snapshot();
  }

  private requestBoardUpdateIfActive(room: ManagedRoom): void {
    try {
      this.requestBoardUpdate(room.id);
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes('会話可視化 AI')) throw err;
    }
  }

  requestBoardUpdate(id: string): BoardSnapshot {
    const room = this.activeRoom(id);
    let requested = false;
    for (const slot of room.agents.values()) {
      const session = slot.agent ?? slot.pendingAgent;
      if (slot.mode === 'visualizer' && session instanceof LiveKitVisualizerSession) {
        session.requestUpdate();
        requested = true;
      }
    }
    if (!requested) throw new Error('会話可視化 AI が参加していません。');
    return room.visualizerBoard.snapshot();
  }

  async createRoom(req: CreateRoomRequest): Promise<RoomSummary> {
    if (this.stopping) {
      throw new Error('RoomManager is shutting down.');
    }
    if (!this.isLiveKitConfigured()) {
      throw new Error('LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET must be configured.');
    }

    const defaults = this.agentSettings(req);
    const id = crypto.randomBytes(12).toString('base64url');
    const roomName = `meet-${id}`;
    const title = req.title?.trim() || `Meeting ${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}`;
    const managed: ManagedRoom = {
      id,
      roomName,
      title,
      createdAt: new Date().toISOString(),
      defaults,
      agents: new Map(),
      visualizerBoard: new ConversationBoard(),
      deleting: false,
      activeRecording: null,
      recordings: [],
      recordingHistory: new Map(),
    };

    this.deletionByRoom.delete(id);
    this.rooms.set(id, managed);

    const startupPromise = (async (): Promise<RoomSummary> => {
      try {
        if (req.autoJoinAgent === true || (req.autoJoinAgent === undefined && req.provider !== undefined)) {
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
    if (room.finish) throw new Error('Meeting is ending.');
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

  private agentSettings(req: AgentRequest): AgentSettings {
    if (req.provider !== undefined && !isVoiceProvider(req.provider)) throw new Error('Invalid provider.');
    if ([req.botName, req.customPrompt, req.voice].some(v => v !== undefined && typeof v !== 'string') ||
        [req.enableScreenVision, req.listenToAgents].some(v => v !== undefined && typeof v !== 'boolean')) {
      throw new Error('Invalid agent settings.');
    }
    if (req.mode !== undefined && !isBotMode(req.mode)) throw new Error('Invalid mode.');
    if (req.openaiInterruptPreset !== undefined && !isOpenAIInterruptPreset(req.openaiInterruptPreset)) {
      throw new Error('Invalid OpenAI interruption preset.');
    }
    const mode = req.mode ?? 'casual';
    let provider = req.provider ?? this.config.defaultProvider;
    if (mode === 'visualizer') {
      if (provider === 'gemini-duplex') provider = 'gemini';
      if (provider === 'openai-live') provider = 'openai';
    }
    if (!getProviderCredential(provider, this.config)) {
      throw new Error(`API key for provider "${provider}" is not configured.`);
    }
    const voice = mode === 'visualizer'
      ? resolveVoiceForProvider(provider, null, this.config)
      : resolveVoiceForProvider(provider, req.voice, this.config);
    if (mode !== 'visualizer' && req.voice !== undefined && req.voice !== voice) throw new Error('Invalid voice.');
    const botName = req.botName?.trim() || this.config.defaultBotName;
    const customPrompt = req.customPrompt?.trim() || undefined;
    if (botName.length > 80 || (customPrompt?.length ?? 0) > 12000) throw new Error('Agent settings too long.');
    const model = mode === 'visualizer'
      ? visualizerBackendForProvider(provider) === 'openai'
        ? `${this.config.visualizerOpenaiTranscriptionModel} + ${this.config.visualizerOpenaiAnalysisModel}`
        : `${this.config.visualizerGeminiTranscriptionModel} + ${this.config.visualizerGeminiAnalysisModel}`
      : getModelForProvider(provider, this.config);
    return {
      provider, openaiInterruptPreset: req.openaiInterruptPreset ?? this.config.openaiInterruptPreset,
      model, voice,
      mode, botName, customPrompt,
      enableScreenVision: mode !== 'visualizer' && supportsScreenVision(provider) && req.enableScreenVision === true,
      listenToAgents: mode !== 'visualizer' && req.listenToAgents === true,
      offload: mode === 'visualizer'
        ? { ...normalizeOffloadSettings(req.offload, this.config.offload), enabled: false }
        : normalizeOffloadSettings(req.offload, this.config.offload),
    };
  }

  private activeRoom(id: string): ManagedRoom {
    const room = this.rooms.get(id);
    if (!room || room.deleting || this.stopping) throw new Error('Room not found.');
    if (room.finish) throw new Error('Meeting is ending.');
    return room;
  }

  private slot(room: ManagedRoom, agentId?: string): ManagedAgent {
    if (!agentId && room.agents.size > 1) throw new Error('Specify an agent ID.');
    const slot = agentId ? room.agents.get(agentId) : room.agents.values().next().value;
    if (!slot) throw new Error('Agent not found.');
    return slot;
  }

  async addAgent(id: string, req: AgentRequest): Promise<RoomSummary> {
    const room = this.activeRoom(id);
    if (room.agents.size >= 4) throw new Error('AI は会議室ごとに4人までです。');
    if (req.mode === 'visualizer' && [...room.agents.values()].some(slot => effectiveAgentMode(slot) === 'visualizer')) {
      throw new Error('会話可視化 AI は会議室ごとに1人までです。');
    }
    const slot: ManagedAgent = {
      ...this.agentSettings(req), id: crypto.randomUUID(), agent: null, pendingAgent: null,
      pendingJoin: null, joinCancelled: false, muted: false, offloadState: initialOffloadState(),
    };
    room.agents.set(slot.id, slot);
    try {
      return await this.joinAgent(id, slot.id);
    } catch (err) {
      room.agents.delete(slot.id);
      throw err;
    }
  }

  async joinAgent(id: string, agentId?: string, replacement?: AgentRequest): Promise<RoomSummary> {
    const room = this.activeRoom(id);
    if (!agentId && !room.agents.size) return this.addAgent(id, room.defaults);
    const slot = this.slot(room, agentId);
    if (slot.stopping) throw new Error('Agent is leaving.');
    if (slot.pendingJoin) {
      if (replacement) throw new Error('Agent is joining.');
      await slot.pendingJoin;
      return this.toSummary(room);
    }
    if (slot.agent && !replacement) return this.toSummary(room);
    const next = replacement ? this.agentSettings(replacement) : undefined;
    if ((next?.mode ?? slot.mode) === 'visualizer' && [...room.agents.values()].some(other => other.id !== slot.id && effectiveAgentMode(other) === 'visualizer')) {
      throw new Error('会話可視化 AI は会議室ごとに1人までです。');
    }
    const credential = getProviderCredential(next?.provider ?? slot.provider, this.config);
    if (!credential) throw new Error('AI provider is unavailable.');
    const pendingSettings = next ?? slot;
    resolveOffloadSettings(pendingSettings.offload, pendingSettings.provider, this.config);
    slot.joinCancelled = false;
    slot.lastError = undefined;
    if (next) slot.pendingReplacement = next;
    const start = async () => {
      try {
        if (next) {
          const previous = slot.agent;
          slot.agent = null;
          if (previous) await previous.stop();
          if (slot.joinCancelled || room.deleting || room.finish) throw new Error('Agent switch cancelled.');
          Object.assign(slot, next);
        }
        await this.runAgentJoin(id, room, slot, credential);
      } finally {
        if (next && slot.pendingReplacement === next) slot.pendingReplacement = undefined;
      }
    };
    slot.pendingJoin = start().catch(err => {
      if (!slot.joinCancelled) slot.lastError = err instanceof Error ? err.message : 'AI startup failed.';
      throw err;
    }).finally(() => { slot.pendingJoin = null; });
    await slot.pendingJoin;
    return this.toSummary(room);
  }

  private async runAgentJoin(
    id: string,
    room: ManagedRoom,
    slot: ManagedAgent,
    credential: ProviderCredential,
  ): Promise<void> {
    let agentSession: ManagedAgentSession | null = null;
    try {
      const at = new AccessToken(this.config.livekitApiKey, this.config.livekitApiSecret, {
        identity: `ai-agent-${room.id}-${slot.id}`,
        name: slot.botName,
        ttl: '6h',
      });
      at.addGrant({
        room: room.roomName,
        roomJoin: true,
        canPublish: slot.mode !== 'visualizer',
        canSubscribe: true,
      });
      const token = await at.toJwt();

      if (this.rooms.get(id) !== room || room.deleting) {
        throw new Error('Room not found.');
      }
      if (room.finish || slot.joinCancelled) {
        throw new Error('Agent join was cancelled.');
      }

      if (slot.mode === 'visualizer') {
        const backend = visualizerBackendForProvider(slot.provider);
        if (backend === 'gemini' && typeof credential !== 'string') {
          throw new Error('Gemini credential is unavailable.');
        }
        const analyzer = createVisualizerAnalyzer(backend, credential, this.config);
        agentSession = new LiveKitVisualizerSession({
          livekitUrl: this.config.livekitUrl,
          token,
          analyzer,
          board: room.visualizerBoard,
          customPrompt: slot.customPrompt,
          updateDebounceMs: this.config.visualizerUpdateDebounceMs,
          onError: () => {
            if (
              this.rooms.get(id) === room &&
              (slot.agent === agentSession || slot.pendingAgent === agentSession)
            ) {
              slot.lastError = '会話可視化の更新に失敗しました。';
            }
          },
          onDisconnected: (reason) => {
            if (
              this.rooms.get(id) === room &&
              (slot.agent === agentSession || slot.pendingAgent === agentSession)
            ) {
              slot.lastError = `LiveKit disconnected: ${reason}`;
              if (slot.agent === agentSession) {
                slot.agent = null;
              }
            }
          },
        });
      } else {
        const apiKey = typeof credential === 'function' ? await credential() : credential;
        if (this.rooms.get(id) !== room || room.deleting) {
          throw new Error('Room not found.');
        }
        if (room.finish || slot.joinCancelled) {
          throw new Error('Agent join was cancelled.');
        }
        const resolvedOffload = resolveOffloadSettings(slot.offload, slot.provider, this.config);
        const runtimeToken = {};
        slot.offloadRuntime = runtimeToken;
        let realtimeProvider: RealtimeProvider | null = null;
        let offloadController: OffloadController | null = null;
        let offloadBridge: OffloadBridge | undefined;
        if (resolvedOffload.enabled && resolvedOffload.backendProvider && resolvedOffload.backendModel) {
          const controller = new OffloadController({
            provider: resolvedOffload.backendProvider,
            model: resolvedOffload.backendModel,
            timeoutMs: resolvedOffload.timeoutMs,
            runBackend: createOffloadBackendRunner(resolvedOffload),
            deliver: (result) => realtimeProvider?.deliverOffloadResult?.(result),
            onState: (state) => {
              if (slot.offloadRuntime === runtimeToken) {
                slot.offloadState = state;
              }
              console.log(
                `[Offload] agent=${slot.id} status=${state.status} generation=${state.generation} backend=${state.provider}/${state.model}`,
              );
            },
          });
          offloadController = controller;
          offloadBridge = {
            start: (request, callId) => controller.start(request, callId),
            cancel: (callId, reason) => controller.cancel(callId, reason),
          };
        } else {
          slot.offloadState = initialOffloadState();
        }
        const instructionLines = [
          buildSystemInstruction(slot.mode, slot.customPrompt),
          'あなたの参加者名は「' + slot.botName + '」です。',
          '他の AI の発言に応答するのは、人間からその発言へのコメントを求められた場合だけにしてください。',
          '他の AI への呼びかけには応答せず、参加者が話し終わるまで待ってください。',
          '他の AI に質問を返したり、同じ意見を繰り返したりしないでください。',
        ];
        if (offloadController) {
          instructionLines.push(
            `深い推論、複雑な比較検討、最新情報の調査が必要になったら ${OFFLOAD_TOOL_NAME} を呼び出し、依頼後は結果を待たずに自然なつなぎ応答や聞き返しで会話を続けてください。`,
            '思考オフロード中に話題が変わった場合や参加者が中止を求めた場合は、古い結果を使わず ' + CANCEL_OFFLOAD_TOOL_NAME + ' を呼び出してキャンセルしてください。',
            '思考オフロードの結果通知が届いたら、人間の発話を遮らない自然なタイミングで要点だけを音声向けに共有してください。',
          );
        }

        let voiceSession: LiveKitAgentSession | null = null;
        const provider = createRealtimeProvider(slot.provider, {
          apiKey,
          model: slot.model,
          voice: slot.voice,
          systemInstruction: instructionLines.join('\n'),
          speechEagerness: slot.mode === 'assistant' ? 'low' : 'medium',
          allowInterruption: this.config.allowInterruption,
          silenceDurationMs: this.config.silenceDurationMs,
          prefixPaddingMs: this.config.prefixPaddingMs,
          openaiInterruptPreset: slot.openaiInterruptPreset,
          openaiInterruptMs: this.config.openaiInterruptMs,
          openaiSemanticEagerness: this.config.openaiSemanticEagerness,
          offload: offloadBridge,
          onAudio: (pcm24k) => {
            voiceSession?.enqueuePcm24k(pcm24k);
          },
          onInterrupted: () => voiceSession?.interruptPlayback(),
          onError: (err) => {
            if (
              this.rooms.get(id) === room &&
              (slot.agent === voiceSession || slot.pendingAgent === voiceSession)
            ) {
              slot.lastError = err instanceof Error ? err.message : String(err);
            }
          },
          onClose: (reason) => {
            const isCurrentRoom = this.rooms.get(id) === room;
            if (isCurrentRoom && slot.agent === voiceSession) {
              slot.lastError = `AI provider closed: ${reason}`;
              void this.leaveAgent(id, slot.id).catch(() => {});
            } else if (isCurrentRoom && slot.pendingAgent === voiceSession) {
              slot.lastError = `AI provider closed: ${reason}`;
              void voiceSession?.stop().catch(() => {});
            } else {
              void voiceSession?.stop().catch(() => {});
            }
          },
        });
        realtimeProvider = provider;

        voiceSession = new LiveKitAgentSession({
          livekitUrl: this.config.livekitUrl,
          token,
          provider,
          enableScreenVision: slot.enableScreenVision,
          listenToAgents: slot.listenToAgents,
          allowInterruption: this.config.allowInterruption,
          screenVisionIntervalMs: this.config.screenVisionIntervalMs,
          onDisconnected: (reason) => {
            if (
              this.rooms.get(id) === room &&
              (slot.agent === voiceSession || slot.pendingAgent === voiceSession)
            ) {
              slot.lastError = `LiveKit disconnected: ${reason}`;
              if (slot.agent === voiceSession) {
                slot.agent = null;
              }
            }
          },
        });
        agentSession = voiceSession;
      }

      if (slot.muted) agentSession.setMuted(true);
      slot.pendingAgent = agentSession;
      slot.lastError = undefined;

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

      if (room.finish || slot.joinCancelled || slot.pendingAgent !== agentSession) {
        try {
          await agentSession.stop();
        } catch (stopErr) {
          console.error('[RoomManager] Failed to stop cancelled agent:', stopErr);
        }
        throw new Error('Agent join was cancelled.');
      }

      slot.agent = agentSession;
      slot.pendingAgent = null;
    } finally {
      if (agentSession && slot.pendingAgent === agentSession) {
        slot.pendingAgent = null;
      }
    }
  }

  private stopAgent(slot: ManagedAgent): Promise<void> {
    if (slot.stopping) return slot.stopping;
    slot.joinCancelled = true;
    const session = slot.agent ?? slot.pendingAgent;
    if (slot.offloadRuntime && slot.offloadState?.status === 'thinking') {
      slot.offloadState = {
        ...slot.offloadState,
        status: 'cancelled',
        detail: 'エージェント停止のため思考・調査を中断',
        updatedAt: new Date().toISOString(),
      };
    }
    slot.agent = null;
    slot.pendingAgent = null;
    slot.offloadRuntime = undefined;
    slot.stopping = Promise.all([
      session?.stop().catch(err => console.error('[RoomManager] Failed to stop AI:', err)),
      slot.pendingJoin?.catch(() => {}),
    ]).then(() => {}).finally(() => { slot.stopping = undefined; });
    return slot.stopping;
  }

  private async stopAgents(room: ManagedRoom): Promise<void> {
    await Promise.all(Array.from(room.agents.values(), slot => this.stopAgent(slot)));
  }

  async leaveAgent(id: string, agentId?: string, remove = false): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    if (!agentId && !room.agents.size) return this.toSummary(room);
    const slot = this.slot(room, agentId);
    await this.stopAgent(slot);
    if (remove) room.agents.delete(slot.id);
    return this.toSummary(room);
  }

  setMuted(id: string, muted: boolean, agentId?: string): RoomSummary {
    const room = this.activeRoom(id);
    const slot = this.slot(room, agentId);
    if (!slot.agent) throw new Error('AI agent is not active in this room.');
    slot.agent.setMuted(muted);
    slot.muted = muted;
    return this.toSummary(room);
  }

  setListening(id: string, agentId: string, enabled: boolean): RoomSummary {
    const room = this.activeRoom(id);
    const slot = this.slot(room, agentId);
    if (slot.pendingJoin || slot.stopping) throw new Error('Agent is busy.');
    slot.agent?.setListening(enabled);
    slot.listenToAgents = enabled;
    return this.toSummary(room);
  }

  setScreenVision(id: string, enabled: boolean, agentId?: string): RoomSummary {
    const room = this.activeRoom(id);
    const slot = !agentId && !room.agents.size ? undefined : this.slot(room, agentId);
    const settings = slot ?? room.defaults;
    if (enabled && settings.mode === 'visualizer') throw new Error('Visualizer does not support video frames.');
    if (enabled && !supportsScreenVision(settings.provider)) throw new Error('Provider does not support video frames.');
    if (slot?.pendingJoin || slot?.stopping) throw new Error('Agent is busy.');
    slot?.agent?.setScreenVision(enabled);
    settings.enableScreenVision = enabled;
    return this.toSummary(room);
  }

  sendText(id: string, text: string, agentId?: string): void {
    const slot = this.slot(this.activeRoom(id), agentId);
    if (!slot.agent) throw new Error('AI agent is not active in this room.');
    if (slot.mode === 'visualizer') throw new Error('Visualizer does not support interactive text input.');
    if (!supportsTextInput(slot.provider)) throw new Error('Provider does not support text input.');
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Text cannot be empty.');
    slot.agent.sendText(trimmed);
  }

  async startRecording(
    id: string,
    rawFormat?: string,
    onDispatch?: (attemptId: string) => void,
  ): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room || room.deleting || room.finish || this.stopping) throw new Error('Room not available.');
    if (room.recording) throw new Error('Check the existing recording before starting another.');
    const format: RecordingFormat = isRecordingFormat(rawFormat) ? rawFormat : 'mp4';
    const attempt = this.recorder.startRecording(room.roomName, format, room.recordingHistory);
    room.recording = attempt;
    onDispatch?.(attempt.attemptId);
    try {
      const info = await attempt.started;
      if (attempt.cancelled || room.recording !== attempt || this.rooms.get(id) !== room || this.stopping) {
        throw new Error('Recording start cancelled.');
      }
      if (info) {
        room.activeRecording = info;
        room.recordings.unshift(info);
      }
      return this.toSummary(room);
    } finally {
      if (attempt.closed && room.recording === attempt && !room.finish) {
        room.recording = undefined;
        room.activeRecording = null;
      }
    }
  }

  private unresolvedSummary(attemptId: string | undefined): RecordingSummary | undefined {
    if (!attemptId) return;
    const entry = this.unresolved.get(attemptId);
    if (!entry) return;
    if (!entry.attempt.closed) return entry.attempt.summary();
    this.forgetClosed(entry.attempt);
  }

  unresolvedRecordings(): RecordingSummary[] {
    const summaries: RecordingSummary[] = [];
    for (const attemptId of this.unresolved.keys()) {
      const summary = this.unresolvedSummary(attemptId);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  async recordingAction(
    attemptId: string,
    action: 'check' | 'stop' | 'clear' | 'poll',
    authorized: () => boolean,
    retryId?: string,
  ): Promise<RecordingSummary> {
    const room = [...this.rooms.values()].find(r => r.recording?.attemptId === attemptId);
    const attempt = room?.recording ?? this.unresolved.get(attemptId)?.attempt;
    if (!attempt) throw new Error('Stale recording operation.');
    if (room?.finish && room.finish.phase !== 'review') throw new Error('Meeting is ending.');
    const revision = attempt.revision;
    const valid = () => authorized() && attempt.revision === revision && !this.stopping && (room
      ? this.rooms.get(room.id) === room && room.recording === attempt
      : this.unresolved.get(attemptId)?.attempt === attempt);
    if (!valid() || this.drains.has(attempt)) throw new Error('Recording operation changed.');
    if (action === 'stop') {
      await attempt.stop({ automatic: false, valid, retryId });
    } else {
      const info = await attempt.check(valid, action === 'clear', action === 'poll');
      if (info && room && valid() && !room.activeRecording) {
        room.activeRecording = info;
        room.recordings.unshift(info);
      }
    }
    if (!valid()) throw new Error('Recording operation changed.');
    if (attempt.closed) {
      this.forgetClosed(attempt);
      if (room) {
        room.activeRecording = null;
        if (!room.finish) room.recording = undefined;
        else if (room.finish.phase === 'review') this.reviewFinish(room, room.finish, attempt);
      }
    }
    return attempt.summary();
  }

  async stopRecording(id: string, expected?: string, authorized = () => true, retryId?: string): Promise<RoomSummary> {
    const room = this.rooms.get(id);
    if (!room) throw new Error('Room not found.');
    if (expected !== undefined && room.recording?.attemptId !== expected) throw new Error('Stale recording operation.');
    if (room.recording) await this.recordingAction(room.recording.attemptId, 'stop', authorized, retryId);
    return this.toSummary(room);
  }

  async finishRoom(
    id: string,
    expected: string | null,
    authorized: () => boolean,
    acceptMissing = false,
  ): Promise<void> {
    const room = this.rooms.get(id);
    if (!room || this.stopping || !authorized() || (room.recording?.attemptId ?? null) !== expected) {
      throw new Error('会議室または録画の状態が変わったため、一覧を更新してください。');
    }
    if (acceptMissing) {
      if (!room.recording?.closed || !room.finish || !['missing', 'failed'].includes(room.finish.phase)) {
        throw new Error('録画の終了が未確認です。');
      }
      await this.deleteRoom(id);
      return;
    }
    if (!room.recording) {
      await this.deleteRoom(id);
      return;
    }
    if (room.finish && !['missing', 'review'].includes(room.finish.phase)) return;
    room.finish = {
      phase: room.recording.closed ? 'saving' : 'stopping',
      authorized,
      deadline: performance.now() + FINISH_TIMEOUT_MS,
      busy: false,
    };
    room.lastError = undefined;
    void this.advanceFinish(room, room.finish, room.recording);
  }

  private reviewFinish(room: ManagedRoom, finish: RoomFinish, attempt: RecordingAttempt): void {
    if (attempt.closed) {
      finish.phase = attempt.completed ? 'missing' : 'failed';
      room.activeRecording = null;
      room.lastError = undefined;
    } else {
      finish.phase = 'review';
      room.lastError = attempt.summary().stopState === 'rejected'
        ? '録画停止が拒否されたため、権限を確認してください。'
        : '録画の終了が未確認のため、状態を照合してください。';
    }
  }

  private async advanceFinish(room: ManagedRoom, finish: RoomFinish, attempt: RecordingAttempt): Promise<void> {
    const current = () => this.rooms.get(room.id) === room && room.finish === finish &&
      room.recording === attempt && !this.stopping && finish.authorized();
    const valid = () => current() && performance.now() < finish.deadline;
    if (!current() || finish.phase === 'failed' || finish.phase === 'missing') return;
    if (!valid()) return this.reviewFinish(room, finish, attempt);
    if (finish.busy || attempt.inFlight || !attempt.startSettled) return;
    finish.busy = true;
    try {
      if (!attempt.closed) {
        const { stopState } = attempt.summary();
        if (stopState === 'unsent') {
          await attempt.stop({ automatic: true, valid, ownsAttempt: current });
        } else if (stopState !== 'rejected') {
          await attempt.check(valid, false);
        }
      }
      if (!valid() || !attempt.closed) return;
      room.activeRecording = null;
      await this.stopAgents(room);
      if (!valid()) return;
      if (!attempt.completed) {
        finish.phase = 'failed';
        return;
      }
      finish.phase = 'saving';
      const saved = await this.recorder.isSaved(attempt.path).catch(() => false);
      if (saved && valid()) await this.deleteRoom(room.id);
    } catch {
      if (valid()) finish.phase = attempt.closed ? 'saving' : 'stopping';
    } finally {
      finish.busy = false;
      if (current() && attempt.summary().stopState === 'rejected') {
        this.reviewFinish(room, finish, attempt);
      }
    }
  }

  async reconcileRecordings(authorized: () => boolean): Promise<void> {
    if (this.stopping || !authorized()) return;
    const tasks: Promise<unknown>[] = [];
    const check = (attempt: RecordingAttempt) => {
      if (!attempt.startSettled || attempt.inFlight || this.drains.has(attempt)) return;
      const summary = attempt.summary();
      if (summary.stopState === 'rejected' || summary.mayClear) return;
      tasks.push(this.recordingAction(attempt.attemptId, 'poll', authorized));
    };
    for (const room of this.rooms.values()) {
      if (!room.recording) continue;
      if (room.finish && !room.finish.authorized()) this.reviewFinish(room, room.finish, room.recording);
      if (room.finish && room.finish.phase !== 'review') tasks.push(this.advanceFinish(room, room.finish, room.recording));
      else if (room.recording.summary().state !== 'active') check(room.recording);
    }
    for (const { attempt } of this.unresolved.values()) check(attempt);
    await Promise.allSettled(tasks);
  }

  private forgetClosed(attempt: RecordingAttempt): void {
    const { attemptId } = attempt;
    const entry = this.unresolved.get(attemptId);
    if (!attempt.closed || entry?.attempt !== attempt) return;
    this.unresolved.delete(attemptId);
    if (this.deletionByRoom.get(entry.roomId) === attemptId) this.deletionByRoom.delete(entry.roomId);
  }

  private detachRecording(room: ManagedRoom): RecordingAttempt | undefined {
    const attempt = room.recording;
    if (!attempt) return;
    room.recording = undefined;
    this.unresolved.set(attempt.attemptId, { roomId: room.id, attempt });
    this.deletionByRoom.set(room.id, attempt.attemptId);
    return attempt;
  }

  private retireRecording(attempt: RecordingAttempt): Promise<void> {
    if (attempt.closed) {
      this.forgetClosed(attempt);
      return Promise.resolve();
    }
    const current = this.drains.get(attempt);
    if (current) return current;
    if (attempt.timedOut && attempt.inFlight) return Promise.resolve();
    attempt.revision++;
    const task = this.drainRecording(attempt).finally(() => this.drains.delete(attempt));
    this.drains.set(attempt, task);
    return task;
  }

  private async drainRecording(attempt: RecordingAttempt): Promise<void> {
    let expired = false;
    const now = performance.now();
    const until = this.shutdownDeadline ?? now + RECORDING_DRAIN_MS;
    let timer: NodeJS.Timeout | undefined;
    const revision = attempt.revision;
    const ownsAttempt = () => attempt.revision === revision && this.unresolved.get(attempt.attemptId)?.attempt === attempt;
    const valid = () => ownsAttempt() && !expired && performance.now() < until;
    try {
      if (now >= until) throw new Error('Recording cleanup deadline exceeded.');
      const cleanup = attempt.stop({ automatic: true, valid, ownsAttempt });
      await Promise.race([cleanup, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error('Recording cleanup deadline exceeded.'));
        }, Math.min(RECORDING_DRAIN_MS, Math.ceil(until - now)));
      })]);
      this.forgetClosed(attempt);
    } catch {
      if (expired || performance.now() >= until) attempt.timedOut = true;
      const {attemptId, roomName, format, stopState, timedOut} = attempt.summary();
      console.error('[RoomManager] Unconfirmed recording', {attemptId, roomName, format, stopState, timedOut});
    } finally {
      clearTimeout(timer);
    }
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

  async deleteRoom(id: string): Promise<RecordingSummary | undefined> {
    const room = this.rooms.get(id);
    if (!room) return this.unresolvedSummary(this.deletionByRoom.get(id));
    room.deleting = true;
    if (this.rooms.get(id) === room) {
      this.rooms.delete(id);
    }

    room.visualizerBoard.close();
    const detached = this.detachRecording(room);
    const attemptId = this.deletionByRoom.get(id);
    const deletePromise = (async () => {
      const recording = detached && this.retireRecording(detached);
      await this.stopAgents(room);
      await recording;
    })();

    const tracked = deletePromise.finally(() => {
      this.inFlightDeletions.delete(tracked);
    });
    this.inFlightDeletions.add(tracked);
    await tracked;
    return this.unresolvedSummary(attemptId);
  }

  private get stopping(): boolean {
    return this.shutdownDeadline !== undefined || this.stoppingCount > 0;
  }

  async shutdown(stopLeadership: (signal: AbortSignal) => Promise<void>): Promise<RecordingSummary[]> {
    this.shutdownDeadline ??= performance.now() + RECORDING_DRAIN_MS;
    const controller = new AbortController();
    const remaining = Math.max(0, Math.ceil(this.shutdownDeadline - performance.now()));
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        resolve();
        controller.abort();
      }, remaining);
    });
    try {
      await Promise.race([stopLeadership(controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
    return this.stopAll();
  }

  async stopAll(): Promise<RecordingSummary[]> {
    this.stoppingCount += 1;
    for (const room of this.rooms.values()) this.detachRecording(room);
    for (const { attempt } of this.unresolved.values()) {
      const pending = this.retireRecording(attempt).finally(() => this.inFlightDeletions.delete(pending));
      this.inFlightDeletions.add(pending);
    }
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
    return this.unresolvedRecordings();
  }

  private toSummary(room: ManagedRoom): RoomSummary {
    const agents: AgentSummary[] = Array.from(room.agents.values(), slot => ({
      id: slot.id, provider: slot.provider, openaiInterruptPreset: slot.openaiInterruptPreset,
      model: slot.model, voice: slot.voice, mode: slot.mode,
      botName: slot.botName, customPrompt: slot.customPrompt, listenToAgents: slot.listenToAgents,
      connected: !!slot.agent, joining: !!slot.pendingJoin, leaving: !!slot.stopping,
      muted: slot.mode === 'visualizer' ? true : slot.muted, enableScreenVision: slot.enableScreenVision, lastError: slot.lastError,
      offload: slot.offload, offloadState: slot.offloadState,
      supportsScreenVision: slot.mode !== 'visualizer' && supportsScreenVision(slot.provider),
      supportsTextInput: slot.mode !== 'visualizer' && supportsTextInput(slot.provider),
    }));
    const first = agents[0] ?? room.defaults;
    return {
      agents,
      id: room.id,
      roomName: room.roomName,
      title: room.title,
      joinUrl: `${this.config.publicBaseUrl}/r/${room.id}`,
      createdAt: room.createdAt,
      provider: first.provider,
      openaiInterruptPreset: first.openaiInterruptPreset,
      model: first.model,
      voice: first.voice,
      mode: first.mode,
      botName: first.botName,
      agentConnected: agents.some(agent => agent.connected),
      muted: agents[0]?.mode === 'visualizer' ? true : agents[0]?.muted ?? false,
      screenVisionEnabled: first.enableScreenVision,
      supportsScreenVision: first.mode !== 'visualizer' && supportsScreenVision(first.provider),
      supportsTextInput: first.mode !== 'visualizer' && supportsTextInput(first.provider),
      activeRecording: room.activeRecording ?? undefined,
      finishPhase: room.finish?.phase,
      recordingAttempt: room.recording?.summary(),
      recordings: room.recordings,
      lastError: room.lastError ?? (agents.length === 1 ? agents[0].lastError : undefined),
    };
  }
}
