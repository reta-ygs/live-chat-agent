import type { MeetingAdapterKind } from '../config.js';

export interface MeetingJoinOptions {
  url: string;
  botName: string;
  audioEnv: Record<string, string>;
}

export interface MeetingAdapter {
  readonly kind: MeetingAdapterKind;
  join(options: MeetingJoinOptions): Promise<void>;
  captureScreenshot(quality?: number): Promise<Buffer>;
  clickAt?(x: number, y: number): Promise<void>;
  pressKey?(key: string): Promise<void>;
  leave(): Promise<void>;
}

export function detectAdapterKind(rawUrl: string): MeetingAdapterKind {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid meeting URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: "${parsed.protocol}"`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'meet.google.com') {
    return 'google-meet';
  }
  if (host === 'gather.town' || host.endsWith('.gather.town')) {
    return 'gather';
  }
  // Default to gather adapter for custom-domain Gather instances
  return 'gather';
}
