import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AudioSampleRate } from '../providers/types.js';

const execFileAsync = promisify(execFile);

export interface PulseAudioBridgeOptions {
  sessionId: string;
  captureSampleRate: AudioSampleRate;
  runtimeBaseDir?: string;
  onCapturedPcm: (pcmMono: Buffer) => void;
}

export class PulseAudioBridge {
  private readonly runtimeDir: string;
  private readonly socketPath: string;
  private readonly captureSampleRate: AudioSampleRate;
  private readonly onCapturedPcm: (pcmMono: Buffer) => void;

  private pulseProc: ChildProcess | null = null;
  private parecProc: ChildProcess | null = null;
  private pacatProc: ChildProcess | null = null;
  private muted = false;
  private stopped = false;

  constructor(options: PulseAudioBridgeOptions) {
    const baseDir = options.runtimeBaseDir ?? process.env.XDG_RUNTIME_DIR ?? '/tmp/runtime';
    this.runtimeDir = path.join(baseDir, `pa-${options.sessionId}`);
    this.socketPath = path.join(this.runtimeDir, 'pulse', 'native');
    this.captureSampleRate = options.captureSampleRate;
    this.onCapturedPcm = options.onCapturedPcm;
  }

  getEnv(): Record<string, string> {
    return {
      XDG_RUNTIME_DIR: this.runtimeDir,
      PULSE_RUNTIME_PATH: path.join(this.runtimeDir, 'pulse'),
      PULSE_SERVER: `unix:${this.socketPath}`,
      PULSE_SINK: 'call_out',
      PULSE_SOURCE: 'bot_mic',
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await mkdir(path.join(this.runtimeDir, 'pulse'), { recursive: true, mode: 0o700 });

    const env = {
      ...process.env,
      ...this.getEnv(),
    };

    this.pulseProc = spawn(
      'pulseaudio',
      [
        '--daemonize=no',
        '--exit-idle-time=-1',
        '--disallow-exit',
        '--log-target=stderr',
        '-n',
        '-L',
        `module-native-protocol-unix socket=${this.socketPath}`,
        '-L',
        'module-null-sink sink_name=call_out sink_properties=device.description=Call_Output',
        '-L',
        'module-null-sink sink_name=bot_in sink_properties=device.description=Bot_Input',
        '-L',
        'module-remap-source master=bot_in.monitor source_name=bot_mic source_properties=device.description=Bot_Microphone',
      ],
      { env, stdio: ['ignore', 'ignore', 'pipe'] },
    );

    this.pulseProc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text && !text.includes('W: [pulseaudio]')) {
        console.log(`[PulseAudio] ${text}`);
      }
    });

    await this.waitForPulseReady(env);

    await execFileAsync('pactl', ['set-default-sink', 'call_out'], { env });
    await execFileAsync('pactl', ['set-default-source', 'bot_mic'], { env });

    this.startCapture(env);
    this.startPlayback(env);
  }

  private async waitForPulseReady(env: NodeJS.ProcessEnv): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (this.pulseProc?.exitCode !== null) {
        throw new Error(`PulseAudio exited prematurely with code ${this.pulseProc?.exitCode}`);
      }
      try {
        await execFileAsync('pactl', ['info'], { env });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    throw new Error('Timed out waiting for PulseAudio daemon to become ready');
  }

  private startCapture(env: NodeJS.ProcessEnv): void {
    this.parecProc = spawn(
      'parec',
      [
        '--format=s16le',
        '--channels=1',
        `--rate=${this.captureSampleRate}`,
        '--latency-msec=40',
        '-d',
        'call_out.monitor',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    this.parecProc.stdout?.on('data', (chunk: Buffer) => {
      if (!this.stopped) {
        this.onCapturedPcm(chunk);
      }
    });

    this.parecProc.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[parec] ${msg}`);
    });
  }

  private startPlayback(env: NodeJS.ProcessEnv): void {
    this.pacatProc = spawn(
      'pacat',
      [
        '--playback',
        '--format=s16le',
        '--channels=1',
        '--rate=24000',
        '--latency-msec=60',
        '-d',
        'bot_in',
      ],
      { env, stdio: ['pipe', 'ignore', 'pipe'] },
    );

    this.pacatProc.stdin?.on('error', () => {
      // Ignore EPIPE when interrupted/restarted
    });

    this.pacatProc.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[pacat] ${msg}`);
    });
  }

  writePlaybackPcm24k(pcm24kMono: Buffer): void {
    if (this.stopped || this.muted || pcm24kMono.length === 0) return;
    if (!this.pacatProc || !this.pacatProc.stdin || this.pacatProc.stdin.destroyed) {
      this.startPlayback({ ...process.env, ...this.getEnv() });
    }
    try {
      this.pacatProc?.stdin?.write(pcm24kMono);
    } catch {
      // ignore transient write errors
    }
  }

  interruptPlayback(): void {
    if (this.stopped) return;
    if (this.pacatProc) {
      try {
        this.pacatProc.kill('SIGKILL');
      } catch {
        // ignore
      }
      this.pacatProc = null;
    }
    this.startPlayback({ ...process.env, ...this.getEnv() });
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

  async stop(): Promise<void> {
    this.stopped = true;
    for (const proc of [this.parecProc, this.pacatProc, this.pulseProc]) {
      if (proc && proc.exitCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    for (const proc of [this.parecProc, this.pacatProc, this.pulseProc]) {
      if (proc && proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    this.parecProc = null;
    this.pacatProc = null;
    this.pulseProc = null;
    await rm(this.runtimeDir, { recursive: true, force: true }).catch(() => {});
  }
}
