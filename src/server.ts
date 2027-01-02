import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import {
  BOT_MODES,
  OPENAI_INTERRUPT_PRESET_INFO,
  OPENAI_INTERRUPT_PRESETS,
  getProviderCredential,
  getVoiceOptionsForProvider,
  MODE_PRESETS,
  OFFLOAD_PROVIDERS,
  OFFLOAD_REASONING_EFFORTS,
  PROVIDER_OPTIONS,
  resolveVoiceForProvider,
  supportsOffload,
  supportsScreenVision,
  type AppConfig,
} from './config.js';
import type { AgentRequest, CreateRoomRequest, RoomManager } from './roomManager.js';
import type { LeaderStatus } from './leaderElection.js';

const ALWAYS_LEADER: LeaderStatus = {
  enabled: false,
  identity: 'local',
  isLeader: () => true,
};

function attachReadinessAndLeaderGuard(app: Hono, leaderStatus: LeaderStatus): void {
  app.get('/readyz', (c) => {
    const leader = leaderStatus.isLeader();
    return c.json(
      {
        ok: leader,
        leader,
        leaderElectionEnabled: leaderStatus.enabled,
        identity: leaderStatus.identity,
      },
      leader ? 200 : 503,
    );
  });

  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (path === '/healthz' || path === '/readyz' || leaderStatus.isLeader()) {
      await next();
      return;
    }
    c.header('Retry-After', '2');
    if (path.startsWith('/api/')) {
      return c.json({ error: 'Standby instance; not currently serving traffic.' }, 503);
    }
    return c.text('Service Unavailable (standby instance)', 503);
  });
}

