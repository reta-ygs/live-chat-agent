import { Hono } from 'hono';
import {
  ADAPTER_OPTIONS,
  BOT_MODES,
  GEMINI_VOICE_OPTIONS,
  MODE_PRESETS,
  OPENAI_VOICE_OPTIONS,
  type AppConfig,
} from './config.js';
import type { SessionManager, StartSessionRequest } from './sessionManager.js';

export function createApp(config: AppConfig, sessions: SessionManager): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => c.json({ ok: true, state: sessions.getStatus().state }));

  app.get('/api/config', (c) => {
    const availableProviders = [
      ...(config.geminiApiKey ? (['gemini'] as const) : []),
      ...(config.openaiApiKey ? (['openai'] as const) : []),
    ];
    return c.json({
      defaultProvider: config.defaultProvider,
      defaultBotName: config.defaultBotName,
      availableProviders,
      adapters: ADAPTER_OPTIONS,
      modes: BOT_MODES.map((id) => ({
        id,
        label: MODE_PRESETS[id].label,
        description: MODE_PRESETS[id].description,
      })),
      voices: {
        gemini: GEMINI_VOICE_OPTIONS,
        openai: OPENAI_VOICE_OPTIONS,
      },
      defaultVoices: {
        gemini: config.defaultGeminiVoice,
        openai: config.defaultOpenaiVoice,
      },
    });
  });

  app.get('/api/session', (c) => c.json(sessions.getStatus()));

  app.post('/api/session', async (c) => {
    let body: StartSessionRequest;
    try {
      body = await c.req.json<StartSessionRequest>();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    try {
      const status = await sessions.start(body);
      return c.json(status, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes('already active') ? 409 : 400;
      return c.json({ error: message }, code);
    }
  });

  app.delete('/api/session', async (c) => {
    const status = await sessions.stop();
    return c.json(status);
  });

  app.post('/api/session/mute', async (c) => {
    try {
      const body = await c.req.json<{ muted: boolean }>();
      return c.json(sessions.setMuted(Boolean(body.muted)));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/session/vision', async (c) => {
    try {
      const body = await c.req.json<{ enabled: boolean }>();
      return c.json(sessions.setScreenVision(Boolean(body.enabled)));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/session/say', async (c) => {
    try {
      const body = await c.req.json<{ text: string }>();
      sessions.sendText(body.text ?? '');
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/session/click', async (c) => {
    try {
      const body = await c.req.json<{ x: number; y: number }>();
      await sessions.clickAt(Number(body.x), Number(body.y));
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/session/key', async (c) => {
    try {
      const body = await c.req.json<{ key: string }>();
      await sessions.pressKey(String(body.key ?? ''));
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/session/screenshot', async (c) => {
    try {
      const jpeg = await sessions.captureScreenshot();
      return new Response(new Uint8Array(jpeg), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.get('/', (c) => c.html(INDEX_HTML));

  return app;
}

const INDEX_HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>live-chat-agent</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1117; --card: #181c26; --border: #2a3142; --fg: #e6eaf2; --muted: #9aa4b8; --accent: #5b8cff; --danger: #e55353; --ok: #3fb950; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); padding: 24px; max-width: 820px; margin-inline: auto; }
    h1 { font-size: 1.4rem; margin: 0 0 16px; display: flex; align-items: center; gap: 10px; }
    .badge { font-size: 0.75rem; padding: 3px 8px; border-radius: 999px; background: var(--border); color: var(--muted); }
    .badge.connected { background: rgba(63,185,80,0.2); color: var(--ok); }
    .badge.joining { background: rgba(91,140,255,0.2); color: var(--accent); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    label { display: block; font-size: 0.85rem; color: var(--muted); margin-bottom: 6px; }
    input, select, textarea { width: 100%; background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 0.95rem; margin-bottom: 12px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px; }
    button { border: none; border-radius: 8px; padding: 9px 16px; font-size: 0.92rem; cursor: pointer; background: var(--accent); color: #fff; font-weight: 600; }
    button.secondary { background: var(--border); color: var(--fg); }
    button.danger { background: var(--danger); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .checkbox { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; color: var(--fg); font-size: 0.9rem; }
    .checkbox input { width: auto; margin: 0; }
    .error { color: #ff8080; font-size: 0.88rem; margin-top: 8px; white-space: pre-wrap; }
    img#preview { width: 100%; border-radius: 8px; border: 1px solid var(--border); margin-top: 12px; display: none; }
  </style>
</head>
<body>
  <h1>live-chat-agent <span id="stateBadge" class="badge">idle</span></h1>

  <div class="card">
    <label for="url">ミーティング URL（Google Meet / Gather 等）</label>
    <input id="url" type="url" placeholder="https://meet.google.com/xxx-xxxx-xxx" />

    <div class="row">
      <div>
        <label for="provider">AI プロバイダ</label>
        <select id="provider"></select>
      </div>
      <div>
        <label for="voice">声</label>
        <select id="voice"></select>
      </div>
    </div>

    <div class="row">
      <div>
        <label for="mode">モード</label>
        <select id="mode"></select>
      </div>
      <div>
        <label for="botName">表示名</label>
        <input id="botName" type="text" />
      </div>
    </div>

    <label for="customPrompt">追加プロンプト・今回のテーマ（任意）</label>
    <textarea id="customPrompt" rows="2" placeholder="例: 設計レビューの壁打ち相手をしてください"></textarea>

    <label class="checkbox">
      <input id="screenVision" type="checkbox" />
      画面共有の読み取りを有効にする（Gemini Live のみ・約 1.5 秒ごとに画面を送信）
    </label>

    <div class="actions">
      <button id="joinBtn">参加する</button>
      <button id="leaveBtn" class="danger" disabled>退出する</button>
      <button id="muteBtn" class="secondary" disabled>ミュート</button>
      <button id="visionBtn" class="secondary" disabled>画面読み取り ON/OFF</button>
      <button id="shotBtn" class="secondary" disabled>スクリーンショット更新</button>
    </div>
    <div id="error" class="error"></div>
  </div>

  <div class="card" id="controlCard" style="display:none;">
    <label for="sayText">テキストで話しかける / 指示を送る</label>
    <div class="actions">
      <input id="sayText" type="text" placeholder="例: 今の議論を3行で要約して" style="flex:1; margin:0;" />
      <button id="sayBtn">送信</button>
    </div>
    <img id="preview" alt="meeting preview" style="cursor:crosshair;" title="クリックするとブラウザ上の該当位置をクリックします" />
    <div id="moveControls" class="actions" style="margin-top:10px; display:none;">
      <button class="secondary" data-key="ArrowUp">↑</button>
      <button class="secondary" data-key="ArrowDown">↓</button>
      <button class="secondary" data-key="ArrowLeft">←</button>
      <button class="secondary" data-key="ArrowRight">→</button>
      <span style="color:var(--muted); font-size:0.82rem; align-self:center;">画像クリックで画面操作 / 矢印で移動</span>
    </div>
  </div>

  <script>
    let cfg = null;
    let current = { active: false, state: 'idle' };

    const $ = (id) => document.getElementById(id);

    function populateVoices() {
      const p = $('provider').value;
      const voices = cfg.voices[p] || [];
      $('voice').innerHTML = voices.map((v) => \`<option value="\${v}">\${v}</option>\`).join('');
      if (cfg.defaultVoices[p]) $('voice').value = cfg.defaultVoices[p];
    }

    async function loadConfig() {
      const res = await fetch('/api/config');
      cfg = await res.json();
      $('provider').innerHTML = cfg.availableProviders
        .map((p) => \`<option value="\${p}">\${p === 'gemini' ? 'Gemini Live' : 'OpenAI Realtime'}</option>\`)
        .join('');
      $('provider').value = cfg.defaultProvider;
      $('mode').innerHTML = cfg.modes
        .map((m) => \`<option value="\${m.id}">\${m.label} — \${m.description}</option>\`)
        .join('');
      $('botName').value = cfg.defaultBotName;
      populateVoices();
    }

    function renderStatus(s) {
      current = s;
      const badge = $('stateBadge');
      badge.textContent = s.state + (s.active ? \` (\${s.provider})\` : '');
      badge.className = 'badge ' + s.state;
      $('joinBtn').disabled = s.active || s.state !== 'idle';
      $('leaveBtn').disabled = !s.active;
      $('muteBtn').disabled = !s.active;
      $('muteBtn').textContent = s.muted ? 'ミュート解除' : 'ミュート';
      $('visionBtn').disabled = !s.active || !s.supportsScreenVision;
      $('visionBtn').textContent = s.screenVisionEnabled ? '画面読み取り: ON' : '画面読み取り: OFF';
      $('shotBtn').disabled = !s.active;
      $('controlCard').style.display = s.active ? 'block' : 'none';
      if (s.lastError) $('error').textContent = s.lastError;
    }

    async function refreshStatus() {
      const res = await fetch('/api/session');
      renderStatus(await res.json());
    }

    $('provider').addEventListener('change', populateVoices);

    $('joinBtn').addEventListener('click', async () => {
      $('error').textContent = '';
      $('joinBtn').disabled = true;
      $('stateBadge').textContent = 'joining';
      $('stateBadge').className = 'badge joining';
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: $('url').value,
          provider: $('provider').value,
          voice: $('voice').value,
          mode: $('mode').value,
          botName: $('botName').value,
          customPrompt: $('customPrompt').value,
          enableScreenVision: $('screenVision').checked,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        $('error').textContent = data.error || 'Failed to join';
        await refreshStatus();
        return;
      }
      renderStatus(data);
    });

    $('leaveBtn').addEventListener('click', async () => {
      $('error').textContent = '';
      const res = await fetch('/api/session', { method: 'DELETE' });
      $('preview').style.display = 'none';
      renderStatus(await res.json());
    });

    $('muteBtn').addEventListener('click', async () => {
      const res = await fetch('/api/session/mute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ muted: !current.muted }),
      });
      renderStatus(await res.json());
    });

    $('visionBtn').addEventListener('click', async () => {
      const res = await fetch('/api/session/vision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !current.screenVisionEnabled }),
      });
      renderStatus(await res.json());
    });

    function refreshShot() {
      const img = $('preview');
      img.src = '/api/session/screenshot?t=' + Date.now();
      img.style.display = 'block';
      $('moveControls').style.display = 'flex';
    }

    $('shotBtn').addEventListener('click', refreshShot);

    $('preview').addEventListener('click', async (e) => {
      const img = $('preview');
      const rect = img.getBoundingClientRect();
      const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
      const y = Math.round(((e.clientY - rect.top) / rect.height) * 720);
      await fetch('/api/session/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x, y }),
      });
      setTimeout(refreshShot, 700);
    });

    document.querySelectorAll('#moveControls button[data-key]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await fetch('/api/session/key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: btn.dataset.key }),
        });
        setTimeout(refreshShot, 400);
      });
    });

    $('sayBtn').addEventListener('click', async () => {
      const text = $('sayText').value.trim();
      if (!text) return;
      const res = await fetch('/api/session/say', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (res.ok) $('sayText').value = '';
    });

    loadConfig().then(refreshStatus);
    setInterval(refreshStatus, 5000);
  </script>
</body>
</html>`;
