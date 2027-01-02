import type { OffloadBackendProvider } from '../config.js';
import type {
  OffloadResult,
  OffloadStartResult,
  OffloadStateSummary,
} from './types.js';

const MAX_OFFLOAD_REQUEST_CHARS = 12_000;

interface OffloadControllerOptions {
  provider: OffloadBackendProvider;
  model: string;
  timeoutMs: number;
  runBackend: (prompt: string, signal: AbortSignal) => Promise<string>;
  deliver: (result: OffloadResult) => void;
  onState?: (state: OffloadStateSummary) => void;
}

function abortError(): Error {
  const error = new Error('Offload task aborted.');
  error.name = 'AbortError';
  return error;
}

export class OffloadController {
  private generation = 0;
  private activeAbort: AbortController | null = null;
  private activeCallId: string | undefined;
  private readonly cancelledGenerations = new Set<number>();
  private state: OffloadStateSummary;

  constructor(private readonly options: OffloadControllerOptions) {
    this.state = {
      status: 'idle',
      generation: 0,
      provider: options.provider,
      model: options.model,
      updatedAt: new Date().toISOString(),
    };
    this.emit();
  }

  snapshot(): OffloadStateSummary {
    return { ...this.state };
  }

  start(request: string, callId?: string): OffloadStartResult {
    const prompt = request.trim();
    if (!prompt) {
      return { accepted: false, message: '思考オフロードの依頼内容が空です。' };
    }
    if (prompt.length > MAX_OFFLOAD_REQUEST_CHARS) {
      return { accepted: false, message: '思考オフロードの依頼が長すぎます。' };
    }

    if (this.activeAbort) {
      this.cancelledGenerations.add(this.generation);
      this.activeAbort.abort();
    }

    this.generation += 1;
    const generation = this.generation;
    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeCallId = callId;
    this.transition('thinking', generation, 'バックエンドで思考・調査を実行中');

    const timeoutError = new Error('Offload backend timed out.');
    timeoutError.name = 'OffloadTimeoutError';
    let timeout!: ReturnType<typeof setTimeout>;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(timeoutError);
      }, this.options.timeoutMs);
    });

    void (async () => {
      try {
        const text = await Promise.race([
          this.options.runBackend(prompt, controller.signal),
          timeoutPromise,
        ]);
        if (!this.isCurrent(generation)) return;
        this.activeAbort = null;
        this.transition('completed', generation, 'バックエンドの思考・調査が完了');
        this.deliver({ generation, callId, text, outcome: 'completed' });
      } catch (error) {
        if (!this.isCurrent(generation)) return;
        this.activeAbort = null;
        if (this.cancelledGenerations.has(generation)) {
          this.cancelledGenerations.delete(generation);
          return;
        }
        const timedOutFailure = timedOut || error === timeoutError;
        const detail = timedOutFailure
          ? 'バックエンドの思考・調査がタイムアウトしました'
          : 'バックエンドの思考・調査に失敗しました';
        this.transition('error', generation, detail);
        this.deliver({ generation, callId, text: detail, outcome: 'error' });
      } finally {
        clearTimeout(timeout);
        this.cancelledGenerations.delete(generation);
      }
    })();

    return {
      accepted: true,
      generation,
      message: '深い思考・調査をバックエンドへ依頼しました。完了まで会話を続けてください。',
    };
  }

  cancel(callId?: string, reason = 'cancelled'): void {
    if (!this.activeAbort || this.state.status !== 'thinking') return;
    if (callId && this.activeCallId && callId !== this.activeCallId) return;
    const generation = this.generation;
    this.cancelledGenerations.add(generation);
    this.activeAbort.abort();
    this.activeAbort = null;
    this.transition('cancelled', generation, reason === 'closed' ? 'セッション終了のため中断' : '思考・調査をキャンセル');
  }

  dispose(): void {
    this.cancel(undefined, 'closed');
  }

  private isCurrent(generation: number): boolean {
    return this.generation === generation && !this.cancelledGenerations.has(generation);
  }

  private deliver(result: OffloadResult): void {
    try {
      this.options.deliver(result);
    } catch {
      console.error('[Offload] Failed to deliver backend result.');
    }
  }

  private transition(status: OffloadStateSummary['status'], generation: number, detail: string): void {
    this.state = {
      status,
      generation,
      provider: this.options.provider,
      model: this.options.model,
      detail,
      updatedAt: new Date().toISOString(),
    };
    this.emit();
  }

  private emit(): void {
    this.options.onState?.({ ...this.state });
  }
}

export { abortError as createOffloadAbortError };
