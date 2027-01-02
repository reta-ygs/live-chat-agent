import { describe, expect, it, vi } from 'vitest';
import type { ResolvedOffloadSettings } from '../src/config.js';

const genaiMocks = vi.hoisted(() => ({
  generateContent: vi.fn(),
  constructorArgs: [] as unknown[],
}));

vi.mock('@google/genai', () => ({
  ThinkingLevel: {
    LOW: 'LOW',
    MEDIUM: 'MEDIUM',
    HIGH: 'HIGH',
  },
  GoogleGenAI: class {
    models = { generateContent: genaiMocks.generateContent };
    constructor(options: unknown) {
      genaiMocks.constructorArgs.push(options);
    }
  },
}));

import { createOffloadBackendRunner } from '../src/offload/backend.js';

function geminiSettings(overrides: Partial<ResolvedOffloadSettings> = {}): ResolvedOffloadSettings {
  return {
    enabled: true,
    provider: 'auto',
    backendProvider: 'gemini',
    backendModel: 'gemini-test',
    credential: 'gemini-key',
    reasoningEffort: 'high',
    webSearch: true,
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe('createOffloadBackendRunner Gemini backend', () => {
  it('uses Gemini thinking config and optional native Google Search', async () => {
    genaiMocks.generateContent.mockReset();
    genaiMocks.constructorArgs.length = 0;
    genaiMocks.generateContent.mockResolvedValue({ text: '整理結果' });
    const signal = new AbortController().signal;

    const runner = createOffloadBackendRunner(geminiSettings());
    await expect(runner('比較検討して', signal)).resolves.toBe('整理結果');

    expect(genaiMocks.constructorArgs[0]).toEqual({ apiKey: 'gemini-key' });
    expect(genaiMocks.generateContent).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gemini-test',
      contents: '比較検討して',
      config: expect.objectContaining({
        abortSignal: signal,
        thinkingConfig: { thinkingLevel: 'HIGH' },
        tools: [{ googleSearch: {} }],
      }),
    }));
  });

  it('omits Google Search when disabled and sanitizes SDK failures', async () => {
    genaiMocks.generateContent.mockReset();
    genaiMocks.generateContent.mockRejectedValue(new Error('sdk secret detail'));
    const runner = createOffloadBackendRunner(geminiSettings({ webSearch: false, reasoningEffort: 'low' }));

    await expect(runner('調べて', new AbortController().signal)).rejects.toThrow('Gemini offload backend request failed.');
    await expect(runner('調べて', new AbortController().signal)).rejects.not.toThrow('sdk secret detail');
    const params = genaiMocks.generateContent.mock.calls[0][0];
    expect(params.config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(params.config.tools).toBeUndefined();
  });
});
