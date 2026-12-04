import { describe, expect, it } from 'vitest';
import { buildSystemInstruction, loadConfig, resolveVoiceForProvider } from '../src/config.js';

describe('loadConfig', () => {
  it('requires at least one AI provider key', () => {
    expect(() => loadConfig({})).toThrow(/GEMINI_API_KEY or OPENAI_API_KEY/);
  });

  it('defaults to gemini when GEMINI_API_KEY is set', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'test-key' });
    expect(cfg.defaultProvider).toBe('gemini');
    expect(cfg.geminiModel).toBe('gemini-4-live');
    expect(cfg.defaultGeminiVoice).toBe('Aoede');
    expect(cfg.port).toBe(8080);
  });

  it('falls back to openai when only OPENAI_API_KEY is set', () => {
    const cfg = loadConfig({ OPENAI_API_KEY: 'sk-test' });
    expect(cfg.defaultProvider).toBe('openai');
    expect(cfg.openaiModel).toBe('gpt-realtime');
    expect(cfg.defaultOpenaiVoice).toBe('marin');
  });

  it('resolves valid voices and falls back to default on invalid voice', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'test-key', OPENAI_API_KEY: 'sk-test' });
    expect(resolveVoiceForProvider('gemini', 'Puck', cfg)).toBe('Puck');
    expect(resolveVoiceForProvider('gemini', 'unknown', cfg)).toBe('Aoede');
    expect(resolveVoiceForProvider('openai', 'alloy', cfg)).toBe('alloy');
    expect(resolveVoiceForProvider('openai', 'unknown', cfg)).toBe('marin');
  });

  it('appends custom prompt to mode preset', () => {
    const prompt = buildSystemInstruction('facilitator', '設計レビュー');
    expect(prompt).toContain('ファシリテーター');
    expect(prompt).toContain('設計レビュー');
  });
});
