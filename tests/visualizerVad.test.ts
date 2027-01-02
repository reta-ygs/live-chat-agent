import { describe, expect, it } from 'vitest';
import { SpeechSegmenter } from '../src/visualizer/vad.js';

function tone(samples: number, amplitude: number): Int16Array {
  return new Int16Array(samples).fill(amplitude);
}

describe('SpeechSegmenter', () => {
  it('emits a segment after one second of trailing silence', () => {
    const vad = new SpeechSegmenter({ sampleRate: 16000, silenceMs: 1000, minSpeechMs: 300 });
    const frame = tone(320, 2000);
    const silence = tone(320, 0);
    let segments = [];
    for (let i = 0; i < 20; i++) segments.push(...vad.push(frame));
    expect(segments).toHaveLength(0);
    for (let i = 0; i < 49; i++) segments.push(...vad.push(silence));
    expect(segments).toHaveLength(0);
    segments.push(...vad.push(silence));
    expect(segments).toHaveLength(1);
    expect(segments[0].durationMs).toBeGreaterThan(1000);
    expect(segments[0].pcm.length % 2).toBe(0);
    expect(Number.isNaN(Date.parse(segments[0].startedAt))).toBe(false);
  });

  it('drops short noise bursts below the minimum speech duration', () => {
    const vad = new SpeechSegmenter({ sampleRate: 16000, minSpeechMs: 400 });
    for (let i = 0; i < 5; i++) expect(vad.push(tone(320, 2000))).toEqual([]);
    for (let i = 0; i < 50; i++) vad.push(tone(320, 0));
    expect(vad.flush()).toEqual([]);
  });

  it('forces a segment at the maximum speech duration and flushes trailing speech', () => {
    const vad = new SpeechSegmenter({ sampleRate: 16000, maxSpeechMs: 1000, minSpeechMs: 100 });
    let segments = [];
    for (let i = 0; i < 50; i++) segments.push(...vad.push(tone(320, 1800)));
    expect(segments).toHaveLength(1);
    for (let i = 0; i < 10; i++) vad.push(tone(320, 1800));
    expect(vad.flush()).toHaveLength(1);
  });
});
