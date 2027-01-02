import { AudioFrame, type AudioSource } from '@livekit/rtc-node';

export const FRAME_MS = 20;
export const OUTPUT_SAMPLE_RATE = 24000;
const SAMPLES = OUTPUT_SAMPLE_RATE * FRAME_MS / 1000;
const BYTES = SAMPLES * 2;
const TARGET_MS = 3 * FRAME_MS;
const REFILL_MS = TARGET_MS - FRAME_MS;

export class AudioPlayout {
  private source?: AudioSource;
  private readonly frames: Buffer[] = [];
  private partial: Buffer = Buffer.alloc(0);
  private wake?: NodeJS.Timeout;
  private sending = false;
  private priming = false;
  private lastEnd?: number;
  private stats = this.emptyStats();

  private emptyStats() {
    return { sent: 0, emptyRefills: 0, maxDelayMs: 0, maxPendingMs: 0, errors: 0, interruptions: 0 };
  }

  start(source: AudioSource): void {
    this.source = source;
    this.pump();
  }

  enqueue(pcm: Buffer): void {
    const data = this.partial.length ? Buffer.concat([this.partial, pcm]) : pcm;
    let offset = 0;
    for (; offset + BYTES <= data.length; offset += BYTES) {
      this.frames.push(data.subarray(offset, offset + BYTES));
    }
    this.partial = offset < data.length ? data.subarray(offset) : Buffer.alloc(0);
    this.stats.maxPendingMs = Math.max(this.stats.maxPendingMs, this.frames.length * FRAME_MS);
    if (this.priming && this.frames.length >= TARGET_MS / FRAME_MS) {
      clearTimeout(this.wake);
      this.wake = undefined;
    }
    this.pump();
  }

  private schedule(ms: number): void {
    const due = performance.now() + ms;
    this.wake = setTimeout(() => {
      this.stats.maxDelayMs = Math.max(this.stats.maxDelayMs, Math.round(performance.now() - due));
      this.wake = undefined;
      this.pump(true);
    }, ms);
  }

  private pump(scheduled = false): void {
    const source = this.source;
    if (!source || this.sending || this.wake || !this.frames.length) return;
    const queued = source.queuedDuration;
    if (queued > REFILL_MS) {
      this.schedule(queued - REFILL_MS);
      return;
    }

    const now = performance.now();
    const delay = this.lastEnd === undefined ? Infinity : now - this.lastEnd;
    if (!queued && !scheduled && delay > TARGET_MS && this.frames.length < TARGET_MS / FRAME_MS) {
      this.priming = true;
      this.schedule(REFILL_MS);
      return;
    }
    if (!queued && !this.priming && (scheduled || delay <= TARGET_MS)) this.stats.emptyRefills++;
    this.priming = false;
    this.lastEnd = now + queued + FRAME_MS;
    const data = this.frames.shift()!;
    const samples = new Int16Array(SAMPLES);
    for (let i = 0; i < SAMPLES; i++) samples[i] = data.readInt16LE(i * 2);
    const frame = new AudioFrame(samples, OUTPUT_SAMPLE_RATE, 1, SAMPLES);
    this.sending = true;
    void this.capture(source, frame);
  }

  private async capture(source: AudioSource, frame: AudioFrame): Promise<void> {
    try {
      await source.captureFrame(frame);
      this.stats.sent++;
    } catch {
      if (++this.stats.errors === 1) console.warn('[LiveKit] Audio frame capture failed');
    } finally {
      this.sending = false;
      if (this.stats.sent + this.stats.errors >= 30000 / FRAME_MS) this.report();
      this.pump();
    }
  }

  interrupt(): number {
    const pendingMs = this.frames.length * FRAME_MS +
      this.partial.length / 2 * 1000 / OUTPUT_SAMPLE_RATE;
    const sourceQueuedMs = this.source?.queuedDuration ?? 0;
    const inFlightMs = this.sending ? FRAME_MS : 0;
    const discardedMs = pendingMs + sourceQueuedMs + inFlightMs;
    clearTimeout(this.wake);
    this.wake = undefined;
    this.priming = false;
    this.frames.length = 0;
    this.partial = Buffer.alloc(0);
    this.lastEnd = undefined;
    try {
      this.source?.clearQueue();
    } catch {
      console.warn('[LiveKit] Audio queue clear failed');
    }
    this.stats.interruptions++;
    return discardedMs;
  }

  private report(): void {
    console.info('[LiveKit] Audio playout', this.stats);
    this.stats = this.emptyStats();
  }

  stop(): void {
    if (this.stats.sent || this.stats.errors) this.report();
    this.interrupt();
    this.source = undefined;
  }
}
