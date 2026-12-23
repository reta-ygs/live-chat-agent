import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { LiveKitAgentSession } from '../src/livekit/agentSession.js';
import { PeerAudioGate } from '../src/livekit/peerAudioGate.js';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp, createPublicApp } from '../src/server.js';

function setup() {
  const config = loadConfig({
    LIVEKIT_URL: 'wss://example.invalid', LIVEKIT_API_KEY: 'test', LIVEKIT_API_SECRET: 'fixture',
    GEMINI_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture',
  });
  const rooms = new RoomManager(config);
  const admin = createAdminApp(config, rooms);
  const post = (path: string, body: object = {}) => admin.request('/api/rooms' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { rooms, admin, post };
}

beforeEach(() => {
  vi.spyOn(LiveKitAgentSession.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(LiveKitAgentSession.prototype, 'stop').mockResolvedValue(undefined);
});

afterEach(() => vi.restoreAllMocks());

it('creates a human-only room, manages two distinct agents and replaces only the requested one', async () => {
  const { post, rooms } = setup();
  const created = await (await post('', { title: 'Meeting' })).json();
  expect(created.agents).toEqual([]);
  expect(LiveKitAgentSession.prototype.start).not.toHaveBeenCalled();
  const path = '/' + created.id + '/agents';
  const primary = { provider: 'gemini', botName: 'Host', customPrompt: 'internal prompt', enableScreenVision: true };
  const second = { provider: 'openai-live', botName: 'Reviewer', listenToAgents: true };
  expect((await post(path, primary)).status).toBe(201);
  const pair = await (await post(path, second)).json();
  const [a, b] = pair.agents;
  expect(a.id).not.toBe(b.id);
  expect(a).toMatchObject({ connected: true, listenToAgents: false, enableScreenVision: true });
  expect(b).toMatchObject({ connected: true, listenToAgents: true, supportsTextInput: false });
  expect((await post('/' + created.id + '/agent/leave')).status).toBe(400);
  const publicApp = createPublicApp(rooms);
  expect((await publicApp.request('/api/rooms' + path)).status).toBe(404);
  expect(await (await publicApp.request('/r/' + created.id)).text()).not.toContain('internal prompt');

  const first = path + '/' + a.id;
  const other = path + '/' + b.id;
  const say = vi.spyOn(LiveKitAgentSession.prototype, 'sendText').mockImplementation(() => {});
  expect((await post(first + '/say', { text: 'hello' })).status).toBe(200);
  expect((await post(other + '/say', { text: 'hello' })).status).toBe(400);
  expect(say).toHaveBeenCalledTimes(1);
  expect((await post(other + '/vision', { enabled: true })).status).toBe(400);
  await post(first + '/mute', { muted: true });
  await post(other + '/listen', { enabled: false });
  expect((await post(first + '/switch', { provider: 'unknown' })).status).toBe(400);
  expect(LiveKitAgentSession.prototype.stop).not.toHaveBeenCalled();
  const result = await (await post(first + '/switch', { provider: 'openai', botName: 'Updated' })).json();
  expect(result.joinUrl).toBe(created.joinUrl);
  expect(result.agents).toMatchObject([
    { id: a.id, provider: 'openai', connected: true, muted: true, botName: 'Updated' },
    { id: b.id, provider: 'openai-live', connected: true, muted: false, listenToAgents: false },
  ]);
  expect(LiveKitAgentSession.prototype.stop).toHaveBeenCalledTimes(1);
  await post(other + '/leave');
  expect(rooms.getRoom(created.id)?.agents.map(agent => agent.connected)).toEqual([true, false]);
  await post(other + '/join');
  expect(rooms.getRoom(created.id)?.agents.every(agent => agent.connected)).toBe(true);
  await post(other + '/remove');
  expect(rooms.getRoom(created.id)?.agents.map(agent => agent.id)).toEqual([a.id]);
  await rooms.stopAll();
  expect(LiveKitAgentSession.prototype.stop).toHaveBeenCalledTimes(4);
});

it('protects agent actions, isolates failures and bounds concurrent additions', async () => {
  const { admin, rooms, post } = setup();
  const { id } = await rooms.createRoom({});
  const path = '/' + id + '/agents';
  const settings = { provider: 'gemini' };
  for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }]) {
    const response = await admin.request('/api/rooms' + path, { method: 'POST', headers, body: JSON.stringify(settings) });
    expect([403, 415]).toContain(response.status);
  }
  expect(LiveKitAgentSession.prototype.start).not.toHaveBeenCalled();
  await post(path, settings);
  vi.mocked(LiveKitAgentSession.prototype.start).mockRejectedValueOnce(new Error('offline'));
  expect((await post(path, settings)).status).toBe(400);
  expect(rooms.getRoom(id)?.agents).toHaveLength(1);
  expect(rooms.getRoom(id)?.agents[0].connected).toBe(true);
  const responses = await Promise.all(Array.from({length: 4}, () => post(path, settings)));
  expect(responses.filter(r => r.ok)).toHaveLength(3);
  const other = await rooms.createRoom({});
  const slot = rooms.getRoom(id)!.agents[0];
  expect((await post('/' + other.id + '/agents/' + slot.id + '/leave')).status).toBe(400);
  expect(rooms.getRoom(id)?.agents.every(agent => agent.connected)).toBe(true);
  await rooms.finishRoom(id, null, () => true);
  expect(rooms.getRoom(id)).toBeNull();
  expect(LiveKitAgentSession.prototype.stop).toHaveBeenCalledTimes(5);
});

it('prevents a late model replacement after closing the room', async () => {
  const { rooms } = setup();
  const { id } = await rooms.createRoom({});
  const { agents } = await rooms.addAgent(id, { provider: 'gemini' });
  const waiting = Promise.withResolvers<void>();
  vi.mocked(LiveKitAgentSession.prototype.stop).mockReturnValueOnce(waiting.promise);
  const switching = rooms.joinAgent(id, agents[0].id, { provider: 'openai-live' });
  await expect(rooms.joinAgent(id, agents[0].id, { provider: 'openai' })).rejects.toThrow('joining');
  const closing = rooms.deleteRoom(id);
  waiting.resolve();
  await expect(switching).rejects.toThrow('cancelled');
  await closing;
  expect(LiveKitAgentSession.prototype.start).toHaveBeenCalledTimes(1);
  expect(rooms.listRooms()).toEqual([]);
});

it('accepts only one bounded peer turn per human utterance, never rearming on AI speech', () => {
  const gate = new PeerAudioGate();
  expect(gate.accepts('a', true, 500)).toBe(false);
  gate.humanSpeech(1000);
  expect(gate.accepts('a', true, 1200)).toBe(false);
  expect(gate.accepts('a', false, 1500)).toBe(false);
  expect(gate.accepts('b', true, 1600)).toBe(true);
  expect(gate.accepts('a', true, 1700)).toBe(false);
  gate.humanSpeech(1800);
  expect(gate.accepts('b', true, 2300)).toBe(true);
  expect(gate.accepts('b', true, 3400)).toBe(false);
  expect(gate.accepts('a', true, 3600)).toBe(false);
  gate.humanSpeech(4000);
  for (let time = 4500; time < 16500; time += 500) expect(gate.accepts('a', true, time)).toBe(true);
  expect(gate.accepts('a', true, 16500)).toBe(false);
  gate.humanSpeech(18000);
  expect(gate.accepts('a', true, 39000)).toBe(false);
});