export function createAdminApp(
  config: AppConfig,
  rooms: RoomManager,
  leaderStatus: LeaderStatus = ALWAYS_LEADER,
  configuredRecoveryToken?: string,
): Hono {
  const recoveryToken = configuredRecoveryToken?.trim();
  const app = new Hono();

  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      livekitConfigured: rooms.isLiveKitConfigured(),
      recordingConfigured: rooms.isRecordingConfigured(),
      activeRooms: rooms.listRooms().length,
    }),
  );

  attachReadinessAndLeaderGuard(app, leaderStatus);

  app.get('/api/config', (c) => {
    const availableProviders = PROVIDER_OPTIONS.filter(p => getProviderCredential(p, config));
    return c.json({
      publicBaseUrl: config.publicBaseUrl,
      livekitConfigured: rooms.isLiveKitConfigured(),
      recordingConfigured: rooms.isRecordingConfigured(),
      defaultProvider: config.defaultProvider,
      geminiLabel: config.geminiModel === 'gemini-live-1' ? 'Gemini Live 1' : 'Gemini Live',
      defaultBotName: config.defaultBotName,
      availableProviders,
      modes: BOT_MODES.map((id) => ({
        id,
        label: MODE_PRESETS[id].label,
        description: MODE_PRESETS[id].description,
      })),
      voices: Object.fromEntries(PROVIDER_OPTIONS.map(p => [p, getVoiceOptionsForProvider(p)])),
      defaultVoices: Object.fromEntries(PROVIDER_OPTIONS.map(p => [p, resolveVoiceForProvider(p, null, config)])),
      screenVisionProviders: availableProviders.filter(supportsScreenVision),
      defaultOpenaiInterruptPreset: config.openaiInterruptPreset,
      openaiInterruptMs: config.openaiInterruptMs,
      openaiSemanticEagerness: config.openaiSemanticEagerness,
      openaiInterruptPresets: OPENAI_INTERRUPT_PRESETS.map((id) => ({
        id,
        label: OPENAI_INTERRUPT_PRESET_INFO[id].label,
        description: OPENAI_INTERRUPT_PRESET_INFO[id].description,
      })),
      offload: {
        supportedProviders: PROVIDER_OPTIONS.filter(supportsOffload),
        backendCredentials: {
          gemini: Boolean(config.geminiApiKey),
          openai: Boolean(config.openaiCredential),
        },
        providers: OFFLOAD_PROVIDERS,
        reasoningEfforts: OFFLOAD_REASONING_EFFORTS,
        defaults: config.offload,
      },
    });
  });

  app.get('/api/rooms', (c) => c.json(c.req.query('recordings') === '1' ? {
    rooms: rooms.listRooms(),
    unresolved: rooms.unresolvedRecordings(),
    term: leaderStatus.term ?? 0,
  } : {rooms:rooms.listRooms()}));

  app.post('/api/recording-attempts/:attemptId/:action', async (c) => {
    const { attemptId, action } = c.req.param();
    if (action !== 'check' && action !== 'stop' && action !== 'clear') return c.notFound();
    const term = leaderStatus.term ?? 0;
    const authorized = () => leaderStatus.isLeader() && (leaderStatus.term ?? 0) === term;
    if (action === 'clear') {
      const digest = (value: string) => createHash('sha256').update(value).digest();
      if (!recoveryToken || recoveryToken.length < 32 ||
          !timingSafeEqual(digest(c.req.header('Authorization') ?? ''), digest('Bearer ' + recoveryToken))) {
        return c.json({ error: 'Operator authorization required.' }, 403);
      }
    }
    const body = await c.req.json<{term?: number; verifiedInactive?: string; retryId?: string}>().catch(() => null);
    if (!authorized() || body?.term !== term) return c.json({ error: 'Refresh recording status.' }, 409);
    if (action === 'clear' && body.verifiedInactive !== attemptId) {
      return c.json({ error: 'Confirm the exact attempt independently.' }, 400);
    }
    try {
      const attempt = await rooms.recordingAction(attemptId, action, authorized, body.retryId);
      return c.json({ attempt });
    } catch (err) {
      return c.json({error: err instanceof Error ? err.message : 'Recording unresolved.'},409);
    }
  });

  app.post('/api/rooms', async (c) => {
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'JSON required.' }, 415);
    }
    const body = await c.req.json<CreateRoomRequest>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Invalid room request.' }, 400);
    try {
      const created = await rooms.createRoom(body);
      return c.json(created, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/finish', async (c) => {
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'JSON required.' }, 415);
    }
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    const term = leaderStatus.term ?? 0;
    const authorized = () => leaderStatus.isLeader() && (leaderStatus.term ?? 0) === term;
    const body = await c.req.json<{term: number; attemptId: string | null; acceptMissing?: boolean}>().catch(() => null);
    if (!authorized() || body?.term !== term || (body.attemptId !== null && typeof body.attemptId !== 'string')) {
      return c.json({ error: 'Refresh recording status.' }, 409);
    }
    const id = c.req.param('id');
    try {
      await rooms.finishRoom(id, body.attemptId, authorized, body.acceptMissing === true);
      return c.json({ ok: true }, rooms.getRoom(id) ? 202 : 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Meeting could not be ended.' }, 409);
    }
  });

  app.delete('/api/rooms/:id', async (c) => {
    if (rooms.getRoom(c.req.param('id'))?.finishPhase) return c.json({ error: 'Meeting is ending.' }, 409);
    const unresolved = await rooms.deleteRoom(c.req.param('id'));
    if (unresolved) return c.json({ok:false, error:'Room removed. Recording cleanup unconfirmed.', unresolved},202);
    return c.json({ ok: true });
  });

  app.use('/api/rooms/*', async (c, next) => {
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    if (!c.req.path.split('/').includes('agents')) return next();
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'JSON required.' }, 415);
    }
    await next();
  });

  app.post('/api/rooms/:id/agents', async (c) => {
    try {
      const settings = await c.req.json<AgentRequest>();
      if (!settings?.provider) throw new Error('Provider required.');
      return c.json(await rooms.addAgent(c.req.param('id'), settings), 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Agent startup failed.' }, 400);
    }
  });

  app.post('/api/rooms/:id/agents/:agentId/:action', async (c) => {
    const { id, agentId, action } = c.req.param();
    try {
      const body = await c.req.json<AgentRequest & { enabled?: boolean; muted?: boolean; text?: string }>();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request.');
      switch (action) {
        case 'join': return c.json(await rooms.joinAgent(id, agentId));
        case 'switch':
          if (!body.provider) throw new Error('Provider required.');
          return c.json(await rooms.joinAgent(id, agentId, body));
        case 'leave':
        case 'remove': return c.json(await rooms.leaveAgent(id, agentId, action === 'remove'));
        case 'mute':
          if (typeof body.muted !== 'boolean') throw new Error('Muted flag required.');
          return c.json(rooms.setMuted(id, body.muted, agentId));
        case 'listen':
        case 'vision':
          if (typeof body.enabled !== 'boolean') throw new Error('Enabled flag required.');
          return c.json(action === 'listen'
            ? rooms.setListening(id, agentId, body.enabled)
            : rooms.setScreenVision(id, body.enabled, agentId));
        case 'say':
          if (typeof body.text !== 'string') throw new Error('Text required.');
          rooms.sendText(id, body.text, agentId);
          return c.json({ ok: true });
        default: return c.notFound();
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Agent action failed.' }, 400);
    }
  });

  app.post('/api/rooms/:id/agent/join', async (c) => {
    try {
      return c.json(await rooms.joinAgent(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/agent/leave', async (c) => {
    try {
      return c.json(await rooms.leaveAgent(c.req.param('id')));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/agent/mute', async (c) => {
    try {
      const body = await c.req.json<{ muted: boolean }>();
      return c.json(rooms.setMuted(c.req.param('id'), Boolean(body.muted)));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/agent/vision', async (c) => {
    try {
      const body = await c.req.json<{ enabled: boolean }>();
      return c.json(rooms.setScreenVision(c.req.param('id'), Boolean(body.enabled)));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/agent/say', async (c) => {
    try {
      const body = await c.req.json<{ text: string }>();
      rooms.sendText(c.req.param('id'), body.text ?? '');
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/recording/start', async (c) => {
    const term = leaderStatus.term;
    const authorized = () => leaderStatus.isLeader() && term === leaderStatus.term;
    const body: { format?: string } = await c.req.json<{ format?: string }>().catch(() => ({}));
    if (!authorized()) {
      c.header('Retry-After', '2');
      return c.json({ error: 'Leadership changed. Recording was not started.' }, 503);
    }
    let attemptId: string | undefined;
    const changed = () => c.json({
      attemptId,
      error: 'Leadership changed. Recording start unconfirmed. Do not retry. Check the original request.',
    }, 503);
    try {
      const room = await rooms.startRecording(c.req.param('id'), body.format, id => {
        attemptId = id;
      });
      return authorized() ? c.json(room) : changed();
    } catch (err) {
      if (!authorized()) return changed();
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/rooms/:id/recording/stop', async (c) => {
    try {
      const term = leaderStatus.term ?? 0;
      const authorized = () => leaderStatus.isLeader() && (leaderStatus.term ?? 0) === term;
      const body = await c.req.json<{attemptId?: string; term?: number; retryId?: string}>().catch(() => null);
      if (!authorized() || !body?.attemptId || body.term !== term) return c.json({error:'Refresh recording status.'},409);
      return c.json(await rooms.stopRecording(c.req.param('id'), body.attemptId, authorized, body.retryId));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.get('/api/recordings', async (c) => {
    try {
      return c.json({ recordings: await rooms.listStoredRecordings() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/recordings/file', async (c) => {
    const key = c.req.query('key') ?? '';
    const download = c.req.query('download') === '1';
    const range = c.req.header('range') ?? undefined;
    try {
      const obj = await rooms.getRecordingObject(key, range);
      const headers = new Headers({
        'Content-Type': obj.contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300',
      });
      if (obj.contentLength !== undefined) {
        headers.set('Content-Length', String(obj.contentLength));
      }
      if (obj.contentRange) {
        headers.set('Content-Range', obj.contentRange);
      }
      if (download) {
        const filename = key.split('/').pop() || 'recording';
        headers.set('Content-Disposition', `attachment; filename="${filename.replaceAll('"', '')}"`);
      }
      return new Response(obj.body, {
        status: obj.statusCode,
        headers,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes('Invalid') ? 400 : 404;
      return c.json({ error: message }, code);
    }
  });

  app.delete('/api/recordings', async (c) => {
    const key = c.req.query('key') ?? '';
    try {
      await rooms.deleteStoredRecording(key);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/', (c) => c.html(ADMIN_HTML));

  return app;
}

export function createPublicApp(
  rooms: RoomManager,
  leaderStatus: LeaderStatus = ALWAYS_LEADER,
): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => c.json({ ok: true }));

  attachReadinessAndLeaderGuard(app, leaderStatus);

  app.get('/api/public/rooms/:id', (c) => {
    const info = rooms.getPublicRoomInfo(c.req.param('id'));
    if (!info) return c.json({ error: 'Room not found' }, 404);
    return c.json(info);
  });

  app.get('/api/public/rooms/:id/board', (c) => {
    const snapshot = rooms.getBoardSnapshot(c.req.param('id'));
    if (!snapshot) return c.json({ error: 'Room not found' }, 404);
    return c.json(snapshot);
  });

  app.post('/api/public/rooms/:id/board/topic', async (c) => {
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'JSON required.' }, 415);
    }
    const body = await c.req.json<{ topic?: unknown }>().catch(() => null);
    if (!body || typeof body.topic !== 'string' || !body.topic.trim() || body.topic.length > 240) {
      return c.json({ error: 'Invalid topic.' }, 400);
    }
    try {
      return c.json(rooms.setBoardTopic(c.req.param('id'), body.topic));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Board update failed.';
      return c.json({ error: message }, message.includes('not found') ? 404 : 400);
    }
  });

  app.post('/api/public/rooms/:id/board/goal', async (c) => {
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'JSON required.' }, 415);
    }
    const body = await c.req.json<{ goal?: unknown }>().catch(() => null);
    if (!body || typeof body.goal !== 'string' || !body.goal.trim() || body.goal.length > 500) {
      return c.json({ error: 'Invalid goal.' }, 400);
    }
    try {
      return c.json(rooms.setBoardGoal(c.req.param('id'), body.goal));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Board update failed.';
      return c.json({ error: message }, message.includes('not found') ? 404 : 400);
    }
  });

  app.post('/api/public/rooms/:id/board/refresh', async (c) => {
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({ error: 'Cross-site request.' }, 403);
    try {
      return c.json(rooms.requestBoardUpdate(c.req.param('id')), 202);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Board refresh failed.';
      return c.json({ error: message }, message.includes('not found') ? 404 : 400);
    }
  });

  app.get('/api/public/rooms/:id/board/events', (c) => {
    const id = c.req.param('id');
    const initial = rooms.getBoardSnapshot(id);
    if (!initial) return c.json({ error: 'Room not found' }, 404);
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepalive);
          unsubscribe?.();
        };
        const write = (snapshot: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: board\ndata: ${JSON.stringify(snapshot)}\n\n`));
            if ((snapshot as { closed?: boolean }).closed) {
              cleanup();
              controller.close();
            }
          } catch {
            cleanup();
          }
        };
        write(initial);
        unsubscribe = rooms.subscribeBoard(id, write);
        keepalive = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            cleanup();
          }
        }, 25000);
      },
      cancel: () => {
        closed = true;
        clearInterval(keepalive);
        unsubscribe?.();
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.post('/api/public/rooms/:id/token', async (c) => {
    const id = c.req.param('id');
    const body: { name?: string } = await c.req.json<{ name?: string }>().catch(() => ({}));
    try {
      const result = await rooms.issueParticipantToken(id, body.name ?? 'Guest');
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, message.includes('not found') ? 404 : 400);
    }
  });

  app.get('/r/:id', (c) => {
    const info = rooms.getPublicRoomInfo(c.req.param('id'));
    if (!info) {
      return c.html(NOT_FOUND_HTML, 404);
    }
    return c.html(PUBLIC_ROOM_HTML(info.id, info.title));
  });

  app.get('/r/:id/board', (c) => {
    const info = rooms.getPublicRoomInfo(c.req.param('id'));
    if (!info) {
      return c.html(NOT_FOUND_HTML, 404);
    }
    return c.html(BOARD_HTML(info.id, info.title));
  });

  app.get('/', (c) =>
    c.html(
      '<!doctype html><html lang="ja"><meta charset="utf-8"><body style="background:#0f1117;color:#e6eaf2;font-family:system-ui;padding:40px"><h2>ai-meet</h2><p>招待された会議 URL（<code>/r/...</code>）からアクセスしてください。</p></body></html>',
    ),
  );

  return app;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const NOT_FOUND_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>Room not found</title></head>
<body style="background:#0f1117;color:#e6eaf2;font-family:system-ui;padding:40px;text-align:center;">
  <h2>会議室が見つかりません</h2>
  <p style="color:#9aa4b8;">URL が誤っているか、会議がすでに終了しています。</p>
</body></html>`;

const ADMIN_HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>live-chat-agent Admin</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1117; --card: #181c26; --border: #2a3142; --fg: #e6eaf2; --muted: #9aa4b8; --accent: #5b8cff; --danger: #e55353; --ok: #3fb950; --warn: #d29922; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); padding: 24px; max-width: 920px; margin-inline: auto; }
    h1 { font-size: 1.4rem; margin: 0 0 16px; display: flex; align-items: center; gap: 10px; }
    h2 { font-size: 1.05rem; margin: 0 0 12px; }
    .badge { font-size: 0.75rem; padding: 3px 8px; border-radius: 999px; background: var(--border); color: var(--muted); }
    .badge.ok { background: rgba(63,185,80,0.2); color: var(--ok); }
    .badge.rec { background: rgba(229,83,83,0.25); color: #ff8080; }
    .badge.warn { background: rgba(210,153,34,0.2); color: var(--warn); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    label { display: block; font-size: 0.85rem; color: var(--muted); margin-bottom: 6px; }
    input, select, textarea { width: 100%; background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 0.94rem; margin-bottom: 12px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    button { border: none; border-radius: 8px; padding: 8px 14px; font-size: 0.88rem; cursor: pointer; background: var(--accent); color: #fff; font-weight: 600; }
    button.secondary { background: var(--border); color: var(--fg); }
    button.danger { background: var(--danger); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .checkbox:not([hidden]) { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; font-size: 0.9rem; }
    .checkbox input { width: auto; margin: 0; }
    .url-box { display: flex; gap: 8px; align-items: center; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin: 10px 0; font-family: ui-monospace, monospace; font-size: 0.86rem; word-break: break-all; }
    .url-box a { color: var(--accent); flex: 1; text-decoration: none; }
    .error { color: #ff8080; font-size: 0.88rem; margin-top: 8px; }
    dialog { width: min(560px, 94vw); max-height: 90dvh; border: 1px solid var(--border); background: var(--card); color: var(--fg); padding: 20px; border-radius: 14px; }
    dialog::backdrop { background: #000a; }
    .agents, .presets { border-top: 1px solid var(--border); margin-top: 16px; padding-top: 16px; }
    .agent { background: var(--bg); padding: 12px; margin-bottom: 12px; border-radius: 10px; overflow-wrap: anywhere; }
    .hint { margin: 8px 0; color: var(--muted); font-size: .85rem; }
    dialog .row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    #agentError { margin-bottom: 12px; }
    .rec-list { margin-top: 10px; font-size: 0.82rem; color: var(--muted); }
  </style>
</head>
<body>
  <h1>live-chat-agent 管理画面 <span id="lkBadge" class="badge">checking...</span> <span id="r2Badge" class="badge">R2</span></h1>

  <div class="card">
    <h2>新しい会議室を作成</h2>
    <label for="title">会議タイトル（任意）</label>
    <input id="title" type="text" placeholder="例: 設計ブレスト" />
    <button id="createBtn">会議室を作成</button>
    <div id="error" class="error" role="alert"></div>
  </div>

  <dialog id="agentDialog" aria-labelledby="agentHeading">
    <h2 id="agentHeading">AI を追加</h2>
    <p id="agentRoom"></p>
    <label for="presetList">プリセット</label>
    <select id="presetList"></select>
    <div class="row">
      <div>
        <label for="botName">AI 表示名</label>
        <input id="botName" type="text" maxlength="80" />
      </div>
      <div>
        <label for="provider">モデル</label>
        <select id="provider"></select>
      </div>
    </div>
    <div class="row">
      <div id="voiceField">
        <label for="voice">声</label>
        <select id="voice"></select>
      </div>
      <div>
        <label for="mode">モード</label>
        <select id="mode"></select>
      </div>
    </div>
    <div id="openaiInterruptWrap">
      <label for="openaiInterruptPreset">OpenAI Realtime の割り込み</label>
      <select id="openaiInterruptPreset"></select>
      <p class="hint" id="openaiInterruptHint">短い相槌では止めず、発話が閾値以上続いたときだけ割り込む設定を既定にします。</p>
    </div>
    <label for="customPrompt">追加プロンプト・テーマ（任意）</label>
    <textarea id="customPrompt" maxlength="12000" rows="3"></textarea>
    <label id="screenVisionLabel" class="checkbox">
      <input id="screenVision" type="checkbox" />
      画面共有の読み取りを有効にする（Gemini Live）
    </label>
    <label id="offloadEnabledLabel" class="checkbox">
      <input id="offloadEnabled" type="checkbox" />
      深い思考・調査をバックエンド LLM へオフロードする
    </label>
    <div id="offloadSettings">
      <div class="row">
        <div>
          <label for="offloadProvider">思考バックエンド</label>
          <select id="offloadProvider"></select>
        </div>
        <div>
          <label for="offloadReasoning">推論強度</label>
          <select id="offloadReasoning"></select>
        </div>
      </div>
      <label for="offloadModel">バックエンドモデル（空欄で既定）</label>
      <input id="offloadModel" maxlength="200" placeholder="例: gemini-3.8-flash / gpt-6.3-astra" />
      <label class="checkbox">
        <input id="offloadWebSearch" type="checkbox" />
        バックエンドの組み込み Web 検索を使う
      </label>
      <p class="hint">フロントの音声モデルは会話を続け、結果だけを自然なタイミングで織り込みます。<br>思考バックエンドの利用料と Web 検索料金が発生することがあります。</p>
    </div>
    <label id="listenLabel" class="checkbox">
      <input id="listenToAgents" type="checkbox" />
      他の AI の発言を聞く（人間の発話後に1回だけ）
    </label>
    <p id="listenHint" class="hint">他の AI の音声も選択したモデルに送信します。<br>オンでも最初の1人の発話だけを最長12秒間聞きます。</p>
    <p id="liveNotice" hidden>ミュート中も接続時間に応じて課金されます。<br>バックエンドへの依頼には追加料金がかかることがあります。</p>
    <div class="presets">
      <label for="presetName">プリセット名</label>
      <input id="presetName" maxlength="80" placeholder="例: 司会ちゃん" />
      <div class="actions">
        <button id="savePreset" class="secondary">この設定を保存</button>
        <button id="deletePreset" class="secondary">プリセットを削除</button>
      </div>
      <p class="hint">追加プロンプトも含めてこのブラウザだけに保存します。<br>秘密情報は入力しないでください。</p>
      <div id="presetStatus" role="status"></div>
    </div>
    <div id="agentError" class="error" role="alert"></div>
    <div class="actions">
      <button id="submitAgent">参加させる</button>
      <button id="cancelAgent" class="secondary">閉じる</button>
    </div>
  </dialog>

  <div id="roomRefreshError" class="error" role="status"></div>
  <div id="pendingRecordings"></div>
  <div id="roomsContainer"></div>

  <div class="card">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <h2 style="margin:0;">録画・録音一覧（R2）</h2>
      <button id="refreshRecBtn" class="secondary">更新</button>
    </div>
    <div id="playerWrap" style="display:none; margin-bottom:14px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
        <span id="playerTitle" style="font-size:0.86rem; color:var(--muted);"></span>
        <button id="closePlayerBtn" class="secondary">閉じる</button>
      </div>
      <div id="playerMount"></div>
    </div>
    <div id="recordingsContainer" style="color:var(--muted); font-size:0.9rem;">読み込み中...</div>
  </div>

  <script>
    let cfg = null;
    const $ = (id) => document.getElementById(id);

    function updateOffloadVisibility() {
      const visualizer = $('mode').value === 'visualizer';
      const supported = !visualizer && cfg.offload.supportedProviders.includes($('provider').value);
      $('offloadEnabledLabel').hidden = !supported;
      if (!supported) $('offloadEnabled').checked = false;
      $('offloadSettings').hidden = !supported || !$('offloadEnabled').checked;
    }

    function updateModeUi() {
      const visualizer = $('mode').value === 'visualizer';
      const p = $('provider').value;
      $('voiceField').hidden = visualizer;
      $('voice').disabled = visualizer;
      $('listenLabel').hidden = visualizer;
      $('listenHint').hidden = visualizer;
      $('openaiInterruptWrap').hidden = visualizer || p !== 'openai';
      if (visualizer) {
        $('screenVision').disabled = true;
        $('screenVisionLabel').hidden = true;
        $('liveNotice').hidden = true;
        $('customPrompt').placeholder = '例: 本題は新機能の設計方針を決めること。脱線したら優しく戻して';
      } else {
        $('screenVision').disabled = !cfg.screenVisionProviders.includes(p);
        $('screenVisionLabel').hidden = $('screenVision').disabled;
        $('liveNotice').hidden = p !== 'openai-live' && p !== 'gemini-duplex';
        $('customPrompt').placeholder = $('screenVision').disabled
          ? '例: 議論の最後に決定事項をまとめてください'
          : '例: 画面共有のアーキテクチャ図を見ながら議論してください';
      }
      updateOffloadVisibility();
    }

    function populateVoices() {
      const p = $('provider').value;
      const voices = cfg.voices[p] || [];
      const names = { harema: 'harema（日本語・女性）', shida: 'shida（日本語・男性）' };
      $('voice').innerHTML = voices.map((v) => \`<option value="\${v}">\${names[v] || v}</option>\`).join('');
      if (cfg.defaultVoices[p]) $('voice').value = cfg.defaultVoices[p];
      updateModeUi();
    }

    async function loadConfig() {
      cfg = await api('/api/config', 'GET');
      $('lkBadge').textContent = cfg.livekitConfigured ? 'LiveKit OK' : 'LiveKit 未設定';
      $('lkBadge').className = 'badge ' + (cfg.livekitConfigured ? 'ok' : 'warn');
      $('r2Badge').textContent = cfg.recordingConfigured ? 'R2 録画 OK' : 'R2 録画 未設定';
      $('r2Badge').className = 'badge ' + (cfg.recordingConfigured ? 'ok' : 'warn');
      const labels = {
        gemini: cfg.geminiLabel,
        'gemini-duplex': 'Gemini Live Duplex 1（英語推奨・時間課金・テキスト不可）',
        openai: 'OpenAI Realtime',
        'openai-live': 'GPT-Live-1.2（日本語・音声のみ・時間課金）',
      };
      $('provider').innerHTML = cfg.availableProviders
        .map((p) => '<option value="' + p + '">' + labels[p] + '</option>')
        .join('');
      $('provider').value = cfg.defaultProvider;
      $('mode').innerHTML = cfg.modes
        .map((m) => \`<option value="\${m.id}">\${m.label} — \${m.description}</option>\`)
        .join('');
      $('openaiInterruptPreset').innerHTML = cfg.openaiInterruptPresets
        .map((preset) => \`<option value="\${preset.id}">\${preset.label}\${preset.id === cfg.defaultOpenaiInterruptPreset ? '（既定）' : ''}</option>\`)
        .join('');
      $('openaiInterruptPreset').value = cfg.defaultOpenaiInterruptPreset;
      $('openaiInterruptHint').textContent = '相槌で止めない: eagerness=' + cfg.openaiSemanticEagerness + '、持続発話 ' + cfg.openaiInterruptMs + 'ms で割り込みます。';
      const offloadLabels = { auto: 'フロントと同じ系統（自動）', gemini: 'Gemini', openai: 'OpenAI' };
      $('offloadProvider').innerHTML = cfg.offload.providers
        .map((v) => '<option value="' + v + '">' + offloadLabels[v] + '</option>')
        .join('');
      const effortLabels = { low: '低（高速）', medium: '中（標準）', high: '高（熟考）' };
      $('offloadReasoning').innerHTML = cfg.offload.reasoningEfforts
        .map((v) => '<option value="' + v + '">' + effortLabels[v] + '</option>')
        .join('');
      $('offloadProvider').value = cfg.offload.defaults.provider;
      $('offloadReasoning').value = cfg.offload.defaults.reasoningEffort;
      $('offloadWebSearch').checked = cfg.offload.defaults.webSearch;
      $('offloadEnabled').checked = cfg.offload.defaults.enabled;
      $('botName').value = cfg.defaultBotName;
      populateVoices();
    }

    async function api(path, method = 'POST', body) {
      const res = await fetch(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        const message = data.error || 'Request failed';
        throw new Error(data.attemptId ? message + ' 操作 ID　' + data.attemptId : message);
      }
      return data;
    }

    const presetKey = 'meeting-agent-presets-v1';
    let presets = [];
    let presetVersion = 0;
    try {
      const stored = JSON.parse(localStorage.getItem(presetKey) || '[]');
      if (Array.isArray(stored)) presets = stored.filter(p => typeof p?.name === 'string' && p.settings?.provider);
    } catch {}
    let currentRooms = [];
    let editing = null;
    const adding = new Set();

    function escapeText(value) {
      return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    }

    function agentControls(r, a) {
      const path = '/api/rooms/' + r.id + '/agents/' + a.id + '/';
      const visualizer = a.mode === 'visualizer';
      const state = a.leaving ? '退出中' : a.joining ? '接続中' : !a.connected ? '退出済み' : visualizer ? '無発話で可視化中' : a.muted ? 'ミュート中' : '参加中';
      const button = (label, action, body = '{}') =>
        \`<button class="secondary" onclick="doAction('\${path}\${action}', 'POST', \${body})">\${label}</button>\`;
      const actions = [];
      if (!a.leaving && (a.connected || a.joining)) {
        actions.push(button(a.joining ? '接続を中止' : '退出', 'leave'));
      }
      if (!a.leaving && !r.finishPhase) {
        if (a.connected && !visualizer) {
          actions.push(button(a.muted ? 'ミュート解除' : 'ミュート', 'mute', '{muted:' + !a.muted + '}'));
          if (a.supportsTextInput) actions.push(\`<button class="secondary" onclick="sendSay('\${path}')">テキストで指示</button>\`);
        }
        if (!a.joining) {
          if (!a.connected) actions.push(button('再参加', 'join'));
          actions.push(\`<button class="secondary" onclick="editAgent('\${r.id}','\${a.id}')">モデル・設定変更</button>\`);
          if (!visualizer) actions.push(button('AI の声: ' + (a.listenToAgents ? '聞く' : '聞かない'), 'listen', '{enabled:' + !a.listenToAgents + '}'));
          if (!visualizer && a.supportsScreenVision) actions.push(button('画面読取: ' + (a.enableScreenVision ? 'ON' : 'OFF'), 'vision', '{enabled:' + !a.enableScreenVision + '}'));
          if (!a.connected) actions.push(button('一覧から削除', 'remove'));
        }
      }
      const interruptLabel = a.provider === 'openai'
        ? ' ・ ' + escapeText(cfg.openaiInterruptPresets.find(preset => preset.id === a.openaiInterruptPreset)?.label || a.openaiInterruptPreset)
        : '';
      const offloadStatus = {
        idle: '待機中', thinking: '思考中', completed: '完了', error: 'エラー', cancelled: 'キャンセル',
      }[a.offloadState?.status || 'idle'];
      const offloadBackend = a.offloadState?.provider
        ? a.offloadState.provider + ' / ' + (a.offloadState.model || '')
        : a.offload?.provider === 'auto'
          ? '自動（フロントと同じ系統）'
          : a.offload?.provider + ' / ' + (a.offload?.model || '既定モデル');
      const offloadLine = a.offload?.enabled
        ? \`<div class="hint">思考オフロード: \${escapeText(offloadStatus)} ・ \${escapeText(offloadBackend)}\${a.offloadState?.detail ? ' ・ ' + escapeText(a.offloadState.detail) : ''}</div>\`
        : '';
      return \`<div class="agent">
        <strong>\${escapeText(a.botName)}</strong> <span class="badge \${a.connected ? 'ok' : ''}">\${state}</span>
        <div class="hint">\${escapeText(a.model)}\${visualizer ? '' : ' ・ ' + escapeText(a.voice)} ・ \${escapeText(cfg.modes?.find(m => m.id === a.mode)?.label || a.mode)}\${visualizer ? '' : interruptLabel}</div>
        \${offloadLine}
        <div class="actions">\${actions.join('')}</div>
        \${a.lastError ? '<div class="error">' + escapeText(a.lastError) + '</div>' : ''}
      </div>\`;
    }

    function agentList(r) {
      const agents = r.agents || [];
      const canAdd = !r.finishPhase && agents.length < 4 && !adding.has(r.id);
      return \`<section class="agents">
        <h2>AI 参加者（\${agents.filter(a => a.connected).length}人参加中）</h2>
        \${agents.map(a => agentControls(r, a)).join('')}
        \${canAdd ? \`<div class="actions">
          <button onclick="editAgent('\${r.id}')">＋ AI を追加</button>
          \${presets.map((p, i) => \`<button class="secondary" onclick="invitePreset('\${r.id}',\${i},\${presetVersion})">＋ \${escapeText(p.name)}\${p.settings.listenToAgents ? '（AI の声も聞く）' : ''}</button>\`).join('')}
        </div>\` : ''}
        \${!r.finishPhase ? '<div class="hint">1室につき4人まで。<br>AI ごとに料金が発生し、時間課金のモデルではミュート中も課金されます。</div>' : ''}
      </section>\`;
    }

    function recordingControls(a, term) {
      const state = { starting: '開始中', unconfirmed: '未確認', active: '録画中', ended: '終了' };
      const path = '/api/recording-attempts/' + a.attemptId;
      const status = a.timedOut ? '終了待ち期限超過' : state[a.state];
      return \`<div class="rec-list">
        <strong>\${status}（\${a.format.toUpperCase()}）</strong>
        <div>操作 ID　\${a.attemptId}</div>
        <div>会議室　\${a.roomName}</div>
        <button class="secondary" onclick="doAction('\${path}/check','POST',{term:\${term}})">状態を照合</button>
        \${a.stopState === 'unsent' ? \`<button class="danger" onclick="doAction('\${path}/stop','POST',{term:\${term}})">録画/録音 停止</button>\`
          : a.stopState === 'rejected' && a.retryId
            ? \`<span>停止拒否・権限を確認してください</span><button class="danger" onclick="doAction('\${path}/stop','POST',{term:\${term},retryId:'\${a.retryId}'})">停止を再試行</button>\`
            : a.stopState === 'rejected' ? '<span>停止拒否・状態を再確認してください</span>'
              : '<span>停止送信済み・終了未確認</span>'}
        \${a.mayClear ? '<div>別経路で未稼働を確認してから管理者が保留解除できます。</div>' : ''}
      </div>\`;
    }

    function finishControls(room, term) {
      const attempt = room.recordingAttempt;
      const id = attempt ? "'" + attempt.attemptId + "'" : 'null';
      const button = (label, acceptMissing = false) =>
        \`<button class="danger" onclick="finishMeeting('\${room.id}',\${term},\${id},\${acceptMissing})">\${label}</button>\`;
      if (room.finishPhase === 'stopping') return '<span role="status">録画・録音を停止中（自動照合中）</span>';
      if (room.finishPhase === 'saving') return '<span role="status">R2 への保存を確認中</span>';
      if (room.finishPhase === 'failed' || room.finishPhase === 'missing') {
        const failed = room.finishPhase === 'failed';
        return '<span role="alert">' + (failed ? '録画・録音が正常に完了しませんでした' : 'R2 への保存を確認できませんでした') +
          '</span>' + (failed ? '' : button('保存を再確認')) + button('保存未確認のまま終了', true);
      }
      return button(attempt ? '録画・録音を停止して会議室を終了' : '会議室を終了');
    }

    let roomRequest = 0;
    let latestRoomResult = 0;
    let recordingSnapshot;

    function showRoomRefreshError(e) {
      $('roomRefreshError').textContent = '会議室一覧を更新できませんでした（' + (e?.message || String(e)) + '）';
    }

    async function refreshRooms(afterAction = false) {
      const request = ++roomRequest;
      if (afterAction) latestRoomResult = request;
      try {
        const data = await api('/api/rooms?recordings=1', 'GET');
        if (request < latestRoomResult) return;
        latestRoomResult = request;
        renderRooms(data);
        const next = JSON.stringify([
          ...data.rooms.map(r => r.recordingAttempt?.attemptId).filter(Boolean),
          ...data.unresolved.map(a => a.attemptId),
        ]);
        if (recordingSnapshot !== undefined && next !== recordingSnapshot) void refreshRecordings();
        recordingSnapshot = next;
        $('roomRefreshError').textContent = '';
      } catch (e) {
        if (request < latestRoomResult) return;
        latestRoomResult = request;
        showRoomRefreshError(e);
      }
    }

    function renderRooms({ rooms, unresolved, term }) {
      currentRooms = rooms;
      $('pendingRecordings').innerHTML = unresolved.length
        ? '<div class="card"><h2>削除後の録画・録音（未確認）</h2>' + unresolved.map(a => recordingControls(a, term)).join('') + '</div>'
        : '';
      const el = $('roomsContainer');
      if (!rooms.length) {
        el.innerHTML = '<div class="card" style="color:var(--muted);">稼働中の会議室はありません。</div>';
        return;
      }
      el.innerHTML = rooms.map((r) => \`
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <strong>\${escapeText(r.title)}</strong>
            <div class="actions">
              \${r.activeRecording && r.recordingAttempt?.state === 'active' ? '<span class="badge rec">REC (' + r.activeRecording.format.toUpperCase() + ')</span>' : ''}
            </div>
          </div>
          <div class="url-box">
            <a href="\${r.joinUrl}" target="_blank" rel="noopener">\${r.joinUrl}</a>
            <button class="secondary" onclick="navigator.clipboard.writeText('\${r.joinUrl}')">URL コピー</button>
          </div>
          <div class="url-box">
            <a href="\${escapeText(r.joinUrl + '/board')}" target="_blank" rel="noopener">\${escapeText(r.joinUrl + '/board')}</a>
            <button class="secondary" onclick="navigator.clipboard.writeText('\${r.joinUrl}/board')">ボードURLコピー</button>
          </div>
          <div class="actions">
            \${r.finishPhase && r.finishPhase !== 'review' ? '' : r.recordingAttempt
              ? recordingControls(r.recordingAttempt, term)
              : \`<button class="secondary" \${cfg.recordingConfigured ? '' : 'disabled'} onclick="doAction('/api/rooms/\${r.id}/recording/start', 'POST', {format:'mp4'})">録画開始 (MP4)</button>
                 <button class="secondary" \${cfg.recordingConfigured ? '' : 'disabled'} onclick="doAction('/api/rooms/\${r.id}/recording/start', 'POST', {format:'ogg'})">録音開始 (OGG)</button>\`}
            \${finishControls(r, term)}
          </div>
          \${agentList(r)}
          \${r.recordings.length ? '<div class="rec-list">保存先: ' + r.recordings.map((rec) => \`<div>[\${rec.status}] \${rec.filepath}</div>\`).join('') + '</div>' : ''}
          \${r.lastError && !r.agents?.some(a => a.lastError === r.lastError) ? '<div class="error">' + escapeText(r.lastError) + '</div>' : ''}
        </div>
      \`).join('');
    }

    window.doAction = async (path, method = 'POST', body) => {
      $('error').textContent = '';
      try {
        await api(path, method, body);
      } catch (e) {
        $('error').textContent = e.message;
      }
      await refreshRooms(true);
    };

    window.finishMeeting = (id, term, attemptId, acceptMissing) => {
      if (acceptMissing && !confirm('保存を確認できていないまま会議室を終了しますか？')) return;
      return window.doAction('/api/rooms/' + id + '/finish', 'POST', {term, attemptId, acceptMissing});
    };

    window.sendSay = async (path) => {
      const text = prompt('この AI に伝える指示を入力してください。')?.trim();
      if (text) await window.doAction(path + 'say', 'POST', {text});
    };

    function readSettings() {
      const visualizer = $('mode').value === 'visualizer';
      return {
        botName: $('botName').value.trim(),
        provider: $('provider').value,
        voice: $('voice').value,
        mode: $('mode').value,
        openaiInterruptPreset: $('provider').value === 'openai' ? $('openaiInterruptPreset').value : undefined,
        customPrompt: $('customPrompt').value,
        enableScreenVision: !visualizer && !$('screenVision').disabled && $('screenVision').checked,
        listenToAgents: !visualizer && $('listenToAgents').checked,
        offload: {
          enabled: !visualizer && cfg.offload.supportedProviders.includes($('provider').value) && $('offloadEnabled').checked,
          provider: $('offloadProvider').value,
          model: $('offloadModel').value.trim() || undefined,
          reasoningEffort: $('offloadReasoning').value,
          webSearch: $('offloadWebSearch').checked,
        },
      };
    }

    function fillSettings(settings) {
      $('provider').value = settings?.provider ?? cfg.defaultProvider;
      populateVoices();
      $('botName').value = settings?.botName || cfg.defaultBotName;
      $('mode').value = settings?.mode || 'casual';
      $('openaiInterruptPreset').value = settings?.openaiInterruptPreset || cfg.defaultOpenaiInterruptPreset;
      if (settings?.voice) $('voice').value = settings.voice;
      $('screenVision').checked = settings?.enableScreenVision === true;
      $('listenToAgents').checked = settings?.listenToAgents === true;
      $('customPrompt').value = settings?.customPrompt || '';
      $('offloadEnabled').checked = settings?.offload?.enabled ?? cfg.offload.defaults.enabled;
      $('offloadProvider').value = settings?.offload?.provider || cfg.offload.defaults.provider;
      $('offloadReasoning').value = settings?.offload?.reasoningEffort || cfg.offload.defaults.reasoningEffort;
      $('offloadWebSearch').checked = settings?.offload?.webSearch ?? cfg.offload.defaults.webSearch;
      $('offloadModel').value = settings?.offload?.model || '';
      updateModeUi();
    }

    function updatePresets(index = -1) {
      $('presetList').innerHTML = '<option value="-1">指定なし</option>' +
        presets.map((p, i) => '<option value="' + i + '">' + escapeText(p.name) + '</option>').join('');
      $('presetList').value = String(index);
      $('deletePreset').disabled = index < 0;
      $('presetName').value = presets[index]?.name || '';
    }

    window.editAgent = (roomId, agentId) => {
      const room = currentRooms.find(r => r.id === roomId);
      const agent = room?.agents?.find(a => a.id === agentId);
      if (!room || (agentId && !agent)) return;
      editing = {roomId, agentId};
      $('agentError').textContent = '';
      $('presetStatus').textContent = '';
      $('submitAgent').disabled = adding.has(roomId);
      $('agentHeading').textContent = agent ? 'AI のモデル・設定を変更' : 'AI を追加';
      $('agentRoom').textContent = room.title + (agent ? ' ／ この AI は新しいセッションで参加し、会話履歴は引き継ぎません。' : '');
      $('submitAgent').textContent = agent ? '変更して参加' : '参加させる';
      fillSettings(agent);
      updatePresets();
      $('agentDialog').showModal();
    };

    $('presetList').addEventListener('change', () => {
      const index = Number($('presetList').value);
      updatePresets(index);
      fillSettings(presets[index]?.settings);
      $('agentError').textContent = '';
    });

    function storePresets(next, selected) {
      try {
        localStorage.setItem(presetKey, JSON.stringify(next));
        presets = next;
        presetVersion++;
        updatePresets(selected);
        $('presetStatus').textContent = selected < 0 ? '削除しました。' : '保存しました。';
        $('agentError').textContent = '';
        void refreshRooms();
      } catch {
        $('agentError').textContent = 'このブラウザにプリセットを保存できませんでした。';
      }
    }

    $('savePreset').addEventListener('click', () => {
      const name = $('presetName').value.trim();
      if (!name) {
        $('agentError').textContent = 'プリセット名を入力してください。';
        return;
      }
      const next = presets.slice();
      let index = next.findIndex(p => p.name === name);
      if (index >= 0 && !confirm('同名のプリセットを上書きしますか？')) return;
      if (index < 0) index = next.length;
      next[index] = {name, settings: readSettings()};
      storePresets(next, index);
    });

    $('deletePreset').addEventListener('click', () => {
      const index = Number($('presetList').value);
      if (presets[index] && confirm('このプリセットを削除しますか？')) {
        storePresets(presets.filter((_, i) => i !== index), -1);
      }
    });

    async function invite(roomId, agentId, settings, dialog) {
      if (adding.has(roomId)) return;
      adding.add(roomId);
      const editor = editing;
      const currentDialog = () => dialog && editing === editor && $('agentDialog').open;
      $(dialog ? 'agentError' : 'error').textContent = '';
      if (dialog) $('submitAgent').disabled = true;
      try {
        const path = '/api/rooms/' + roomId + '/agents' + (agentId ? '/' + agentId + '/switch' : '');
        await api(path, 'POST', settings);
        if (currentDialog()) $('agentDialog').close();
      } catch (e) {
        $(currentDialog() ? 'agentError' : 'error').textContent = e.message;
      } finally {
        adding.delete(roomId);
        if (editing?.roomId === roomId) $('submitAgent').disabled = false;
        await refreshRooms(true);
      }
    }

    window.invitePreset = (roomId, i, version) => {
      if (version !== presetVersion || !presets[i]) {
        $('error').textContent = 'プリセットが変更されたため、一覧を更新して選び直してください。';
        return refreshRooms();
      }
      return invite(roomId, null, presets[i].settings, false);
    };
    $('submitAgent').addEventListener('click', () => invite(editing.roomId, editing.agentId, readSettings(), true));
    $('cancelAgent').addEventListener('click', () => $('agentDialog').close());
    $('provider').addEventListener('change', populateVoices);
    $('mode').addEventListener('change', updateModeUi);
    $('offloadEnabled').addEventListener('change', updateOffloadVisibility);
    $('createBtn').addEventListener('click', async () => {
      $('error').textContent = '';
      $('createBtn').disabled = true;
      try {
        await api('/api/rooms', 'POST', { title: $('title').value, autoJoinAgent: false });
        $('title').value = '';
        await refreshRooms(true);
      } catch (e) {
        $('error').textContent = e.message;
      } finally {
        $('createBtn').disabled = false;
      }
    });

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    let recordingRequest = 0;
    let lastRecordingRefresh = 0;

    async function refreshRecordings() {
      const request = ++recordingRequest;
      lastRecordingRefresh = Date.now();
      const el = $('recordingsContainer');
      if (!cfg?.recordingConfigured) {
        el.textContent = 'R2 が未設定です（R2_ACCOUNT_ID / R2_BUCKET / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY を設定すると一覧・再生できます）。';
        return;
      }
      try {
        const result = await api('/api/recordings', 'GET');
        if (request !== recordingRequest) return;
        const recordings = result.recordings.filter(rec => rec.kind === 'video' || rec.kind === 'audio');
        if (!recordings.length) {
          el.textContent = '保存された録画・録音はまだありません。';
          return;
        }
        el.innerHTML = recordings.map((rec) => {
          const encodedKey = encodeURIComponent(rec.key);
          const dt = new Date(rec.lastModified).toLocaleString('ja-JP');
          return \`
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 0; border-top:1px solid var(--border); flex-wrap:wrap;">
              <div>
                <div style="color:var(--fg); font-family:ui-monospace, monospace; font-size:0.85rem;">\${rec.name}</div>
                <div style="font-size:0.78rem; color:var(--muted);">\${dt} ・ \${formatBytes(rec.size)}</div>
              </div>
              <div class="actions">
                <button class="secondary" onclick="playRecording('\${encodedKey}', '\${rec.kind}', '\${rec.name.replace(/'/g, "\\'")}')">再生</button>
                <a href="/api/recordings/file?key=\${encodedKey}&download=1" style="text-decoration:none;"><button class="secondary" type="button">DL</button></a>
                <button class="danger" onclick="deleteRecording('\${encodedKey}')">削除</button>
              </div>
            </div>
          \`;
        }).join('');
      } catch (e) {
        if (request === recordingRequest) el.textContent = '録画一覧の取得に失敗しました: ' + e.message;
      }
    }

    window.playRecording = (encodedKey, kind, name) => {
      const src = '/api/recordings/file?key=' + encodedKey;
      $('playerTitle').textContent = name;
      $('playerMount').innerHTML = kind === 'audio'
        ? \`<audio controls autoplay style="width:100%;" src="\${src}"></audio>\`
        : \`<video controls autoplay style="width:100%; max-height:460px; background:#000; border-radius:8px;" src="\${src}"></video>\`;
      $('playerWrap').style.display = 'block';
    };

    window.deleteRecording = async (encodedKey) => {
      if (!confirm('この録画ファイルを削除しますか？')) return;
      await fetch('/api/recordings?key=' + encodedKey, { method: 'DELETE' });
      await refreshRecordings();
    };

    $('closePlayerBtn').addEventListener('click', () => {
      $('playerMount').innerHTML = '';
      $('playerWrap').style.display = 'none';
    });
    $('refreshRecBtn').addEventListener('click', refreshRecordings);

    async function refreshDashboard() {
      try {
        if (!cfg) {
          await loadConfig();
          await Promise.all([refreshRooms(), refreshRecordings()]);
        } else {
          await refreshRooms();
          if (Date.now() - lastRecordingRefresh >= 30000) await refreshRecordings();
        }
      } catch (e) {
        if (!cfg) showRoomRefreshError(e);
      }
    }

    refreshDashboard();
    setInterval(refreshDashboard, 5000);
  </script>
</body>
</html>`;

function BOARD_HTML(roomId: string, title: string): string {
  const safeTitle = escapeHtml(title);
  const safeId = escapeHtml(roomId);
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} - 会話ボード</title>
  <style>
    :root { color-scheme: dark; --bg:#0f1117; --card:#181c26; --border:#2a3142; --fg:#e6eaf2; --muted:#9aa4b8; --accent:#5b8cff; --danger:#e55353; --ok:#3fb950; --warn:#d29922; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg); min-height:100vh; }
    header { padding:14px 18px; border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; gap:12px; position:sticky; top:0; background:var(--bg); z-index:2; }
    header strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    main { max-width:1120px; margin:0 auto; padding:18px; display:grid; gap:14px; }
    body.embed header { display:none; }
    body.embed main { padding:10px; gap:10px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px; }
    .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    input { flex:1; min-width:180px; background:var(--bg); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:9px 11px; }
    button, .button-link { border:none; border-radius:8px; padding:8px 12px; font-size:.88rem; cursor:pointer; background:var(--accent); color:#fff; font-weight:600; text-decoration:none; display:inline-block; }
    button.secondary, .button-link { background:var(--border); color:var(--fg); }
    button:disabled { opacity:.45; cursor:not-allowed; }
    .muted { color:var(--muted); font-size:.86rem; }
    .error { color:#ff8080; font-size:.88rem; }
    .pill { border-radius:999px; padding:4px 9px; font-size:.78rem; font-weight:700; background:var(--border); color:var(--muted); white-space:nowrap; }
    .pill.ok { background:rgba(63,185,80,.18); color:var(--ok); }
    .pill.warn { background:rgba(210,153,34,.18); color:var(--warn); }
    .pill.danger { background:rgba(229,83,83,.2); color:#ff8585; }
    .grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; }
    @media (max-width:800px) { .grid { grid-template-columns:1fr; } }
    h2 { font-size:1rem; margin:0 0 10px; }
    h3 { font-size:.9rem; margin:0 0 8px; color:var(--muted); }
    ul { list-style:none; padding:0; margin:0; display:grid; gap:8px; }
    li { border-left:3px solid var(--border); padding:6px 8px; overflow-wrap:anywhere; }
    li.active { border-color:var(--accent); }
    li.done { border-color:var(--ok); }
    li.offtrack { border-color:var(--warn); }
    .topic-title { font-weight:700; margin-bottom:3px; }
    .topic-meta { color:var(--muted); font-size:.78rem; margin-top:4px; }
    .deviation { border-width:2px; }
    .deviation.ok { border-color:rgba(63,185,80,.65); }
    .deviation.warn { border-color:rgba(210,153,34,.8); }
    .deviation.danger { border-color:rgba(229,83,83,.8); }
    .hint { margin-top:8px; padding:9px; border-radius:8px; background:var(--bg); }
    details { margin-top:4px; }
    summary { cursor:pointer; color:var(--muted); }
    .line { padding:7px 0; border-top:1px solid var(--border); overflow-wrap:anywhere; }
    .speaker { color:var(--accent); font-weight:700; margin-right:6px; }
    .time { color:var(--muted); font-size:.76rem; margin-left:6px; }
    #emptyState { padding:24px; text-align:center; color:var(--muted); }
  </style>
</head>
<body>
  <header>
    <strong>${safeTitle} ・ 会話ボード</strong>
    <span class="row" style="margin:0"><span id="conn" class="pill">接続中</span><a class="button-link" href="/r/${safeId}" target="_blank" rel="noopener">会議画面</a></span>
  </header>
  <main>
    <div id="inactive" class="card" hidden>会話可視化 AI は現在参加していません。参加すると文字起こしとボード更新を開始します。</div>
    <section class="card">
      <h2>本題・ゴール</h2>
      <div class="row">
        <input id="topicInput" maxlength="240" placeholder="会議の本題を入力" aria-label="会議の本題" />
        <button id="saveTopic">本題を保存</button>
        <button id="refreshNow" class="secondary">手動更新</button>
      </div>
      <div class="row" style="margin-top:8px">
        <input id="goalInput" maxlength="500" placeholder="到達したいゴールを入力" aria-label="会議のゴール" />
        <button id="saveGoal">ゴールを保存</button>
      </div>
      <div id="actionError" class="error" role="alert"></div>
    </section>
    <section id="deviation" class="card deviation">
      <div class="row" style="justify-content:space-between"><h2 style="margin:0">脱線インジケーター</h2><span id="deviationStatus" class="pill"></span></div>
      <div id="deviationReason" class="muted"></div>
      <div id="deviationHint" class="hint" hidden></div>
    </section>
    <section class="card">
      <h2>トピックフロー</h2>
      <ul id="topics"></ul>
      <div id="topicsEmpty" class="muted">発話が整理されると表示されます。</div>
    </section>
    <div class="grid">
      <section class="card"><h3>決定事項</h3><ul id="decisions"></ul><div id="decisionsEmpty" class="muted">まだありません。</div></section>
      <section class="card"><h3>論点・質問</h3><ul id="questions"></ul><div id="questionsEmpty" class="muted">まだありません。</div></section>
      <section class="card"><h3>未解決事項</h3><ul id="unresolved"></ul><div id="unresolvedEmpty" class="muted">まだありません。</div></section>
    </div>
    <section class="card">
      <details open>
        <summary>話者別文字起こしタイムライン</summary>
        <div id="transcript"></div>
        <div id="transcriptEmpty" class="muted" style="margin-top:8px">発話を待っています。</div>
      </details>
    </section>
    <div id="updated" class="muted"></div>
  </main>
  <script>
    const roomId = ${JSON.stringify(roomId)};
    if (new URLSearchParams(location.search).get('embed') === '1') document.body.classList.add('embed');
    const $ = (id) => document.getElementById(id);
    let currentBoard = null;
    const dirtyFields = { topic: false, goal: false };

    function node(tag, className, text) {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text !== undefined) el.textContent = text;
      return el;
    }

    function fillList(id, items, emptyId) {
      const list = $(id);
      list.replaceChildren();
      for (const item of items || []) {
        list.appendChild(node('li', '', item));
      }
      $(emptyId).hidden = !!(items && items.length);
    }

    function deviationLabel(status) {
      if (status === 'off_track') return ['脱線中', 'danger'];
      if (status === 'slightly_off') return ['やや逸れ気味', 'warn'];
      return ['本題どおり', 'ok'];
    }

    function render(board) {
      currentBoard = board;
      $('inactive').hidden = !!board.active;
      if (!dirtyFields.topic && document.activeElement !== $('topicInput')) $('topicInput').value = board.topic || '';
      if (!dirtyFields.goal && document.activeElement !== $('goalInput')) $('goalInput').value = board.goal || '';
      const deviation = deviationLabel(board.deviation?.status);
      $('deviationStatus').textContent = deviation[0];
      $('deviationStatus').className = 'pill ' + deviation[1];
      $('deviation').className = 'card deviation ' + deviation[1];
      $('deviationReason').textContent = board.deviation?.reason || '会話の流れを解析しています。';
      $('deviationHint').hidden = !board.deviation?.hint;
      $('deviationHint').textContent = board.deviation?.hint ? '声かけ例: ' + board.deviation.hint : '';
      const topics = $('topics');
      topics.replaceChildren();
      for (const topic of board.topics || []) {
        const item = node('li', topic.status || 'active');
        item.appendChild(node('div', 'topic-title', topic.title));
        if (topic.summary) item.appendChild(node('div', '', topic.summary));
        const meta = [];
        if (topic.status === 'active') meta.push('進行中');
        if (topic.status === 'done') meta.push('完了');
        if (topic.status === 'offtrack') meta.push('脱線枝');
        if (topic.speakers && topic.speakers.length) meta.push('話者: ' + topic.speakers.join(', '));
        if (meta.length) item.appendChild(node('div', 'topic-meta', meta.join(' ・ ')));
        topics.appendChild(item);
      }
      $('topicsEmpty').hidden = !!(board.topics && board.topics.length);
      fillList('decisions', board.decisions, 'decisionsEmpty');
      fillList('questions', board.questions, 'questionsEmpty');
      fillList('unresolved', board.unresolved, 'unresolvedEmpty');
      const transcript = $('transcript');
      transcript.replaceChildren();
      for (const entry of (board.transcript || []).slice(-80)) {
        const line = node('div', 'line');
        line.appendChild(node('span', 'speaker', entry.speaker));
        line.appendChild(document.createTextNode(entry.text));
        try {
          line.appendChild(node('span', 'time', new Date(entry.at).toLocaleTimeString('ja-JP')));
        } catch {}
        transcript.appendChild(line);
      }
      $('transcriptEmpty').hidden = !!(board.transcript && board.transcript.length);
      $('updated').textContent = '最終更新: ' + new Date(board.updatedAt).toLocaleTimeString('ja-JP') + (board.pending ? ' ・ 構造化更新中' : '');
      if (board.error) $('actionError').textContent = board.error;
      else if ($('actionError').dataset.transient !== '1') $('actionError').textContent = '';
    }

    async function post(path, body) {
      $('actionError').dataset.transient = '';
      $('actionError').textContent = '';
      const res = await fetch(path, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '更新できませんでした。');
      if (data && typeof data.version === 'number') render(data);
      return data;
    }

    $('topicInput').addEventListener('input', () => { dirtyFields.topic = true; });
    $('goalInput').addEventListener('input', () => { dirtyFields.goal = true; });

    $('saveTopic').addEventListener('click', async () => {
      const savedValue = $('topicInput').value;
      try {
        $('saveTopic').disabled = true;
        await post('/api/public/rooms/' + encodeURIComponent(roomId) + '/board/topic', { topic: savedValue });
        if ($('topicInput').value === savedValue) {
          dirtyFields.topic = false;
          if (currentBoard) render(currentBoard);
        }
      } catch (e) {
        $('actionError').dataset.transient = '1';
        $('actionError').textContent = e.message || '本題を保存できませんでした。';
      } finally {
        $('saveTopic').disabled = false;
      }
    });

    $('saveGoal').addEventListener('click', async () => {
      const savedValue = $('goalInput').value;
      try {
        $('saveGoal').disabled = true;
        await post('/api/public/rooms/' + encodeURIComponent(roomId) + '/board/goal', { goal: savedValue });
        if ($('goalInput').value === savedValue) {
          dirtyFields.goal = false;
          if (currentBoard) render(currentBoard);
        }
      } catch (e) {
        $('actionError').dataset.transient = '1';
        $('actionError').textContent = e.message || 'ゴールを保存できませんでした。';
      } finally {
        $('saveGoal').disabled = false;
      }
    });

    $('refreshNow').addEventListener('click', async () => {
      try {
        $('refreshNow').disabled = true;
        await post('/api/public/rooms/' + encodeURIComponent(roomId) + '/board/refresh');
      } catch (e) {
        $('actionError').dataset.transient = '1';
        $('actionError').textContent = e.message || '手動更新できませんでした。';
      } finally {
        $('refreshNow').disabled = false;
      }
    });

    fetch('/api/public/rooms/' + encodeURIComponent(roomId) + '/board')
      .then(res => res.ok ? res.json() : null)
      .then(board => { if (board) render(board); })
      .catch(() => {});

    const events = new EventSource('/api/public/rooms/' + encodeURIComponent(roomId) + '/board/events');
    events.addEventListener('board', (event) => {
      try {
        render(JSON.parse(event.data));
        $('conn').textContent = 'ライブ更新中';
        $('conn').className = 'pill ok';
      } catch {}
    });
    events.onerror = () => {
      $('conn').textContent = '再接続中';
      $('conn').className = 'pill warn';
    };
  </script>
</body>
</html>`;
}

function PUBLIC_ROOM_HTML(roomId: string, title: string): string {
  const safeTitle = escapeHtml(title);
  const safeId = escapeHtml(roomId);
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} - ai-meet</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1117; --card: #181c26; --border: #2a3142; --fg: #e6eaf2; --muted: #9aa4b8; --accent: #5b8cff; --danger: #e55353; --ok: #3fb950; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); height: 100vh; height: 100dvh; display: flex; flex-direction: column; }
    header { padding: 14px 20px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    header > strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #status { min-width: 0; overflow-wrap: anywhere; max-height: 30dvh; overflow: auto; }
    main { flex: 1; min-height: 0; padding: clamp(8px, 2vw, 20px); display: flex; flex-direction: column; overflow: auto; }
    .join-card { max-width: 420px; margin: 60px auto; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; width: 100%; }
    input { width: 100%; background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 1rem; margin: 10px 0 14px; }
    button { border: none; border-radius: 8px; padding: 10px 16px; font-size: 0.94rem; cursor: pointer; background: var(--accent); color: #fff; font-weight: 600; }
    button.secondary { background: var(--border); color: var(--fg); }
    button.danger { background: var(--danger); }
    button.active { background: var(--ok); color: #0b110d; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    #stage { flex: 1; min-height: 0; overflow: auto; --screen-strip-size: clamp(88px, 18vw, 144px); }
    #stage.screen-share-active { flex-direction: column; gap: 12px; overflow: hidden; }
    #stage.screen-share-active.screen-share-landscape { --screen-strip-size: clamp(76px, 14vw, 112px); flex-direction: row; }
    #stage.screen-share-active.screen-share-landscape.screen-share-compact { --screen-strip-size: clamp(56px, 10vw, 76px); }
    #screenMain { display: none; }
    #stage.screen-share-active #screenMain { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); flex: 1 1 auto; min-height: 0; width: 100%; }
    #screenMain .tile { width: auto; height: auto; aspect-ratio: auto; min-width: 0; min-height: 0; }
    #screenMain .tile video { object-fit: contain; transform: none; }
    #grid { display: flex; flex-wrap: wrap; justify-content: center; gap: 12px; margin: auto; flex: none; max-width: 100%; }
    #stage.screen-share-active #grid { width: 100%; max-width: none; height: auto; margin: 0; flex-wrap: nowrap; justify-content: flex-start; overflow-x: auto; overflow-y: hidden; padding-bottom: 2px; }
    #stage.screen-share-active #grid .tile { width: var(--screen-strip-size); flex: 0 0 auto; }
    #stage.screen-share-active #grid .tile.full-frame .media { bottom: 0; }
    #stage.screen-share-active.screen-share-landscape #screenMain { width: auto; }
    #stage.screen-share-active.screen-share-landscape #grid { width: var(--screen-strip-size); height: 100%; flex: 0 0 auto; flex-direction: column; overflow-x: hidden; overflow-y: auto; padding-right: 2px; padding-bottom: 0; }
    #stage.screen-share-active.screen-share-landscape #grid .tile { width: 100%; }
    .tile { width: var(--side); aspect-ratio: 1; min-width: 0; background: var(--card); border: 2px solid var(--border); border-radius: 14px; display: grid; place-items: center; position: relative; overflow: hidden; }
    .tile.speaking { border-color: var(--ok); }
    .media { position: absolute; inset: 0; }
    .tile video { display: block; width: 100%; height: 100%; object-fit: cover; }
    .tile video.mirror-self-view { transform: scaleX(-1); }
    .tile-name { max-width: calc(100% - 16px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
    .media:not(:empty) + .tile-name { position: absolute; left: 8px; bottom: 8px; padding: 4px 8px; background: #000a; border-radius: 6px; font-size: 0.875rem; }
    .tile.full-frame .media { bottom: 40px; }
    .tile.full-frame video { object-fit: contain; }
    #controls { display: none; justify-content: center; align-items: center; gap: 10px; flex-wrap: wrap; padding: 14px; border-top: 1px solid var(--border); background: var(--card); }
    #controls select { background: var(--border); color: var(--fg); border: 1px solid #3a435a; border-radius: 8px; padding: 10px 12px; font-size: 0.94rem; font-weight: 600; cursor: pointer; }
    #controls select:disabled { opacity: 0.45; cursor: not-allowed; }
    .error { color: #ff8080; font-size: 0.88rem; margin-top: 8px; }
    #boardPanel { position: fixed; right: 0; top: 56px; bottom: 64px; width: min(440px, 94vw); background: var(--bg); border-left: 1px solid var(--border); box-shadow: -14px 0 34px #0009; z-index: 20; display: flex; flex-direction: column; transform: translateX(0); transition: transform .18s ease-out; }
    #boardPanel.closed { transform: translateX(104%); pointer-events: none; }
    #boardPanelHeader { min-height: 42px; padding: 7px 9px; border-bottom: 1px solid var(--border); background: var(--card); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    #boardPanelHeader strong { font-size: .92rem; }
    #boardPanelHeader a { color: var(--accent); font-size: .8rem; text-decoration: none; }
    #boardPanelHeader button { padding: 6px 9px; font-size: .78rem; }
    #boardFrame { flex: 1; width: 100%; border: 0; background: var(--bg); }
  </style>
</head>
<body>
  <header>
    <strong>${safeTitle}</strong>
    <span id="status" style="font-size:0.85rem; color:var(--muted);">未接続</span>
  </header>

  <main>
    <div id="joinCard" class="join-card">
      <h2 style="margin:0 0 8px;">会議に参加</h2>
      <p style="margin:0; font-size:0.88rem; color:var(--muted);">アカウント不要で参加できます。</p>
      <input id="nameInput" type="text" placeholder="表示名（例: ゲスト）" maxlength="48" />
      <button id="joinBtn" style="width:100%;">参加する</button>
      <div id="error" class="error"></div>
    </div>

    <div id="stage" style="display:none;"><div id="screenMain"></div><div id="grid"></div></div>
    <div id="audioContainer" style="display:none;"></div>
  </main>

  <div id="controls">
    <button id="micBtn" class="secondary">マイク: ON</button>
    <button id="camBtn" class="secondary">カメラ: OFF</button>
    <select id="bgSelect" aria-label="バーチャル背景">
      <option value="blur" selected>背景: ぼかし</option>
      <option value="none">背景: なし</option>
      <option value="preset-studio">背景: スタジオ</option>
      <option value="preset-gradient">背景: グラデーション</option>
      <option value="custom">背景: 画像を選択...</option>
    </select>
    <button id="bgFileBtn" class="secondary" style="display:none;">画像変更</button>
    <input id="bgFileInput" type="file" accept="image/*" style="display:none;" />
    <button id="boardBtn" class="secondary">会話ボード</button>
    <button id="screenBtn" class="secondary">画面共有</button>
    <button id="leaveBtn" class="danger">退出</button>
  </div>

  <aside id="boardPanel" class="closed" aria-hidden="true">
    <div id="boardPanelHeader">
      <strong>会話ボード</strong>
      <span style="display:flex; align-items:center; gap:8px;">
        <a id="boardOpenTab" href="/r/${safeId}/board" target="_blank" rel="noopener">別タブで開く</a>
        <button id="closeBoardBtn" class="secondary" type="button">閉じる</button>
      </span>
    </div>
    <iframe id="boardFrame" title="会話可視化ボード"></iframe>
  </aside>

  <script type="module">
    import { Room, RoomEvent, Track } from 'https://cdn.jsdelivr.net/npm/livekit-client@2.13.3/dist/livekit-client.esm.mjs';

    const roomId = ${JSON.stringify(safeId)};
    const TRACK_PROCESSORS_URL = 'https://cdn.jsdelivr.net/npm/@livekit/track-processors@0.9.0/+esm';
    const TRACK_PROCESSORS_TIMEOUT_MS = 8000;
    const MAX_BG_FILE_BYTES = 10 * 1024 * 1024;
    const MAX_BG_WIDTH = 1920;
    const MAX_BG_HEIGHT = 1080;

    const $ = (id) => document.getElementById(id);
    let room = null;
    let activeRoomSession = 0;
    let micOn = true;
    let camOn = false;
    let screenOn = false;
    let bgSupported = true;
    let bgMode = 'blur';
    let customBgUrl = null;
    let bgBusy = false;
    let trackProcessorsPromise = null;
    const presetBgUrls = {};

    function markBgUnsupported() {
      bgSupported = false;
      bgMode = 'none';
      $('bgSelect').innerHTML = '<option value="none">背景: 非対応</option>';
      $('bgSelect').disabled = true;
      $('bgFileBtn').style.display = 'none';
    }

    function loadTrackProcessors() {
      if (!trackProcessorsPromise) {
        let timerId = null;
        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error('背景モジュールの読み込みがタイムアウトしました')),
            TRACK_PROCESSORS_TIMEOUT_MS,
          );
        });
        trackProcessorsPromise = Promise.race([import(TRACK_PROCESSORS_URL), timeoutPromise])
          .then((mod) => {
            clearTimeout(timerId);
            if (!mod.supportsBackgroundProcessors || !mod.supportsBackgroundProcessors()) {
              return { status: 'unsupported' };
            }
            return { status: 'ok', mod };
          })
          .catch((err) => {
            clearTimeout(timerId);
            console.warn('Failed to load @livekit/track-processors:', err);
            trackProcessorsPromise = null;
            return { status: 'error', error: err };
          });
      }
      return trackProcessorsPromise;
    }

    loadTrackProcessors().then((res) => {
      if (res.status === 'unsupported') {
        markBgUnsupported();
      }
    });

    function getPresetBgUrl(kind) {
      if (presetBgUrls[kind]) return presetBgUrls[kind];
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      if (kind === 'studio') {
        const bg = ctx.createRadialGradient(640, 280, 60, 640, 360, 760);
        bg.addColorStop(0, '#2a344a');
        bg.addColorStop(0.55, '#171c28');
        bg.addColorStop(1, '#0b0e14');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, 1280, 720);
        const glow = ctx.createRadialGradient(220, 140, 10, 220, 140, 420);
        glow.addColorStop(0, 'rgba(91, 140, 255, 0.18)');
        glow.addColorStop(1, 'rgba(91, 140, 255, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, 1280, 720);
      } else {
        const bg = ctx.createLinearGradient(0, 0, 1280, 720);
        bg.addColorStop(0, '#1e293b');
        bg.addColorStop(0.5, '#312e81');
        bg.addColorStop(1, '#0f766e');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, 1280, 720);
      }
      presetBgUrls[kind] = canvas.toDataURL('image/png');
      return presetBgUrls[kind];
    }

    async function prepareCustomBgImage(file) {
      if (!file.type || !file.type.startsWith('image/')) {
        throw new Error('画像ファイルを選択してください');
      }
      if (file.size > MAX_BG_FILE_BYTES) {
        throw new Error('画像サイズは 10MB 以下にしてください');
      }
      const rawUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('画像の読み込みに失敗しました'));
          el.src = rawUrl;
        });
        const scale = Math.min(1, MAX_BG_WIDTH / img.naturalWidth, MAX_BG_HEIGHT / img.naturalHeight);
        const width = Math.max(1, Math.round(img.naturalWidth * scale));
        const height = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const blob = await new Promise((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('画像の変換に失敗しました'))),
            'image/jpeg',
            0.9,
          );
        });
        return URL.createObjectURL(blob);
      } finally {
        URL.revokeObjectURL(rawUrl);
      }
    }

    async function createBgProcessor(mode) {
      if (!bgSupported || mode === 'none') return null;
      const res = await loadTrackProcessors();
      if (res.status === 'unsupported') {
        markBgUnsupported();
        return null;
      }
      if (res.status === 'error') {
        throw res.error || new Error('背景モジュールの読み込みに失敗しました');
      }
      const mod = res.mod;
      if (mode === 'blur') {
        return mod.BackgroundBlur(10);
      }
      if (mode === 'preset-studio') {
        return mod.VirtualBackground(getPresetBgUrl('studio'));
      }
      if (mode === 'preset-gradient') {
        return mod.VirtualBackground(getPresetBgUrl('gradient'));
      }
      if (mode === 'custom' && customBgUrl) {
        return mod.VirtualBackground(customBgUrl);
      }
      return null;
    }

    async function applyBgModeToActiveCamera(mode, alreadyLocked = false) {
      if (!room || !camOn) return true;
      const targetRoom = room;
      const targetSession = activeRoomSession;
      const camPub = targetRoom.localParticipant.getTrackPublication(Track.Source.Camera);
      const videoTrack = camPub?.videoTrack;
      if (!videoTrack) return true;

      if (!alreadyLocked) {
        bgBusy = true;
        $('camBtn').disabled = true;
        $('bgSelect').disabled = true;
        $('bgFileBtn').disabled = true;
      }
      const prevStatus = $('status').textContent;
      try {
        if (mode === 'none') {
          await videoTrack.stopProcessor();
        } else {
          $('status').textContent = '背景を適用中...';
          const processor = await createBgProcessor(mode);
          if (room !== targetRoom || activeRoomSession !== targetSession) return false;
          if (processor) {
            await videoTrack.setProcessor(processor);
          } else {
            await videoTrack.stopProcessor();
          }
        }
        if (room === targetRoom && activeRoomSession === targetSession) {
          $('status').textContent = prevStatus;
        }
        return room === targetRoom && activeRoomSession === targetSession;
      } catch (e) {
        console.error('Background processor error:', e);
        if (room === targetRoom && activeRoomSession === targetSession) {
          $('status').textContent = '背景の切替に失敗しました: ' + (e?.message || e);
        }
        return false;
      } finally {
        if (!alreadyLocked && activeRoomSession === targetSession) {
          bgBusy = false;
          $('camBtn').disabled = false;
          $('bgSelect').disabled = !bgSupported;
          $('bgFileBtn').disabled = false;
        }
      }
    }

    const stage = $('stage');
    const screenMain = $('screenMain');
    const grid = $('grid');
    let width = 0;
    let height = 0;
    function layoutTiles() {
      if (stage.classList.contains('screen-share-active')) {
        grid.style.width = '';
        return;
      }
      const count = grid.childElementCount;
      if (!count || !width || !height) return;

      const gap = parseFloat(getComputedStyle(grid).columnGap);
      const minSide = Math.min(120, width);
      const availableWidth = Math.min(width, height * 2);
      const maxColumns = Math.min(count, Math.floor((width + gap) / (minSide + gap)));
      let columns = maxColumns;
      let side = minSide;
      for (let cols = 1; cols <= maxColumns; cols++) {
        const rows = Math.ceil(count / cols);
        const size = Math.floor(Math.min((availableWidth + gap) / cols, (height + gap) / rows) - gap);
        if (size > side) {
          columns = cols;
          side = size;
        }
      }
      grid.style.width = (columns * side + (columns - 1) * gap) + 'px';
      grid.style.setProperty('--side', side + 'px');
    }
    function useScreenShareLandscape(stageWidth, stageHeight) {
      return stageWidth > stageHeight && stageHeight > 0 && stageHeight < 420;
    }

    function useCompactScreenShareStrip(stageHeight) {
      return stageHeight > 0 && stageHeight < 200;
    }

    function updateScreenShareViewportMode() {
      const landscape = useScreenShareLandscape(width, height);
      stage.classList.toggle('screen-share-landscape', landscape);
      stage.classList.toggle('screen-share-compact', landscape && useCompactScreenShareStrip(height));
    }

    new ResizeObserver(([entry]) => {
      width = Math.floor(entry.contentRect.width);
      height = Math.floor(entry.contentRect.height);
      updateScreenShareViewportMode();
      layoutTiles();
    }).observe(stage);
    new MutationObserver(layoutTiles).observe(grid, { childList: true });

    let screenShareSequence = 0;

    function updateScreenShareLayout() {
      const screenTiles = Array.from(stage.querySelectorAll('.tile.screen-share'));
      const featured = screenTiles.reduce((latest, tile) => {
        if (!latest) return tile;
        return Number(tile.dataset.screenOrder || 0) > Number(latest.dataset.screenOrder || 0) ? tile : latest;
      }, null);
      screenTiles.forEach((tile) => {
        const isFeatured = tile === featured;
        tile.classList.toggle('featured-screen', isFeatured);
        const parent = isFeatured ? screenMain : grid;
        if (tile.parentElement !== parent) parent.appendChild(tile);
      });
      stage.classList.toggle('screen-share-active', Boolean(featured));
      layoutTiles();
    }

    function ensureTile(identity, label, fullFrame = false, isScreen = false) {
      let tile = document.getElementById('tile-' + identity);
      if (!tile) {
        tile = document.createElement('div');
        tile.id = 'tile-' + identity;
        tile.className = fullFrame ? 'tile full-frame' : 'tile';
        tile.innerHTML = '<div class="media"></div><div class="tile-name"></div>';
        grid.appendChild(tile);
      }
      tile.classList.toggle('screen-share', isScreen);
      if (isScreen) {
        tile.dataset.screenOrder = String(++screenShareSequence);
      }
      const name = tile.querySelector('.tile-name');
      name.textContent = label || identity;
      name.title = name.textContent;
      if (isScreen) updateScreenShareLayout();
      return tile;
    }

    function removeTile(identity) {
      const tile = document.getElementById('tile-' + identity);
      if (!tile) return;
      const wasScreen = tile.classList.contains('screen-share');
      tile.remove();
      if (wasScreen) updateScreenShareLayout();
    }

    function cameraFacingMode(track) {
      const sourceFacingMode = track?.getSourceTrackSettings?.()?.facingMode;
      if (sourceFacingMode) return sourceFacingMode;
      const mediaTrack = track?.mediaStreamTrack || (track?.mediaStream?.getVideoTracks?.() || [])[0];
      return mediaTrack?.getSettings?.()?.facingMode;
    }

    function shouldMirrorSelfView(track, isScreen) {
      if (isScreen) return false;
      const facingMode = cameraFacingMode(track);
      return !facingMode || facingMode === 'user';
    }

    function attachLocalVideoElement(track, isScreen) {
      const el = track.attach();
      el.muted = true;
      el.classList.toggle('mirror-self-view', shouldMirrorSelfView(track, isScreen));
      return el;
    }

    $('joinBtn').addEventListener('click', async () => {
      $('error').textContent = '';
      $('joinBtn').disabled = true;
      try {
        const name = $('nameInput').value.trim() || 'Guest';
        const res = await fetch('/api/public/rooms/' + encodeURIComponent(roomId) + '/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to join');

        room = new Room({ adaptiveStream: true, dynacast: true });

        room.on(RoomEvent.ParticipantConnected, (p) => ensureTile(p.identity, p.name || p.identity));
        room.on(RoomEvent.ParticipantDisconnected, (p) => {
          removeTile(p.identity);
          removeTile(p.identity + '-screen');
        });
        room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
          const ids = new Set(speakers.map((s) => s.identity));
          document.querySelectorAll('.tile').forEach((t) => {
            const id = t.id.replace(/^tile-/, '');
            t.classList.toggle('speaking', ids.has(id));
          });
        });
        room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
          if (track.kind === Track.Kind.Audio) {
            const el = track.attach();
            $('audioContainer').appendChild(el);
          } else if (track.kind === Track.Kind.Video) {
            const isScreen = pub.source === Track.Source.ScreenShare;
            const tile = ensureTile(
              isScreen ? participant.identity + '-screen' : participant.identity,
              (participant.name || participant.identity) + (isScreen ? ' (画面共有)' : ''),
              isScreen,
              isScreen,
            );
            const media = tile.querySelector('.media');
            media.innerHTML = '';
            media.appendChild(track.attach());
          }
        });
        room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
          track.detach().forEach((el) => el.remove());
          if (pub.source === Track.Source.ScreenShare) {
            removeTile(participant.identity + '-screen');
          }
        });
        room.on(RoomEvent.LocalTrackPublished, (pub, participant) => {
          if (pub.kind === Track.Kind.Video && pub.track) {
            const isScreen = pub.source === Track.Source.ScreenShare;
            const tile = ensureTile(
              isScreen ? participant.identity + '-screen' : participant.identity,
              (participant.name || participant.identity) + (isScreen ? ' (画面共有・あなた)' : ' (あなた)'),
              true,
              isScreen,
            );
            const media = tile.querySelector('.media');
            media.innerHTML = '';
            media.appendChild(attachLocalVideoElement(pub.track, isScreen));
          }
        });
        room.on(RoomEvent.LocalTrackUnpublished, (pub, participant) => {
          if (pub.kind === Track.Kind.Video) {
            pub.track?.detach().forEach((el) => el.remove());
            if (pub.source === Track.Source.ScreenShare) {
              removeTile(participant.identity + '-screen');
            } else {
              const tile = document.getElementById('tile-' + participant.identity);
              if (tile) tile.querySelector('.media').innerHTML = '';
            }
          }
        });
        const joinedRoom = room;
        const joinedSession = ++activeRoomSession;
        joinedRoom.on(RoomEvent.Disconnected, () => {
          if (room !== joinedRoom || activeRoomSession !== joinedSession) return;
          activeRoomSession++;
          room = null;
          camOn = false;
          screenOn = false;
          micOn = true;
          bgBusy = false;
          $('micBtn').textContent = 'マイク: ON';
          $('micBtn').className = 'secondary';
          $('camBtn').textContent = 'カメラ: OFF';
          $('camBtn').className = 'secondary';
          $('camBtn').disabled = false;
          $('bgSelect').disabled = !bgSupported;
          $('bgFileBtn').disabled = false;
          $('screenBtn').textContent = '画面共有';
          $('screenBtn').className = 'secondary';
          $('status').textContent = '切断されました';
          $('controls').style.display = 'none';
          stage.style.display = 'none';
          grid.replaceChildren();
          screenMain.replaceChildren();
          updateScreenShareLayout();
          $('joinCard').style.display = 'block';
          $('joinBtn').disabled = false;
        });

        await joinedRoom.connect(data.livekitUrl, data.token);
        await joinedRoom.localParticipant.setMicrophoneEnabled(true);

        $('joinCard').style.display = 'none';
        stage.style.display = 'flex';
        $('controls').style.display = 'flex';
        $('status').textContent = '参加中 (' + name + ')';

        ensureTile(joinedRoom.localParticipant.identity, name + ' (あなた)', true);
        joinedRoom.remoteParticipants.forEach((p) => ensureTile(p.identity, p.name || p.identity));
      } catch (e) {
        $('error').textContent = e.message;
        $('joinBtn').disabled = false;
      }
    });

    let boardPanelOpen = false;
    function setBoardPanel(open) {
      boardPanelOpen = open;
      const frame = $('boardFrame');
      if (open && !frame.dataset.loaded) {
        frame.src = '/r/' + encodeURIComponent(roomId) + '/board?embed=1';
        frame.dataset.loaded = '1';
      }
      $('boardPanel').classList.toggle('closed', !open);
      $('boardPanel').setAttribute('aria-hidden', open ? 'false' : 'true');
      $('boardBtn').className = open ? 'active' : 'secondary';
    }
    $('boardBtn').addEventListener('click', () => setBoardPanel(!boardPanelOpen));
    $('closeBoardBtn').addEventListener('click', () => setBoardPanel(false));

    $('micBtn').addEventListener('click', async () => {
      if (!room) return;
      micOn = !micOn;
      await room.localParticipant.setMicrophoneEnabled(micOn);
      $('micBtn').textContent = micOn ? 'マイク: ON' : 'マイク: OFF';
      $('micBtn').className = micOn ? 'secondary' : 'danger';
    });

    // Privacy-first fail-closed policy (intentional):
    // When a virtual background mode (default: blur) is selected and processor
    // loading/initialization fails, keep the camera OFF rather than falling back
    // to unprocessed video so the user's surroundings are never exposed unexpectedly.
    $('camBtn').addEventListener('click', async () => {
      if (!room || bgBusy) return;
      const targetRoom = room;
      const targetSession = activeRoomSession;
      const nextCamOn = !camOn;
      bgBusy = true;
      $('camBtn').disabled = true;
      $('bgSelect').disabled = true;
      $('bgFileBtn').disabled = true;
      try {
        if (nextCamOn) {
          $('camBtn').textContent = bgMode === 'none' || !bgSupported ? 'カメラ起動中...' : 'カメラ起動中 (背景読込)...';
          const existingTrack = targetRoom.localParticipant.getTrackPublication(Track.Source.Camera)?.videoTrack;
          if (existingTrack) {
            if (bgMode === 'none' || !bgSupported) {
              await existingTrack.stopProcessor();
            } else {
              const processor = await createBgProcessor(bgMode);
              if (room !== targetRoom || activeRoomSession !== targetSession) return;
              if (processor) {
                await existingTrack.setProcessor(processor);
              } else {
                await existingTrack.stopProcessor();
              }
            }
            if (room !== targetRoom || activeRoomSession !== targetSession) return;
            await targetRoom.localParticipant.setCameraEnabled(true);
          } else {
            const processor = await createBgProcessor(bgMode);
            if (room !== targetRoom || activeRoomSession !== targetSession) return;
            await targetRoom.localParticipant.setCameraEnabled(
              true,
              processor ? { processor } : undefined,
            );
          }
        } else {
          await targetRoom.localParticipant.setCameraEnabled(false);
        }
        if (room !== targetRoom || activeRoomSession !== targetSession) return;
        camOn = nextCamOn;
      } catch (e) {
        console.error('Camera toggle failed:', e);
        if (room === targetRoom && activeRoomSession === targetSession) {
          const hint = nextCamOn && bgMode !== 'none'
            ? '（背景なしで開始する場合は「背景: なし」を選択してください）'
            : '';
          $('status').textContent = 'カメラ切替エラー: ' + (e?.message || e) + hint;
        }
      } finally {
        if (room === targetRoom && activeRoomSession === targetSession) {
          bgBusy = false;
          $('camBtn').disabled = false;
          $('bgSelect').disabled = !bgSupported;
          $('bgFileBtn').disabled = false;
          $('camBtn').textContent = camOn ? 'カメラ: ON' : 'カメラ: OFF';
          $('camBtn').className = camOn ? 'active' : 'secondary';
        }
      }
    });

    $('bgSelect').addEventListener('change', async (ev) => {
      if (bgBusy) {
        $('bgSelect').value = bgMode;
        return;
      }
      const nextMode = ev.target.value;
      if (nextMode === 'custom' && !customBgUrl) {
        $('bgSelect').value = bgMode;
        $('bgFileInput').click();
        return;
      }
      const prevMode = bgMode;
      const targetSession = activeRoomSession;
      bgMode = nextMode;
      $('bgFileBtn').style.display = bgMode === 'custom' ? 'inline-block' : 'none';
      const ok = await applyBgModeToActiveCamera(bgMode);
      if (!ok && activeRoomSession === targetSession) {
        bgMode = prevMode;
        $('bgSelect').value = prevMode;
        $('bgFileBtn').style.display = prevMode === 'custom' ? 'inline-block' : 'none';
      }
    });

    $('bgFileBtn').addEventListener('click', () => {
      if (bgBusy) return;
      $('bgFileInput').click();
    });

    $('bgFileInput').addEventListener('change', async (ev) => {
      const file = ev.target.files?.[0];
      $('bgFileInput').value = '';
      if (!file || bgBusy) return;
      const prevMode = bgMode;
      const prevCustomUrl = customBgUrl;
      const targetSession = activeRoomSession;
      bgBusy = true;
      $('camBtn').disabled = true;
      $('bgSelect').disabled = true;
      $('bgFileBtn').disabled = true;
      let nextUrl = null;
      try {
        try {
          nextUrl = await prepareCustomBgImage(file);
        } catch (e) {
          console.error('Failed to prepare custom background image:', e);
          if (activeRoomSession === targetSession) {
            $('status').textContent = '背景画像エラー: ' + (e?.message || e);
            $('bgSelect').value = prevMode;
            $('bgFileBtn').style.display = prevMode === 'custom' ? 'inline-block' : 'none';
          }
          return;
        }
        if (activeRoomSession !== targetSession) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        customBgUrl = nextUrl;
        bgMode = 'custom';
        $('bgSelect').value = 'custom';
        $('bgFileBtn').style.display = 'inline-block';
        const ok = await applyBgModeToActiveCamera('custom', true);
        if (ok) {
          if (prevCustomUrl && prevCustomUrl !== nextUrl) {
            URL.revokeObjectURL(prevCustomUrl);
          }
        } else {
          if (customBgUrl === nextUrl) {
            customBgUrl = prevCustomUrl;
            const fallbackMode = prevMode === 'custom' && !prevCustomUrl ? 'blur' : prevMode;
            bgMode = bgSupported ? fallbackMode : 'none';
            $('bgSelect').value = bgMode;
            $('bgFileBtn').style.display = bgMode === 'custom' ? 'inline-block' : 'none';
          }
          URL.revokeObjectURL(nextUrl);
        }
      } finally {
        if (activeRoomSession === targetSession) {
          bgBusy = false;
          $('camBtn').disabled = false;
          $('bgSelect').disabled = !bgSupported;
          $('bgFileBtn').disabled = false;
        }
      }
    });

    $('screenBtn').addEventListener('click', async () => {
      if (!room) return;
      screenOn = !screenOn;
      await room.localParticipant.setScreenShareEnabled(screenOn);
      $('screenBtn').textContent = screenOn ? '画面共有を停止' : '画面共有';
      $('screenBtn').className = screenOn ? 'active' : 'secondary';
    });

    $('leaveBtn').addEventListener('click', async () => {
      if (room) await room.disconnect();
    });
  </script>
</body>
</html>`;
}
