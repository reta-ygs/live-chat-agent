import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { ResolvedOffloadSettings } from '../config.js';

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

const BACKEND_SYSTEM_INSTRUCTION = [
  'あなたは音声会議に参加しているフロント AI の裏側で動く、深い思考・調査エンジンです。',
  '依頼された論点を整理し、必要に応じて比較・推論・最新情報の確認を行ってください。',
  '出力はフロント AI が音声会話へ織り込みやすいように、日本語で簡潔な要点中心にしてください。',
  '秘密情報や個人情報を推測・補完せず、不確かな点は不確かだと明示してください。',
].join('\n');

type BackendRunner = (prompt: string, signal: AbortSignal) => Promise<string>;

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error instanceof DOMException && error.name === 'AbortError' ||
    error instanceof Error && error.name === 'AbortError';
}

function extractOpenAIText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const response = payload as {
    output_text?: unknown;
    output?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: unknown }>;
    }>;
  };
  if (typeof response.output_text === 'string' && response.output_text.trim()) {
    return response.output_text.trim();
  }
  const chunks: string[] = [];
  for (const item of response.output ?? []) {
    if (item.type !== 'message') continue;
    for (const content of item.content ?? []) {
      if (content.type === 'output_text' && typeof content.text === 'string') {
        chunks.push(content.text);
      }
    }
  }
  return chunks.join('\n').trim();
}

async function runGeminiBackend(
  settings: ResolvedOffloadSettings,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  if (typeof settings.credential !== 'string') {
    throw new Error('Gemini offload backend is unavailable.');
  }
  const ai = new GoogleGenAI({ apiKey: settings.credential });
  const thinkingLevel = {
    low: ThinkingLevel.LOW,
    medium: ThinkingLevel.MEDIUM,
    high: ThinkingLevel.HIGH,
  }[settings.reasoningEffort];
  try {
    const response = await ai.models.generateContent({
      model: settings.backendModel ?? '',
      contents: prompt,
      config: {
        abortSignal: signal,
        systemInstruction: BACKEND_SYSTEM_INSTRUCTION,
        thinkingConfig: { thinkingLevel },
        tools: settings.webSearch ? [{ googleSearch: {} }] : undefined,
      },
    });
    const text = response.text?.trim();
    if (!text) throw new Error('empty response');
    return text;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    throw new Error('Gemini offload backend request failed.');
  }
}

async function runOpenAIBackend(
  settings: ResolvedOffloadSettings,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  if (!settings.credential) {
    throw new Error('OpenAI offload backend is unavailable.');
  }
  try {
    const apiKey = typeof settings.credential === 'function' ? await settings.credential() : settings.credential;
    const response = await fetch(OPENAI_RESPONSES_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: settings.backendModel,
        store: false,
        instructions: BACKEND_SYSTEM_INSTRUCTION,
        input: prompt,
        reasoning: { effort: settings.reasoningEffort },
        tools: settings.webSearch ? [{ type: 'web_search' }] : undefined,
      }),
    });
    if (!response.ok) {
      throw new Error(`OpenAI offload backend request failed (HTTP ${response.status}).`);
    }
    const text = extractOpenAIText(await response.json());
    if (!text) throw new Error('OpenAI offload backend returned no text.');
    return text;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (error instanceof Error && error.message.startsWith('OpenAI offload backend')) throw error;
    throw new Error('OpenAI offload backend request failed.');
  }
}

export function createOffloadBackendRunner(settings: ResolvedOffloadSettings): BackendRunner {
  if (!settings.enabled || !settings.backendProvider || !settings.backendModel || !settings.credential) {
    throw new Error('Offload backend is not configured.');
  }
  return settings.backendProvider === 'openai'
    ? (prompt, signal) => runOpenAIBackend(settings, prompt, signal)
    : (prompt, signal) => runGeminiBackend(settings, prompt, signal);
}
