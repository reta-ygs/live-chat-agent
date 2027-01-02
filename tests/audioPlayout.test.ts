import { afterEach, expect, it, vi } from 'vitest';
import type { AudioSource, AudioFrame } from '@livekit/rtc-node';
import { AudioPlayout } from '../src/livekit/audioPlayout.js';

vi.mock('@livekit/rtc-node', () => ({
  AudioFrame: class { constructor(readonly data: Int16Array) {} },
}));

function setup() {
  vi.useFakeTimers();
  let end = 0;
  const source = {
    get queuedDuration() { return Math.max(0, end - performance.now()); },
    captureFrame: vi.fn(async (_frame: AudioFrame) => {
      end = Math.max(performance.now(), end) + 20;
    }),
    clearQueue: vi.fn(() => { end = 0; }),
  };
  const player = new AudioPlayout();
  player.start(source as unknown as AudioSource);
  return { player, source };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('primes fragmented PCM, refills on demand and discards both queues on interruption', async () => {
  const { player, source } = setup();
  player.enqueue(Buffer.alloc(961, 1));
  await vi.advanceTimersByTimeAsync(10);
  expect(source.captureFrame).not.toHaveBeenCalled();
  player.enqueue(Buffer.alloc(960 * 6, 2));
  await vi.advanceTimersByTimeAsync(0);
  expect(source.queuedDuration).toBe(60);
  expect(source.captureFrame).toHaveBeenCalledTimes(3);
  expect(source.captureFrame.mock.calls[1][0].data[0]).toBe(513);
  await vi.advanceTimersByTimeAsync(19);
  expect(source.captureFrame).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(source.captureFrame).toHaveBeenCalledTimes(4);
  expect(source.queuedDuration).toBe(60);
  const queuedBeforeInterrupt = source.queuedDuration;
  const discardedMs = player.interrupt();
  expect(discardedMs).toBeGreaterThan(queuedBeforeInterrupt);
  expect(discardedMs).toBeGreaterThan(60);
  expect(source.queuedDuration).toBe(0);
  await vi.advanceTimersByTimeAsync(150);
  expect(source.captureFrame).toHaveBeenCalledTimes(4);
  player.enqueue(Buffer.alloc(960, 3));
  await vi.advanceTimersByTimeAsync(40);
  expect(source.captureFrame.mock.lastCall![0].data[0]).toBe(771);
  player.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps audio available despite uneven delivery and corrects the next refill deadline', async () => {
  const { player, source } = setup();
  player.enqueue(Buffer.alloc(960 * 3));
  await vi.advanceTimersByTimeAsync(0);
  for (const interval of [34, 6, 30, 10, 28, 12]) {
    await vi.advanceTimersByTimeAsync(interval);
    expect(source.queuedDuration).toBeGreaterThan(0);
    player.enqueue(Buffer.alloc(960));
    await vi.advanceTimersByTimeAsync(0);
    expect(source.queuedDuration).toBeLessThanOrEqual(60);
  }
  expect(source.captureFrame).toHaveBeenCalledTimes(9);
  expect(source.queuedDuration).toBe(60);
  player.stop();
});

it('serializes captures and never resumes stale audio after an outstanding capture', async () => {
  const { player, source } = setup();
  const pending = Promise.withResolvers<void>();
  source.captureFrame.mockReturnValueOnce(pending.promise);
  player.enqueue(Buffer.alloc(960 * 6, 1));
  await vi.advanceTimersByTimeAsync(100);
  expect(source.captureFrame).toHaveBeenCalledTimes(1);
  player.interrupt();
  player.enqueue(Buffer.alloc(960 * 4, 4));
  expect(source.captureFrame).toHaveBeenCalledTimes(1);
  pending.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(source.captureFrame).toHaveBeenCalledTimes(4);
  expect(source.captureFrame.mock.calls.slice(1).every(([f]) => f.data[0] === 1028)).toBe(true);
  player.stop();
  await vi.advanceTimersByTimeAsync(100);
  expect(source.captureFrame).toHaveBeenCalledTimes(4);
});

it('reports capture failures without disclosing the exception and continues delivery', async () => {
  const { player, source } = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  source.captureFrame.mockRejectedValueOnce(new Error('private details'));
  player.enqueue(Buffer.alloc(960 * 3));
  await vi.advanceTimersByTimeAsync(0);
  expect(warn).toHaveBeenCalledWith('[LiveKit] Audio frame capture failed');
  expect(source.captureFrame).toHaveBeenCalledTimes(3);
  player.stop();
  expect(info).toHaveBeenCalledWith('[LiveKit] Audio playout', expect.objectContaining({ errors: 1, sent: 2 }));
});
