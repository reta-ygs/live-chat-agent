import { afterEach, describe, expect, it, vi } from 'vitest';

const geminiMocks = vi.hoisted(() => ({
  generateContent: vi.fn(),
  constructorArgs: [] as unknown[],
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: geminiMocks.generateContent };

    constructor(args: unknown) {
      geminiMocks.constructorArgs.push(args);
    }
  },
}));

import { loadConfig } from '../src/config.js';
import { createVisualizerAnalyzer } from '../src/visualizer/analysis.js';
import { ConversationBoard } from '../src/visualizer/board.js';

function input() {
  const board = new ConversationBoard();
  board.setTopic('設計方針を決める');
  board.addTranscript('田中', '認証方式を確認しましょう');
  return { snapshot: board.snapshot(), transcript: board.recentTranscript() };
}

describe('OpenAI visualizer analyzer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves workload identity credentials for every transcription and board update', async () => {
    const credential = vi.fn()
      .mockResolvedValueOnce('token-for-transcription')
      .mockResolvedValueOnce('token-for-analysis');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ text: '文字起こし結果' }))
      .mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: '{"topic":"設計方針を決める","decisions":[]}' } }],
      }));
    vi.stubGlobal('fetch', fetchMock);

    const config = loadConfig({ OPENAI_API_KEY: 'placeholder' });
    const analyzer = createVisualizerAnalyzer('openai', credential, config);

    await expect(analyzer.transcribe(Buffer.alloc(320))).resolves.toBe('文字起こし結果');
    await expect(analyzer.analyze(input())).resolves.toEqual({ topic: '設計方針を決める', decisions: [] });

    expect(credential).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://api.openai.com/v1/chat/completions');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer token-for-transcription',
    });
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer token-for-analysis',
    });
    const body = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body)) as {
      model: string; response_format: { type: string };
    };
    expect(body.model).toBe('gpt-4.1-mini');
    expect(body.response_format.type).toBe('json_object');
  });

  it('does not expose upstream response bodies in API errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('secret upstream detail', { status: 401 })));
    const config = loadConfig({ OPENAI_API_KEY: 'placeholder' });
    const analyzer = createVisualizerAnalyzer('openai', 'api-key', config);
    await expect(analyzer.transcribe(Buffer.alloc(320))).rejects.toThrow('401');
    await expect(analyzer.transcribe(Buffer.alloc(320))).rejects.not.toThrow('secret upstream detail');
  });
});


describe('Gemini visualizer analyzer', () => {
  afterEach(() => {
    geminiMocks.generateContent.mockReset();
    geminiMocks.constructorArgs.length = 0;
  });

  it('uses configurable standard models for audio transcription and JSON board analysis', async () => {
    geminiMocks.generateContent
      .mockResolvedValueOnce({ text: 'Gemini 文字起こし' })
      .mockResolvedValueOnce({ text: '{"topic":"設計方針を決める","decisions":["Geminiで更新"]}' });
    const config = loadConfig({
      GEMINI_API_KEY: 'test-key',
      VISUALIZER_GEMINI_TRANSCRIBE_MODEL: 'gemini-custom-transcribe',
      VISUALIZER_GEMINI_ANALYSIS_MODEL: 'gemini-custom-analysis',
    });
    const analyzer = createVisualizerAnalyzer('gemini', 'gemini-api-key', config);

    await expect(analyzer.transcribe(Buffer.alloc(320))).resolves.toBe('Gemini 文字起こし');
    await expect(analyzer.analyze(input())).resolves.toEqual({
      topic: '設計方針を決める', decisions: ['Geminiで更新'],
    });

    expect(geminiMocks.constructorArgs).toEqual([{ apiKey: 'gemini-api-key' }]);
    const transcribeRequest = geminiMocks.generateContent.mock.calls[0][0] as {
      model: string; contents: Array<{ parts: Array<{ inlineData?: { mimeType: string; data: string } }> }>;
    };
    expect(transcribeRequest.model).toBe('gemini-custom-transcribe');
    expect(transcribeRequest.contents[0].parts[1].inlineData?.mimeType).toBe('audio/wav');
    expect(transcribeRequest.contents[0].parts[1].inlineData?.data.length).toBeGreaterThan(40);
    const analysisRequest = geminiMocks.generateContent.mock.calls[1][0] as {
      model: string; config?: { responseMimeType?: string };
    };
    expect(analysisRequest.model).toBe('gemini-custom-analysis');
    expect(analysisRequest.config?.responseMimeType).toBe('application/json');
  });

  it('requires a resolved Gemini API key rather than a dynamic OpenAI credential', () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    expect(() => createVisualizerAnalyzer('gemini', async () => 'not-gemini', config))
      .toThrow('Gemini credential is unavailable.');
  });
});
