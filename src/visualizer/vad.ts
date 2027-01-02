export interface SpeechSegment {
  pcm: Buffer;
  durationMs: number;
  endedAt: number;
  startedAt: string;
}

export interface SpeechSegmenterOptions {
  sampleRate?: number;
  silenceMs?: number;
  maxSpeechMs?: number;
  minSpeechMs?: number;
  rmsThreshold?: number;
  preRollMs?: number;
}

function rms(samples: Int16Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

export class SpeechSegmenter {
  private readonly sampleRate: number;
  private readonly silenceMs: number;
  private readonly maxSpeechMs: number;
  private readonly minSpeechMs: number;
  private readonly threshold: number;
  private readonly preRollLimit: number;
  private preRoll: Buffer[] = [];
  private capture: Buffer[] | null = null;
  private captureMs = 0;
  private captureStartedAt = '';
  private voicedMs = 0;
  private silentMs = 0;

  constructor(options: SpeechSegmenterOptions = {}) {
    this.sampleRate = options.sampleRate ?? 16000;
    this.silenceMs = options.silenceMs ?? 1000;
    this.maxSpeechMs = options.maxSpeechMs ?? 15000;
    this.minSpeechMs = options.minSpeechMs ?? 350;
    this.threshold = options.rmsThreshold ?? 330;
    this.preRollLimit = Math.max(0, Math.floor((options.preRollMs ?? 250) * this.sampleRate / 1000)) * 2;
  }

  push(samples: Int16Array, now = performance.now()): SpeechSegment[] {
    if (!samples.length) return [];
    const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    const bytes = pcm.length;
    const frameMs = bytes / 2 * 1000 / this.sampleRate;
    const voiced = rms(samples) >= this.threshold;
    const segments: SpeechSegment[] = [];

    if (!this.capture) {
      this.preRoll.push(pcm);
      let total = this.preRoll.reduce((sum, item) => sum + item.length, 0);
      while (total > this.preRollLimit && this.preRoll.length > 1) {
        total -= this.preRoll.shift()!.length;
      }
      if (voiced) {
        this.capture = [...this.preRoll];
        this.captureMs = this.capture.reduce((sum, item) => sum + item.length / 2 * 1000 / this.sampleRate, 0);
        this.captureStartedAt = new Date().toISOString();
        this.voicedMs = frameMs;
        this.silentMs = 0;
      }
      return segments;
    }

    this.capture.push(pcm);
    this.captureMs += frameMs;
    if (voiced) {
      this.voicedMs += frameMs;
      this.silentMs = 0;
    } else {
      this.silentMs += frameMs;
    }

    if (this.silentMs >= this.silenceMs || this.captureMs >= this.maxSpeechMs) {
      const ended = this.takeCapture(now);
      if (ended) segments.push(ended);
    }
    return segments;
  }

  flush(now = performance.now()): SpeechSegment[] {
    const ended = this.takeCapture(now);
    return ended ? [ended] : [];
  }

  private takeCapture(now: number): SpeechSegment | null {
    if (!this.capture) return null;
    const voicedEnough = this.voicedMs >= this.minSpeechMs;
    const pcm = Buffer.concat(this.capture);
    const durationMs = this.captureMs;
    const startedAt = this.captureStartedAt;
    this.capture = null;
    this.captureMs = 0;
    this.captureStartedAt = '';
    this.voicedMs = 0;
    this.silentMs = 0;
    this.preRoll = [];
    if (!voicedEnough || pcm.length < 2) return null;
    return { pcm, durationMs, endedAt: now, startedAt };
  }
}
