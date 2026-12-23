const MAX_QUEUED_FRAMES = 5;

export class PcmMixer {
  private readonly queues = new Map<object, Int16Array>();
  private readonly sum: Int32Array;

  constructor(private readonly frameSamples: number) {
    this.sum = new Int32Array(frameSamples);
  }

  push(track: object, samples: Int16Array): void {
    const pending = this.queues.get(track);
    if (!pending?.length) {
      this.queues.set(track, samples.subarray(-this.frameSamples * MAX_QUEUED_FRAMES));
      return;
    }
    const joined = new Int16Array(pending.length + samples.length);
    joined.set(pending);
    joined.set(samples, pending.length);
    this.queues.set(track, joined.subarray(-this.frameSamples * MAX_QUEUED_FRAMES));
  }

  remove(track: object): void {
    this.queues.delete(track);
  }

  get hasInput(): boolean {
    return this.queues.size > 0;
  }

  mix(): Buffer {
    this.sum.fill(0);
    for (const [track, samples] of this.queues) {
      const length = Math.min(samples.length, this.frameSamples);
      for (let i = 0; i < length; i++) this.sum[i] += samples[i];
      if (length === samples.length) this.queues.delete(track);
      else this.queues.set(track, samples.subarray(length));
    }
    const output = Buffer.allocUnsafe(this.frameSamples * 2);
    for (let i = 0; i < this.frameSamples; i++) {
      output.writeInt16LE(Math.max(-32768, Math.min(32767, this.sum[i])), i * 2);
    }
    return output;
  }
}
