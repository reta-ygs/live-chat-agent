import { describe, expect, it } from 'vitest';
import { detectAdapterKind } from '../src/adapters/types.js';

describe('detectAdapterKind', () => {
  it('detects Google Meet URLs', () => {
    expect(detectAdapterKind('https://meet.google.com/abc-defg-hij')).toBe('google-meet');
  });

  it('detects gather.town URLs', () => {
    expect(detectAdapterKind('https://app.gather.town/app/abc123/my-space')).toBe('gather');
  });

  it('rejects invalid URLs and unsupported protocols', () => {
    expect(() => detectAdapterKind('not-a-url')).toThrow(/Invalid meeting URL/);
    expect(() => detectAdapterKind('file:///etc/passwd')).toThrow(/Unsupported URL protocol/);
  });
});
