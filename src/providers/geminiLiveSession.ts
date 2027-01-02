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

interface PendingGeminiOffloadCall {
  id: string;
  generation: number;
  result?: OffloadResult;
  injected: boolean;
  terminalSent: boolean;
}

export class GeminiLiveSession implements RealtimeProvider {
  readonly provider = 'gemini' as const;
  readonly inputSampleRate = 16000 as const;
  readonly supportsVideoFrames = true;

  private readonly options: RealtimeProviderOptions;
  private readonly ai: GoogleGenAI;
  private session: Session | null = null;
  private closed = false;
  private abortPendingConnect: ((err: Error) => void) | null = null;
  private readonly pendingOffloadCalls = new Map<string, PendingGeminiOffloadCall>();
  private modelTurnActive = false;
  private userSpeechActive = false;
  private userInputHoldUntil = 0;
  private offloadFlushTimer: ReturnType<typeof setTimeout> | null = null;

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
                inputAudioTranscription: {},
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
            this.clearOffloadState();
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

    this.handleVoiceActivity(message);

    const cancellation = message.toolCallCancellation;
    if (cancellation?.ids?.length) {
      for (const id of cancellation.ids) {
        this.options.offload?.cancel(id);
        this.discardPendingOffloadCall(id);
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

    if (serverContent.interimInputTranscription) {
      this.userSpeechActive = true;
      this.holdUserInputBoundary();
    }
    if (serverContent.inputTranscription) {
      this.userSpeechActive = false;
      this.holdUserInputBoundary();
      this.scheduleOffloadFlush();
    }

    if (serverContent.interrupted) {
      this.modelTurnActive = false;
      this.holdUserInputBoundary();
      this.options.onInterrupted();
      return;
    }

    const parts = serverContent.modelTurn?.parts;
    if (parts?.length) {
      this.modelTurnActive = true;
    }

    if (serverContent.turnComplete) {
      this.modelTurnActive = false;
      if (serverContent.waitingForInput) {
        this.holdUserInputBoundary();
      }
      this.scheduleOffloadFlush();
    }

    if (!parts) return;

    for (const part of parts) {
      const inlineData = part.inlineData;
      if (inlineData?.data && inlineData.mimeType?.startsWith('audio/pcm')) {
        const pcm24kMono = Buffer.from(inlineData.data, 'base64');
        this.options.onAudio(pcm24kMono);
      }
    }
  }

  private handleVoiceActivity(message: LiveServerMessage): void {
    const voiceActivity = (message as unknown as {
      voiceActivity?: Record<string, unknown>;
    }).voiceActivity;
    const activityType = voiceActivity?.voiceActivityType ?? voiceActivity?.type;
    if (activityType === 'ACTIVITY_START') {
      this.userSpeechActive = true;
      this.holdUserInputBoundary();
      return;
    }
    if (activityType === 'ACTIVITY_END') {
      this.userSpeechActive = false;
      this.holdUserInputBoundary();
      this.scheduleOffloadFlush();
    }
  }

  private handleFunctionCall(call: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }): void {
    if (!this.options.offload) return;
    if (call.name === CANCEL_OFFLOAD_TOOL_NAME) {
      if (!this.hasCancelablePendingOffloadCalls()) {
        this.sendToolResponse(call, { error: 'キャンセル対象の進行中または保留中の思考・調査はありません。' });
        return;
      }
      this.options.offload.cancel();
      this.terminatePendingOffloadCalls(undefined, 'キャンセルされました。');
      this.sendToolResponse(call, { output: '進行中の思考・調査はキャンセルしました。' });
      return;
    }
    if (call.name !== OFFLOAD_TOOL_NAME) return;
    const request = typeof call.args?.request === 'string' ? call.args.request : '';
    const started = this.options.offload.start(request, call.id);
    if (!started.accepted) {
      this.sendToolResponse(call, { error: started.message }, FunctionResponseScheduling.WHEN_IDLE);
      return;
    }

    this.terminatePendingOffloadCalls(call.id, '新しい依頼に置き換えられました。');
    if (call.id) {
      this.pendingOffloadCalls.set(call.id, {
        id: call.id,
        generation: started.generation ?? 0,
        injected: false,
        terminalSent: false,
      });
    }
  }

  private hasCancelablePendingOffloadCalls(): boolean {
    return Array.from(this.pendingOffloadCalls.values()).some(
      (pending) => !pending.injected && !pending.terminalSent,
    );
  }

  private discardPendingOffloadCall(id: string): void {
    const pending = this.pendingOffloadCalls.get(id);
    if (!pending) return;
    pending.result = undefined;
    pending.terminalSent = true;
    this.pendingOffloadCalls.delete(id);
  }

  private terminatePendingOffloadCalls(exceptId: string | undefined, reason: string): void {
    for (const [id, pending] of Array.from(this.pendingOffloadCalls)) {
      if (id === exceptId || pending.injected || pending.terminalSent) continue;
      pending.result = undefined;
      pending.terminalSent = true;
      this.sendToolResponse(
        { id, name: OFFLOAD_TOOL_NAME },
        { error: reason },
        FunctionResponseScheduling.SILENT,
      );
      this.pendingOffloadCalls.delete(id);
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
    if (this.closed || !this.session || !result.callId) return;
    const pending = this.pendingOffloadCalls.get(result.callId);
    if (!pending || pending.injected || pending.terminalSent || pending.generation !== result.generation) return;
    pending.result = result;
    this.scheduleOffloadFlush();
  }

  private scheduleOffloadFlush(delayMs = 300): void {
    if (this.closed || !this.session) return;
    this.clearOffloadFlushTimer();
    this.offloadFlushTimer = setTimeout(() => {
      this.offloadFlushTimer = null;
      this.flushPendingOffloadResult();
    }, delayMs);
  }

  private flushPendingOffloadResult(): void {
    if (this.closed || !this.session) return;
    if (this.modelTurnActive || this.userSpeechActive || Date.now() < this.userInputHoldUntil) {
      this.scheduleOffloadFlush(250);
      return;
    }

    const pending = Array.from(this.pendingOffloadCalls.values()).find(
      (entry) => entry.result && !entry.injected && !entry.terminalSent,
    );
    if (!pending?.result) return;

    const result = pending.result;
    pending.injected = true;
    this.pendingOffloadCalls.delete(pending.id);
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

  private holdUserInputBoundary(): void {
    this.userInputHoldUntil = Math.max(
      this.userInputHoldUntil,
      Date.now() + this.options.silenceDurationMs + 300,
    );
  }

  private clearOffloadFlushTimer(): void {
    if (this.offloadFlushTimer) {
      clearTimeout(this.offloadFlushTimer);
      this.offloadFlushTimer = null;
    }
  }

  private clearOffloadState(): void {
    this.clearOffloadFlushTimer();
    this.pendingOffloadCalls.clear();
    this.modelTurnActive = false;
    this.userSpeechActive = false;
    this.userInputHoldUntil = 0;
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
    this.clearOffloadState();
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
