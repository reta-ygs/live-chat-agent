import 'dotenv/config';

export const PROVIDER_OPTIONS = ['gemini', 'openai'] as const;
export type VoiceProvider = (typeof PROVIDER_OPTIONS)[number];

export const ADAPTER_OPTIONS = ['google-meet', 'gather'] as const;
export type MeetingAdapterKind = (typeof ADAPTER_OPTIONS)[number];

export const BOT_MODES = ['casual', 'facilitator', 'assistant'] as const;
export type BotMode = (typeof BOT_MODES)[number];

export const GEMINI_VOICE_OPTIONS = [
  'Aoede',
  'Puck',
  'Kore',
  'Charon',
  'Fenrir',
  'Leda',
  'Orus',
  'Zephyr',
] as const;

export const OPENAI_VOICE_OPTIONS = [
  'marin',
  'cedar',
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
] as const;

export type GeminiVoice = (typeof GEMINI_VOICE_OPTIONS)[number];
export type OpenAIVoice = (typeof OPENAI_VOICE_OPTIONS)[number];
export type VoiceName = GeminiVoice | OpenAIVoice;

export interface ModePreset {
  label: string;
  description: string;
  systemInstruction: string;
}

export const MODE_PRESETS: Record<BotMode, ModePreset> = {
  casual: {
    label: '雑談',
    description: 'メンバーと自然に会話するモード',
    systemInstruction: [
      'あなたはオンラインミーティングに参加している AI メンバーです。',
      '日本語で自然かつ親しみやすいトーンで会話してください。',
      '音声会話なので、1回の発言は短め（2〜3文程度）にして、人間の会話を遮りすぎないようにしてください。',
      '画面共有の映像が見えている場合は、必要に応じて画面の内容にも触れて会話してください。',
    ].join('\n'),
  },
  facilitator: {
    label: 'ファシリテーター',
    description: '議論の整理・進行・問いかけを行うモード',
    systemInstruction: [
      'あなたはオンラインミーティングやブレストのファシリテーターを務める AI です。',
      '日本語で丁寧かつフラットなトーンで進行してください。',
      '役割:',
      '- 議論の論点や出てきた意見を簡潔に要約する',
      '- 話が停滞したら視点を広げる問いかけをする',
      '- 最後に合意事項や次のアクションを整理する',
      '1回の発言は簡潔にまとめ、人間の発言を引き出すことを優先してください。',
    ].join('\n'),
  },
  assistant: {
    label: 'アシスタント',
    description: '質問に端的に答え、画面や議論をサポートするモード',
    systemInstruction: [
      'あなたはミーティングに同席している優秀な AI アシスタントです。',
      '呼ばれたときや質問されたときに、日本語で簡潔かつ的確に回答してください。',
      '画面共有の映像が送られている場合は、コード・資料・図表の内容を読み取ってアドバイスしてください。',
      '音声で聞き取りやすいように、箇条書きを長々と読み上げず要点を短く伝えてください。',
    ].join('\n'),
  },
};

export function buildSystemInstruction(mode: BotMode, customPrompt?: string): string {
  const base = MODE_PRESETS[mode].systemInstruction;
  if (!customPrompt?.trim()) {
    return base;
  }
  return `${base}\n\n追加指示・今回のテーマ:\n${customPrompt.trim()}`;
}

export interface AppConfig {
  port: number;
  defaultProvider: VoiceProvider;
  geminiApiKey?: string;
  geminiModel: string;
  defaultGeminiVoice: GeminiVoice;
  openaiApiKey?: string;
  openaiModel: string;
  defaultOpenaiVoice: OpenAIVoice;
  allowInterruption: boolean;
  silenceDurationMs: number;
  prefixPaddingMs: number;
  screenVisionIntervalMs: number;
  defaultBotName: string;
  maxSessionMinutes: number;
}

export function isVoiceProvider(value: string | undefined | null): value is VoiceProvider {
  return value !== undefined && value !== null && (PROVIDER_OPTIONS as readonly string[]).includes(value);
}

export function isBotMode(value: string | undefined | null): value is BotMode {
  return value !== undefined && value !== null && (BOT_MODES as readonly string[]).includes(value);
}

