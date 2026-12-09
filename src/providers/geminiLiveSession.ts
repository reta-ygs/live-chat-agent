import {
  ActivityHandling,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

const CONNECT_TIMEOUT_MS = 15_000;

export class GeminiLiveSession implements RealtimeProvider {
  readonly provider = 'gemini' as const;
  readonly inputSampleRate = 16000 as const;
  readonly supportsVideoFrames = true;

  private readonly options: RealtimeProviderOptions;
  private readonly ai: GoogleGenAI;
  private session: Session | null = null;
  private closed = false;
  private abortPendingConnect: ((err: Error) => void) | null = null;

  constructor(options: RealtimeProviderOptions) {
    this.options = options;
    this.ai = new GoogleGenAI({
      apiKey: options.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });
  }

  async connect(): Promise<void> {
    this.closed = false;
    let connected = false;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    try {
      const connectPromise = this.ai.live.connect({
        model: this.options.model,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: this.options.voice,
              },
            },
          },
          systemInstruction: {
            parts: [{ text: this.options.systemInstruction }],
          },
          realtimeInputConfig: {
            activityHandling: this.options.allowInterruption
              ? ActivityHandling.START_OF_ACTIVITY_INTERRUPTS
              : ActivityHandling.NO_INTERRUPTION,
            automaticActivityDetection: {
              disabled: false,
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
              prefixPaddingMs: this.options.prefixPaddingMs,
              silenceDurationMs: this.options.silenceDurationMs,
            },
          },
        },
        callbacks: {
          onopen: () => {
            console.log(
              `[Gemini] Connected (model=${this.options.model}, voice=${this.options.voice}, interrupt=${this.options.allowInterruption})`,
            );
          },
          onmessage: (message: LiveServerMessage) => {
            this.handleMessage(message);
          },
          onerror: (event: ErrorEvent) => {
            console.error('[Gemini] Live session error:', event.message ?? event);
            this.options.onError?.(event);
          },
          onclose: (event: CloseEvent) => {
            const reason = `code=${event.code} reason=${event.reason || 'none'}`;
            console.log(`[Gemini] Live session closed (${reason})`);
            this.session = null;
            if (!this.closed) {
              this.closed = true;
              if (connected) {
                this.options.onClose?.(reason);
              }
            }
          },
        },
      });

      // Ensure late resolution or rejection never leaks a session or causes unhandled rejections.
      connectPromise
        .then((session) => {
          if (this.closed || timedOut) {
            try {
              session.close();
            } catch {
              // ignore close errors
            }
          }
        })
        .catch(() => {});

      const cancelOrTimeoutPromise = new Promise<never>((_, reject) => {
        this.abortPendingConnect = (err: Error) => {
          reject(err);
        };
        timeout = setTimeout(() => {
          timedOut = true;
          this.closed = true;
          reject(new Error(`Gemini Live timed out after ${CONNECT_TIMEOUT_MS}ms`));
        }, CONNECT_TIMEOUT_MS);
      });
      cancelOrTimeoutPromise.catch(() => {});

      const session = await Promise.race([connectPromise, cancelOrTimeoutPromise]);

      if (this.closed) {
        try {
          session.close();
        } catch {
          // ignore close errors
        }
        throw new Error('Gemini Live session closed before setup completed.');
      }

      this.session = session;
      connected = true;
    } catch (err) {
      this.closed = true;
      this.session = null;
      throw err;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      this.abortPendingConnect = null;
    }
  }

  private handleMessage(message: LiveServerMessage): void {
    if (this.closed) return;
    const serverContent = message.serverContent;
    if (!serverContent) return;

    if (serverContent.interrupted) {
      this.options.onInterrupted();
      return;
    }

    const parts = serverContent.modelTurn?.parts;
    if (!parts) return;

    for (const part of parts) {
      const inlineData = part.inlineData;
      if (inlineData?.data && inlineData.mimeType?.startsWith('audio/pcm')) {
        const pcm24kMono = Buffer.from(inlineData.data, 'base64');
        this.options.onAudio(pcm24kMono);
      }
    }
  }

  sendAudioPcm(pcm16kMono: Buffer): void {
    if (this.closed || !this.session || pcm16kMono.length === 0) return;
    try {
      this.session.sendRealtimeInput({
        audio: {
          data: pcm16kMono.toString('base64'),
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    } catch (err) {
      console.error('[Gemini] Failed to send audio chunk:', err);
    }
  }

  sendVideoFrame(jpegBuffer: Buffer): void {
    if (this.closed || !this.session || jpegBuffer.length === 0) return;
    try {
      this.session.sendRealtimeInput({
        video: {
          data: jpegBuffer.toString('base64'),
          mimeType: 'image/jpeg',
        },
      });
    } catch (err) {
      console.error('[Gemini] Failed to send video frame:', err);
    }
  }

  sendText(text: string): void {
    if (this.closed || !this.session) return;
    try {
      this.session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      });
    } catch (err) {
      console.error('[Gemini] Failed to send text turn:', err);
    }
  }

  close(): void {
    const abortPending = this.abortPendingConnect;
    this.abortPendingConnect = null;
    if (abortPending) {
      this.closed = true;
      abortPending(new Error('Gemini Live session closed before setup completed.'));
    }
    if (this.closed) return;
    this.closed = true;
    try {
      this.session?.close();
    } catch {
      // ignore close errors
    }
    this.session = null;
  }

  isOpen(): boolean {
    return !this.closed && this.session !== null;
  }
}
