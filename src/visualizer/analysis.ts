import { GoogleGenAI } from '@google/genai';
import type { AppConfig, VoiceProvider } from '../config.js';
import type { ProviderCredential } from '../openaiCredential.js';
import { encodeWavPcm16 } from './audio.js';
import { extractJsonObject, type BoardSnapshot, type TranscriptEntry } from './board.js';

export type VisualizerBackend = 'gemini' | 'openai';

export interface BoardAnalysisInput {
  snapshot: BoardSnapshot;
  transcript: TranscriptEntry[];
  customPrompt?: string;
}

export interface VisualizerAnalyzer {
  readonly backend: VisualizerBackend;
  transcribe(pcm16kMono: Buffer, signal?: AbortSignal): Promise<string>;
  analyze(input: BoardAnalysisInput, signal?: AbortSignal): Promise<unknown>;
}

const REQUEST_TIMEOUT_MS = 30_000;

function requestSignal(external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (!external) return { signal: timeout, cleanup: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (timeout.aborted || external.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  timeout.addEventListener('abort', abort, { once: true });
  external.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      timeout.removeEventListener('abort', abort);
      external.removeEventListener('abort', abort);
    },
  };
}

function responseText(response: unknown): string {
  const value = response as {
    text?: string | (() => string);
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const direct = typeof value.text === 'function' ? value.text() : value.text;
  if (typeof direct === 'string' && direct.trim()) return direct;
  return (value.candidates ?? [])
    .flatMap(candidate => candidate.content?.parts ?? [])
    .map(part => part.text ?? '')
    .join('')
    .trim();
}

function analysisPrompt(input: BoardAnalysisInput): string {
  const current = input.snapshot;
  return [
    'あなたは日本語の会議をリアルタイムに整理する会話可視化エンジンです。音声応答はしません。',
    '以下の現在ボードと新しい発話をもとに、最新のボード全体を JSON だけで返してください。説明文・Markdown・コードフェンスは不要です。',
    '出力スキーマ:',
    '{',
    '  "topic": "会議の本題（未確定なら推定。240文字以内）",',
    '  "goal": "この会議で到達したいゴール（500文字以内）",',
    '  "deviation": {"status":"on_track|slightly_off|off_track","reason":"脱線判定の短い理由","hint":"本題へ戻る自然な声かけ例"},',
    '  "topics": [{"id":"安定した短いID","title":"トピック名","summary":"要点","status":"active|done|offtrack","speakers":["話者名"]}],',
    '  "decisions": ["決定事項"],',
    '  "questions": ["未回答の論点・質問"],',
    '  "unresolved": ["未解決事項・宿題"]',
    '}',
    'ルール:',
    '- 現在の本題がユーザー編集済みなら、明示的な話題転換がない限り維持してください。',
    '- topics は時系列順に最大12件、進行中を最後または active にしてください。',
    '- 脱線中でも雑談そのものを責めず、戻り方を具体的に書いてください。',
    '- 話者名は入力ラベルだけを使い、推測で個人を特定しないでください。',
    '- 文字起こしにない事実を足さないでください。',
    input.customPrompt ? `追加指示・今回のテーマ:\n${input.customPrompt}` : '',
    `現在の本題: ${current.topic || '(未設定)'}`,
    `現在のゴール: ${current.goal || '(未設定)'}`,
    `現在のボードJSON: ${JSON.stringify({
      goal: current.goal,
      deviation: current.deviation,
      topics: current.topics,
      decisions: current.decisions,
      questions: current.questions,
      unresolved: current.unresolved,
    })}`,
    `発話JSON: ${JSON.stringify(input.transcript)}`,
  ].filter(Boolean).join('\n\n');
}

async function resolveCredential(credential: ProviderCredential): Promise<string> {
  return typeof credential === 'function' ? await credential() : credential;
}


class GeminiVisualizerAnalyzer implements VisualizerAnalyzer {
  readonly backend = 'gemini' as const;
  private readonly ai: GoogleGenAI;

  constructor(
    apiKey: string,
    private readonly transcriptionModel: string,
    private readonly analysisModel: string,
  ) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async transcribe(pcm16kMono: Buffer, signal?: AbortSignal): Promise<string> {
    const wav = encodeWavPcm16(pcm16kMono, 16000);
    const request = requestSignal(signal);
    try {
      const response = await this.ai.models.generateContent({
        model: this.transcriptionModel,
        contents: [{
          role: 'user',
          parts: [
            { text: 'この日本語音声を話者の発話として正確に文字起こししてください。出力は文字起こし本文だけにしてください。' },
            { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } },
          ],
        }],
        config: { abortSignal: request.signal },
      });
      return responseText(response).trim();
    } finally {
      request.cleanup();
    }
  }

  async analyze(input: BoardAnalysisInput, signal?: AbortSignal): Promise<unknown> {
    const request = requestSignal(signal);
    try {
      const response = await this.ai.models.generateContent({
        model: this.analysisModel,
        contents: [{ role: 'user', parts: [{ text: analysisPrompt(input) }] }],
        config: {
          responseMimeType: 'application/json',
          abortSignal: request.signal,
        },
      });
      return extractJsonObject(responseText(response));
    } finally {
      request.cleanup();
    }
  }
}

