import crypto from 'node:crypto';
import {
  buildSystemInstruction,
  getApiKeyForProvider,
  getModelForProvider,
  isBotMode,
  isMeetingAdapterKind,
  isVoiceProvider,
  resolveVoiceForProvider,
  type AppConfig,
  type BotMode,
  type MeetingAdapterKind,
  type VoiceName,
  type VoiceProvider,
} from './config.js';
import { createMeetingAdapter, detectAdapterKind, type MeetingAdapter } from './adapters/index.js';
import { PulseAudioBridge } from './audio/pulseAudioBridge.js';
import { createRealtimeProvider, type RealtimeProvider } from './providers/index.js';

export interface StartSessionRequest {
  url: string;
  adapter?: MeetingAdapterKind;
  provider?: VoiceProvider;
  voice?: string;
  mode?: BotMode;
  botName?: string;
  customPrompt?: string;
  enableScreenVision?: boolean;
}

export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  state: 'idle' | 'joining' | 'connected' | 'stopping';
  url?: string;
  adapter?: MeetingAdapterKind;
  provider?: VoiceProvider;
  model?: string;
  voice?: VoiceName;
  mode?: BotMode;
  botName?: string;
  muted?: boolean;
  screenVisionEnabled?: boolean;
  supportsScreenVision?: boolean;
  startedAt?: string;
  lastError?: string;
}

interface ActiveSession {
  id: string;
  url: string;
  adapterKind: MeetingAdapterKind;
  providerKind: VoiceProvider;
  model: string;
  voice: VoiceName;
  mode: BotMode;
  botName: string;
  startedAt: string;
  adapter: MeetingAdapter;
  audio: PulseAudioBridge;
  provider: RealtimeProvider;
  screenVisionEnabled: boolean;
  visionTimer: NodeJS.Timeout | null;
  maxDurationTimer: NodeJS.Timeout | null;
}

export class SessionManager {
  private readonly config: AppConfig;
  private current: ActiveSession | null = null;
  private state: SessionStatus['state'] = 'idle';
  private lastError: string | undefined;

  constructor(config: AppConfig) {
    this.config = config;
  }

  getStatus(): SessionStatus {
    if (!this.current) {
      return {
        active: false,
        state: this.state,
        lastError: this.lastError,
      };
    }
    return {
      active: true,
      sessionId: this.current.id,
      state: this.state,
      url: this.current.url,
      adapter: this.current.adapterKind,
      provider: this.current.providerKind,
      model: this.current.model,
      voice: this.current.voice,
      mode: this.current.mode,
      botName: this.current.botName,
      muted: this.current.audio.isMuted(),
      screenVisionEnabled: this.current.screenVisionEnabled,
      supportsScreenVision: this.current.provider.supportsVideoFrames,
      startedAt: this.current.startedAt,
      lastError: this.lastError,
    };
  }

