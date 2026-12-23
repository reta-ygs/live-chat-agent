import {
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  VideoStream,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from '@livekit/rtc-node';
import jpeg from 'jpeg-js';
import { PeerAudioGate } from './peerAudioGate.js';
import { PcmMixer } from './pcmMixer.js';
import type { RealtimeProvider } from '../providers/types.js';
import { AudioPlayout, FRAME_MS, OUTPUT_SAMPLE_RATE } from './audioPlayout.js';

const MIC_RMS_THRESHOLD = 330;
const MIC_ONSET_MS = 80;
const MIC_HOLD_MS = 160;

function microphoneActivity(sampleRate: number) {
  let voicedMs = 0;
  let previousAt = 0;
  return (samples: Int16Array, now: number) => {
    if (now - previousAt > FRAME_MS * 3) voicedMs = 0;
    previousAt = now;
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    voicedMs = energy / samples.length >= MIC_RMS_THRESHOLD ** 2
      ? voicedMs + samples.length * 1000 / sampleRate
      : 0;
    return voicedMs;
  };
}

export interface LiveKitAgentSessionOptions {
  livekitUrl: string;
  token: string;
  provider: RealtimeProvider;
  enableScreenVision: boolean;
  allowInterruption: boolean;
  listenToAgents?: boolean;
  screenVisionIntervalMs: number;
  onDisconnected?: (reason: string) => void;
}

export class LiveKitAgentSession {
  private readonly options: LiveKitAgentSessionOptions;
  private readonly room = new Room();
  private audioSource: AudioSource | null = null;
  private localTrack: LocalAudioTrack | null = null;
  private readonly inputMixer?: PcmMixer;
  private readonly playout = new AudioPlayout();
  private peerGate?: PeerAudioGate;
  private readonly peerTracks = new Set<RemoteTrack>();
  private inputTimer?: NodeJS.Timeout;
  private yieldUntil = 0;
  private muted = false;
  private screenVisionEnabled: boolean;
  private closed = false;
  private cleanupPromise: Promise<void> | null = null;
  private abortStartup: ((err: Error) => void) | null = null;
  private lastVisionFrameAt = 0;

  constructor(options: LiveKitAgentSessionOptions) {
    this.options = options;
    if (options.listenToAgents) this.peerGate = new PeerAudioGate();
    if (options.provider.provider === 'openai-live') {
      this.inputMixer = new PcmMixer(options.provider.inputSampleRate * FRAME_MS / 1000);
    }
    this.screenVisionEnabled = options.enableScreenVision && options.provider.supportsVideoFrames;
  }

  async start(): Promise<void> {
    this.closed = false;
    this.cleanupPromise = null;

    const startupAbortPromise = new Promise<never>((_, reject) => {
      this.abortStartup = reject;
    });
    // Prevent unhandled rejection if stop() triggers abort while no race is awaiting it.
    startupAbortPromise.catch(() => {});

    this.room.on(
      RoomEvent.TrackSubscribed,
      (
        track: RemoteTrack,
        publication: RemoteTrackPublication,
        participant: RemoteParticipant,
      ) => {
        if (track.kind === TrackKind.KIND_AUDIO) {
          console.log(`[LiveKit] Subscribed audio from ${participant.identity}`);
          void this.pumpAudioTrack(track, publication.source === TrackSource.SOURCE_MICROPHONE, participant.identity);
        } else if (track.kind === TrackKind.KIND_VIDEO) {
          const isScreen = publication.source === TrackSource.SOURCE_SCREENSHARE;
          console.log(
            `[LiveKit] Subscribed video (${isScreen ? 'screenshare' : 'camera'}) from ${participant.identity}`,
          );
          if (isScreen && this.options.provider.supportsVideoFrames) {
            void this.pumpVideoTrack(track);
          }
        }
      },
    );

    const audioOnly = !this.options.provider.supportsVideoFrames;
    const subscribeAudio = (publication: RemoteTrackPublication) => {
      if (!this.closed && publication.kind === TrackKind.KIND_AUDIO && !publication.subscribed) {
        publication.setSubscribed(true);
      }
    };
    const subscribeExisting = () => {
      for (const participant of this.room.remoteParticipants.values()) {
        participant.trackPublications.forEach(subscribeAudio);
      }
    };
    if (audioOnly) {
      this.room.on(RoomEvent.TrackPublished, subscribeAudio);
      this.room.on(RoomEvent.Reconnected, subscribeExisting);
    }

    this.room.on(RoomEvent.Disconnected, (reason) => {
      if (!this.closed) {
        this.closed = true;
        this.options.onDisconnected?.(String(reason ?? 'disconnected'));
        void this.cleanupResources();
      }
    });

    try {
      const providerConnect = this.options.provider.connect();
      providerConnect
        .then(() => {
          if (this.closed) {
            try {
              this.options.provider.close();
            } catch (closeErr) {
              console.error('[LiveKit] Failed to close provider after late connect:', closeErr);
            }
          }
        })
        .catch(() => {});
      await Promise.race([providerConnect, startupAbortPromise]);
      if (this.closed) {
        try {
          this.options.provider.close();
        } catch (closeErr) {
          console.error('[LiveKit] Failed to close provider after startup cancellation:', closeErr);
        }
        throw new Error('LiveKit agent session was closed during startup.');
      }

      const roomConnect = this.room.connect(this.options.livekitUrl, this.options.token, {
        autoSubscribe: !audioOnly,
        dynacast: true,
      });
      roomConnect
        .then(() => {
          if (this.closed) {
            void this.disconnectRoomWithRetry();
          }
        })
        .catch(() => {});
      await Promise.race([roomConnect, startupAbortPromise]);
      if (this.closed) {
        await this.disconnectRoomWithRetry();
        throw new Error('LiveKit agent session was closed during startup.');
      }

      if (audioOnly) subscribeExisting();
      this.audioSource = new AudioSource(OUTPUT_SAMPLE_RATE, 1);
      const localTrack = LocalAudioTrack.createAudioTrack('ai-voice', this.audioSource);
      this.localTrack = localTrack;
      const publishOptions = new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
      });
      const publishPromise = this.room.localParticipant?.publishTrack(localTrack, publishOptions);
      if (publishPromise) {
        publishPromise.catch(() => {});
        await Promise.race([publishPromise, startupAbortPromise]);
      }
      if (this.closed) {
        throw new Error('LiveKit agent session was closed during startup.');
      }

      this.playout.start(this.audioSource);
      if (this.inputMixer) this.startInputClock(this.inputMixer);
      console.log(`[LiveKit] AI Agent joined room "${this.room.name}"`);
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    } finally {
      this.abortStartup = null;
    }
  }

  enqueuePcm24k(pcm24kMono: Buffer): void {
    if (this.closed || this.muted || pcm24kMono.length === 0) return;
    if (performance.now() < this.yieldUntil) return;
    this.playout.enqueue(pcm24kMono);
  }

  interruptPlayback(): void {
    this.playout.interrupt();
  }

  setListening(enabled: boolean): void {
    if (enabled === !!this.peerGate) return;
    this.peerGate = enabled ? new PeerAudioGate() : undefined;
    for (const track of this.peerTracks) this.inputMixer?.remove(track);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.interruptPlayback();
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  setScreenVision(enabled: boolean): void {
    if (enabled && !this.options.provider.supportsVideoFrames) {
      throw new Error(`Provider "${this.options.provider.provider}" does not support video frames.`);
    }
    this.screenVisionEnabled = enabled;
  }

  isScreenVisionEnabled(): boolean {
    return this.screenVisionEnabled;
  }

  sendText(text: string): void {
    this.options.provider.sendText(text);
  }

  private startInputClock(mixer: PcmMixer): void {
    let deadline = performance.now() + FRAME_MS;
    const tick = () => {
      if (this.closed) return;
      this.options.provider.sendAudioPcm(mixer.mix());
      const now = performance.now();
      deadline += FRAME_MS;
      if (deadline <= now) deadline = now + FRAME_MS;
      if (!this.closed) this.inputTimer = setTimeout(tick, Math.ceil(deadline - now));
    };
    this.inputTimer = setTimeout(tick, FRAME_MS);
  }

  private async pumpAudioTrack(track: RemoteTrack, microphone: boolean, identity: string): Promise<void> {
    const peer = identity.startsWith('ai-agent-');
    const measureVoicedMs = microphoneActivity(this.options.provider.inputSampleRate);
    const stream = new AudioStream(track, {
      sampleRate: this.options.provider.inputSampleRate,
      numChannels: 1,
      frameSizeMs: this.inputMixer ? FRAME_MS : undefined,
    });
    const reader = stream.getReader();
    if (peer) this.peerTracks.add(track);
    try {
      while (!this.closed) {
        const { value: frame, done } = await reader.read();
        if (done || this.closed) break;
        if (!frame || frame.data.length === 0) continue;
        const now = performance.now();
        if (peer) {
          if (!this.peerGate?.accepts(identity, measureVoicedMs(frame.data, now) > 0, now)) continue;
        } else if (microphone && (this.peerGate || (this.inputMixer && this.options.allowInterruption))) {
          const voicedMs = measureVoicedMs(frame.data, now);
          if (voicedMs >= MIC_ONSET_MS) this.peerGate?.humanSpeech(now);
          const yielding = now < this.yieldUntil;
          if (this.inputMixer && this.options.allowInterruption &&
              (voicedMs >= MIC_ONSET_MS || (yielding && voicedMs > 0))) {
            if (!yielding) this.interruptPlayback();
            this.yieldUntil = now + MIC_HOLD_MS;
          }
        }
        if (this.inputMixer) {
          this.inputMixer.push(track, frame.data);
          continue;
        }
        const pcm = Buffer.from(
          frame.data.buffer,
          frame.data.byteOffset,
          frame.data.byteLength,
        );
        this.options.provider.sendAudioPcm(pcm);
      }
    } catch (err) {
      if (!this.closed) {
        console.error('[LiveKit] AudioStream error:', err);
      }
    } finally {
      this.peerTracks.delete(track);
      this.inputMixer?.remove(track);
      reader.releaseLock();
    }
  }

  private async pumpVideoTrack(track: RemoteTrack): Promise<void> {
    const stream = new VideoStream(track);
    const reader = stream.getReader();
    try {
      while (!this.closed) {
        const { value: event, done } = await reader.read();
        if (done) break;
        if (!this.screenVisionEnabled || !event?.frame) continue;

        const now = Date.now();
        if (now - this.lastVisionFrameAt < this.options.screenVisionIntervalMs) {
          continue;
        }
        this.lastVisionFrameAt = now;

        const rgbaFrame =
          event.frame.type === VideoBufferType.RGBA
            ? event.frame
            : event.frame.convert(VideoBufferType.RGBA);
        const { width, height, data } = rgbaFrame;
        const encoded = jpeg.encode({ data: Buffer.from(data), width, height }, 55);
        this.options.provider.sendVideoFrame?.(Buffer.from(encoded.data));
      }
    } catch (err) {
      if (!this.closed) {
        console.error('[LiveKit] VideoStream error:', err);
      }
    } finally {
      reader.releaseLock();
    }
  }

  async stop(): Promise<void> {
    this.closed = true;
    const abort = this.abortStartup;
    this.abortStartup = null;
    if (abort) {
      abort(new Error('LiveKit agent session was closed during startup.'));
    }
    await this.cleanupResources();
  }

  private async disconnectRoomWithRetry(): Promise<void> {
    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.room.disconnect();
        return;
      } catch (err) {
        console.error(
          `[LiveKit] Failed to disconnect room during cleanup (attempt ${attempt}/${maxAttempts}):`,
          err,
        );
      }
    }
  }

  private cleanupResources(): Promise<void> {
    if (!this.cleanupPromise) {
      this.cleanupPromise = (async () => {
        clearTimeout(this.inputTimer);
        this.playout.stop();
        try {
          this.options.provider.close();
        } catch (err) {
          console.error('[LiveKit] Failed to close AI provider during cleanup:', err);
        }
        try {
          this.room.removeAllListeners();
        } catch (err) {
          console.error('[LiveKit] Failed to remove room listeners during cleanup:', err);
        }
        await this.disconnectRoomWithRetry();
        const localTrack = this.localTrack;
        this.localTrack = null;
        if (localTrack) {
          try {
            await localTrack.close(false);
          } catch (err) {
            console.error('[LiveKit] Failed to close local audio track during cleanup:', err);
          }
        }
        const audioSource = this.audioSource;
        this.audioSource = null;
        if (audioSource) {
          try {
            await audioSource.close();
          } catch (err) {
            console.error('[LiveKit] Failed to close audio source during cleanup:', err);
          }
        }
      })();
    }
    return this.cleanupPromise;
  }
}
