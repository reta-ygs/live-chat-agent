import WebSocket, { type RawData } from 'ws';
import {
  CANCEL_OFFLOAD_TOOL_NAME,
  OFFLOAD_TOOL_NAME,
  type OffloadResult,
} from '../offload/types.js';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

const OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime';
const CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_OPENAI_INTERRUPT_MS = 800;
const INPUT_RMS_THRESHOLD = 330;
const INPUT_GAP_RESET_MS = 160;
const OUTPUT_SAMPLE_RATE = 24000;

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
  item_id?: string;
  content_index?: number;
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
  private responseActive = false;
  private activeResponseId?: string;
  private playbackResponseId?: string;
  private readonly interruptedResponseIds = new Set<string>();
  private readonly truncatedResponseIds = new Set<string>();
  private readonly responseAudioMs = new Map<string, number>();
  private readonly responseItems = new Map<string, { itemId: string; contentIndex: number }>();
  private speechActive = false;
  private sustainedVoicedMs = 0;
  private sustainedInterruptTriggered = false;
  private lastInputAudioAt = 0;
  private userSpeaking = false;
  private responseCreatePending = false;
  private responseCreateQueued = false;
  private responseCreateTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingFunctionCalls = new Map<string, PendingOffloadFunctionCall[]>();
  private pendingOffload: OffloadResult | null = null;
  private offloadFlushTimer: ReturnType<typeof setTimeout> | null = null;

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
          `[OpenAI] Connected (model=${this.options.model}, voice=${this.options.voice}, interrupt=${this.options.allowInterruption}, preset=${this.interruptPreset()})`,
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
                turn_detection: this.buildTurnDetection(),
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
        this.resetSpeechMeasurement();
        this.clearOffloadRuntimeState();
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

  private interruptPreset() {
    return this.options.openaiInterruptPreset ?? 'backchannel';
  }

  private buildTurnDetection(): Record<string, unknown> {
    if (this.interruptPreset() === 'immediate') {
      return {
        type: 'server_vad',
        prefix_padding_ms: this.options.prefixPaddingMs,
        silence_duration_ms: this.options.silenceDurationMs,
        create_response: true,
        interrupt_response: this.options.allowInterruption,
      };
    }
    return {
      type: 'semantic_vad',
      eagerness: this.options.openaiSemanticEagerness ?? 'low',
      create_response: true,
      interrupt_response: false,
    };
  }

  private resetSpeechMeasurement(): void {
    this.speechActive = false;
    this.sustainedVoicedMs = 0;
    this.sustainedInterruptTriggered = false;
    this.lastInputAudioAt = 0;
  }

  private responseIdOf(event: OpenAIRealtimeServerEvent): string | undefined {
    return event.response_id ?? event.response?.id;
  }

  private measureSustainedSpeech(pcm24kMono: Buffer): void {
    if (!this.speechActive || this.sustainedInterruptTriggered) return;
    if (!this.options.allowInterruption || this.interruptPreset() === 'immediate') return;

    const now = Date.now();
    if (this.lastInputAudioAt !== 0 && now - this.lastInputAudioAt > INPUT_GAP_RESET_MS) {
      this.sustainedVoicedMs = 0;
    }
    this.lastInputAudioAt = now;

    const sampleCount = Math.floor(pcm24kMono.length / 2);
    if (sampleCount === 0) return;
    let energy = 0;
    for (let offset = 0; offset < sampleCount * 2; offset += 2) {
      const sample = pcm24kMono.readInt16LE(offset);
      energy += sample * sample;
    }
    if (energy / sampleCount < INPUT_RMS_THRESHOLD ** 2) {
      this.sustainedVoicedMs = 0;
      return;
    }

    this.sustainedVoicedMs += sampleCount * 1000 / this.inputSampleRate;
    const interruptMs = this.options.openaiInterruptMs ?? DEFAULT_OPENAI_INTERRUPT_MS;
    if (this.sustainedVoicedMs >= interruptMs) {
      this.sustainedInterruptTriggered = true;
      this.interruptResponse(true);
    }
  }

  private cancelActiveResponse(): void {
    if (!this.responseActive) return;
    const responseId = this.activeResponseId;
    this.sendEvent({
      type: 'response.cancel',
      ...(responseId ? { response_id: responseId } : {}),
    });
    this.responseActive = false;
    this.activeResponseId = undefined;
  }

  private truncateResponseAudio(responseId: string | undefined, discardedMs: number): void {
    if (!responseId || discardedMs <= 0 || this.truncatedResponseIds.has(responseId)) return;
    const totalMs = this.responseAudioMs.get(responseId);
    const item = this.responseItems.get(responseId);
    if (totalMs === undefined || !item) return;
    const audioEndMs = Math.max(0, Math.floor(totalMs - discardedMs));
    if (audioEndMs + 1 >= totalMs) return;
    this.truncatedResponseIds.add(responseId);
    this.sendEvent({
      type: 'conversation.item.truncate',
      item_id: item.itemId,
      content_index: item.contentIndex,
      audio_end_ms: audioEndMs,
    });
  }

  private interruptResponse(cancelActive: boolean): void {
    const targetResponseId = this.activeResponseId ?? this.playbackResponseId;
    if (targetResponseId) this.interruptedResponseIds.add(targetResponseId);
    if (cancelActive) this.cancelActiveResponse();
    const discardedMs = Math.max(0, Number(this.options.onInterrupted()) || 0);
    this.truncateResponseAudio(targetResponseId, discardedMs);
  }

  private handleEvent(event: OpenAIRealtimeServerEvent): void {
    switch (event.type) {
      case 'response.created': {
        this.responseCreatePending = false;
        this.responseActive = true;
        this.activeResponseId = this.responseIdOf(event);
        return;
      }
      case 'response.done':
      case 'response.completed':
      case 'response.cancelled': {
        const responseId = this.responseIdOf(event);
        if (!this.activeResponseId || !responseId || responseId === this.activeResponseId) {
          this.responseActive = false;
          this.activeResponseId = undefined;
        }
        if (event.type === 'response.done') {
          this.dispatchCompletedFunctionCalls(event);
        } else {
          this.discardPendingFunctionCalls(event);
        }
        this.flushQueuedResponseCreate();
        this.scheduleOffloadFlush();
        return;
      }
      case 'response.output_audio.delta':
      case 'response.audio.delta': {
        const responseId = event.response_id ?? this.activeResponseId;
        if (responseId && this.interruptedResponseIds.has(responseId)) return;
        this.responseActive = true;
        if (responseId) {
          this.activeResponseId = responseId;
          this.playbackResponseId = responseId;
          if (event.item_id) {
            this.responseItems.set(responseId, {
              itemId: event.item_id,
              contentIndex: event.content_index ?? 0,
            });
          }
        }
        if (event.delta) {
          const pcm = Buffer.from(event.delta, 'base64');
          if (responseId) {
            const durationMs = pcm.length / 2 * 1000 / OUTPUT_SAMPLE_RATE;
            this.responseAudioMs.set(responseId, (this.responseAudioMs.get(responseId) ?? 0) + durationMs);
          }
          this.options.onAudio(pcm);
        }
        return;
      }
      case 'input_audio_buffer.speech_started': {
        this.userSpeaking = true;
        this.clearOffloadFlushTimer();
        if (!this.options.allowInterruption) return;
        if (this.interruptPreset() === 'immediate') {
          this.interruptResponse(false);
        } else {
          this.speechActive = true;
          this.sustainedVoicedMs = 0;
          this.sustainedInterruptTriggered = false;
          this.lastInputAudioAt = 0;
        }
        return;
      }
      case 'input_audio_buffer.speech_stopped': {
        this.userSpeaking = false;
        this.resetSpeechMeasurement();
        this.scheduleQueuedResponseCreateFlush();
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
    const responseId = this.responseIdOf(event);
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
    const responseId = this.responseIdOf(event);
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
    this.clearOffloadFlushTimer();
    this.offloadFlushTimer = setTimeout(() => {
      this.offloadFlushTimer = null;
      this.flushOffloadResult();
    }, delayMs);
  }

  private flushOffloadResult(): void {
    if (!this.pendingOffload || this.closed || this.userSpeaking || this.responseActive || this.responseCreatePending || !this.isOpen()) return;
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
    if (this.userSpeaking || this.responseActive || this.responseCreatePending) {
      this.responseCreateQueued = true;
      return;
    }
    this.sendResponseCreateNow();
  }

  private flushQueuedResponseCreate(): void {
    if (!this.responseCreateQueued || this.userSpeaking || this.responseActive || this.responseCreatePending || !this.isOpen()) return;
    this.responseCreateQueued = false;
    this.sendResponseCreateNow();
  }

  private scheduleQueuedResponseCreateFlush(delayMs = 300): void {
    if (!this.responseCreateQueued || this.closed) return;
    if (this.responseCreateTimer) clearTimeout(this.responseCreateTimer);
    this.responseCreateTimer = setTimeout(() => {
      this.responseCreateTimer = null;
      this.flushQueuedResponseCreate();
    }, delayMs);
  }

  private sendResponseCreateNow(): void {
    if (!this.isOpen()) return;
    this.responseCreatePending = true;
    this.sendEvent({ type: 'response.create' });
  }

  private clearOffloadFlushTimer(): void {
    if (this.offloadFlushTimer) {
      clearTimeout(this.offloadFlushTimer);
      this.offloadFlushTimer = null;
    }
  }

  private clearOffloadRuntimeState(): void {
    this.clearOffloadFlushTimer();
    if (this.responseCreateTimer) {
      clearTimeout(this.responseCreateTimer);
      this.responseCreateTimer = null;
    }
    this.pendingOffload = null;
    this.responseCreatePending = false;
    this.responseCreateQueued = false;
    this.pendingFunctionCalls.clear();
    this.userSpeaking = false;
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
    this.measureSustainedSpeech(pcm24kMono);
    this.sendEvent({
      type: 'input_audio_buffer.append',
      audio: pcm24kMono.toString('base64'),
    });
  }

  sendText(text: string): void {
    if (!this.isOpen()) return;
    this.resetSpeechMeasurement();
    this.interruptResponse(true);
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
    this.resetSpeechMeasurement();
    this.clearOffloadRuntimeState();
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