  async start(req: StartSessionRequest): Promise<SessionStatus> {
    if (this.current || this.state !== 'idle') {
      throw new Error('A session is already active. Leave the current session first.');
    }

    const url = req.url?.trim();
    if (!url) {
      throw new Error('Meeting URL is required.');
    }

    const adapterKind =
      req.adapter && isMeetingAdapterKind(req.adapter) ? req.adapter : detectAdapterKind(url);
    const providerKind =
      req.provider && isVoiceProvider(req.provider) ? req.provider : this.config.defaultProvider;
    const apiKey = getApiKeyForProvider(providerKind, this.config);
    if (!apiKey) {
      throw new Error(`API key for provider "${providerKind}" is not configured.`);
    }

    const mode: BotMode = req.mode && isBotMode(req.mode) ? req.mode : 'casual';
    const voice = resolveVoiceForProvider(providerKind, req.voice, this.config);
    const model = getModelForProvider(providerKind, this.config);
    const botName = req.botName?.trim() || this.config.defaultBotName;
    const systemInstruction = buildSystemInstruction(mode, req.customPrompt);
    const sessionId = crypto.randomBytes(6).toString('hex');

    this.state = 'joining';
    this.lastError = undefined;

    let audio: PulseAudioBridge | null = null;
    let provider: RealtimeProvider | null = null;
    let adapter: MeetingAdapter | null = null;

    try {
      provider = createRealtimeProvider(providerKind, {
        apiKey,
        model,
        voice,
        systemInstruction,
        allowInterruption: this.config.allowInterruption,
        silenceDurationMs: this.config.silenceDurationMs,
        prefixPaddingMs: this.config.prefixPaddingMs,
        onAudio: (pcm24k) => {
          audio?.writePlaybackPcm24k(pcm24k);
        },
        onInterrupted: () => {
          audio?.interruptPlayback();
        },
        onError: (err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        },
        onClose: (reason) => {
          console.log(`[Session ${sessionId}] Provider closed (${reason}); stopping session`);
          this.lastError = `Provider closed: ${reason}`;
          void this.stop();
        },
      });

      audio = new PulseAudioBridge({
        sessionId,
        captureSampleRate: provider.inputSampleRate,
        onCapturedPcm: (pcm) => {
          provider?.sendAudioPcm(pcm);
        },
      });

      await audio.start();
      await provider.connect();

      adapter = createMeetingAdapter(adapterKind);
      await adapter.join({
        url,
        botName,
        audioEnv: audio.getEnv(),
      });

      const active: ActiveSession = {
        id: sessionId,
        url,
        adapterKind,
        providerKind,
        model,
        voice,
        mode,
        botName,
        startedAt: new Date().toISOString(),
        adapter,
        audio,
        provider,
        screenVisionEnabled: false,
        visionTimer: null,
        maxDurationTimer: null,
      };

      this.current = active;
      this.state = 'connected';

      if (req.enableScreenVision && provider.supportsVideoFrames) {
        this.setScreenVision(true);
      }

      active.maxDurationTimer = setTimeout(() => {
        console.log(`[Session ${sessionId}] Reached max duration (${this.config.maxSessionMinutes}m)`);
        void this.stop();
      }, this.config.maxSessionMinutes * 60_000);

      return this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.state = 'stopping';
      provider?.close();
      await adapter?.leave().catch(() => {});
      await audio?.stop().catch(() => {});
      this.current = null;
      this.state = 'idle';
      throw err;
    }
  }

  async stop(): Promise<SessionStatus> {
    const active = this.current;
    if (!active) {
      this.state = 'idle';
      return this.getStatus();
    }

    this.state = 'stopping';
    this.current = null;

    if (active.visionTimer) {
      clearInterval(active.visionTimer);
      active.visionTimer = null;
    }
    if (active.maxDurationTimer) {
      clearTimeout(active.maxDurationTimer);
      active.maxDurationTimer = null;
    }

    active.provider.close();
    await active.adapter.leave().catch(() => {});
    await active.audio.stop().catch(() => {});

    this.state = 'idle';
    return this.getStatus();
  }

  setMuted(muted: boolean): SessionStatus {
    if (!this.current) {
      throw new Error('No active session.');
    }
    this.current.audio.setMuted(muted);
    return this.getStatus();
  }

  setScreenVision(enabled: boolean): SessionStatus {
    const active = this.current;
    if (!active) {
      throw new Error('No active session.');
    }
    if (enabled && !active.provider.supportsVideoFrames) {
      throw new Error(`Provider "${active.providerKind}" does not support video frames.`);
    }

    if (active.visionTimer) {
      clearInterval(active.visionTimer);
      active.visionTimer = null;
    }

    active.screenVisionEnabled = enabled;
    if (enabled) {
      let inFlight = false;
      active.visionTimer = setInterval(() => {
        if (inFlight || !this.current || this.current.id !== active.id) return;
        inFlight = true;
        active.adapter
          .captureScreenshot(55)
          .then((jpeg) => {
            if (this.current?.id === active.id && active.screenVisionEnabled) {
              active.provider.sendVideoFrame?.(jpeg);
            }
          })
          .catch((err) => {
            console.error('[Vision] Screenshot capture failed:', err);
          })
          .finally(() => {
            inFlight = false;
          });
      }, this.config.screenVisionIntervalMs);
    }

    return this.getStatus();
  }

  sendText(text: string): void {
    if (!this.current) {
      throw new Error('No active session.');
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Text message cannot be empty.');
    }
    this.current.provider.sendText(trimmed);
  }

  async captureScreenshot(): Promise<Buffer> {
    if (!this.current) {
      throw new Error('No active session.');
    }
    return await this.current.adapter.captureScreenshot(70);
  }

  async clickAt(x: number, y: number): Promise<void> {
    if (!this.current?.adapter.clickAt) {
      throw new Error('No active session supporting click.');
    }
    await this.current.adapter.clickAt(x, y);
  }

  async pressKey(key: string): Promise<void> {
    if (!this.current?.adapter.pressKey) {
      throw new Error('No active session supporting key input.');
    }
    await this.current.adapter.pressKey(key);
  }
}
