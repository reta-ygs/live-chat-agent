import {
  AudioFrame,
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
import { PcmMixer } from './pcmMixer.js';
import type { RealtimeProvider } from '../providers/types.js';

const OUTPUT_SAMPLE_RATE = 24000;
const OUTPUT_CHANNELS = 1;
const FRAME_MS = 20;
const SAMPLES_PER_FRAME = (OUTPUT_SAMPLE_RATE * FRAME_MS) / 1000; // 480 samples
const BYTES_PER_FRAME = SAMPLES_PER_FRAME * 2; // 960 bytes (int16)

export interface LiveKitAgentSessionOptions {
  livekitUrl: string;
  token: string;
  provider: RealtimeProvider;
  enableScreenVision: boolean;
  screenVisionIntervalMs: number;
  onDisconnected?: (reason: string) => void;
}

export class LiveKitAgentSession {
  private readonly options: LiveKitAgentSessionOptions;
  private readonly room = new Room();
  private audioSource: AudioSource | null = null;
  private localTrack: LocalAudioTrack | null = null;
  private readonly inputMixer?: PcmMixer;
  private readonly pcmQueue: Buffer[] = [];

  private pendingChunk: Buffer = Buffer.alloc(0);
  private playbackTimer: NodeJS.Timeout | null = null;
  private muted = false;
  private screenVisionEnabled: boolean;
  private closed = false;
  private cleanupPromise: Promise<void> | null = null;
  private abortStartup: ((err: Error) => void) | null = null;
  private lastVisionFrameAt = 0;

  constructor(options: LiveKitAgentSessionOptions) {
    this.options = options;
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
          void this.pumpAudioTrack(track);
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
        autoSubscribe: true,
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

      this.audioSource = new AudioSource(OUTPUT_SAMPLE_RATE, OUTPUT_CHANNELS);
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

      this.startPlaybackLoop();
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
    this.pcmQueue.push(pcm24kMono);
  }

  interruptPlayback(): void {
    this.pcmQueue.length = 0;
    this.pendingChunk = Buffer.alloc(0);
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

  private startPlaybackLoop(): void {
    this.playbackTimer = setInterval(() => {
      if (this.closed) return;

      if (this.inputMixer) this.options.provider.sendAudioPcm(this.inputMixer.mix());

      while (this.pendingChunk.length < BYTES_PER_FRAME && this.pcmQueue.length > 0) {
        const next = this.pcmQueue.shift()!;
        this.pendingChunk =
          this.pendingChunk.length === 0 ? next : Buffer.concat([this.pendingChunk, next]);
      }

      if (this.pendingChunk.length < BYTES_PER_FRAME) {
        return;
      }

      const slice = this.pendingChunk.subarray(0, BYTES_PER_FRAME);
      this.pendingChunk = this.pendingChunk.subarray(BYTES_PER_FRAME);

      const int16 = new Int16Array(SAMPLES_PER_FRAME);
      for (let i = 0; i < SAMPLES_PER_FRAME; i++) {
        int16[i] = slice.readInt16LE(i * 2);
      }

      const audioSource = this.audioSource;
      if (!audioSource) return;

      const frame = new AudioFrame(int16, OUTPUT_SAMPLE_RATE, OUTPUT_CHANNELS, SAMPLES_PER_FRAME);
      void audioSource.captureFrame(frame).catch(() => {});
    }, FRAME_MS);
  }

  private async pumpAudioTrack(track: RemoteTrack): Promise<void> {
    const stream = new AudioStream(track, {
      sampleRate: this.options.provider.inputSampleRate,
      numChannels: 1,
      frameSizeMs: this.inputMixer ? FRAME_MS : undefined,
    });
    const reader = stream.getReader();
    try {
      while (!this.closed) {
        const { value: frame, done } = await reader.read();
        if (done) break;
        if (!frame || frame.data.length === 0) continue;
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
        if (this.playbackTimer) {
          clearInterval(this.playbackTimer);
          this.playbackTimer = null;
        }
        this.interruptPlayback();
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
