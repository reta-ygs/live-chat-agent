import WebSocket from 'ws';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

const SESSION_TIMEOUT_MS = 15_000;

export class OpenAILiveSession implements RealtimeProvider {
  readonly provider = 'openai-live' as const;
  readonly inputSampleRate = 24000 as const;
  readonly supportsVideoFrames = false;

  private socket?: WebSocket;
  private state: 'idle' | 'starting' | 'ready' | 'closing' | 'closed' = 'idle';
  private timer?: NodeJS.Timeout;
  private rejectStart?: (error: Error) => void;

  constructor(private readonly options: RealtimeProviderOptions) {}

  async connect(): Promise<void> {
    if (this.state !== 'idle') throw new Error('GPT-Live session already used.');
    const socket = new WebSocket('wss://api.openai.com/v1/live/sessions', {
      headers: { Authorization: `Bearer ${this.options.apiKey}` },
      handshakeTimeout: SESSION_TIMEOUT_MS,
      perMessageDeflate: false,
    });
    this.socket = socket;
    this.state = 'starting';
    await new Promise<void>((resolve, reject) => {
      this.rejectStart = reject;
      this.timer = setTimeout(() => this.finish('GPT-Live setup timed out.'), SESSION_TIMEOUT_MS);
      socket.on('error', () => this.finish('GPT-Live connection failed.'));
      socket.on('close', code => this.finish(`GPT-Live disconnected (${code}).`));
      socket.on('open', () => {
        if (this.state !== 'starting') return;
        const { model, voice, systemInstruction, speechEagerness } = this.options;
        this.send({
          type: 'session.start',
          session: {
            model,
            store: false,
            instructions: [
              systemInstruction,
              '音声のみで参加しています。',
              '参加者同士の会話を自分への質問と取り違えないでください。',
              '参加者が話し始めたら、文の途中でもすぐに話すのをやめ、最後まで聞いてください。',
              '訂正や話題の変更があったら、古い回答や遅れて届いた結果を読み上げず、直近の話題を優先してください。',
              '議論の要約や複雑な推論が必要な場合はバックエンドに依頼してください。',
            ].join('\n'),
            speech_eagerness: speechEagerness ?? 'medium',
            audio: {
              format: { type: 'audio/pcm', rate: this.inputSampleRate },
              output: { voice },
            },
            delegation: {
              type: 'responses',
              responses: {
                model: 'gpt-6-luna',
                instructions: systemInstruction,
              },
            },
          },
        });
      });
      socket.on('message', data => {
        if (this.state === 'closed') return;
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return this.finish('Invalid GPT-Live event.');
        }
        switch (event?.type) {
          case 'session.started':
            if (this.state !== 'starting') return;
            clearTimeout(this.timer);
            this.rejectStart = undefined;
            this.state = 'ready';
            resolve();
            break;
          case 'session.output_audio.delta':
            if (!this.isOpen()) return;
            if (typeof event.delta !== 'string') return this.finish('Invalid GPT-Live audio.');
            this.options.onAudio(Buffer.from(event.delta, 'base64'));
            break;
          case 'error':
            this.finish('GPT-Live rejected the request.');
            break;
          case 'session.closed':
            this.finish('GPT-Live session ended.');
            break;
        }
      });
    });
  }

  private send(event: object): void {
    this.socket?.send(JSON.stringify(event));
  }

  sendAudioPcm(pcm: Buffer): void {
    if (!this.isOpen() || !pcm.length) return;
    this.send({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
  }

  sendText(): void {
    throw new Error('GPT-Live is configured for audio only.');
  }

  isOpen(): boolean {
    return this.state === 'ready' && this.socket?.readyState === WebSocket.OPEN;
  }

  close(): void {
    if (this.state === 'closing' || this.state === 'closed') return;
    if (!this.isOpen()) return this.finish('GPT-Live setup cancelled.');
    this.state = 'closing';
    this.timer = setTimeout(() => this.finish('GPT-Live close timed out.'), SESSION_TIMEOUT_MS);
    this.send({ type: 'session.close' });
  }

  private finish(reason: string): void {
    if (this.state === 'closed') return;
    const notify = this.state === 'ready';
    this.state = 'closed';
    clearTimeout(this.timer);
    this.rejectStart?.(new Error(reason));
    this.rejectStart = undefined;
    this.socket?.close();
    this.socket = undefined;
    if (notify) this.options.onClose?.(reason);
  }
}
