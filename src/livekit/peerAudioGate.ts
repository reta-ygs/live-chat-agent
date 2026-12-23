const HUMAN_PAUSE_MS = 400;
const HUMAN_TURN_GAP_MS = 1200;
const REPLY_DEADLINE_MS = 20000;
const REPLY_LIMIT_MS = 12000;
const REPLY_SILENCE_MS = 1000;

export class PeerAudioGate {
  private lastHuman = -Infinity;
  private peer?: string;
  private started = 0;
  private lastVoice = 0;

  humanSpeech(now: number): void {
    if (now - this.lastHuman >= HUMAN_TURN_GAP_MS) this.peer = undefined;
    this.lastHuman = now;
  }

  accepts(identity: string, voiced: boolean, now: number): boolean {
    const elapsed = now - this.lastHuman;
    if (elapsed < HUMAN_PAUSE_MS || elapsed >= REPLY_DEADLINE_MS) return false;
    if (!this.peer) {
      if (!voiced) return false;
      this.peer = identity;
      this.started = this.lastVoice = now;
    }
    if (identity !== this.peer || now - this.started >= REPLY_LIMIT_MS ||
        now - this.lastVoice >= REPLY_SILENCE_MS) return false;
    if (voiced) this.lastVoice = now;
    return true;
  }
}
