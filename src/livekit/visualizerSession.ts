import {
  AudioStream,
  Room,
  RoomEvent,
  TrackKind,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from '@livekit/rtc-node';
import type { VisualizerAnalyzer } from '../visualizer/analysis.js';
import type { ConversationBoard } from '../visualizer/board.js';
import { SpeechSegmenter, type SpeechSegment } from '../visualizer/vad.js';

const INPUT_SAMPLE_RATE = 16000;
const FRAME_MS = 20;

export interface LiveKitVisualizerSessionOptions {
  livekitUrl: string;
  token: string;
  analyzer: VisualizerAnalyzer;
  board: ConversationBoard;
  customPrompt?: string;
  updateDebounceMs: number;
  onError?: (error: unknown) => void;
  onDisconnected?: (reason: string) => void;
}

export class LiveKitVisualizerSession {
  private readonly options: LiveKitVisualizerSessionOptions;
  private readonly room = new Room();
  private readonly segmenters = new Map<RemoteTrack, SpeechSegmenter>();
  private readonly audioReaders = new Set<{ cancel(reason?: unknown): Promise<void> }>();
  private closed = false;
  private cleanupPromise: Promise<void> | null = null;
  private abortStartup: ((err: Error) => void) | null = null;
  private transcriptionQueue: Promise<void> = Promise.resolve();
  private updateTimer?: NodeJS.Timeout;
  private updateInFlight = false;
  private updateQueued = false;
  private readonly lifecycleController = new AbortController();

  constructor(options: LiveKitVisualizerSessionOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    this.cleanupPromise = null;
    this.options.board.setActive(false);

    const startupAbortPromise = new Promise<never>((_, reject) => {
      this.abortStartup = reject;
    });
    startupAbortPromise.catch(() => {});

    this.room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (this.closed || track.kind !== TrackKind.KIND_AUDIO) return;
        console.log(`[Visualizer] Subscribed audio from ${participant.identity}`);
        void this.pumpAudioTrack(track, participant.name || participant.identity, participant.identity);
      },
    );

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
    this.room.on(RoomEvent.TrackPublished, subscribeAudio);
    this.room.on(RoomEvent.Reconnected, subscribeExisting);
    this.room.on(RoomEvent.Disconnected, (reason) => {
      if (!this.closed) {
        this.closed = true;
        this.lifecycleController.abort();
        this.options.board.setActive(false);
        this.options.onDisconnected?.(String(reason ?? 'disconnected'));
        void this.cleanupResources();
      }
    });

    try {
      const roomConnect = this.room.connect(this.options.livekitUrl, this.options.token, {
        autoSubscribe: false,
        dynacast: true,
      });
      roomConnect.then(() => {
        if (this.closed) void this.disconnectRoomWithRetry();
      }).catch(() => {});
      await Promise.race([roomConnect, startupAbortPromise]);
      if (this.closed) {
        await this.disconnectRoomWithRetry();
        throw new Error('Visualizer session was closed during startup.');
      }
      subscribeExisting();
      this.options.board.setActive(true);
      console.log(`[Visualizer] Joined room "${this.room.name}" without publishing audio`);
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    } finally {
      this.abortStartup = null;
    }
  }

  private async pumpAudioTrack(track: RemoteTrack, speaker: string, speakerKey: string): Promise<void> {
    const segmenter = new SpeechSegmenter({ sampleRate: INPUT_SAMPLE_RATE });
    this.segmenters.set(track, segmenter);
    const stream = new AudioStream(track, {
      sampleRate: INPUT_SAMPLE_RATE,
      numChannels: 1,
      frameSizeMs: FRAME_MS,
    });
    const reader = stream.getReader();
    this.audioReaders.add(reader);
    try {
      while (!this.closed) {
        const { value: frame, done } = await reader.read();
        if (done || this.closed) break;
        if (!frame || frame.data.length === 0) continue;
        for (const segment of segmenter.push(frame.data)) {
          this.enqueueTranscription(segment, speaker, speakerKey);
        }
      }
    } catch (err) {
      if (!this.closed) console.error('[Visualizer] AudioStream error:', err instanceof Error ? err.name : 'error');
    } finally {
      for (const segment of segmenter.flush()) {
        if (!this.closed) this.enqueueTranscription(segment, speaker, speakerKey);
      }
      this.segmenters.delete(track);
      this.audioReaders.delete(reader);
      reader.releaseLock();
    }
  }

  private enqueueTranscription(segment: SpeechSegment, speaker: string, speakerKey: string): void {
    this.transcriptionQueue = this.transcriptionQueue.then(async () => {
      if (this.closed) return;
      try {
        const text = await this.options.analyzer.transcribe(segment.pcm, this.lifecycleController.signal);
        if (this.closed || !this.options.board.addTranscript(speaker, text, segment.startedAt, speakerKey)) return;
        this.scheduleUpdate();
      } catch (err) {
        console.error('[Visualizer] Transcription failed:', err instanceof Error ? err.name : 'error');
        if (!this.closed) {
          this.options.board.setError('文字起こしに一時的に失敗しました。');
          this.options.onError?.(new Error('Visualizer transcription failed.'));
        }
      }
    });
  }

  private scheduleUpdate(delayMs = this.options.updateDebounceMs): void {
    if (this.closed) return;
    if (this.updateTimer && delayMs > 0) return;
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      void this.performUpdate();
    }, delayMs);
  }

  requestUpdate(): void {
    this.scheduleUpdate(0);
  }

  private async performUpdate(): Promise<void> {
    if (this.closed) return;
    if (this.updateInFlight) {
      this.updateQueued = true;
      return;
    }
    const transcript = this.options.board.recentTranscript(40);
    if (!transcript.length) return;
    this.updateInFlight = true;
    this.options.board.setPending(true);
    try {
      const snapshot = this.options.board.snapshot();
      const analysis = await this.options.analyzer.analyze({
        snapshot,
        transcript,
        customPrompt: this.options.customPrompt,
      }, this.lifecycleController.signal);
      if (!this.closed) this.options.board.applyAnalysis(analysis);
    } catch (err) {
      console.error('[Visualizer] Board update failed:', err instanceof Error ? err.name : 'error');
      if (!this.closed) {
        this.options.board.setError('ボードの構造化更新に失敗しました。次の発話後に再試行します。');
        this.options.onError?.(new Error('Visualizer board update failed.'));
      }
    } finally {
      this.updateInFlight = false;
      this.options.board.setPending(false);
      if (!this.closed && this.updateQueued) {
        this.updateQueued = false;
        this.scheduleUpdate(0);
      }
    }
  }

  setMuted(_muted: boolean): void {
    // The visualizer never publishes audio, so it is permanently silent.
  }

  isMuted(): boolean {
    return true;
  }

  setListening(_enabled: boolean): void {
    // It always listens to meeting audio and has no peer-audio gate.
  }

  setScreenVision(enabled: boolean): void {
    if (enabled) throw new Error('Visualizer does not support video frames.');
  }

  isScreenVisionEnabled(): boolean {
    return false;
  }

  sendText(_text: string): void {
    throw new Error('Visualizer does not accept interactive text input.');
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.lifecycleController.abort();
    const abort = this.abortStartup;
    this.abortStartup = null;
    if (abort) abort(new Error('Visualizer session was closed during startup.'));
    await this.cleanupResources();
  }

  private async disconnectRoomWithRetry(): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.room.disconnect();
        return;
      } catch (err) {
        console.error(`[Visualizer] Failed to disconnect room during cleanup (${attempt}/2):`, err instanceof Error ? err.name : 'error');
      }
    }
  }

  private cleanupResources(): Promise<void> {
    if (!this.cleanupPromise) {
      this.cleanupPromise = (async () => {
        clearTimeout(this.updateTimer);
        this.updateTimer = undefined;
        this.options.board.setActive(false);
        this.options.board.setPending(false);
        const readers = [...this.audioReaders];
        await Promise.allSettled(readers.map(reader => reader.cancel()));
        try {
          this.room.removeAllListeners();
        } catch {
          // ignore listener cleanup errors
        }
        await this.disconnectRoomWithRetry();
      })();
    }
    return this.cleanupPromise;
  }
}
