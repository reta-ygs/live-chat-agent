import type { VoiceProvider } from '../config.js';
import { GeminiLiveSession } from './geminiLiveSession.js';
import { OpenAIRealtimeSession } from './openaiRealtimeSession.js';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

export function createRealtimeProvider(
  provider: VoiceProvider,
  options: RealtimeProviderOptions,
): RealtimeProvider {
  if (provider === 'openai') {
    return new OpenAIRealtimeSession(options);
  }
  return new GeminiLiveSession(options);
}

export type { AudioSampleRate, RealtimeProvider, RealtimeProviderOptions } from './types.js';
