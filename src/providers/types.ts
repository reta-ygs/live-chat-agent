import type { OpenAIInterruptPreset, OpenAISemanticEagerness, VoiceProvider } from '../config.js';
import type { OffloadBridge, OffloadResult } from '../offload/types.js';

export type AudioSampleRate = 16000 | 24000;

export interface RealtimeProviderOptions {
  apiKey: string;
  model: string;
  voice: string;
  systemInstruction: string;
  speechEagerness?: 'low' | 'medium';
  allowInterruption: boolean;
  silenceDurationMs: number;
  prefixPaddingMs: number;
  openaiInterruptPreset?: OpenAIInterruptPreset;
  openaiInterruptMs?: number;
  openaiSemanticEagerness?: OpenAISemanticEagerness;
  onAudio: (pcm24kMono: Buffer) => void;
  onInterrupted: () => number | void;
  onClose?: (reason: string) => void;
  onError?: (error: unknown) => void;
  offload?: OffloadBridge;
}

export interface RealtimeProvider {
  readonly provider: VoiceProvider;
  readonly inputSampleRate: AudioSampleRate;
  readonly supportsVideoFrames: boolean;
  connect(): Promise<void>;
  sendAudioPcm(pcmMono: Buffer): void;
  sendVideoFrame?(jpegBuffer: Buffer): void;
  sendText(text: string): void;
  deliverOffloadResult?(result: OffloadResult): void;
  close(): void;
  isOpen(): boolean;
}
