import { describe, expect, it } from 'vitest';
import { buildSystemInstruction, loadConfig, resolveVoiceForProvider } from '../src/config.js';

describe('loadConfig', () => {
  it('requires at least one AI provider key', () => {
    expect(() => loadConfig({})).toThrow(/GEMINI_API_KEY or OPENAI_API_KEY/);
  });

  it('defaults to gemini and sets admin/public ports', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'test-key' });
    expect(cfg.defaultProvider).toBe('gemini');
    expect(cfg.geminiModel).toBe('gemini-live-1');
    expect(cfg.defaultGeminiVoice).toBe('Aoede');
    expect(cfg.adminPort).toBe(8080);
    expect(cfg.publicPort).toBe(8081);
    expect(cfg.publicBaseUrl).toBe('https://ai-meet.reta.dev');
    expect(cfg.r2).toBeUndefined();
    expect(cfg.visualizerGeminiTranscriptionModel).toBe('gemini-2.5-flash');
    expect(cfg.visualizerOpenaiTranscriptionModel).toBe('gpt-4o-mini-transcribe');
    expect(cfg.visualizerOpenaiAnalysisModel).toBe('gpt-4.1-mini');
    expect(cfg.visualizerUpdateDebounceMs).toBe(6000);
  });

  it('allows visualizer standard model names and debounce to be overridden', () => {
    const cfg = loadConfig({
      GEMINI_API_KEY: 'test-key',
      VISUALIZER_GEMINI_TRANSCRIBE_MODEL: 'gemini-custom-transcribe',
      VISUALIZER_GEMINI_ANALYSIS_MODEL: 'gemini-custom-analysis',
      VISUALIZER_OPENAI_TRANSCRIBE_MODEL: 'openai-custom-transcribe',
      VISUALIZER_OPENAI_ANALYSIS_MODEL: 'openai-custom-analysis',
      VISUALIZER_UPDATE_DEBOUNCE_MS: '8000',
    });
    expect(cfg.visualizerGeminiTranscriptionModel).toBe('gemini-custom-transcribe');
    expect(cfg.visualizerGeminiAnalysisModel).toBe('gemini-custom-analysis');
    expect(cfg.visualizerOpenaiTranscriptionModel).toBe('openai-custom-transcribe');
    expect(cfg.visualizerOpenaiAnalysisModel).toBe('openai-custom-analysis');
    expect(cfg.visualizerUpdateDebounceMs).toBe(8000);
  });

  it('parses optional R2 recording config when all keys are set', () => {
    const cfg = loadConfig({
      GEMINI_API_KEY: 'test-key',
      R2_ACCOUNT_ID: 'acc123',
      R2_BUCKET: 'my-bucket',
      R2_ACCESS_KEY_ID: 'key123',
      R2_SECRET_ACCESS_KEY: 'sec123',
    });
    expect(cfg.r2).toEqual({
      accountId: 'acc123',
      bucket: 'my-bucket',
      accessKeyId: 'key123',
      secretAccessKey: 'sec123',
      prefix: 'recordings',
    });
  });

  it('resolves valid voices and falls back to default on invalid voice', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'test-key', OPENAI_API_KEY: 'sk-test' });
    expect(resolveVoiceForProvider('gemini', 'Puck', cfg)).toBe('Puck');
    expect(resolveVoiceForProvider('gemini', 'unknown', cfg)).toBe('Aoede');
    expect(resolveVoiceForProvider('openai', 'alloy', cfg)).toBe('alloy');
    expect(resolveVoiceForProvider('openai', 'unknown', cfg)).toBe('marin');
  });

  it('keeps Live and Realtime voice choices and credentials separate from Gemini', () => {
    const cfg = loadConfig({ OPENAI_API_KEY: 'key', DEFAULT_PROVIDER: 'openai-live' });
    expect(cfg.defaultProvider).toBe('openai-live');
    expect(resolveVoiceForProvider('openai-live', 'marin', cfg)).toBe('harema');
    expect(resolveVoiceForProvider('openai', 'shida', cfg)).toBe('marin');
    expect(() => loadConfig({ GEMINI_API_KEY: 'key', DEFAULT_PROVIDER: 'openai-live' }))
      .toThrow('OPENAI_API_KEY');
  });

  it('parses OpenAI Realtime interruption preset and threshold defaults', () => {
    const defaults = loadConfig({ OPENAI_API_KEY: 'key' });
    expect(defaults.openaiInterruptPreset).toBe('backchannel');
    expect(defaults.openaiInterruptMs).toBe(800);
    expect(defaults.openaiSemanticEagerness).toBe('low');

    const custom = loadConfig({
      OPENAI_API_KEY: 'key',
      OPENAI_REALTIME_INTERRUPT_PRESET: 'immediate',
      OPENAI_REALTIME_INTERRUPT_MS: '950',
      OPENAI_REALTIME_EAGERNESS: 'medium',
    });
    expect(custom.openaiInterruptPreset).toBe('immediate');
    expect(custom.openaiInterruptMs).toBe(950);
    expect(custom.openaiSemanticEagerness).toBe('medium');

    const invalid = loadConfig({
      OPENAI_API_KEY: 'key',
      OPENAI_REALTIME_INTERRUPT_PRESET: 'unexpected',
      OPENAI_REALTIME_INTERRUPT_MS: '50',
      OPENAI_REALTIME_EAGERNESS: 'unexpected',
    });
    expect(invalid.openaiInterruptPreset).toBe('backchannel');
    expect(invalid.openaiInterruptMs).toBe(800);
    expect(invalid.openaiSemanticEagerness).toBe('low');
  });

  it('appends custom prompt to mode preset', () => {
    const prompt = buildSystemInstruction('facilitator', '設計レビュー');
    expect(prompt).toContain('ファシリテーター');
    expect(prompt).toContain('設計レビュー');
  });
});
