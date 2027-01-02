import {
  ActivityHandling,
  Behavior,
  EndSensitivity,
  FunctionResponseScheduling,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  Type,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  CANCEL_OFFLOAD_TOOL_NAME,
  OFFLOAD_TOOL_NAME,
  type OffloadResult,
} from '../offload/types.js';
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
          ...(this.options.offload
            ? {
                tools: [
                  {
                    functionDeclarations: [
                      {
                        name: OFFLOAD_TOOL_NAME,
                        behavior: Behavior.NON_BLOCKING,
                        description:
                          '深い推論、複雑な比較検討、最新情報の調査が必要なときに、バックエンド LLM へ非同期で依頼する。会話は継続すること。',
                        parameters: {
                          type: Type.OBJECT,
                          properties: {
                            request: {
                              type: Type.STRING,
                              description: 'バックエンドで検討・調査する論点と必要なコンテキスト。',
                            },
                          },
                          required: ['request'],
                        },
                      },
                      {
                        name: CANCEL_OFFLOAD_TOOL_NAME,
                        description: '話題が変わった、またはユーザーが中止を求めたときに、進行中の思考オフロードをキャンセルする。',
                        parameters: {
                          type: Type.OBJECT,
                          properties: {},
                        },
                      },
                    ],
                  },
                ],
              }
            : {}),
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
            this.options.offload?.cancel(undefined, 'closed');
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

    const cancellation = message.toolCallCancellation;
    if (cancellation?.ids?.length) {
      for (const id of cancellation.ids) {
        this.options.offload?.cancel(id);
      }
    }

    const toolCall = message.toolCall;
    if (toolCall?.functionCalls?.length) {
      for (const call of toolCall.functionCalls) {
        this.handleFunctionCall(call);
      }
    }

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

  private handleFunctionCall(call: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }): void {
    if (!this.options.offload) return;
    if (call.name === CANCEL_OFFLOAD_TOOL_NAME) {
      this.options.offload.cancel();
      this.sendToolResponse(call, { output: '進行中の思考・調査はキャンセルしました。' });
      return;
    }
    if (call.name !== OFFLOAD_TOOL_NAME) return;
    const request = typeof call.args?.request === 'string' ? call.args.request : '';
    const started = this.options.offload.start(request, call.id);
    if (!started.accepted) {
      this.sendToolResponse(call, { error: started.message }, FunctionResponseScheduling.WHEN_IDLE);
    }
  }

  private sendToolResponse(
    call: { id?: string; name?: string },
    response: Record<string, unknown>,
    scheduling?: FunctionResponseScheduling,
  ): void {
    if (this.closed || !this.session) return;
    try {
      this.session.sendToolResponse({
        functionResponses: {
          id: call.id,
          name: call.name,
          response,
          ...(scheduling ? { scheduling } : {}),
        },
      });
    } catch (err) {
      console.error('[Gemini] Failed to send tool response:', err);
    }
  }

  deliverOffloadResult(result: OffloadResult): void {
    if (this.closed || !this.session) return;
    const response = result.outcome === 'completed'
      ? {
          output: [
            'バックエンドの思考・調査結果:',
            result.text,
            'この結果を会話の流れに沿って音声向けに簡潔に共有してください。話題が変わっている場合は読み上げず、必要な部分だけを文脈に織り込んでください。',
          ].join('\n'),
        }
      : { error: result.text };
    this.sendToolResponse(
      { id: result.callId, name: OFFLOAD_TOOL_NAME },
      response,
      FunctionResponseScheduling.WHEN_IDLE,
    );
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
    this.options.offload?.cancel(undefined, 'closed');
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
