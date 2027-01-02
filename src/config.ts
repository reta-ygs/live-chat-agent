import 'dotenv/config';
import { loadOpenAICredential, type ProviderCredential } from './openaiCredential.js';

export const PROVIDER_OPTIONS = ['gemini', 'gemini-duplex', 'openai', 'openai-live'] as const;
export type VoiceProvider = (typeof PROVIDER_OPTIONS)[number];

export const OPENAI_INTERRUPT_PRESETS = ['backchannel', 'immediate'] as const;
export type OpenAIInterruptPreset = (typeof OPENAI_INTERRUPT_PRESETS)[number];

export const OPENAI_INTERRUPT_PRESET_INFO: Record<OpenAIInterruptPreset, { label: string; description: string }> = {
  backchannel: {
    label: '相槌で止めない',
    description: 'semantic VAD・eagerness low。発話が閾値以上続いたときだけ割り込みます。',
  },
  immediate: {
    label: '標準（即時割り込み）',
    description: '従来どおり server VAD の発話開始ですぐ割り込みます。',
  },
};

export const OPENAI_SEMANTIC_EAGERNESS_OPTIONS = ['low', 'medium', 'high', 'auto'] as const;
export type OpenAISemanticEagerness = (typeof OPENAI_SEMANTIC_EAGERNESS_OPTIONS)[number];

export const BOT_MODES = ['casual', 'facilitator', 'assistant', 'visualizer'] as const;
export type BotMode = (typeof BOT_MODES)[number];

export const RECORDING_FORMATS = ['mp4', 'ogg'] as const;
export type RecordingFormat = (typeof RECORDING_FORMATS)[number];

export const OFFLOAD_PROVIDERS = ['auto', 'gemini', 'openai'] as const;
export type OffloadProviderPreference = (typeof OFFLOAD_PROVIDERS)[number];
export type OffloadBackendProvider = Exclude<OffloadProviderPreference, 'auto'>;

export const OFFLOAD_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type OffloadReasoningEffort = (typeof OFFLOAD_REASONING_EFFORTS)[number];

export interface OffloadSettings {
  enabled: boolean;
  provider: OffloadProviderPreference;
  model?: string;
  reasoningEffort: OffloadReasoningEffort;
  webSearch: boolean;
}

export interface OffloadDefaults {
  enabled: boolean;
  provider: OffloadProviderPreference;
  geminiModel: string;
  openaiModel: string;
  reasoningEffort: OffloadReasoningEffort;
  webSearch: boolean;
  timeoutMs: number;
}

export interface ResolvedOffloadSettings {
  enabled: boolean;
  provider: OffloadProviderPreference;
  backendProvider?: OffloadBackendProvider;
  backendModel?: string;
  credential?: ProviderCredential;
  model?: string;
  reasoningEffort: OffloadReasoningEffort;
  webSearch: boolean;
  timeoutMs: number;
}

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

export const OPENAI_LIVE_VOICE_OPTIONS = ['harema', 'shida'] as const;

