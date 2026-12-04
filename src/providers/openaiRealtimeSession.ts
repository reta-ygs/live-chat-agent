import WebSocket, { type RawData } from 'ws';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime';
const CONNECT_TIMEOUT_MS = 15_000;

interface OpenAIRealtimeServerEvent {
  type?: string;
  delta?: string;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

export class OpenAIRealtimeSession implements RealtimeProvider {
  readonly provider = 'openai' as const;
  readonly inputSampleRate = 24000 as const;
  readonly supportsVideoFrames = false;

  private readonly options: RealtimeProviderOptions;
  private ws: WebSocket | null = null;
  private closed = false;
  private ready = false;

  constructor(options: RealtimeProviderOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.ready = false;

    const url = `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(this.options.model)}`;
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
      },
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.ready = true;
        resolve();
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.close();
        reject(err);
      };

      const timeout = setTimeout(() => {
        finishReject(new Error(`OpenAI Realtime timed out after ${CONNECT_TIMEOUT_MS}ms`));
      }, CONNECT_TIMEOUT_MS);

      ws.on('open', () => {
        console.log(
          `[OpenAI] Connected (model=${this.options.model}, voice=${this.options.voice}, interrupt=${this.options.allowInterruption})`,
        );
        this.sendEvent({
          type: 'session.update',
          session: {
            type: 'realtime',
            instructions: this.options.systemInstruction,
            output_modalities: ['audio'],
            audio: {
              input: {
                format: {
                  type: 'audio/pcm',
                  rate: this.inputSampleRate,
                },
                turn_detection: {
                  type: 'server_vad',
                  prefix_padding_ms: this.options.prefixPaddingMs,
                  silence_duration_ms: this.options.silenceDurationMs,
                  create_response: true,
                  interrupt_response: this.options.allowInterruption,
                },
              },
              output: {
                format: {
                  type: 'audio/pcm',
                  rate: 24000,
                },
                voice: this.options.voice,
              },
            },
          },
        });
      });

      ws.on('message', (data: RawData) => {
        let event: OpenAIRealtimeServerEvent;
        try {
          event = JSON.parse(data.toString()) as OpenAIRealtimeServerEvent;
        } catch (err) {
          console.error('[OpenAI] Failed to parse server event:', err);
          return;
        }

        if (event.type === 'session.updated') {
          finishResolve();
          return;
        }

        if (event.type === 'error') {
          const message = event.error?.message || 'Unknown OpenAI Realtime error';
          console.error('[OpenAI] Realtime session error:', event.error ?? event);
          this.options.onError?.(event.error ?? event);
          if (!settled) {
            finishReject(new Error(message));
          }
          return;
        }

        this.handleEvent(event);
      });

      ws.on('error', (err: Error) => {
        console.error('[OpenAI] WebSocket error:', err);
        this.options.onError?.(err);
        if (!settled) {
          finishReject(err);
        }
      });

      ws.on('close', (code: number, reasonBuf: Buffer) => {
        const reasonText = reasonBuf.toString() || 'none';
        const reason = `code=${code} reason=${reasonText}`;
        console.log(`[OpenAI] Realtime session closed (${reason})`);
        this.ws = null;
        this.ready = false;
        if (!settled) {
          finishReject(new Error(`OpenAI Realtime closed before ready (${reason})`));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.options.onClose?.(reason);
        }
      });
    });
  }

  private handleEvent(event: OpenAIRealtimeServerEvent): void {
    switch (event.type) {
      case 'response.output_audio.delta':
      case 'response.audio.delta': {
        if (event.delta) {
          this.options.onAudio(Buffer.from(event.delta, 'base64'));
        }
        return;
      }
      case 'input_audio_buffer.speech_started': {
        if (this.options.allowInterruption) {
          this.options.onInterrupted();
        }
        return;
      }
    }
  }

  private sendEvent(payload: Record<string, unknown>): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch (err) {
      console.error('[OpenAI] Failed to send event:', err);
    }
  }

  sendAudioPcm(pcm24kMono: Buffer): void {
    if (!this.isOpen() || pcm24kMono.length === 0) return;
    this.sendEvent({
      type: 'input_audio_buffer.append',
      audio: pcm24kMono.toString('base64'),
    });
  }

  sendText(text: string): void {
    if (!this.isOpen()) return;
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    });
    this.sendEvent({
      type: 'response.create',
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    try {
      this.ws?.close();
    } catch {
      // ignore close errors
    }
    this.ws = null;
  }

  isOpen(): boolean {
    return !this.closed && this.ready && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }
}
