import { describe, expect, it } from 'vitest';
import {
  buildSystemInstruction,
  loadConfig,
  normalizeOffloadSettings,
  resolveOffloadSettings,
  resolveVoiceForProvider,
} from '../src/config.js';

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

  it('parses offload defaults and validates enum-like environment values', () => {
    const cfg = loadConfig({
      GEMINI_API_KEY: 'gemini-key',
      OPENAI_API_KEY: 'openai-key',
      OFFLOAD_ENABLED: 'true',
      OFFLOAD_PROVIDER: 'openai',
      OFFLOAD_GEMINI_MODEL: 'gemini-test',
      OFFLOAD_OPENAI_MODEL: 'openai-test',
      OFFLOAD_REASONING_EFFORT: 'high',
      OFFLOAD_WEB_SEARCH: 'false',
      OFFLOAD_TIMEOUT_MS: '12000',
    });
    expect(cfg.offload).toEqual({
      enabled: true,
      provider: 'openai',
      geminiModel: 'gemini-test',
      openaiModel: 'openai-test',
      reasoningEffort: 'high',
      webSearch: false,
      timeoutMs: 12_000,
    });
    expect(() => loadConfig({ GEMINI_API_KEY: 'key', OFFLOAD_PROVIDER: 'anthropic' })).toThrow('OFFLOAD_PROVIDER');
    expect(() => loadConfig({ GEMINI_API_KEY: 'key', OFFLOAD_REASONING_EFFORT: 'maximum' })).toThrow('OFFLOAD_REASONING_EFFORT');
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

describe('offload settings', () => {
  it('uses environment defaults when a request omits offload and accepts per-agent overrides', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'gemini-key', OPENAI_API_KEY: 'openai-key' });
    const defaultsOnly = normalizeOffloadSettings(undefined, cfg.offload);
    expect(defaultsOnly).toMatchObject({
      enabled: false,
      provider: 'auto',
      reasoningEffort: 'medium',
      webSearch: true,
    });

    const overridden = normalizeOffloadSettings({
      enabled: true,
      provider: 'gemini',
      model: '  custom-model  ',
      reasoningEffort: 'low',
      webSearch: false,
    }, cfg.offload);
    expect(overridden).toEqual({
      enabled: true,
      provider: 'gemini',
      model: 'custom-model',
      reasoningEffort: 'low',
      webSearch: false,
    });
  });

  it('rejects malformed offload settings without weakening unknown future fields', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'gemini-key' });
    expect(() => normalizeOffloadSettings([], cfg.offload)).toThrow('Invalid offload settings');
    expect(() => normalizeOffloadSettings({ enabled: 'yes' }, cfg.offload)).toThrow('Invalid offload settings');
    expect(() => normalizeOffloadSettings({ provider: 'anthropic' }, cfg.offload)).toThrow('Invalid offload provider');
    expect(() => normalizeOffloadSettings({ reasoningEffort: 'max' }, cfg.offload)).toThrow('Invalid offload reasoning');
    expect(() => normalizeOffloadSettings({ model: 'x'.repeat(201) }, cfg.offload)).toThrow('too long');
  });

  it('matches backend provider to front provider in auto mode and resolves credentials', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'gemini-key', OPENAI_API_KEY: 'openai-key' });
    const settings = normalizeOffloadSettings({ enabled: true }, cfg.offload);

    expect(resolveOffloadSettings(settings, 'gemini', cfg)).toMatchObject({
      enabled: true,
      backendProvider: 'gemini',
      backendModel: 'gemini-3.8-flash',
      credential: 'gemini-key',
    });
    expect(resolveOffloadSettings(settings, 'openai', cfg)).toMatchObject({
      enabled: true,
      backendProvider: 'openai',
      backendModel: 'gpt-6.3-astra',
      credential: 'openai-key',
    });
  });

  it('keeps offload disabled for unsupported providers and when switched off', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'gemini-key', OPENAI_API_KEY: 'openai-key' });
    const enabled = normalizeOffloadSettings({ enabled: true }, cfg.offload);
    const disabled = normalizeOffloadSettings({ enabled: false }, cfg.offload);

    expect(resolveOffloadSettings(enabled, 'openai-live', cfg).enabled).toBe(false);
    expect(resolveOffloadSettings(enabled, 'gemini-duplex', cfg).enabled).toBe(false);
    expect(resolveOffloadSettings(disabled, 'gemini', cfg).enabled).toBe(false);
  });

  it('supports cross-provider overrides and fails closed when that credential is missing', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: 'gemini-key', OPENAI_API_KEY: 'openai-key' });
    const cross = normalizeOffloadSettings({ enabled: true, provider: 'openai', model: 'backend-custom' }, cfg.offload);
    expect(resolveOffloadSettings(cross, 'gemini', cfg)).toMatchObject({
      enabled: true,
      backendProvider: 'openai',
      backendModel: 'backend-custom',
      credential: 'openai-key',
    });

    const geminiOnly = loadConfig({ GEMINI_API_KEY: 'gemini-key' });
    expect(() => resolveOffloadSettings(cross, 'gemini', geminiOnly)).toThrow('offload backend "openai"');
  });
});
