import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp, createPublicApp } from '../src/server.js';

describe('Admin & Public Hono servers', () => {
  const config = loadConfig({
    GEMINI_API_KEY: 'test-gemini-key',
    LIVEKIT_URL: 'wss://example.livekit.cloud',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'devsecret123456789012345678901234567890',
  });
  const rooms = new RoomManager(config);
  const adminApp = createAdminApp(config, rooms);
  const publicApp = createPublicApp(rooms);

  it('returns healthy status on admin /healthz', async () => {
    const res = await adminApp.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      livekitConfigured: true,
      recordingConfigured: false,
      activeRooms: 0,
    });
  });

  it('exposes config on admin /api/config', async () => {
    const res = await adminApp.request('/api/config');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      availableProviders: string[];
      publicBaseUrl: string;
      livekitConfigured: boolean;
    };
    expect(body.availableProviders).toEqual(['gemini', 'gemini-duplex']);
    expect(body.publicBaseUrl).toBe('https://ai-meet.reta.dev');
    expect(body.livekitConfigured).toBe(true);
  });

  it('creates a room without auto-joining agent and issues anonymous token on public app', async () => {
    const createRes = await adminApp.request('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'テスト会議', autoJoinAgent: false }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; joinUrl: string };
    expect(created.joinUrl).toBe(`https://ai-meet.reta.dev/r/${created.id}`);

    const pageRes = await publicApp.request(`/r/${created.id}`);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('テスト会議');

    const tokenRes = await publicApp.request(`/api/public/rooms/${created.id}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'たろう' }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { token: string; livekitUrl: string };
    expect(tokenBody.token.split('.').length).toBe(3);
    expect(tokenBody.livekitUrl).toBe('wss://example.livekit.cloud');

    // Public app must NOT expose admin API
    const adminLeak = await publicApp.request('/api/rooms');
    expect(adminLeak.status).toBe(404);
  });

  it('returns 400 and leaves no orphaned room when automatic agent startup rejects', async () => {
    const beforeCount = rooms.listRooms().length;
    const joinSpy = vi
      .spyOn(rooms, 'joinAgent')
      .mockRejectedValueOnce(new Error('Gemini setup failed'));

    try {
      const createRes = await adminApp.request('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '失敗する会議' }),
      });

      expect(createRes.status).toBe(400);
      expect(await createRes.json()).toEqual({ error: 'Gemini setup failed' });
      expect(joinSpy).toHaveBeenCalledTimes(1);
      expect(rooms.listRooms()).toHaveLength(beforeCount);

      const listRes = await adminApp.request('/api/rooms');
      const listBody = (await listRes.json()) as { rooms: Array<{ title: string }> };
      expect(listBody.rooms.some((r) => r.title === '失敗する会議')).toBe(false);
    } finally {
      joinSpy.mockRestore();
    }
  });

  it('returns 404 for unknown room on public app', async () => {
    const res = await publicApp.request('/r/nonexistent');
    expect(res.status).toBe(404);
  });

  it('returns empty recordings list when R2 is not configured and rejects invalid key', async () => {
    const listRes = await adminApp.request('/api/recordings');
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ recordings: [] });

    const fileRes = await adminApp.request('/api/recordings/file?key=../secret');
    expect(fileRes.status).toBe(404);
  });
});
