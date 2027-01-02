import type { OffloadBackendProvider } from '../config.js';

export const OFFLOAD_TOOL_NAME = 'offload_deep_thinking';
export const CANCEL_OFFLOAD_TOOL_NAME = 'cancel_deep_thinking';

export type OffloadStatus = 'idle' | 'thinking' | 'completed' | 'error' | 'cancelled';

export interface OffloadStateSummary {
  status: OffloadStatus;
  generation: number;
  provider?: OffloadBackendProvider;
  model?: string;
  detail?: string;
  updatedAt: string;
}

export interface OffloadStartResult {
  accepted: boolean;
  generation?: number;
  message: string;
}

export interface OffloadResult {
  generation: number;
  callId?: string;
  text: string;
  outcome: 'completed' | 'error';
}

export interface OffloadBridge {
  start(request: string, callId?: string): OffloadStartResult;
  cancel(callId?: string, reason?: string): void;
}

export function initialOffloadState(): OffloadStateSummary {
  return {
    status: 'idle',
    generation: 0,
    updatedAt: new Date().toISOString(),
  };
}
