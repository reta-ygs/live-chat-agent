import { runInNewContext } from 'node:vm';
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
    expect(body).toMatchObject({
      offload: {
        supportedProviders: ['gemini', 'openai'],
        backendCredentials: { gemini: true, openai: false },
        providers: ['auto', 'gemini', 'openai'],
        reasoningEfforts: ['low', 'medium', 'high'],
        defaults: {
          enabled: false,
          provider: 'auto',
          geminiModel: 'gemini-3.8-flash',
          openaiModel: 'gpt-6.3-astra',
          reasoningEffort: 'medium',
          webSearch: true,
        },
      },
    });
  });

  it('offers GPT-Live with OpenAI credentials and enforces audio-only room capabilities', async () => {
    const both = { ...config, openaiCredential: 'test-openai-key' };
    const manager = new RoomManager(both);
    const app = createAdminApp(both, manager);
    const options = await (await app.request('/api/config')).json();
    expect(options).toMatchObject({
      defaultProvider: 'gemini',
      availableProviders: ['gemini', 'gemini-duplex', 'openai', 'openai-live'],
      voices: { 'openai-live': ['harema', 'shida'] },
      defaultVoices: { 'openai-live': 'harema', openai: 'marin' },
      screenVisionProviders: ['gemini', 'gemini-duplex'],
      defaultOpenaiInterruptPreset: 'backchannel',
      openaiInterruptMs: 800,
      openaiSemanticEagerness: 'low',
    });
    expect(options.openaiInterruptPresets).toEqual([
      expect.objectContaining({ id: 'backchannel' }),
      expect.objectContaining({ id: 'immediate' }),
    ]);
    const response = await app.request('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai-live', voice: 'shida', autoJoinAgent: false, enableScreenVision: true,
      }),
    });
    expect(response.status).toBe(201);
    const room = await response.json();
    expect(room).toMatchObject({
      provider: 'openai-live', model: 'gpt-live-1.2', voice: 'shida',
      supportsScreenVision: false, screenVisionEnabled: false, supportsTextInput: false,
    });
    expect(() => manager.setScreenVision(room.id, true)).toThrow('video');
    expect(manager.listRooms()[0].screenVisionEnabled).toBe(false);
    await expect(rooms.createRoom({ provider: 'openai-live', autoJoinAgent: false })).rejects.toThrow('API key');
  });

  it('stores and validates the OpenAI Realtime interruption preset per agent', async () => {
    const both = { ...config, openaiCredential: 'test-openai-key' };
    const manager = new RoomManager(both);
    const room = await manager.createRoom({
      provider: 'openai', autoJoinAgent: false, openaiInterruptPreset: 'immediate',
    });
    expect(room).toMatchObject({ provider: 'openai', openaiInterruptPreset: 'immediate' });

    const defaultRoom = await manager.createRoom({ provider: 'openai', autoJoinAgent: false });
    expect(defaultRoom.openaiInterruptPreset).toBe('backchannel');
    await expect(manager.createRoom({
      provider: 'openai', autoJoinAgent: false, openaiInterruptPreset: 'unexpected' as never,
    })).rejects.toThrow('Invalid OpenAI interruption preset');
  });

  it('switches Japanese voices and restores screen controls when returning to Gemini', async () => {
    const both = { ...config, openaiCredential: 'test-openai-key' };
    const manager = new RoomManager(both);
    const room = await manager.createRoom({ title: 'AI test' });
    const app = createAdminApp(both, manager);
    const page = await (await app.request('/')).text();
    const script = page.split('<script>')[1].split('</script>')[0];
    const makeElement = () => ({
      value: '', checked: true, hidden: false, disabled: false, innerHTML: '',
      addEventListener: vi.fn(), showModal: vi.fn(), close: vi.fn(),
    });
    const elements: Record<string, ReturnType<typeof makeElement>> = {};
    const payloads: unknown[] = [];
    const window = {} as { editAgent: (id: string) => void; invitePreset: (id: string, index: number, version: number) => Promise<void> };
    const storage = new Map<string, string>();
    let failRefresh = false;
    await runInNewContext(script.slice(0, script.lastIndexOf('setInterval(')), {
      document: { getElementById: (id: string) => elements[id] ??= makeElement() },
      window,
      confirm: () => true,
      localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) },
      fetch: (path: string, options: RequestInit) => {
        if (options.method === 'POST') {
          payloads.push([path, JSON.parse(String(options.body))]);
          return Response.json({ ok: true });
        }
        if (failRefresh) return Response.json({error: 'offline'}, {status: 503});
        return app.request(path, options);
      },
    });
    await elements.createBtn.addEventListener.mock.calls[0][1]();
    expect(payloads[0]).toEqual(['/api/rooms', { title: '', autoJoinAgent: false }]);
    window.editAgent(room.id);
    const { provider, voice, screenVisionLabel, liveNotice } = elements;
    const change = provider.addEventListener.mock.calls[0][1];
    expect(provider.value).toBe('gemini');
    provider.value = 'openai-live';
    change();
    expect(screenVisionLabel.hidden).toBe(true);
    expect(elements.offloadEnabledLabel.hidden).toBe(true);
    expect(elements.offloadSettings.hidden).toBe(true);
    expect(liveNotice.hidden).toBe(false);
    expect(elements.openaiInterruptWrap.hidden).toBe(true);
    expect(voice.value).toBe('harema');
    expect(voice.innerHTML).toContain('shida');
    voice.value = 'shida';
    expect(elements.listenToAgents.checked).toBe(false);
    elements.presetName.value = '司会';
    elements.savePreset.addEventListener.mock.calls[0][1]();
    expect(storage.size).toBe(1);
    expect([...storage.values()][0]).not.toContain('test-openai-key');
    await elements.submitAgent.addEventListener.mock.calls[0][1]();
    expect(payloads[1]).toMatchObject(['/api/rooms/' + room.id + '/agents', {
      provider: 'openai-live', voice: 'shida', enableScreenVision: false, listenToAgents: false,
      offload: expect.objectContaining({ enabled: false }),
    }]);
    await window.invitePreset('another-room', 0, 1);
    expect(payloads[2]).toMatchObject(['/api/rooms/another-room/agents', { provider: 'openai-live', voice: 'shida' }]);
    provider.value = 'openai';
    change();
    expect(elements.openaiInterruptWrap.hidden).toBe(false);
    expect(elements.openaiInterruptPreset.innerHTML).toContain('相槌で止めない');
    expect(elements.openaiInterruptPreset.value).toBe('backchannel');
    elements.openaiInterruptPreset.value = 'immediate';
    provider.value = 'gemini';
    change();
    expect(screenVisionLabel.hidden).toBe(false);
    expect(elements.offloadEnabledLabel.hidden).toBe(false);
    expect(liveNotice.hidden).toBe(true);
    expect(voice.value).toBe('Aoede');
    elements.offloadEnabled.checked = true;
    elements.offloadProvider.value = 'openai';
    elements.offloadReasoning.value = 'high';
    elements.offloadModel.value = 'backend-custom';
    elements.offloadWebSearch.checked = false;
    elements.presetName.value = 'Gemini';
    elements.savePreset.addEventListener.mock.calls[0][1]();
    const storedPresets = JSON.parse([...storage.values()][0]) as Array<{ name: string; settings: { offload?: unknown } }>;
    expect(storedPresets.find((preset) => preset.name === 'Gemini')?.settings.offload).toEqual({
      enabled: true,
      provider: 'openai',
      model: 'backend-custom',
      reasoningEffort: 'high',
      webSearch: false,
    });
    await window.invitePreset('another-room', 0, 2);
    expect(elements.roomsContainer.innerHTML).toContain("invitePreset('" + room.id + "',0,2)");
    failRefresh = true;
    elements.presetList.value = '0';
    elements.deletePreset.addEventListener.mock.calls[0][1]();
    const before = payloads.length;
    await window.invitePreset(room.id, 0, 2);
    expect(payloads).toHaveLength(before);
    expect(elements.error.textContent).toContain('プリセットが変更');
    expect(elements.roomRefreshError.textContent).toContain('offline');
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
        body: JSON.stringify({ title: '失敗する会議', autoJoinAgent: true }),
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

  it('fits square meeting tiles to joins, screen sharing and portrait rotation', async () => {
    const manager = new RoomManager(config);
    const room = await manager.createRoom({ title: 'Meeting', autoJoinAgent: false });
    const page = await (await createPublicApp(manager).request('/r/' + room.id)).text();
    const script = page.slice(page.indexOf("const stage = $('stage');"), page.indexOf('function ensureTile('));
    const stageClasses = new Set<string>();
    const stage = {
      width: 1240,
      height: 560,
      classList: {
        contains: (name: string) => stageClasses.has(name),
        toggle: (name: string, enabled: boolean) => {
          if (enabled) stageClasses.add(name);
          else stageClasses.delete(name);
        },
      },
    };
    const grid = { childElementCount: 4, style: { width: '', setProperty: vi.fn() } };
    const callbacks = new Map<object, () => void>();
    class Observer {
      constructor(private callback: (entries: { contentRect: typeof stage }[]) => void) {}
      observe(element: object) { callbacks.set(element, () => this.callback([{ contentRect: stage }])); }
    }
    const layoutHelpers = runInNewContext(script + ';({ useScreenShareLandscape, useCompactScreenShareStrip })', {
      $: (id: string) => id === 'stage' ? stage : grid,
      getComputedStyle: () => ({ columnGap: '12px' }),
      ResizeObserver: Observer, MutationObserver: Observer,
    }) as {
      useScreenShareLandscape: (width: number, height: number) => boolean;
      useCompactScreenShareStrip: (height: number) => boolean;
    };
    callbacks.get(stage)!();
    expect(grid.style.width).toBe('560px');
    expect(grid.style.setProperty).toHaveBeenLastCalledWith('--side', '274px');
    grid.childElementCount++;
    callbacks.get(grid)!();
    expect(grid.style.width).toBe('846px');
    Object.assign(stage, { width: 393.6, height: 650 });
    callbacks.get(stage)!();
    expect(grid.style.width).toBe('392px');
    expect(grid.style.setProperty).toHaveBeenLastCalledWith('--side', '190px');
    stage.width = 374;
    callbacks.get(stage)!();
    expect(grid.style.width).toBe('374px');
    expect(grid.style.setProperty).toHaveBeenLastCalledWith('--side', '181px');
    grid.childElementCount = 2;
    callbacks.get(grid)!();
    expect(grid.style.width).toBe('319px');
    expect(grid.style.setProperty).toHaveBeenLastCalledWith('--side', '319px');

    expect(layoutHelpers.useScreenShareLandscape(844, 234)).toBe(true);
    expect(layoutHelpers.useScreenShareLandscape(568, 180)).toBe(true);
    expect(layoutHelpers.useScreenShareLandscape(844, 420)).toBe(false);
    expect(layoutHelpers.useScreenShareLandscape(390, 500)).toBe(false);
    expect(layoutHelpers.useCompactScreenShareStrip(180)).toBe(true);
    expect(layoutHelpers.useCompactScreenShareStrip(200)).toBe(false);
    Object.assign(stage, { width: 844, height: 234 });
    callbacks.get(stage)!();
    expect(stage.classList.contains('screen-share-landscape')).toBe(true);
    expect(stage.classList.contains('screen-share-compact')).toBe(false);
    Object.assign(stage, { width: 568, height: 150 });
    callbacks.get(stage)!();
    expect(stage.classList.contains('screen-share-compact')).toBe(true);
    Object.assign(stage, { width: 390, height: 500 });
    callbacks.get(stage)!();
    expect(stage.classList.contains('screen-share-landscape')).toBe(false);
    expect(stage.classList.contains('screen-share-compact')).toBe(false);
  });

  it('promotes the latest screen share to the main stage and restores the grid when it ends', async () => {
    const manager = new RoomManager(config);
    const room = await manager.createRoom({ title: 'Screen layout', autoJoinAgent: false });
    const page = await (await createPublicApp(manager).request('/r/' + room.id)).text();
    expect(page).toContain('#stage.screen-share-active #screenMain');
    expect(page).toContain('#screenMain .tile video { object-fit: contain; transform: none; }');
    expect(page).toContain('#stage.screen-share-active #grid .tile');
    expect(page).toContain('#stage.screen-share-active.screen-share-landscape #grid');
    expect(page).toContain('--screen-strip-size: clamp(76px, 14vw, 112px)');
    expect(page).toContain('--screen-strip-size: clamp(56px, 10vw, 76px)');
    expect(page).toContain('overflow-y: auto');

    const landscapeStripMatch = page.match(/screen-share-landscape \{ --screen-strip-size: clamp\((\d+)px, 14vw, (\d+)px\)/);
    const compactStripMatch = page.match(/screen-share-landscape\.screen-share-compact \{ --screen-strip-size: clamp\((\d+)px, 10vw, (\d+)px\)/);
    expect(landscapeStripMatch).not.toBeNull();
    expect(compactStripMatch).not.toBeNull();
    const clampValue = (min: number, preferred: number, max: number) => Math.min(max, Math.max(min, preferred));
    const stripSize = (viewportWidth: number, compact: boolean) => {
      const match = (compact ? compactStripMatch : landscapeStripMatch)!;
      return clampValue(Number(match[1]), viewportWidth * (compact ? 0.10 : 0.14), Number(match[2]));
    };
    const expectSharedVideoLargerThanStrip = (
      viewportWidth: number,
      stageWidth: number,
      stageHeight: number,
      compact: boolean,
    ) => {
      const strip = stripSize(viewportWidth, compact);
      const mainWidth = stageWidth - strip - 12;
      const mediaWidth = mainWidth - 8;
      const mediaHeight = stageHeight - 40 - 8;
      const scale = Math.min(mediaWidth / 16, mediaHeight / 9);
      expect(16 * scale).toBeGreaterThan(strip);
      expect(9 * scale).toBeGreaterThan(strip);
    };
    expectSharedVideoLargerThanStrip(844, 810, 234, false);
    expectSharedVideoLargerThanStrip(568, 534, 120, true);

    class FakeElement {
      id = '';
      dataset: Record<string, string> = {};
      parentElement: FakeElement | null = null;
      children: FakeElement[] = [];
      textContent = '';
      title = '';
      classes = new Set<string>();
      style = { width: '', setProperty: vi.fn() };
      classList = {
        add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
        remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
        toggle: (name: string, force?: boolean) => {
          const enabled = force ?? !this.classes.has(name);
          if (enabled) this.classes.add(name);
          else this.classes.delete(name);
          return enabled;
        },
        contains: (name: string) => this.classes.has(name),
      };

      set className(value: string) {
        this.classes = new Set(value.split(/\s+/).filter(Boolean));
      }

      set innerHTML(value: string) {
        this.children = [];
        if (value.includes('media') && value.includes('tile-name')) {
          const media = new FakeElement();
          media.classList.add('media');
          const name = new FakeElement();
          name.classList.add('tile-name');
          this.appendChild(media);
          this.appendChild(name);
        }
      }

      get childElementCount() {
        return this.children.length;
      }

      appendChild(child: FakeElement) {
        if (child.parentElement) {
          child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
        }
        child.parentElement = this;
        this.children.push(child);
        return child;
      }

      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((item) => item !== this);
        this.parentElement = null;
      }

      querySelector(selector: string) {
        return this.querySelectorAll(selector)[0] ?? null;
      }

      querySelectorAll(selector: string) {
        const wanted = selector.split('.').filter(Boolean);
        const matches: FakeElement[] = [];
        const visit = (element: FakeElement) => {
          for (const child of element.children) {
            if (wanted.every((name) => child.classes.has(name))) matches.push(child);
            visit(child);
          }
        };
        visit(this);
        return matches;
      }
    }

    const stage = new FakeElement();
    const screenMain = new FakeElement();
    const grid = new FakeElement();
    stage.appendChild(screenMain);
    stage.appendChild(grid);
    const created: FakeElement[] = [];
    const document = {
      createElement: () => {
        const element = new FakeElement();
        created.push(element);
        return element;
      },
      getElementById: (id: string) => created.find((element) => element.id === id) ?? null,
    };
    const layoutTiles = vi.fn();
    const start = page.indexOf('    let screenShareSequence = 0;');
    const end = page.indexOf('    function cameraFacingMode', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const helpers = runInNewContext(
      page.slice(start, end) + ';({ ensureTile, removeTile })',
      { document, stage, screenMain, grid, layoutTiles },
    ) as {
      ensureTile: (identity: string, label: string, fullFrame?: boolean, isScreen?: boolean) => FakeElement;
      removeTile: (identity: string) => void;
    };

    const firstShare = helpers.ensureTile('alice-screen', 'Alice (画面共有)', true, true);
    expect(firstShare.classList.contains('screen-share')).toBe(true);
    expect(firstShare.classList.contains('featured-screen')).toBe(true);
    expect(firstShare.parentElement).toBe(screenMain);
    expect(stage.classList.contains('screen-share-active')).toBe(true);

    const cameraTile = helpers.ensureTile('alice', 'Alice');
    expect(cameraTile.classList.contains('screen-share')).toBe(false);
    expect(cameraTile.parentElement).toBe(grid);

    const secondShare = helpers.ensureTile('bob-screen', 'Bob (画面共有)', true, true);
    expect(secondShare.parentElement).toBe(screenMain);
    expect(secondShare.classList.contains('featured-screen')).toBe(true);
    expect(firstShare.parentElement).toBe(grid);
    expect(firstShare.classList.contains('featured-screen')).toBe(false);

    helpers.removeTile('bob-screen');
    expect(firstShare.parentElement).toBe(screenMain);
    expect(firstShare.classList.contains('featured-screen')).toBe(true);
    expect(stage.classList.contains('screen-share-active')).toBe(true);

    helpers.removeTile('alice-screen');
    expect(stage.classList.contains('screen-share-active')).toBe(false);
    expect(layoutTiles).toHaveBeenCalled();
  });

  it('mirrors the local self-view only for front or default cameras', async () => {
    const manager = new RoomManager(config);
    const room = await manager.createRoom({ title: 'Mirror', autoJoinAgent: false });
    const page = await (await createPublicApp(manager).request('/r/' + room.id)).text();
    expect(page).toContain('.tile video.mirror-self-view { transform: scaleX(-1); }');

    const start = page.indexOf('function cameraFacingMode');
    const end = page.indexOf("    $('joinBtn').addEventListener", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const helpers = runInNewContext(
      page.slice(start, end) + ';({ shouldMirrorSelfView, attachLocalVideoElement })',
      {},
    ) as {
      shouldMirrorSelfView: (track: object, isScreen: boolean) => boolean;
      attachLocalVideoElement: (track: { attach: () => object }, isScreen: boolean) => object;
    };

    const mediaTrack = (facingMode?: string) => ({ getSettings: () => ({ facingMode }) });
    const makeVideoElement = () => {
      const classes = new Set<string>();
      return {
        muted: false,
        classes,
        classList: {
          toggle: (name: string, enabled: boolean) => {
            if (enabled) classes.add(name);
            else classes.delete(name);
          },
        },
      };
    };
    const attachFor = (trackMedia: object, isScreen: boolean) => {
      const el = makeVideoElement();
      const track = { mediaStreamTrack: trackMedia, attach: () => el };
      expect(helpers.attachLocalVideoElement(track, isScreen)).toBe(el);
      return el;
    };

    for (const [facingMode, isScreen, expected] of [
      ['user', false, true],
      [undefined, false, true],
      ['environment', false, false],
      ['left', false, false],
      ['right', false, false],
      ['user', true, false],
    ] as const) {
      const el = attachFor(mediaTrack(facingMode), isScreen);
      expect(el.muted).toBe(true);
      expect(el.classes.has('mirror-self-view')).toBe(expected);
    }

    const processedRearCamera = {
      getSourceTrackSettings: () => ({ facingMode: 'environment' }),
      mediaStreamTrack: mediaTrack(undefined),
    };
    expect(helpers.shouldMirrorSelfView(processedRearCamera, false)).toBe(false);
  });


  it('serves a live board snapshot, topic editing, SSE and safe board HTML', async () => {
    const manager = new RoomManager(config);
    const room = await manager.createRoom({
      title: 'ボード <img src=x onerror=alert(1)>',
      autoJoinAgent: false,
    });
    const app = createPublicApp(manager);

    const initial = await app.request('/api/public/rooms/' + room.id + '/board');
    expect(initial.status).toBe(200);
    const initialBoard = await initial.json() as { active: boolean; topic: string; version: number };
    expect(initialBoard).toMatchObject({ active: false, topic: '' });

    const crossSite = await app.request('/api/public/rooms/' + room.id + '/board/topic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ topic: 'bad' }),
    });
    expect(crossSite.status).toBe(403);

    const topic = await app.request('/api/public/rooms/' + room.id + '/board/topic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '  設計方針を決める  ' }),
    });
    expect(topic.status).toBe(200);
    expect(await topic.json()).toMatchObject({ topic: '設計方針を決める', active: false });

    const goal = await app.request('/api/public/rooms/' + room.id + '/board/goal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: '  実装方針を合意する  ' }),
    });
    expect(goal.status).toBe(200);
    expect(await goal.json()).toMatchObject({ goal: '実装方針を合意する' });

    const manualWithoutAgent = await app.request('/api/public/rooms/' + room.id + '/board/refresh', { method: 'POST' });
    expect(manualWithoutAgent.status).toBe(400);

    const events = await app.request('/api/public/rooms/' + room.id + '/board/events');
    expect(events.status).toBe(200);
    expect(events.headers.get('content-type')).toContain('text/event-stream');
    const reader = events.body!.getReader();
    const first = await reader.read();
    await reader.cancel();
    const eventText = new TextDecoder().decode(first.value);
    expect(eventText).toContain('event: board');
    expect(eventText).toContain('"topic":"設計方針を決める"');

    const page = await (await app.request('/r/' + room.id + '/board')).text();
    expect(page).toContain('ボード &lt;img src=x onerror=alert(1)&gt;');
    expect(page).not.toContain('ボード <img src=x');
    expect(page).toContain('textContent');
    expect(page).toContain('EventSource');

    const meetingPage = await (await app.request('/r/' + room.id)).text();
    expect(meetingPage).toContain('id="boardPanel"');
    expect(meetingPage).toContain('/board?embed=1');

    const closingEvents = await app.request('/api/public/rooms/' + room.id + '/board/events');
    const closingReader = closingEvents.body!.getReader();
    await closingReader.read();
    await manager.deleteRoom(room.id);
    const finalRead = await Promise.race([
      closingReader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE did not close')), 1000)),
    ]);
    if (!finalRead.done) {
      expect(new TextDecoder().decode(finalRead.value)).toContain('"closed":true');
      await expect(closingReader.read()).resolves.toMatchObject({ done: true });
    } else {
      expect(finalRead.done).toBe(true);
    }

    await manager.stopAll();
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
