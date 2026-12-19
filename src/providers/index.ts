import { GeminiDuplexSession } from './geminiDuplexSession.js';
import type { VoiceProvider } from '../config.js';
import { GeminiLiveSession } from './geminiLiveSession.js';
import { OpenAILiveSession } from './openaiLiveSession.js';
import { OpenAIRealtimeSession } from './openaiRealtimeSession.js';
import type { RealtimeProvider, RealtimeProviderOptions } from './types.js';

export function createRealtimeProvider(
  provider: VoiceProvider,
  options: RealtimeProviderOptions,
): RealtimeProvider {
  if (provider === 'openai-live') return new OpenAILiveSession(options);
  if (provider === 'openai') {
    return new OpenAIRealtimeSession(options);
  }
  if (provider === 'gemini-duplex') return new GeminiDuplexSession(options);
  return new GeminiLiveSession(options);
}

export type { AudioSampleRate, RealtimeProvider, RealtimeProviderOptions } from './types.js';