export type GeminiVoice = (typeof GEMINI_VOICE_OPTIONS)[number];
export type OpenAIVoice = (typeof OPENAI_VOICE_OPTIONS)[number];
export type VoiceName = GeminiVoice | OpenAIVoice | (typeof OPENAI_LIVE_VOICE_OPTIONS)[number];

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
  visualizer: {
    label: '会話可視化（無発話）',
    description: '音声では応答せず、話の流れ・脱線・決定事項をライブ表示するモード',
    systemInstruction: [
      'あなたは会議の会話をリアルタイムに整理する可視化エージェントです。',
      '音声では応答せず、会話の本題、トピック遷移、決定事項、未解決事項、脱線状況を簡潔な日本語で構造化してください。',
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

export interface R2RecordingConfig {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
}

export interface LeaderElectionConfig {
  enabled: boolean;
  leaseName: string;
  namespace?: string;
  identity?: string;
  leaseDurationSeconds: number;
  renewIntervalMs: number;
}

export interface AppConfig {
  adminPort: number;
  publicHost: string;
  publicPort: number;
  publicBaseUrl: string;
  leaderElection: LeaderElectionConfig;
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  defaultProvider: VoiceProvider;
  geminiApiKey?: string;
  geminiModel: string;
  defaultGeminiVoice: GeminiVoice;
  openaiCredential?: ProviderCredential;
  openaiModel: string;
  defaultOpenaiVoice: OpenAIVoice;
  visualizerGeminiTranscriptionModel: string;
  visualizerGeminiAnalysisModel: string;
  visualizerOpenaiTranscriptionModel: string;
  visualizerOpenaiAnalysisModel: string;
  visualizerUpdateDebounceMs: number;
  allowInterruption: boolean;
  silenceDurationMs: number;
  prefixPaddingMs: number;
  openaiInterruptPreset: OpenAIInterruptPreset;
  openaiInterruptMs: number;
  openaiSemanticEagerness: OpenAISemanticEagerness;
  screenVisionIntervalMs: number;
  defaultBotName: string;
  offload: OffloadDefaults;
  r2?: R2RecordingConfig;
}

export function isVoiceProvider(value: string | undefined | null): value is VoiceProvider {
  return value !== undefined && value !== null && (PROVIDER_OPTIONS as readonly string[]).includes(value);
}

export function isBotMode(value: string | undefined | null): value is BotMode {
  return value !== undefined && value !== null && (BOT_MODES as readonly string[]).includes(value);
}

export function isOpenAIInterruptPreset(value: string | undefined | null): value is OpenAIInterruptPreset {
  return value !== undefined && value !== null && (OPENAI_INTERRUPT_PRESETS as readonly string[]).includes(value);
}

function isOpenAISemanticEagerness(value: string): value is OpenAISemanticEagerness {
  return (OPENAI_SEMANTIC_EAGERNESS_OPTIONS as readonly string[]).includes(value);
}

export function isRecordingFormat(value: string | undefined | null): value is RecordingFormat {
  return value !== undefined && value !== null && (RECORDING_FORMATS as readonly string[]).includes(value);
}

export function supportsScreenVision(provider: VoiceProvider): boolean {
  return provider === 'gemini' || provider === 'gemini-duplex';
}

export function supportsTextInput(provider: VoiceProvider): boolean {
  return provider === 'gemini' || provider === 'openai';
}

export function supportsOffload(provider: VoiceProvider): boolean {
  return provider === 'gemini' || provider === 'openai';
}

export function isOffloadProvider(value: string | undefined | null): value is OffloadProviderPreference {
  return value !== undefined && value !== null && (OFFLOAD_PROVIDERS as readonly string[]).includes(value);
}

export function isOffloadReasoningEffort(value: string | undefined | null): value is OffloadReasoningEffort {
  return value !== undefined && value !== null && (OFFLOAD_REASONING_EFFORTS as readonly string[]).includes(value);
}

export function normalizeOffloadSettings(raw: unknown, defaults: OffloadDefaults): OffloadSettings {
  if (raw === undefined) {
    return {
      enabled: defaults.enabled,
      provider: defaults.provider,
      reasoningEffort: defaults.reasoningEffort,
      webSearch: defaults.webSearch,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid offload settings.');
  }
  const input = raw as Record<string, unknown>;
  const enabled = input.enabled === undefined ? undefined : input.enabled;
  const webSearch = input.webSearch === undefined ? undefined : input.webSearch;
  const modelValue = input.model === undefined ? undefined : input.model;
  if ((enabled !== undefined && typeof enabled !== 'boolean') ||
      (webSearch !== undefined && typeof webSearch !== 'boolean') ||
      (modelValue !== undefined && typeof modelValue !== 'string')) {
    throw new Error('Invalid offload settings.');
  }
  const provider = input.provider === undefined ? undefined : input.provider;
  if (provider !== undefined && (typeof provider !== 'string' || !isOffloadProvider(provider))) {
    throw new Error('Invalid offload provider.');
  }
  const reasoningEffort = input.reasoningEffort === undefined ? undefined : input.reasoningEffort;
  if (
    reasoningEffort !== undefined &&
    (typeof reasoningEffort !== 'string' || !isOffloadReasoningEffort(reasoningEffort))
  ) {
    throw new Error('Invalid offload reasoning effort.');
  }
  const model = typeof modelValue === 'string' ? modelValue.trim() || undefined : undefined;
  if ((model?.length ?? 0) > 200) throw new Error('Offload model is too long.');
  return {
    enabled: typeof enabled === 'boolean' ? enabled : defaults.enabled,
    provider: isOffloadProvider(provider as string) ? provider as OffloadProviderPreference : defaults.provider,
    model,
    reasoningEffort: isOffloadReasoningEffort(reasoningEffort as string)
      ? reasoningEffort as OffloadReasoningEffort
      : defaults.reasoningEffort,
    webSearch: typeof webSearch === 'boolean' ? webSearch : defaults.webSearch,
  };
}

export function resolveOffloadSettings(
  settings: OffloadSettings,
  frontProvider: VoiceProvider,
  config: AppConfig,
): ResolvedOffloadSettings {
  const base = {
    enabled: false,
    provider: settings.provider,
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    webSearch: settings.webSearch,
    timeoutMs: config.offload.timeoutMs,
  };
  if (!settings.enabled || !supportsOffload(frontProvider)) return base;
  const backendProvider: OffloadBackendProvider = settings.provider === 'auto'
    ? frontProvider === 'openai' ? 'openai' : 'gemini'
    : settings.provider;
  const credential = backendProvider === 'openai' ? config.openaiCredential : config.geminiApiKey;
  if (!credential) {
    throw new Error(`API key for offload backend "${backendProvider}" is not configured.`);
  }
  return {
    ...base,
    enabled: true,
    backendProvider,
    backendModel: settings.model?.trim() ||
      (backendProvider === 'openai' ? config.offload.openaiModel : config.offload.geminiModel),
    credential,
  };
}

function isOpenAI(provider: VoiceProvider): boolean {
  return provider === 'openai' || provider === 'openai-live';
}

export function getVoiceOptionsForProvider(provider: VoiceProvider): readonly VoiceName[] {
  if (provider === 'openai-live') return OPENAI_LIVE_VOICE_OPTIONS;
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
  if (provider === 'openai-live') return OPENAI_LIVE_VOICE_OPTIONS[0];
  return provider === 'openai' ? config.defaultOpenaiVoice : config.defaultGeminiVoice;
}

export function getProviderCredential(provider: VoiceProvider, config: AppConfig): ProviderCredential | undefined {
  return isOpenAI(provider) ? config.openaiCredential : config.geminiApiKey;
}

export function getModelForProvider(provider: VoiceProvider, config: AppConfig): string {
  if (provider === 'openai-live') return 'gpt-live-1.2';
  if (provider === 'gemini-duplex') return 'gemini-live-duplex-1';
  return provider === 'openai' ? config.openaiModel : config.geminiModel;
}

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseIntEnv(value: string | undefined, defaultValue: number, min: number, max = Number.POSITIVE_INFINITY): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : defaultValue;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const livekitUrl = env.LIVEKIT_URL?.trim() || '';
  const livekitApiKey = env.LIVEKIT_API_KEY?.trim() || '';
  const livekitApiSecret = env.LIVEKIT_API_SECRET?.trim() || '';

  const geminiApiKey = env.GEMINI_API_KEY?.trim() || undefined;
  const openaiCredential = loadOpenAICredential(env);
  if (!geminiApiKey && !openaiCredential) {
    throw new Error('Set GEMINI_API_KEY or OPENAI_API_KEY, or configure OpenAI workload identity.');
  }

  const rawDefaultProvider = env.DEFAULT_PROVIDER?.trim().toLowerCase();
  let defaultProvider: VoiceProvider;
  if (rawDefaultProvider) {
    if (!isVoiceProvider(rawDefaultProvider)) {
      throw new Error(
        `DEFAULT_PROVIDER must be one of ${PROVIDER_OPTIONS.join(', ')} (got "${rawDefaultProvider}").`,
      );
    }
    if (!isOpenAI(rawDefaultProvider) && !geminiApiKey) {
      throw new Error('Gemini requires GEMINI_API_KEY or GEMINI_SECRET_RESOURCE.');
    }
    if (isOpenAI(rawDefaultProvider) && !openaiCredential) {
      throw new Error(`DEFAULT_PROVIDER is "${rawDefaultProvider}" but neither OPENAI_API_KEY nor OpenAI workload identity is configured.`);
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

  const rawOffloadProvider = env.OFFLOAD_PROVIDER?.trim().toLowerCase() || 'auto';
  if (!isOffloadProvider(rawOffloadProvider)) {
    throw new Error(`OFFLOAD_PROVIDER must be one of ${OFFLOAD_PROVIDERS.join(', ')}.`);
  }
  const rawOffloadReasoning = env.OFFLOAD_REASONING_EFFORT?.trim().toLowerCase() || 'medium';
  if (!isOffloadReasoningEffort(rawOffloadReasoning)) {
    throw new Error(`OFFLOAD_REASONING_EFFORT must be one of ${OFFLOAD_REASONING_EFFORTS.join(', ')}.`);
  }

  const rawOpenaiInterruptPreset = env.OPENAI_REALTIME_INTERRUPT_PRESET?.trim().toLowerCase() || 'backchannel';
  const openaiInterruptPreset: OpenAIInterruptPreset = isOpenAIInterruptPreset(rawOpenaiInterruptPreset)
    ? rawOpenaiInterruptPreset
    : 'backchannel';
  const rawOpenaiSemanticEagerness = env.OPENAI_REALTIME_EAGERNESS?.trim().toLowerCase() || 'low';
  const openaiSemanticEagerness: OpenAISemanticEagerness = isOpenAISemanticEagerness(rawOpenaiSemanticEagerness)
    ? rawOpenaiSemanticEagerness
    : 'low';

  const r2AccountId = env.R2_ACCOUNT_ID?.trim();
  const r2Bucket = env.R2_BUCKET?.trim();
  const r2AccessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const r2SecretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const r2 =
    r2AccountId && r2Bucket && r2AccessKeyId && r2SecretAccessKey
      ? {
          accountId: r2AccountId,
          bucket: r2Bucket,
          accessKeyId: r2AccessKeyId,
          secretAccessKey: r2SecretAccessKey,
          prefix: (env.R2_PREFIX?.trim() || 'recordings').replace(/^\/+|\/+$/g, ''),
        }
      : undefined;

  return {
    adminPort: parseIntEnv(env.ADMIN_PORT ?? env.PORT, 8080, 1),
    publicHost: env.PUBLIC_HOST?.trim() || '127.0.0.1',
    publicPort: parseIntEnv(env.PUBLIC_PORT, 8081, 1),
    publicBaseUrl: (env.PUBLIC_BASE_URL?.trim() || 'https://ai-meet.reta.dev').replace(/\/+$/, ''),
    leaderElection: {
      enabled: parseBoolEnv(env.LEADER_ELECTION_ENABLED, false),
      leaseName: env.LEADER_ELECTION_LEASE_NAME?.trim() || 'live-chat-agent-leader',
      namespace: env.LEADER_ELECTION_NAMESPACE?.trim() || undefined,
      identity: env.LEADER_ELECTION_IDENTITY?.trim() || env.POD_NAME?.trim() || undefined,
      leaseDurationSeconds: parseIntEnv(env.LEADER_ELECTION_LEASE_DURATION_SECONDS, 10, 3),
      renewIntervalMs: parseIntEnv(env.LEADER_ELECTION_RENEW_INTERVAL_MS, 3000, 500),
    },
    livekitUrl,
    livekitApiKey,
    livekitApiSecret,
    defaultProvider,
    geminiApiKey,
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-live-1',
    defaultGeminiVoice,
    openaiCredential,
    openaiModel: env.OPENAI_REALTIME_MODEL?.trim() || 'gpt-realtime',
    defaultOpenaiVoice,
    visualizerGeminiTranscriptionModel: env.VISUALIZER_GEMINI_TRANSCRIBE_MODEL?.trim() || 'gemini-2.5-flash',
    visualizerGeminiAnalysisModel: env.VISUALIZER_GEMINI_ANALYSIS_MODEL?.trim() || 'gemini-2.5-flash',
    visualizerOpenaiTranscriptionModel: env.VISUALIZER_OPENAI_TRANSCRIBE_MODEL?.trim() || 'gpt-4o-mini-transcribe',
    visualizerOpenaiAnalysisModel: env.VISUALIZER_OPENAI_ANALYSIS_MODEL?.trim() || 'gpt-4.1-mini',
    visualizerUpdateDebounceMs: parseIntEnv(env.VISUALIZER_UPDATE_DEBOUNCE_MS, 6000, 1000),
    allowInterruption: parseBoolEnv(env.ALLOW_INTERRUPTION, true),
    silenceDurationMs: parseIntEnv(env.SILENCE_DURATION_MS, 800, 100),
    prefixPaddingMs: parseIntEnv(env.PREFIX_PADDING_MS, 250, 0),
    openaiInterruptPreset,
    openaiInterruptMs: parseIntEnv(env.OPENAI_REALTIME_INTERRUPT_MS, 800, 200, 5000),
    openaiSemanticEagerness,
    screenVisionIntervalMs: parseIntEnv(env.SCREEN_VISION_INTERVAL_MS, 1500, 500),
    defaultBotName: env.DEFAULT_BOT_NAME?.trim() || 'AI Agent',
    offload: {
      enabled: parseBoolEnv(env.OFFLOAD_ENABLED, false),
      provider: rawOffloadProvider,
      geminiModel: env.OFFLOAD_GEMINI_MODEL?.trim() || 'gemini-3.8-flash',
      openaiModel: env.OFFLOAD_OPENAI_MODEL?.trim() || 'gpt-6.3-astra',
      reasoningEffort: rawOffloadReasoning,
      webSearch: parseBoolEnv(env.OFFLOAD_WEB_SEARCH, true),
      timeoutMs: parseIntEnv(env.OFFLOAD_TIMEOUT_MS, 45_000, 5_000),
    },
    r2,
  };
}