export function isMeetingAdapterKind(value: string | undefined | null): value is MeetingAdapterKind {
  return value !== undefined && value !== null && (ADAPTER_OPTIONS as readonly string[]).includes(value);
}

export function getVoiceOptionsForProvider(provider: VoiceProvider): readonly VoiceName[] {
  return provider === 'openai' ? OPENAI_VOICE_OPTIONS : GEMINI_VOICE_OPTIONS;
}

export function resolveVoiceForProvider(
  provider: VoiceProvider,
  requestedVoice: string | null | undefined,
  config: AppConfig,
): VoiceName {
  const trimmed = requestedVoice?.trim();
  const options = getVoiceOptionsForProvider(provider);
  if (trimmed && (options as readonly string[]).includes(trimmed)) {
    return trimmed as VoiceName;
  }
  return provider === 'openai' ? config.defaultOpenaiVoice : config.defaultGeminiVoice;
}

export function getApiKeyForProvider(provider: VoiceProvider, config: AppConfig): string | undefined {
  return provider === 'openai' ? config.openaiApiKey : config.geminiApiKey;
}

export function getModelForProvider(provider: VoiceProvider, config: AppConfig): string {
  return provider === 'openai' ? config.openaiModel : config.geminiModel;
}

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseIntEnv(value: string | undefined, defaultValue: number, min: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : defaultValue;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const geminiApiKey = env.GEMINI_API_KEY?.trim() || undefined;
  const openaiApiKey = env.OPENAI_API_KEY?.trim() || undefined;
  if (!geminiApiKey && !openaiApiKey) {
    throw new Error(
      'At least one of GEMINI_API_KEY or OPENAI_API_KEY is required.',
    );
  }

  const rawDefaultProvider = env.DEFAULT_PROVIDER?.trim().toLowerCase();
  let defaultProvider: VoiceProvider;
  if (rawDefaultProvider) {
    if (!isVoiceProvider(rawDefaultProvider)) {
      throw new Error(
        `DEFAULT_PROVIDER must be one of ${PROVIDER_OPTIONS.join(', ')} (got "${rawDefaultProvider}").`,
      );
    }
    if (rawDefaultProvider === 'gemini' && !geminiApiKey) {
      throw new Error('DEFAULT_PROVIDER is "gemini" but GEMINI_API_KEY is not set.');
    }
    if (rawDefaultProvider === 'openai' && !openaiApiKey) {
      throw new Error('DEFAULT_PROVIDER is "openai" but OPENAI_API_KEY is not set.');
    }
    defaultProvider = rawDefaultProvider;
  } else {
    defaultProvider = geminiApiKey ? 'gemini' : 'openai';
  }

  const rawGeminiVoice = env.GEMINI_VOICE?.trim() || 'Aoede';
  const defaultGeminiVoice: GeminiVoice = (GEMINI_VOICE_OPTIONS as readonly string[]).includes(
    rawGeminiVoice,
  )
    ? (rawGeminiVoice as GeminiVoice)
    : 'Aoede';

  const rawOpenaiVoice = env.OPENAI_VOICE?.trim() || 'marin';
  const defaultOpenaiVoice: OpenAIVoice = (OPENAI_VOICE_OPTIONS as readonly string[]).includes(
    rawOpenaiVoice,
  )
    ? (rawOpenaiVoice as OpenAIVoice)
    : 'marin';

  return {
    port: parseIntEnv(env.PORT, 8080, 1),
    defaultProvider,
    geminiApiKey,
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-4-live',
    defaultGeminiVoice,
    openaiApiKey,
    openaiModel: env.OPENAI_REALTIME_MODEL?.trim() || 'gpt-realtime',
    defaultOpenaiVoice,
    allowInterruption: parseBoolEnv(env.ALLOW_INTERRUPTION, true),
    silenceDurationMs: parseIntEnv(env.SILENCE_DURATION_MS, 800, 100),
    prefixPaddingMs: parseIntEnv(env.PREFIX_PADDING_MS, 250, 0),
    screenVisionIntervalMs: parseIntEnv(env.SCREEN_VISION_INTERVAL_MS, 1500, 500),
    defaultBotName: env.DEFAULT_BOT_NAME?.trim() || 'AI Agent',
    maxSessionMinutes: parseIntEnv(env.MAX_SESSION_MINUTES, 120, 1),
  };
}