class OpenAIVisualizerAnalyzer implements VisualizerAnalyzer {
  readonly backend = 'openai' as const;

  constructor(
    private readonly credential: ProviderCredential,
    private readonly transcriptionModel: string,
    private readonly analysisModel: string,
  ) {}

  private async apiKey(): Promise<string> {
    return await resolveCredential(this.credential);
  }

  async transcribe(pcm16kMono: Buffer, signal?: AbortSignal): Promise<string> {
    const wav = encodeWavPcm16(pcm16kMono, 16000);
    const form = new FormData();
    form.set('model', this.transcriptionModel);
    form.set('response_format', 'json');
    form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
    const request = requestSignal(signal);
    try {
      const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        redirect: 'error',
        signal: request.signal,
        headers: { Authorization: `Bearer ${await this.apiKey()}` },
        body: form,
      });
      if (!response.ok) throw new Error(`OpenAI transcription failed (${response.status}).`);
      const body = await response.json() as { text?: unknown };
      return typeof body.text === 'string' ? body.text.trim() : '';
    } finally {
      request.cleanup();
    }
  }

  async analyze(input: BoardAnalysisInput, signal?: AbortSignal): Promise<unknown> {
    const request = requestSignal(signal);
    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal: request.signal,
        headers: {
          Authorization: `Bearer ${await this.apiKey()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.analysisModel,
          messages: [
            { role: 'system', content: 'あなたは指定された JSON だけを返す会議可視化エンジンです。' },
            { role: 'user', content: analysisPrompt(input) },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.2,
        }),
      });
      if (!response.ok) throw new Error(`OpenAI board update failed (${response.status}).`);
      const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('OpenAI board update returned no JSON.');
      return extractJsonObject(content);
    } finally {
      request.cleanup();
    }
  }
}

export function visualizerBackendForProvider(provider: VoiceProvider): VisualizerBackend {
  return provider === 'openai' || provider === 'openai-live' ? 'openai' : 'gemini';
}

export function createVisualizerAnalyzer(
  backend: VisualizerBackend,
  credential: ProviderCredential,
  config: AppConfig,
): VisualizerAnalyzer {
  if (backend === 'openai') {
    return new OpenAIVisualizerAnalyzer(
      credential,
      config.visualizerOpenaiTranscriptionModel,
      config.visualizerOpenaiAnalysisModel,
    );
  }
  if (typeof credential !== 'string' || !credential) {
    throw new Error('Gemini credential is unavailable.');
  }
  return new GeminiVisualizerAnalyzer(
    credential,
    config.visualizerGeminiTranscriptionModel,
    config.visualizerGeminiAnalysisModel,
  );
}
