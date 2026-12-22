import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadOpenAICredential } from '../src/openaiCredential.js';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));

const env = {
  OPENAI_IDENTITY_PROVIDER_ID: 'provider',
  OPENAI_SERVICE_ACCOUNT_ID: 'account',
  OPENAI_IDENTITY_TOKEN_FILE: '/identity/token',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('accepts workload identity alone, rejects incomplete or ambiguous settings', () => {
  expect(loadConfig({ ...env, DEFAULT_PROVIDER: 'openai-live' }).defaultProvider).toBe('openai-live');
  for (const key of Object.keys(env)) {
    expect(() => loadConfig({ ...env, [key]: ' ', GEMINI_API_KEY: 'test' })).toThrow('together');
  }
  expect(() => loadConfig({ ...env, OPENAI_API_KEY: 'test' })).toThrow('without OPENAI_API_KEY');
});

it('reads rotated JWTs and exchanges them only when requested', async () => {
  vi.mocked(readFile).mockResolvedValueOnce('first\n').mockResolvedValueOnce('second');
  const exchange = vi.fn(async (_url: string, _request: { body: string }) => Response.json({
    access_token: 'short-lived', expires_at: Math.floor(Date.now() / 1000) + 600,
  }));
  vi.stubGlobal('fetch', exchange);
  const credential = loadOpenAICredential(env);
  if (typeof credential !== 'function') throw new Error('Expected workload identity');
  expect(readFile).not.toHaveBeenCalled();
  for (const jwt of ['first', 'second']) {
    expect(await credential()).toBe('short-lived');
    expect(readFile).toHaveBeenLastCalledWith('/identity/token', 'utf8');
    expect(exchange).toHaveBeenLastCalledWith('https://auth.openai.com/oauth/token', expect.objectContaining({
      method: 'POST', redirect: 'error',
    }));
    const request = exchange.mock.calls.at(-1)![1];
    expect(JSON.parse(request.body)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      identity_provider_id: 'provider',
      service_account_id: 'account',
      subject_token: jwt,
    });
  }
});

it('rejects missing, invalid or expired credentials without exposing token data', async () => {
  const exchange = vi.fn()
    .mockResolvedValueOnce(new Response('private', { status: 403 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'private', expires_at: 1 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'private' }))
    .mockResolvedValueOnce(Response.json({ access_token: ' ', expires_at: 9999999999 }))
    .mockRejectedValueOnce(new Error('private'));
  vi.stubGlobal('fetch', exchange);
  vi.mocked(readFile).mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce('  ').mockResolvedValue('jwt');
  const credential = loadOpenAICredential(env);
  if (typeof credential !== 'function') throw new Error('Expected workload identity');
  for (let i = 0; i < 7; i++) {
    await expect(credential()).rejects.toThrow(/^OpenAI workload identity token exchange failed\.$/);
  }
  expect(exchange).toHaveBeenCalledTimes(5);
});
