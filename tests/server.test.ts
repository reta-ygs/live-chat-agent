import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { SessionManager } from '../src/sessionManager.js';

describe('Hono server routes', () => {
  const config = loadConfig({ GEMINI_API_KEY: 'test-gemini-key' });
  const sessions = new SessionManager(config);
  const app = createApp(config, sessions);

  it('returns healthy status on /healthz', async () => {
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'idle' });
  });

  it('exposes available providers on /api/config', async () => {
    const res = await app.request('/api/config');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { availableProviders: string[]; defaultProvider: string };
    expect(body.defaultProvider).toBe('gemini');
    expect(body.availableProviders).toEqual(['gemini']);
  });

  it('returns idle session on /api/session', async () => {
    const res = await app.request('/api/session');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: false, state: 'idle' });
  });

  it('serves the control UI on /', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('live-chat-agent');
  });

  it('rejects empty URL on POST /api/session', async () => {
    const res = await app.request('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '' }),
    });
    expect(res.status).toBe(400);
  });
});
