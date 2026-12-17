import WebSocket from 'ws';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

export class GeminiDuplexSession implements RealtimeProvider {
  readonly provider = 'gemini-duplex' as const;
  readonly inputSampleRate = 16000 as const;
  readonly supportsVideoFrames = true;
  private socket?: WebSocket;
  private ready = false;
  private rejectSetup?: (error: Error) => void;
  private lastVideo = -Infinity;

  constructor(private readonly options: RealtimeProviderOptions) {}

  async connect(): Promise<void> {
    if (this.socket) throw new Error('Duplex already connected.');
    const socket = new WebSocket('wss://generativelanguage.googleapis.com/v1beta/interactions/live', {
      headers: { 'x-goog-api-key': this.options.apiKey },
      handshakeTimeout: 10000,
    });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail('Duplex setup timed out.'), 15000);
      this.rejectSetup = error => {
        clearTimeout(timer);
        reject(error);
      };
      const fail = (reason: string) => {
        if (socket !== this.socket) return;
        const active = this.ready;
        this.close(reason);
        if (active) this.options.onClose?.(reason);
      };
      socket.on('error', () => fail('Duplex connection failed.'));
      socket.on('close', code => fail(`Duplex disconnected (${code}).`));
      socket.on('open', () => {
        socket.send(JSON.stringify({
          event_type: 'interaction.create',
          model: this.options.model,
          store: false,
          system_instruction: this.options.systemInstruction,
          generation_config: {
            speech_config: [{ voice: this.options.voice }],
            audio_config: { input_stream: 'audio/pcm;rate=16000' },
          },
        }));
      });
      socket.on('message', data => {
        if (socket !== this.socket) return;
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return fail('Invalid Duplex event.');
        }
        if (event?.event_type === 'interaction.created') {
          clearTimeout(timer);
          this.rejectSetup = undefined;
          this.ready = true;
          resolve();
        } else if (event?.event_type === 'output.audio.append' && this.ready && typeof event.data === 'string') {
          this.options.onAudio(Buffer.from(event.data, 'base64'));
        } else if (event?.event_type === 'error' || event?.event_type === 'interaction.completed' ||
          ['failed', 'completed', 'cancelled'].includes(event?.status)) {
          fail('Duplex session ended.');
        }
      });
    });
  }

  private send(event: object): void {
    if (this.isOpen()) this.socket?.send(JSON.stringify(event));
  }

  sendAudioPcm(pcm: Buffer): void {
    if (pcm.length) this.send({ event_type: 'input.audio.append', data: pcm.toString('base64') });
  }

  sendVideoFrame(jpeg: Buffer): void {
    const now = performance.now();
    if (!this.isOpen() || !jpeg.length || now - this.lastVideo < 1000) return;
    this.lastVideo = now;
    this.send({ event_type: 'input.video.append', mime_type: 'image/jpeg', data: jpeg.toString('base64') });
  }

  sendText(): void {
    throw new Error('Duplex does not support text input.');
  }

  close(reason = 'Duplex setup cancelled.'): void {
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.rejectSetup?.(new Error(reason));
    this.rejectSetup = undefined;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ event_type: 'interaction.cancel' }));
    }
    socket?.close();
  }

  isOpen(): boolean {
    return this.ready && this.socket?.readyState === WebSocket.OPEN;
  }
}
