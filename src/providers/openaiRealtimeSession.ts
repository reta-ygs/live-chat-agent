import WebSocket, { type RawData } from 'ws';
import {
  CANCEL_OFFLOAD_TOOL_NAME,
  OFFLOAD_TOOL_NAME,
  type OffloadResult,
} from '../offload/types.js';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime';
const CONNECT_TIMEOUT_MS = 15_000;

interface PendingOffloadFunctionCall {
  callId: string;
  request: string;
  cancel: boolean;
}

interface OpenAIRealtimeServerEvent {
  type?: string;
  delta?: string;
  arguments?: string;
  call_id?: string;
  name?: string;
  response_id?: string;
  response?: {
    id?: string;
    status?: string;
  };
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
  private userSpeaking = false;
  private activeResponse = false;
  private responseCreatePending = false;
  private responseCreateQueued = false;
  private readonly pendingFunctionCalls = new Map<string, PendingOffloadFunctionCall[]>();
  private pendingOffload: OffloadResult | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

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
            ...(this.options.offload
              ? {
                  tools: [
                    {
                      type: 'function',
                      name: OFFLOAD_TOOL_NAME,
                      description:
                        '深い推論、複雑な比較検討、最新情報の調査が必要なときに、バックエンド LLM へ非同期で依頼する。会話は継続すること。',
                      parameters: {
                        type: 'object',
                        properties: {
                          request: {
                            type: 'string',
                            description: 'バックエンドで検討・調査する論点と必要なコンテキスト。',
                          },
                        },
                        required: ['request'],
                      },
                    },
                    {
                      type: 'function',
                      name: CANCEL_OFFLOAD_TOOL_NAME,
                      description: '話題が変わった、またはユーザーが中止を求めたときに、進行中の思考オフロードをキャンセルする。',
                      parameters: {
                        type: 'object',
                        properties: {},
                      },
                    },
                  ],
                  tool_choice: 'auto',
                }
              : {}),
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
          this.responseCreatePending = false;
          this.scheduleOffloadFlush();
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
        this.options.offload?.cancel(undefined, 'closed');
        this.clearFlushTimer();
        this.pendingOffload = null;
        this.responseCreatePending = false;
        this.responseCreateQueued = false;
        this.pendingFunctionCalls.clear();
        this.activeResponse = false;
        this.userSpeaking = false;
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
        this.userSpeaking = true;
        this.clearFlushTimer();
        if (this.options.allowInterruption) {
          this.options.onInterrupted();
        }
        return;
      }
      case 'input_audio_buffer.speech_stopped': {
        this.userSpeaking = false;
        this.flushQueuedResponseCreate();
        this.scheduleOffloadFlush();
        return;
      }
      case 'response.created': {
        this.responseCreatePending = false;
        this.activeResponse = true;
        return;
      }
      case 'response.done': {
        this.activeResponse = false;
        this.dispatchCompletedFunctionCalls(event);
        this.flushQueuedResponseCreate();
        this.scheduleOffloadFlush();
        return;
      }
      case 'response.cancelled':
      case 'response.failed': {
        this.activeResponse = false;
        this.discardPendingFunctionCalls(event);
        this.flushQueuedResponseCreate();
        this.scheduleOffloadFlush();
        return;
      }
      case 'response.function_call_arguments.done': {
        this.handleFunctionCallDone(event);
        return;
      }
    }
  }

  private handleFunctionCallDone(event: OpenAIRealtimeServerEvent): void {
    if (!this.options.offload || !event.call_id || !event.response_id) return;

    const cancel = this.isCancelToolCall(event);
    if (!cancel && !this.isOffloadToolCall(event)) return;
    let request = '';
    if (!cancel) {
      try {
        const args = event.arguments ? JSON.parse(event.arguments) as { request?: unknown } : {};
        request = typeof args.request === 'string' ? args.request : '';
      } catch {
        request = '';
      }
    }
    const pending = this.pendingFunctionCalls.get(event.response_id) ?? [];
    pending.push({ callId: event.call_id, request, cancel });
    this.pendingFunctionCalls.set(event.response_id, pending);
  }

  private dispatchCompletedFunctionCalls(event: OpenAIRealtimeServerEvent): void {
    const responseId = event.response?.id ?? event.response_id;
    if (!responseId) return;
    const pending = this.pendingFunctionCalls.get(responseId);
    this.pendingFunctionCalls.delete(responseId);
    if (!pending?.length || event.response?.status !== 'completed') return;

    for (const call of pending) {
      this.executeFunctionCall(call);
    }
    this.requestResponse();
  }

  private discardPendingFunctionCalls(event: OpenAIRealtimeServerEvent): void {
    const responseId = event.response?.id ?? event.response_id;
    if (responseId) this.pendingFunctionCalls.delete(responseId);
  }

  private executeFunctionCall(call: PendingOffloadFunctionCall): void {
    if (!this.options.offload) return;
    if (call.cancel) {
      this.pendingOffload = null;
      this.options.offload.cancel();
      this.sendFunctionOutput(call.callId, {
        status: 'cancelled',
        message: '進行中の思考・調査はキャンセルしました。',
      });
      return;
    }

    this.pendingOffload = null;
    const started = this.options.offload.start(call.request, call.callId);
    this.sendFunctionOutput(call.callId, {
      status: started.accepted ? 'accepted' : 'error',
      message: started.message,
    });
  }

  private isOffloadToolCall(event: OpenAIRealtimeServerEvent): boolean {
    return this.eventName(event) === OFFLOAD_TOOL_NAME;
  }

  private isCancelToolCall(event: OpenAIRealtimeServerEvent): boolean {
    return this.eventName(event) === CANCEL_OFFLOAD_TOOL_NAME;
  }

  private eventName(event: OpenAIRealtimeServerEvent): string {
    return event.name ?? '';
  }

  private sendFunctionOutput(callId: string, output: Record<string, unknown>): void {
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(output),
      },
    });
  }

  deliverOffloadResult(result: OffloadResult): void {
    if (this.closed) return;
    if (this.pendingOffload && this.pendingOffload.generation > result.generation) return;
    this.pendingOffload = result;
    this.scheduleOffloadFlush(0);
  }

  private scheduleOffloadFlush(delayMs = 300): void {
    if (!this.pendingOffload || this.closed) return;
    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushOffloadResult();
    }, delayMs);
  }

  private flushOffloadResult(): void {
    if (!this.pendingOffload || this.closed || this.userSpeaking || this.activeResponse || this.responseCreatePending || !this.isOpen()) return;
    const result = this.pendingOffload;
    this.pendingOffload = null;
    const text = result.outcome === 'completed'
      ? [
          '内部システム通知: バックエンドの思考・調査が完了しました。',
          result.text,
          'この結果を、会話の流れを遮らない自然なタイミングで、音声向けに簡潔に共有してください。話題が変わっている場合は読み上げず、必要な部分だけを文脈に織り込んでください。',
        ].join('\n')
      : [
          '内部システム通知: バックエンドの思考・調査に失敗しました。',
          result.text,
          '必要に応じて、調査できなかったことだけを自然かつ簡潔に伝えてください。',
        ].join('\n');
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    });
    this.requestResponse();
  }

  private requestResponse(): void {
    if (!this.isOpen()) return;
    if (this.userSpeaking || this.activeResponse || this.responseCreatePending) {
      this.responseCreateQueued = true;
      return;
    }
    this.sendResponseCreateNow();
  }

  private flushQueuedResponseCreate(): void {
    if (!this.responseCreateQueued || this.userSpeaking || this.activeResponse || this.responseCreatePending || !this.isOpen()) return;
    this.responseCreateQueued = false;
    this.sendResponseCreateNow();
  }

  private sendResponseCreateNow(): void {
    if (!this.isOpen()) return;
    this.responseCreatePending = true;
    this.sendEvent({ type: 'response.create' });
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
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
    this.sendResponseCreateNow();
  }

  close(): void {
    if (this.closed) return;
    this.options.offload?.cancel(undefined, 'closed');
    this.clearFlushTimer();
    this.pendingOffload = null;
    this.responseCreatePending = false;
    this.responseCreateQueued = false;
    this.pendingFunctionCalls.clear();
    this.activeResponse = false;
    this.userSpeaking = false;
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
