import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { EgressClient } from 'livekit-server-sdk';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import crypto, { randomUUID } from 'node:crypto';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { createAdminApp, createPublicApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { KubernetesLeaseLeaderElection } from '../src/leaderElection.js';
import { LiveKitAgentSession } from '../src/livekit/agentSession.js';
import { RecordingService } from '../src/livekit/recordingService.js';
import { RoomManager } from '../src/roomManager.js';

type Row = {
  egressId: string;
  roomName: string;
  roomComposite: { roomName: string; fileOutputs: { filepath: string }[] };
  status: string;
  endedAt?: string;
};

function terminal(row: Row, status = 'EGRESS_COMPLETE'): Row {
  return { ...row, status, endedAt: '1000000000' };
}

async function setup(regional = false, disconnectStop = false) {
  const hosts: string[] = [];
  const firstHost = 'test-' + randomUUID() + '.livekit.cloud';
  const backup = 'backup.invalid';
  const rows: Row[] = [];
  const stops: string[] = [];
  const queries: { roomName?: string; egressId?: string }[] = [];
  const methods: string[] = [];
  const rpc = {
    start: async (row: Row) => Response.json(row),
    stop: async (row: Row) => Response.json(terminal(row)),
    list: async (items: Row[]) => Response.json({ items }),
  };
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const method = url.pathname.split('/').at(-1)!;
    methods.push(method);
    hosts.push(url.hostname);
    if (regional && url.pathname === '/settings/regions') {
      return Response.json({ regions: [{ url: 'https://' + backup }] });
    }
    if (regional && method !== 'StartRoomCompositeEgress' && url.hostname === firstHost) {
      if (disconnectStop && method === 'StopEgress') throw new Error('network');
      return Response.json({ code: 'internal' }, { status: 503 });
    }
    const body = JSON.parse(String(init.body));
    if (method === 'StartRoomCompositeEgress') {
      const row = {
        egressId: 'job-' + rows.length,
        roomName: body.roomName,
        roomComposite: { roomName: body.roomName, fileOutputs: [{ filepath: body.fileOutputs[0].filepath }] },
        status: 'EGRESS_ACTIVE',
      };
      rows.push(row);
      return rpc.start(row);
    }
    if (method === 'ListEgress') {
      queries.push(body);
      return rpc.list(
        rows.filter((row) =>
          body.egressId ? body.egressId === row.egressId : body.roomName === row.roomName,
        ),
      );
    }
    if (method === 'StopEgress') {
      stops.push(body.egressId);
      return rpc.stop(rows.find((row) => row.egressId === body.egressId)!);
    }
    throw new Error('Unexpected RPC');
  });
  const config = loadConfig({
    LIVEKIT_URL: regional ? 'wss://' + firstHost : 'wss://example.invalid',
    LIVEKIT_API_KEY: 'fixture',
    LIVEKIT_API_SECRET: 'fixture',
    GEMINI_API_KEY: 'fixture',
    R2_ACCOUNT_ID: 'fixture',
    R2_BUCKET: 'fixture',
    R2_ACCESS_KEY_ID: 'fixture',
    R2_SECRET_ACCESS_KEY: 'fixture',
  });
  const rooms = new RoomManager(config);
  const create = () => rooms.createRoom({ autoJoinAgent: false, title: 'meeting' });
  const { id } = await create();
  return { rooms, id, create, rows, rpc, stops, queries, methods, config, hosts, firstHost, backup };
}

describe('recording lifecycle', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for a late start and stops only its own job before shutdown', async () => {
    const { rooms, id, rows, rpc, stops } = await setup();
    const enter = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    rpc.start = async (row) => {
      enter.resolve();
      await resume.promise;
      return Response.json(row);
    };
    const result = rooms.startRecording(id).then(
      () => 'accepted',
      () => 'rejected',
    );
    await enter.promise;
    let finished = false;
    const drain = rooms.stopAll().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const early = finished;
    rows.push({ ...rows[0], egressId: 'foreign' });
    resume.resolve();
    await drain;
    expect({ early, result: await result, stops }).toEqual({
      early: false,
      result: 'rejected',
      stops: ['job-0'],
    });
    expect(rooms.listRooms()).toHaveLength(0);
  });

  it('does not duplicate starts or concurrent stop, delete and shutdown requests', async () => {
    const { rooms, id, rows, stops } = await setup();
    const first = rooms.startRecording(id);
    await expect(rooms.startRecording(id)).rejects.toThrow();
    await first;
    const outcomes = await Promise.allSettled([
      rooms.stopRecording(id),
      rooms.stopRecording(id),
      rooms.deleteRoom(id),
      rooms.stopAll(),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'rejected', 'fulfilled', 'fulfilled']);
    expect(rooms.unresolvedRecordings()).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(stops).toEqual(['job-0']);
  });

  it.each([
    [400, 'invalid_argument'],
    [401, 'unauthenticated'],
    [403, 'permission_denied'],
  ] as const)('allows a new request after a definite rejection (%s)', async (status, code) => {
    const { rooms, id, rpc, rows } = await setup();
    rpc.start = async () => Response.json({ code }, { status });
    await expect(rooms.startRecording(id)).rejects.toThrow(/rejected/);
    rpc.start = async (row) => Response.json(row);
    await rooms.startRecording(id);
    expect(rows).toHaveLength(2);
  });

  it.each(['lost', 'server', 'invalid-response'])(
    'recovers by exact output after %s without replaying start',
    async (mode) => {
      const { rooms, id, rpc, rows, queries, stops, methods } = await setup();
      rpc.start = async (row) => {
        if (mode === 'lost') throw new Error('timeout');
        if (mode === 'server') return Response.json({ code: 'internal' }, { status: 500 });
        return Response.json({ ...row, roomName: 'incorrect' });
      };
      await expect(rooms.startRecording(id)).rejects.toThrow();
      const original = rows[0];
      rows.push({
        ...original,
        egressId: 'foreign',
        roomComposite: { ...original.roomComposite, fileOutputs: [{ filepath: 'different' }] },
      });
      await rooms.recordingAction(rooms.getRoom(id)!.recordingAttempt!.attemptId, 'check', () => true);
      const recovered = rooms.getRoom(id)!;
      expect(recovered.activeRecording?.egressId).toBe('job-0');
      expect(queries[0]).toEqual({ roomName: original.roomName });
      await rooms.stopRecording(id);
      expect(queries[1]).toEqual({ egressId: 'job-0' });
      expect(methods.filter((m) => m === 'StartRoomCompositeEgress')).toHaveLength(1);
      expect(stops).toEqual(['job-0']);
    },
  );

  it.each(['missing', 'duplicate', 'wrong-file', 'wrong-room', 'wrong-id', 'no-request'])(
    'never stops on an ambiguous lookup (%s)',
    async (mode) => {
      const { rooms, id, rpc, rows, stops } = await setup();
      await rooms.startRecording(id);
      const row = rows[0];
      if (mode === 'wrong-file') row.roomComposite.fileOutputs[0].filepath = 'foreign';
      if (mode === 'wrong-room') row.roomName = 'foreign';
      if (mode === 'wrong-id')
        rpc.list = async () => Response.json({ items: [{ ...row, egressId: 'foreign' }] });
      if (mode === 'missing') rows.length = 0;
      if (mode === 'duplicate') rows.push({ ...row });
      if (mode === 'no-request')
        rpc.list = async () => Response.json({ items: [{ ...row, roomComposite: undefined }] });
      await expect(rooms.stopRecording(id)).rejects.toThrow(/unconfirmed/);
      expect(stops).toEqual([]);
      expect(rooms.getRoom(id)?.activeRecording?.egressId).toBe('job-0');
    },
  );

  it.each(['EGRESS_COMPLETE', 'EGRESS_FAILED', 'EGRESS_ABORTED', 'EGRESS_LIMIT_REACHED'])(
    'requires a terminal state with an end time and allows explicit restart after %s',
    async (status) => {
      const { rooms, id, rpc, rows, stops } = await setup();
      await rooms.startRecording(id);
      rpc.stop = async (row) => Response.json({ ...row, status: 'EGRESS_ENDING' });
      await expect(rooms.stopRecording(id)).rejects.toThrow(/unconfirmed/);
      rows[0].status = status;
      await expect(rooms.stopRecording(id)).rejects.toThrow(/unconfirmed/);
      rows[0].endedAt = '1000000000';
      expect((await rooms.stopRecording(id)).activeRecording).toBeUndefined();
      expect(stops).toEqual(['job-0']);
      await rooms.startRecording(id);
      expect(rows[0].roomComposite.fileOutputs[0].filepath).not.toBe(
        rows[1].roomComposite.fileOutputs[0].filepath,
      );
    },
  );

  it('rechecks the exact ID after an ambiguous stop without interrupting another room', async () => {
    const { rooms, id, rpc, rows, stops, create } = await setup();
    const other = await create();
    await rooms.startRecording(id);
    await rooms.startRecording(other.id);
    rpc.stop = async () => {
      throw new Error('lost acknowledgement');
    };
    await expect(rooms.stopRecording(id)).rejects.toThrow();
    rows[0] = terminal(rows[0]);
    await rooms.stopRecording(id);
    expect(stops).toEqual(['job-0']);
    expect(rooms.getRoom(other.id)?.activeRecording?.egressId).toBe('job-1');
  });

  it('does not replay a start with an unknown outcome when no matching job exists', async () => {
    const { rooms, id, rpc, methods, rows, stops } = await setup();
    rpc.start = async () => {
      throw new Error('lost response');
    };
    await expect(rooms.startRecording(id)).rejects.toThrow();
    rows.length = 0;
    await expect(rooms.startRecording(id)).rejects.toThrow();
    await rooms.deleteRoom(id);
    expect(methods.filter((m) => m === 'StartRoomCompositeEgress')).toHaveLength(1);
    expect(stops).toEqual([]);
  });

  it('retains the exact job for a read-only recheck after a failed cleanup', async () => {
    const { rooms, id, rpc, queries, rows, stops } = await setup();
    await rooms.startRecording(id);
    rpc.stop = async () => {
      throw new Error('stop response lost');
    };
    await rooms.deleteRoom(id);
    rows[0] = terminal(rows[0]);
    await rooms.stopAll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(queries).toEqual([{ egressId: 'job-0' }, { egressId: 'job-0' }]);
    await rooms.stopAll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(queries).toHaveLength(2);
    expect(stops).toEqual(['job-0']);
  });

  it('bounds all shutdown waits and blocks new stop calls after expiry', async () => {
    const { rooms, id, rpc, create, stops } = await setup();
    const other = await create();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let count = 0;
    rpc.start = async (row) => {
      if (++count === 2) entered.resolve();
      await resume.promise;
      return Response.json(row);
    };
    const results = Promise.allSettled([rooms.startRecording(id), rooms.startRecording(other.id)]);
    await entered.promise;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let done = false;
    const drain = rooms.stopAll().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(11999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await drain;
    expect(done).toBe(true);
    await rooms.stopAll();
    vi.useRealTimers();
    const next = await create();
    resume.resolve();
    expect((await results).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stops).toEqual([]);
    const pending = rooms.unresolvedRecordings();
    expect(pending).toHaveLength(2);
    expect(pending.every((r) => r.timedOut && r.stopState === 'unsent')).toBe(true);
    await rooms.recordingAction(pending[0].attemptId, 'stop', () => true);
    expect(stops).toEqual([pending[0].egressId]);
    expect(rooms.unresolvedRecordings()).toHaveLength(1);
    expect(rooms.getRoom(next.id)?.activeRecording).toBeUndefined();
  });

  it('keeps a new recording intact when a different session reuses the old name and ID', async () => {
    const { rooms, id, rpc, create, stops, rows } = await setup();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    rpc.start = async (row) => {
      entered.resolve();
      await resume.promise;
      return Response.json(row);
    };
    const first = rooms.startRecording(id).catch(() => null);
    await entered.promise;
    const deleting = rooms.deleteRoom(id);
    const other = await create();
    rpc.start = async (row) => Response.json(row);
    await rooms.startRecording(other.id);
    const replacement = {
      ...rows[1],
      egressId: rows[0].egressId,
      roomName: rows[0].roomName,
      roomComposite: { ...rows[1].roomComposite, roomName: rows[0].roomName },
    };
    rpc.list = async () => Response.json({ items: [replacement] });
    resume.resolve();
    await deleting;
    expect(await first).toBeNull();
    expect(stops).toEqual([]);
    expect(rooms.getRoom(other.id)?.activeRecording?.egressId).toBe('job-1');
  });

  it('unlocks only after a lost start is found terminal, without starting on the check itself', async () => {
    const { rooms, id, rows, rpc } = await setup();
    rpc.start = async () => {
      throw new Error('ambiguous');
    };
    await expect(rooms.startRecording(id)).rejects.toThrow();
    rows[0] = terminal(rows[0]);
    await rooms.recordingAction(rooms.getRoom(id)!.recordingAttempt!.attemptId, 'check', () => true);
    expect(rows).toHaveLength(1);
    rpc.start = async (row) => Response.json(row);
    await rooms.startRecording(id);
    expect(rows).toHaveLength(2);
  });

  it('waits for the same cleanup during concurrent shutdown calls', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    rpc.stop = async (row) => {
      entered.resolve();
      await resume.promise;
      return Response.json(terminal(row));
    };
    const first = rooms.stopAll();
    await entered.promise;
    let done = false;
    const second = rooms.stopAll().then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const early = done;
    resume.resolve();
    await Promise.all([first, second]);
    expect(early).toBe(false);
    expect(stops).toEqual(['job-0']);
  });

  it('rejects a mismatched stop response and rechecks without replaying the start', async () => {
    const { rooms, id, rows, rpc, stops } = await setup();
    await rooms.startRecording(id);
    rpc.stop = async (row) => Response.json({ ...terminal(row), egressId: 'foreign' });
    await expect(rooms.stopRecording(id)).rejects.toThrow();
    expect(rooms.getRoom(id)?.activeRecording?.status).toBe('recording');
    rows[0] = terminal(rows[0]);
    await rooms.stopRecording(id);
    expect(stops).toEqual(['job-0']);
  });

  it('awaits recovery after an initial list error and stops an owned active job once', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    rpc.list = async () => {
      throw new Error('offline');
    };
    await rooms.deleteRoom(id);
    const gate = Promise.withResolvers<void>();
    rpc.list = async (items) => {
      await gate.promise;
      return Response.json({ items });
    };
    let done = false;
    const retry = rooms.stopAll().then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const early = done;
    gate.resolve();
    await retry;
    await new Promise((resolve) => setImmediate(resolve));
    expect({ early, stops }).toEqual({ early: false, stops: ['job-0'] });
  });

  it('never returns a lost MP4 as a successful OGG start', async () => {
    const { rooms, id, rpc, methods } = await setup();
    rpc.start = async () => {
      throw new Error('lost');
    };
    await expect(rooms.startRecording(id, 'mp4')).rejects.toThrow();
    await expect(rooms.startRecording(id, 'ogg')).rejects.toThrow();
    expect(methods).toEqual(['StartRoomCompositeEgress']);
  });

  it('waits for ambiguous stop verification without resending to an active job', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    rpc.stop = async () => {
      throw new Error('lost');
    };
    const unresolved = await rooms.deleteRoom(id);
    expect(unresolved?.stopState).toBe('unknown');
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    rpc.list = async (items) => {
      entered.resolve();
      await release.promise;
      return Response.json({ items });
    };
    let done = false;
    const wait = rooms.stopAll().then((result) => {
      done = true;
      return result;
    });
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    release.resolve();
    expect(await wait).toMatchObject([{ stopState: 'unknown', attemptId: unresolved?.attemptId }]);
    expect(stops).toEqual(['job-0']);
  });

  it('does not send stop after a retry lookup exceeds its deadline', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    rpc.list = async () => {
      throw new Error('offline');
    };
    const attempt = await rooms.deleteRoom(id);
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    rpc.list = async (items) => {
      entered.resolve();
      await resume.promise;
      return Response.json({ items });
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const drain = rooms.stopAll();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(12000);
    expect(await drain).toMatchObject([
      { attemptId: attempt?.attemptId, timedOut: true, stopState: 'unsent' },
    ]);
    vi.useRealTimers();
    resume.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(stops).toHaveLength(0);
    await rooms.recordingAction(attempt!.attemptId, 'stop', () => true);
    expect(stops).toEqual(['job-0']);
  });

  it.each(['503', 'disconnect'])('keeps failover only for lookups after a regional %s', async (mode) => {
    const { rooms, id, rpc, hosts, methods, backup, firstHost } = await setup(true, mode === 'disconnect');
    rpc.start = async () => Response.json({ code: 'internal' }, { status: 503 });
    await expect(rooms.startRecording(id)).rejects.toThrow();
    expect(methods).toEqual(['StartRoomCompositeEgress']);
    await expect(rooms.stopRecording(id)).rejects.toThrow(/unconfirmed/);
    const targets = (method: string) => hosts.filter((_, i) => methods[i] === method);
    expect(targets('ListEgress')).toEqual([firstHost, backup]);
    expect(targets('StopEgress')).toEqual([firstHost]);
    expect(rooms.getRoom(id)?.recordingAttempt?.stopState).toBe('unknown');
    await rooms.stopAll();
    expect(targets('StartRoomCompositeEgress')).toEqual([firstHost]);
    expect(targets('StopEgress')).toEqual([firstHost]);
  });

  async function pending(history = false, regional = false) {
    const data = await setup(regional);
    const { config, rooms, id, rpc, rows } = data;
    if (history) {
      await rooms.startRecording(id, 'ogg');
      await rooms.stopRecording(id);
      rows[0] = terminal(rows[0]);
    }
    const token = randomUUID();
    const leader = { enabled: true, identity: 'test', term: 1, isLeader: () => true };
    const admin = createAdminApp(config, rooms, leader, token);
    rpc.start = async () => {
      throw new Error('lost');
    };
    await expect(rooms.startRecording(id, 'mp4')).rejects.toThrow();
    const attempt = rooms.getRoom(id)!.recordingAttempt!;
    const active = rows.pop()!;
    const request = (
      action: string,
      options: {
        app?: ReturnType<typeof createAdminApp>;
        token?: string;
        term?: number;
        attemptId?: string;
        verified?: string;
        retryId?: string;
      } = {},
    ) =>
      (options.app ?? admin).request(
        '/api/recording-attempts/' + (options.attemptId ?? attempt.attemptId) + '/' + action,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + (options.token ?? token),
          },
          body: JSON.stringify({
            term: options.term ?? 1,
            retryId: options.retryId,
            verifiedInactive: options.verified ?? attempt.attemptId,
          }),
        },
      );
    return { ...data, active, attempt, admin, token, leader, request };
  }

  it('allows an explicit stop after a confirmed denial and restored permission', async () => {
    const { request, rows, active, rpc, rooms, id, stops } = await pending();
    rows.push(active);
    rpc.stop = async () => Response.json({ code: 'permission_denied' }, { status: 403 });
    expect((await request('stop')).status).toBe(409);
    const denied = rooms.getRoom(id)!.recordingAttempt!;
    rpc.stop = async (row) => Response.json(terminal(row));
    expect((await request('stop', { retryId: denied.retryId })).status).toBe(200);
    expect(stops).toEqual(['job-0', 'job-0']);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
  });

  it('permits independent confirmation for a missing second output alongside terminal history', async () => {
    const { request, rooms, id, stops, methods } = await pending(true);
    expect((await request('check')).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(true);
    expect((await request('clear')).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
    expect(stops).toEqual(['job-0']);
    expect(methods.filter((method) => method === 'StartRoomCompositeEgress')).toHaveLength(2);
  });

  async function deniedStop() {
    const data = await pending();
    const { rpc, rows, active, request, rooms, id } = data;
    rows.push(active);
    rpc.stop = async () => Response.json({ code: 'permission_denied' }, { status: 403 });
    expect((await request('stop')).status).toBe(409);
    const denied = rooms.getRoom(id)!.recordingAttempt!;
    expect(denied.stopState).toBe('rejected');
    expect(denied.retryId).toBeTruthy();
    return { ...data, retryId: denied.retryId! };
  }

  it('renders a rejection-specific retry and never reuses a rejected retry ID', async () => {
    const { admin, request, attempt, retryId, rooms, id, stops, methods } = await deniedStop();
    const html = await renderRooms(admin);
    expect(html).toContain('停止拒否');
    expect(html).toContain('停止を再試行');
    expect(html).toContain(attempt.attemptId + '/stop');
    expect(html).toContain("retryId:'" + retryId + "'");
    expect(html).not.toContain('停止送信済み');
    expect((await request('stop')).status).toBe(409);
    expect((await request('stop', { retryId, term: 0 })).status).toBe(409);
    expect((await request('stop', { retryId: randomUUID() })).status).toBe(409);
    expect((await request('check')).status).toBe(200);
    expect(stops).toEqual(['job-0']);
    expect((await request('stop', { retryId })).status).toBe(409);
    expect(rooms.getRoom(id)?.recordingAttempt?.retryId).not.toBe(retryId);
    expect((await request('stop', { retryId })).status).toBe(409);
    expect(stops).toEqual(['job-0', 'job-0']);
    expect(methods.filter((m) => m === 'ListEgress')).toHaveLength(3);
  });

  it.each(['same-id-other-output', 'duplicate', 'starting', 'ending', 'contradiction', 'wrong-room'])(
    'refuses a retry for an unverified job (%s)',
    async (mode) => {
      const { request, rows, stops, retryId } = await deniedStop();
      if (mode === 'same-id-other-output') rows[0].roomComposite.fileOutputs[0].filepath = 'foreign';
      if (mode === 'duplicate') rows.push({ ...rows[0] });
      if (mode === 'starting') rows[0].status = 'EGRESS_STARTING';
      if (mode === 'ending') rows[0].status = 'EGRESS_ENDING';
      if (mode === 'contradiction') rows[0].endedAt = '1';
      if (mode === 'wrong-room') rows[0].roomName = 'other';
      expect((await request('stop', { retryId })).status).toBe(409);
      expect(stops).toEqual(['job-0']);
    },
  );

  it.each(['concurrent', 'term', 'delete'])('protects retry during %s', async (mode) => {
    const { request, leader, rpc, stops, rooms, id, retryId } = await deniedStop();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    rpc.list = async (items) => {
      entered.resolve();
      await resume.promise;
      return Response.json({ items });
    };
    rpc.stop = async (row) => Response.json(terminal(row));
    const result = request('stop', { retryId });
    await entered.promise;
    expect((await request('stop', { retryId })).status).toBe(409);
    if (mode === 'term') leader.term += 2;
    const deletion = mode === 'delete' ? rooms.deleteRoom(id) : undefined;
    resume.resolve();
    expect((await result).status).toBe(mode === 'concurrent' ? 200 : 409);
    await deletion;
    await rooms.stopAll();
    expect(stops).toHaveLength(mode === 'concurrent' ? 2 : 1);
  });

  it('invalidates a delayed duplicate after a failed retry lookup', async () => {
    const { request, retryId, rpc, stops, rooms, id } = await deniedStop();
    const list = rpc.list;
    rpc.list = async () => { throw new Error('lost lookup'); };
    expect((await request('stop', { retryId })).status).toBe(409);
    rpc.list = list;
    rpc.stop = async (row) => Response.json(terminal(row));
    expect((await request('stop', { retryId })).status).toBe(409);
    expect(stops).toHaveLength(1);
    const fresh = rooms.getRoom(id)!.recordingAttempt!.retryId;
    expect((await request('stop', { retryId: fresh })).status).toBe(200);
    expect(stops).toHaveLength(2);
  });

  it('requires explicit retry on the room endpoint as well', async () => {
    const { admin, attempt, retryId, rpc, id, stops } = await deniedStop();
    rpc.stop = async (row) => Response.json(terminal(row));
    const stop = (grant?: string) => admin.request('/api/rooms/' + id + '/recording/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ term: 1, attemptId: attempt.attemptId, retryId: grant }),
    });
    expect((await stop()).status).toBe(409);
    expect((await stop(randomUUID())).status).toBe(409);
    expect(stops).toHaveLength(1);
    expect((await stop(retryId)).status).toBe(200);
    expect(stops).toHaveLength(2);
  });

  it('never retries a denial automatically during deletion or shutdown', async () => {
    const { rooms, id, retryId, request, rpc, stops } = await deniedStop();
    rpc.stop = async (row) => Response.json(terminal(row));
    expect((await rooms.deleteRoom(id))?.stopState).toBe('rejected');
    expect(await rooms.stopAll()).toMatchObject([{ stopState: 'rejected', retryId }]);
    expect(stops).toEqual(['job-0']);
    expect((await request('stop', { retryId })).status).toBe(200);
    expect(stops).toHaveLength(2);
  });

  it.each(['disconnect', 'bad-code', 'wrong-status', 'regional'])(
    'offers no retry for ambiguous stop responses (%s)',
    async (mode) => {
      const { request, rows, active, rpc, hosts, methods, admin, rooms, id, firstHost } =
        await pending(false, mode === 'regional');
      rows.push(active);
      rpc.stop = async () => {
        if (mode === 'disconnect') throw new Error('network');
        const code = mode === 'bad-code' ? 'unknown' : 'permission_denied';
        return Response.json({ code }, { status: mode === 'wrong-status' ? 500 : 403 });
      };
      expect((await request('stop')).status).toBe(409);
      const pendingStop = rooms.getRoom(id)!.recordingAttempt!;
      expect(pendingStop.stopState).toBe('unknown');
      expect(pendingStop.retryId).toBeUndefined();
      expect((await request('check')).status).toBe(200);
      expect(rooms.getRoom(id)?.recordingAttempt?.state).toBe('unconfirmed');
      const html = await renderRooms(admin);
      expect(html).toContain('停止送信済み');
      expect(html).not.toContain('/stop');
      expect((await request('stop', { retryId: randomUUID() })).status).toBe(409);
      expect((await request('stop')).status).toBe(409);
      await rooms.stopAll();
      expect(hosts.filter((_, i) => methods[i] === 'StopEgress')).toEqual(
        mode === 'regional' ? [firstHost] : ['example.invalid'],
      );
    },
  );

  it('does not reuse a retry grant after losing the retry response', async () => {
    const { request, retryId, rpc, stops, admin } = await deniedStop();
    rpc.stop = async () => { throw new Error('lost'); };
    expect((await request('stop', { retryId })).status).toBe(409);
    expect((await request('stop', { retryId })).status).toBe(409);
    expect((await request('stop')).status).toBe(409);
    expect(await renderRooms(admin)).not.toContain('/stop');
    expect(stops).toHaveLength(2);
  });

  it.each(['missing-id', 'foreign-id', 'duplicate', 'missing-path', 'foreign-path', 'multiple', 'wrong-room',
    'no-end', 'starting', 'active', 'ending', 'reused-id'])(
    'never treats ambiguous prior output as ignorable history (%s)',
    async (mode) => {
      const { request, rooms, id, rows, active, stops } = await pending(true);
      const row = rows[0];
      if (mode === 'missing-id') row.egressId = '';
      if (mode === 'foreign-id') row.egressId = 'other';
      if (mode === 'duplicate') rows.push({ ...row });
      if (mode === 'missing-path') row.roomComposite.fileOutputs = [];
      if (mode === 'foreign-path') row.roomComposite.fileOutputs[0].filepath = 'other';
      if (mode === 'multiple') row.roomComposite.fileOutputs.push({ filepath: 'other' });
      if (mode === 'wrong-room') row.roomComposite.roomName = 'other';
      if (mode === 'no-end') delete row.endedAt;
      if (mode === 'starting') row.status = 'EGRESS_STARTING';
      if (mode === 'active') row.status = 'EGRESS_ACTIVE';
      if (mode === 'ending') row.status = 'EGRESS_ENDING';
      if (mode === 'reused-id') row.roomComposite = active.roomComposite;
      expect((await request('check')).status).toBe(409);
      expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(false);
      expect((await request('clear')).status).toBe(409);
      expect(stops).toEqual(['job-0']);
    },
  );

  it.each(['new-job', 'missing-row', 'changed-time', 'different-terminal', 'active', 'uncertain-path'])(
    'requires identical verified history at clearance (%s)',
    async (mode) => {
      const { request, rooms, id, rows, active, stops } = await pending(true);
      expect((await request('check')).status).toBe(200);
      expect((await request('clear', { token: 'wrong' })).status).toBe(403);
      expect((await request('clear', { verified: 'wrong' })).status).toBe(400);
      expect((await request('clear', { term: 0 })).status).toBe(409);
      if (mode === 'new-job') rows.push(active);
      if (mode === 'missing-row') rows.pop();
      if (mode === 'changed-time') rows[0].endedAt = '123';
      if (mode === 'different-terminal') rows[0].status = 'EGRESS_FAILED';
      if (mode === 'active') rows[0].status = 'EGRESS_ACTIVE';
      if (mode === 'uncertain-path') rows[0].roomComposite.fileOutputs = [];
      expect((await request('clear')).status).toBe(409);
      expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(false);
      await expect(rooms.startRecording(id, 'ogg')).rejects.toThrow();
      expect(stops).toEqual(['job-0']);
    },
  );

  async function renderRooms(admin: ReturnType<typeof createAdminApp>) {
    const page = await (await admin.request('/')).text();
    const script = page.split('<script>')[1].split('</script>')[0];
    const data = await (await admin.request('/api/rooms?recordings=1')).json();
    const elements: Record<string, { innerHTML: string }> = {};
    const start = script.indexOf('async function api(');
    const end = script.indexOf('window.doAction =');
    await runInNewContext(script.slice(start, end) + '; refreshRooms()', {
      $: (id: string) => (elements[id] ??= { innerHTML: '' }),
      fetch: async () => Response.json(data),
      cfg: { recordingConfigured: true },
    });
    return elements.roomsContainer.innerHTML;
  }

  it('renders the original format, pending identity and independent controls on the admin page', async () => {
    const { admin, attempt, token } = await pending();
    const page = await (await admin.request('/')).text();
    expect(page).not.toContain(token);
    const html = await renderRooms(admin);
    expect(html).toContain('未確認（MP4）');
    expect(html).toContain(attempt.attemptId);
    expect(html).toContain('/check');
    expect(html).toContain('/stop');
    expect(html).not.toContain('/recording/start');
    expect(html).not.toContain('/clear');
  });

  it.each([
    ['plain', '', ''],
    ['surrounding spaces', ' ', ' '],
    ['trailing newline', '', '\n'],
  ])('accepts the exact recovery credential with %s in configuration', async (_, prefix, suffix) => {
    const { request, config, rooms, leader, id, token } = await pending();
    const credential = token.replaceAll('-', '');
    const app = createAdminApp(config, rooms, leader, prefix + credential + suffix);
    expect((await request('check', { app })).status).toBe(200);
    expect((await request('clear', { app, token: credential })).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
  });

  it.each(['whitespace only', 'short after trimming', 'incorrect credential', 'extra bearer space'])(
    'denies recovery with %s without performing another lookup',
    async (mode) => {
      const { request, config, rooms, leader, id, token, queries } = await pending();
      const credential = token.replaceAll('-', '');
      let configured = credential;
      let supplied = credential;
      if (mode === 'whitespace only') configured = supplied = ' '.repeat(32);
      if (mode === 'short after trimming') {
        supplied = credential.slice(1);
        configured = ' ' + supplied;
      }
      if (mode === 'incorrect credential') supplied = randomUUID().replaceAll('-', '');
      if (mode === 'extra bearer space') supplied = ' ' + credential;
      const app = createAdminApp(config, rooms, leader, configured);
      expect((await request('check', { app })).status).toBe(200);
      expect((await request('clear', { app, token: supplied })).status).toBe(403);
      expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(true);
      expect(queries).toHaveLength(1);
    },
  );

  it('requires operator credentials, prior empty check and exact attestation on the admin leader', async () => {
    const { request, config, rooms, leader, stops, methods, id, rpc } = await pending();
    expect((await request('clear')).status).toBe(409);
    expect((await request('check')).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(true);
    expect((await request('clear', { app: createAdminApp(config, rooms, leader) })).status).toBe(403);
    expect((await request('clear', { app: createPublicApp(rooms, leader) })).status).toBe(404);
    expect((await request('clear', { token: 'wrong' })).status).toBe(403);
    expect((await request('clear', { verified: 'wrong' })).status).toBe(400);
    expect((await request('clear', { term: 0 })).status).toBe(409);
    leader.isLeader = () => false;
    expect((await request('clear')).status).toBe(503);
    leader.isLeader = () => true;
    expect((await request('clear')).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
    expect(methods.filter((m) => m === 'StartRoomCompositeEgress')).toHaveLength(1);
    expect(stops).toHaveLength(0);
    rpc.start = async (row) => Response.json(row);
    await rooms.startRecording(id, 'ogg');
    expect(rooms.getRoom(id)?.activeRecording?.format).toBe('ogg');
    expect((await request('clear')).status).toBe(409);
    expect((await request('stop')).status).toBe(409);
    expect(stops).toHaveLength(0);
  });

  it('revalidates an empty lookup and refuses to clear when a recording appears', async () => {
    const { request, rows, active, rooms, id, stops } = await pending();
    await request('check');
    rows.push(active);
    expect((await request('clear')).status).toBe(409);
    expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(false);
    expect((await request('check')).status).toBe(200);
    expect(rooms.getRoom(id)?.activeRecording?.format).toBe('mp4');
    expect(stops).toHaveLength(0);
  });

  it.each(['stop', 'clear'])(
    'rejects a stale leader term during %s and concurrent requests',
    async (action) => {
      const { request, rows, active, rooms, id, rpc, leader, stops } = await pending();
      if (action === 'clear') await request('check');
      else rows.push(active);
      const entered = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      rpc.list = async (items) => {
        entered.resolve();
        await resume.promise;
        return Response.json({ items });
      };
      const running = request(action);
      await entered.promise;
      expect((await request(action === 'stop' ? 'check' : 'stop')).status).toBe(409);
      await expect(rooms.startRecording(id, 'ogg')).rejects.toThrow();
      leader.term += 2;
      resume.resolve();
      expect((await running).status).toBe(409);
      expect(rooms.getRoom(id)?.recordingAttempt).toBeDefined();
      expect(stops).toHaveLength(0);
    },
  );

  it('returns an unresolved result after deletion, then authorizes a fresh stop by attempt', async () => {
    const { admin, id, request, rows, active, attempt, stops, rooms } = await pending();
    const result = await admin.request('/api/rooms/' + id, { method: 'DELETE' });
    expect(result.status).toBe(202);
    expect(await result.json()).toMatchObject({ ok: false, unresolved: { attemptId: attempt.attemptId } });
    expect(await (await admin.request('/api/rooms?recordings=1')).json()).toMatchObject({
      rooms: [],
      unresolved: [{ attemptId: attempt.attemptId }],
    });
    rows.push(active);
    expect((await request('stop')).status).toBe(200);
    expect(stops).toEqual(['job-0']);
    expect(rooms.unresolvedRecordings()).toEqual([]);
  });

  it('defers an unsent stop until the exact job is active', async () => {
    const { rooms, id, rows, stops } = await setup();
    await rooms.startRecording(id);
    rows[0].status = 'EGRESS_STARTING';
    expect((await rooms.deleteRoom(id))?.stopState).toBe('unsent');
    expect(stops).toHaveLength(0);
    rows[0].status = 'EGRESS_ACTIVE';
    expect(await rooms.stopAll()).toEqual([]);
    expect(stops).toEqual(['job-0']);
  });

  it('never converts a timed-out pending job into an automatic stop during later shutdown', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    rpc.list = async (items) => {
      entered.resolve();
      await resume.promise;
      return Response.json({ items });
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deleting = rooms.deleteRoom(id);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(12000);
    const unresolved = await deleting;
    expect(unresolved?.timedOut).toBe(true);
    vi.useRealTimers();
    resume.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await rooms.stopAll()).toMatchObject([{ timedOut: true, stopState: 'unsent' }]);
    expect(stops).toEqual([]);
  });

  it('retires a late terminal stop on explicit check without replaying the stop', async () => {
    const { rooms, id, rpc, stops } = await setup();
    await rooms.startRecording(id);
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    rpc.stop = async (row) => {
      entered.resolve();
      await resume.promise;
      return Response.json(terminal(row));
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deleting = rooms.deleteRoom(id);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(12000);
    const unresolved = await deleting;
    expect(unresolved).toMatchObject({ timedOut: true, stopState: 'unknown' });
    vi.useRealTimers();
    resume.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await rooms.recordingAction(unresolved!.attemptId, 'check', () => true)).toMatchObject({
      state: 'ended',
      stopState: 'accepted',
    });
    expect(rooms.unresolvedRecordings()).toEqual([]);
    expect(stops).toEqual(['job-0']);
  });

  it('rejects a stale room stop targeting a different attempt', async () => {
    const { admin, request, active, rows, rooms, id, stops } = await pending();
    rows.push(active);
    await request('check');
    for (const body of [
      {},
      { term: 1, attemptId: randomUUID() },
      { term: 0, attemptId: rooms.getRoom(id)?.recordingAttempt?.attemptId },
    ]) {
      const res = await admin.request('/api/rooms/' + id + '/recording/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.ok).toBe(false);
    }
    expect(stops).toEqual([]);
    expect((await request('stop')).status).toBe(200);
  });

  it('keeps parallel and repeated deletes pending until the same job is confirmed terminal', async () => {
    const { admin, request, rows, active, attempt, id, rpc, stops } = await pending();
    rows.push(active);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    rpc.stop = async () => {
      entered.resolve();
      await resume.promise;
      throw new Error('lost stop response');
    };
    const remove = () => admin.request('/api/rooms/' + id, { method: 'DELETE' });
    const first = remove();
    await entered.promise;
    const parallel = await remove();
    resume.resolve();
    const lost = await first;
    const repeated = await remove();
    for (const response of [parallel, lost, repeated]) {
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        ok: false,
        unresolved: { attemptId: attempt.attemptId },
      });
    }
    rows[0].status = 'EGRESS_ENDING';
    expect((await request('check')).status).toBe(200);
    expect((await remove()).status).toBe(202);
    rows[0] = terminal(rows[0]);
    expect((await request('check')).status).toBe(200);
    const done = await remove();
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ ok: true });
    expect(stops).toEqual(['job-0']);
  });

  it.each([0, 3000])('shares the shutdown deadline across lease release (%i ms) and cleanup', async (leaseDelay) => {
    const { rooms, id, rpc, stops, queries } = await setup();
    const { recordingAttempt } = await rooms.startRecording(id);
    vi.spyOn(fs, 'readFile').mockResolvedValue('fixture');
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const election = new KubernetesLeaseLeaderElection({
      enabled: true,
      identity: 'owner',
      namespace: 'test',
      leaseName: 'lease',
      leaseDurationSeconds: 20,
      renewIntervalMs: 60000,
      apiUrl: 'https://example.invalid',
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      fetchImpl: async (_, init) => {
        if (init?.method === 'GET') return Response.json({ spec: { holderIdentity: 'owner' } });
        if (JSON.parse(String(init?.body)).spec.holderIdentity === '') await wait(leaseDelay);
        return Response.json({});
      },
      onLoseLeadership: async () => { await rooms.stopAll(); },
    });
    await election.start();
    expect(election.isLeader()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    rpc.list = async (items) => {
      if (queries.length === 1) {
        await wait(8000);
        throw new Error('lookup failed');
      }
      await wait(6000);
      return Response.json({ items });
    };
    const result = rooms.shutdown((signal) => election.stop(signal)).then((unresolved) => ({
      unresolved,
      elapsed: performance.now(),
    }));
    await vi.advanceTimersByTimeAsync(17000);
    const { unresolved, elapsed } = await result;
    expect(election.isLeader()).toBe(false);
    expect(stops).toHaveLength(0);
    expect(queries).toHaveLength(2);
    expect(elapsed).toBe(12000);
    expect(unresolved).toMatchObject([{ attemptId: recordingAttempt!.attemptId, timedOut: true }]);
  });

  it.each(['stable', 'changed'])('checks hidden terminal history again before clearing (%s)', async (mode) => {
    const { request, rows, active, rooms, id, stops, methods } = await pending();
    rows.push(terminal(active));
    expect((await request('check')).status).toBe(200);
    expect(rooms.getRoom(id)?.recordings).toEqual([]);
    await expect(rooms.startRecording(id, 'ogg')).rejects.toThrow();
    rows.pop();
    const second = rooms.getRoom(id)!.recordingAttempt!;
    const options = { attemptId: second.attemptId };
    expect((await request('check', options)).status).toBe(200);
    expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(true);
    expect((await request('clear', { ...options, token: 'invalid' })).status).toBe(403);
    expect((await request('clear', options)).status).toBe(400);
    if (mode === 'changed') rows[0].endedAt = '2000000000';
    const clear = await request('clear', { ...options, verified: second.attemptId });
    expect(clear.status).toBe(mode === 'stable' ? 200 : 409);
    expect(rooms.getRoom(id)?.recordingAttempt?.attemptId).toBe(mode === 'stable' ? undefined : second.attemptId);
    expect(stops).toEqual([]);
    expect(methods.filter((method) => method === 'StartRoomCompositeEgress')).toHaveLength(2);
  });

  it.each(['ACTIVE', 'FAILED'])('shows starting until provider confirmation of %s', async (status) => {
    const { config, rooms, id, rpc, rows } = await setup();
    const admin = createAdminApp(config, rooms);
    rpc.start = async (row) => {
      row.status = 'EGRESS_STARTING';
      return Response.json(row);
    };
    const start = await admin.request('/api/rooms/' + id + '/recording/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'mp4' }),
    });
    const initial = await start.json();
    expect(initial.recordingAttempt.state).toBe('starting');
    expect(initial.activeRecording).toBeUndefined();
    expect(initial.recordings).toEqual([]);
    const html = await renderRooms(admin);
    expect(html).toContain('開始中（MP4）');
    expect(html).not.toContain('REC (');
    rows[0] = status === 'ACTIVE' ? { ...rows[0], status: 'EGRESS_ACTIVE' } : terminal(rows[0], 'EGRESS_FAILED');
    const check = await admin.request('/api/recording-attempts/' + initial.recordingAttempt.attemptId + '/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ term: 0 }),
    });
    expect(check.status).toBe(200);
    const confirmed = status === 'ACTIVE';
    expect((await check.json()).attempt.state).toBe(confirmed ? 'active' : 'ended');
    const { rooms: [room] } = await (await admin.request('/api/rooms?recordings=1')).json();
    expect(room.activeRecording?.egressId).toBe(confirmed ? 'job-0' : undefined);
    expect(room.recordings).toHaveLength(confirmed ? 1 : 0);
    const refreshed = await renderRooms(admin);
    expect(refreshed.includes('REC (MP4)')).toBe(confirmed);
    expect(refreshed).not.toContain('開始中（MP4）');
  });

  it('shows a confirmed active job after an unsent stop without replaying it', async () => {
    const { rooms, config, rpc, id, rows, stops } = await setup();
    const admin = createAdminApp(config, rooms);
    rpc.start = async (row) => {
      row.status = 'EGRESS_STARTING';
      return Response.json(row);
    };
    const { recordingAttempt } = await rooms.startRecording(id);
    const action = (name: string) => admin.request('/api/recording-attempts/' + recordingAttempt!.attemptId + '/' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ term: 0 }),
    });
    expect((await action('stop')).status).toBe(409);
    expect(rooms.getRoom(id)?.recordingAttempt?.stopState).toBe('unsent');
    rows[0].status = 'EGRESS_ACTIVE';
    const checked = await action('check');
    expect(await checked.json()).toMatchObject({ attempt: { state: 'active', stopState: 'unsent' } });
    expect(await renderRooms(admin)).toContain('REC (MP4)');
    expect(stops).toEqual([]);
    expect((await action('stop')).status).toBe(200);
    expect(stops).toEqual(['job-0']);
  });

  it.each(['exact', 'mismatch'])('retires only a confirmed late stop before shutdown (%s)', async (mode) => {
    const { rooms, id, rpc, queries, stops } = await setup();
    await rooms.startRecording(id);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    vi.spyOn(LiveKitAgentSession.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(LiveKitAgentSession.prototype, 'stop').mockImplementation(async () => { await wait(14000); });
    await rooms.joinAgent(id);
    rpc.stop = async (row) => {
      await wait(13000);
      const result = terminal(row);
      if (mode === 'mismatch') result.egressId = 'foreign';
      return Response.json(result);
    };
    const result = rooms.shutdown(async () => { await rooms.stopAll(); });
    await vi.advanceTimersByTimeAsync(14000);
    const unresolved = await result;
    if (mode === 'exact') expect(unresolved).toEqual([]);
    else expect(unresolved).toMatchObject([{ stopState: 'unknown', timedOut: true }]);
    expect(rooms.unresolvedRecordings()).toEqual(unresolved);
    expect(stops).toEqual(['job-0']);
    expect(queries).toHaveLength(1);
  });

  it('limits the combined renewal and lease release wait to the shutdown deadline', async () => {
    const { rooms, id, stops, queries } = await setup();
    const { recordingAttempt } = await rooms.startRecording(id);
    vi.spyOn(fs, 'readFile').mockResolvedValue('fixture');
    const entered = Promise.withResolvers<void>();
    let slow = false;
    const calls: string[] = [];
    const election = new KubernetesLeaseLeaderElection({
      enabled: true,
      identity: 'owner',
      namespace: 'test',
      leaseName: 'lease',
      leaseDurationSeconds: 20,
      renewIntervalMs: 60000,
      apiUrl: 'https://example.invalid',
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      fetchImpl: async (_, init) => {
        if (slow) {
          calls.push(init!.method!);
          entered.resolve();
          await new Promise((resolve) => setTimeout(resolve, 4000));
        }
        return Response.json({ spec: { holderIdentity: 'owner' } });
      },
      onLoseLeadership: async () => { await rooms.stopAll(); },
    });
    await election.start();
    expect(election.isLeader()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    slow = true;
    const renewal = election.runTick();
    await entered.promise;
    const result = rooms.shutdown((signal) => election.stop(signal)).then((unresolved) => ({
      unresolved,
      elapsed: performance.now(),
    }));
    await vi.advanceTimersByTimeAsync(16000);
    await renewal;
    const { unresolved, elapsed } = await result;
    expect(elapsed).toBe(12000);
    expect(unresolved).toMatchObject([{ attemptId: recordingAttempt!.attemptId, timedOut: true }]);
    expect(calls).toEqual(['GET', 'PUT', 'GET']);
    expect(election.isLeader()).toBe(false);
    expect(queries).toEqual([]);
    expect(stops).toEqual([]);
  });

  it('returns a JSON standby error when leadership changes during a start', async () => {
    const { rooms, config, id, methods } = await setup();
    const leader = { enabled: true, identity: 'test', term: 1, isLeader: () => true };
    const admin = createAdminApp(config, rooms, leader);
    const start = admin.request('/api/rooms/' + id + '/recording/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'mp4' }),
    });
    leader.term += 2;
    const response = await start;
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/not started/i);
    expect(body).not.toHaveProperty('attemptId');
    expect(methods).toEqual([]);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
  });

  it.each([
    ['success', 'standby'],
    ['success', 'offline'],
    ['failed', 'standby'],
    ['failed', 'success'],
  ])('handles %s action followed by %s refresh', async (action, refresh) => {
    const { config, rooms } = await setup();
    const page = await (await createAdminApp(config, rooms).request('/')).text();
    const script = page.split('<script>')[1].split('</script>')[0];
    const source = script.slice(script.indexOf('async function api('), script.indexOf('window.sendSay ='));
    const elements: Record<string, { innerHTML: string; textContent: string }> = {};
    const requests: string[] = [];
    await runInNewContext(source + "; window.doAction('/action')", {
      window: {},
      $: (id: string) => (elements[id] ??= { innerHTML: '', textContent: '' }),
      fetch: async (path: string) => {
        requests.push(path);
        if (path === '/action') return action === 'success'
          ? Response.json({ ok: true })
          : Response.json({ error: 'action failed' }, { status: 409 });
        if (refresh === 'offline') throw new Error('offline');
        if (refresh === 'standby') return Response.json({ error: 'standby' }, { status: 503 });
        return Response.json({ rooms: [], unresolved: [], term: 1 });
      },
    });
    expect(requests).toEqual(['/action', '/api/rooms?recordings=1']);
    expect(elements.error.textContent).toBe(action === 'failed' ? 'action failed' : '');
    if (refresh === 'success') expect(elements.roomRefreshError.textContent).toBe('');
    else expect(elements.roomRefreshError.textContent).toContain(refresh);
  });

  async function meeting() {
    const data = await setup();
    const { rooms, config, id } = data;
    const leader = { enabled: true, identity: 'owner', term: 1, isLeader: () => true };
    const admin = createAdminApp(config, rooms, leader);
    const saved = vi.spyOn(RecordingService.prototype, 'isSaved').mockResolvedValue(false);
    const finish = (attemptId: string | null, acceptMissing = false, term = 1) =>
      admin.request('/api/rooms/' + id + '/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ term, attemptId, acceptMissing }),
      });
    const poll = () => rooms.reconcileRecordings(() => true);
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    return { ...data, admin, leader, saved, finish, poll, flush };
  }

  it.each(['manual', 'finish'])('recognizes Go zero time on an active job during %s stop', async mode => {
    const { rooms, id, rpc, stops, saved, finish, flush } = await meeting();
    rpc.start = async row => {
      row.endedAt = '-6795364578871345152';
      return Response.json(row);
    };
    const { recordingAttempt } = await rooms.startRecording(id);
    expect(recordingAttempt?.state).toBe('active');
    const attemptId = recordingAttempt!.attemptId;
    const result = await rooms.recordingAction(attemptId, 'check', () => true);
    expect(result.state).toBe('active');
    if (mode === 'finish') {
      saved.mockResolvedValue(true);
      await finish(attemptId);
      await flush();
      expect(saved).toHaveBeenCalledOnce();
      expect(rooms.getRoom(id)).toBeNull();
    } else {
      expect((await rooms.stopRecording(id, attemptId)).recordingAttempt).toBeUndefined();
    }
    expect(stops).toEqual(['job-0']);
  });

  it.each([
    ['EGRESS_ACTIVE', '-1'],
    ['EGRESS_ACTIVE', '1'],
    ['EGRESS_COMPLETE', '-6795364578871345152'],
  ])('does not infer a stop or completion for %s with endedAt %s', async (status, endedAt) => {
    const { rooms, id, rows, stops, saved, finish, flush } = await meeting();
    const { recordingAttempt } = await rooms.startRecording(id);
    rows[0] = { ...rows[0], status, endedAt };
    await finish(recordingAttempt!.attemptId);
    await flush();
    expect(stops).toEqual([]);
    expect(saved).not.toHaveBeenCalled();
    expect(rooms.getRoom(id)?.finishPhase).toBe('stopping');
  });

  it.each(['rejection', 'timeout'])('keeps AI leave available during recording %s review', async scenario => {
    const { rooms, admin, id, rpc, stops, finish, poll, flush } = await meeting();
    vi.spyOn(LiveKitAgentSession.prototype, 'start').mockResolvedValue(undefined);
    const stop = vi.spyOn(LiveKitAgentSession.prototype, 'stop').mockResolvedValue(undefined);
    await rooms.addAgent(id, { provider: 'gemini' });
    const { agents } = await rooms.addAgent(id, { provider: 'gemini' });
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    vi.useFakeTimers({ toFake: ['performance'] });
    rpc.stop = async row => scenario === 'rejection'
      ? Response.json({ code: 'permission_denied' }, { status: 403 })
      : Response.json({ ...row, status: 'EGRESS_ENDING' });
    await finish(attemptId);
    await flush();
    await vi.advanceTimersByTimeAsync(91000);
    await poll();
    expect(rooms.getRoom(id)?.finishPhase).toBe('review');
    for (const agent of agents) {
      const path = '/api/rooms/' + id + '/agents/' + agent.id;
      const page = await renderRooms(admin);
      expect(page).toContain(path + '/leave');
      expect(page).not.toContain('再参加');
      const action = (name: string) => admin.request(path + '/' + name, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      expect((await action('leave')).status).toBe(200);
      expect((await action('join')).status).toBe(400);
    }
    expect(stop).toHaveBeenCalledTimes(2);
    expect(stops).toEqual(['job-0']);
    expect(rooms.getRoom(id)?.recordingAttempt?.attemptId).toBe(attemptId);
    expect(rooms.getRoom(id)?.finishPhase).toBe('review');
  });

  it('keeps one recording through a model switch and stops every AI before closing', async () => {
    const { rooms, id, stops, saved, finish, flush, config } = await meeting();
    config.openaiCredential = 'fixture';
    vi.spyOn(LiveKitAgentSession.prototype, 'start').mockResolvedValue(undefined);
    const stop = vi.spyOn(LiveKitAgentSession.prototype, 'stop').mockResolvedValue(undefined);
    const { recordingAttempt, joinUrl } = await rooms.startRecording(id);
    const { agents } = await rooms.addAgent(id, { provider: 'gemini' });
    await rooms.addAgent(id, { provider: 'openai-live' });
    const switched = await rooms.joinAgent(id, agents[0].id, { provider: 'openai' });
    expect(switched.agents.map(a => a.provider)).toEqual(['openai', 'openai-live']);
    expect(switched.recordingAttempt?.attemptId).toBe(recordingAttempt!.attemptId);
    expect(switched.joinUrl).toBe(joinUrl);
    expect(stops).toEqual([]);
    expect(stop).toHaveBeenCalledOnce();
    saved.mockResolvedValue(true);
    await finish(recordingAttempt!.attemptId);
    await expect(rooms.addAgent(id, { provider: 'gemini' })).rejects.toThrow('ending');
    await flush();
    expect(stop).toHaveBeenCalledTimes(3);
    expect(stops).toEqual(['job-0']);
    expect(saved).toHaveBeenCalledOnce();
    expect(rooms.getRoom(id)).toBeNull();
  });

  it('keeps a meeting until both the exact Egress and the R2 object are confirmed', async () => {
    const { rooms, admin, id, rpc, rows, stops, saved, finish, poll, flush } = await meeting();
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    expect(await renderRooms(admin)).toContain("finishMeeting('" + id + "',1,'" + attemptId + "',false)");
    rpc.stop = async row => {
      rows[0] = { ...row, status: 'EGRESS_ENDING' };
      throw new Error('lost reply');
    };
    expect((await finish(null)).status).toBe(409);
    expect((await finish(attemptId, false, 0)).status).toBe(409);
    expect((await finish(attemptId, true)).status).toBe(409);
    expect(stops).toEqual([]);
    expect((await finish(attemptId)).status).toBe(202);
    await flush();
    expect((await finish(attemptId)).status).toBe(202);
    expect((await admin.request('/api/rooms/' + id, { method: 'DELETE' })).status).toBe(409);
    await poll();
    expect(await renderRooms(admin)).toContain('自動照合中');
    expect(rooms.unresolvedRecordings()).toEqual([]);
    expect(saved).not.toHaveBeenCalled();
    await expect(rooms.startRecording(id)).rejects.toThrow();
    rows[0] = terminal(rows[0]);
    await poll();
    expect(saved).toHaveBeenCalledWith(rows[0].roomComposite.fileOutputs[0].filepath);
    expect(await renderRooms(admin)).toContain('R2 への保存を確認中');
    saved.mockResolvedValue(true);
    await poll();
    expect(stops).toEqual(['job-0']);
    expect(rooms.getRoom(id)).toBeNull();
    expect(rooms.unresolvedRecordings()).toEqual([]);
  });

  it('waits through starting and a failed lookup without sending duplicate stops', async () => {
    const { rooms, id, rows, rpc, stops, saved, finish, poll, flush } = await meeting();
    rpc.start = async row => {
      row.status = 'EGRESS_STARTING';
      return Response.json(row);
    };
    const { attemptId } = (await rooms.startRecording(id, 'ogg')).recordingAttempt!;
    const list = rpc.list;
    rpc.list = async () => { throw new Error('offline'); };
    await finish(attemptId);
    await flush();
    rpc.list = list;
    await poll();
    expect(stops).toEqual([]);
    expect(rooms.getRoom(id)?.finishPhase).toBe('stopping');
    rows[0].status = 'EGRESS_ACTIVE';
    const pending = Promise.withResolvers<boolean>();
    saved.mockReturnValue(pending.promise);
    const checking = poll();
    await flush();
    await poll();
    expect(saved).toHaveBeenCalledTimes(1);
    pending.resolve(true);
    await checking;
    expect(stops).toEqual(['job-0']);
    expect(rooms.getRoom(id)).toBeNull();
  });

  it.each(['failed', 'missing', 'retry'])('keeps control when saving is not confirmed: %s', async mode => {
    const { rooms, admin, id, rpc, stops, saved, finish, poll, flush } = await meeting();
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    vi.useFakeTimers({ toFake: ['performance'] });
    if (mode === 'failed') rpc.stop = async row => Response.json(terminal(row, 'EGRESS_FAILED'));
    saved.mockRejectedValueOnce(new Error('unavailable'));
    await finish(attemptId);
    await flush();
    await vi.advanceTimersByTimeAsync(91_000);
    await poll();
    expect(rooms.getRoom(id)?.finishPhase).toBe(mode === 'failed' ? 'failed' : 'missing');
    expect(await renderRooms(admin)).toContain('保存未確認のまま終了');
    if (mode === 'failed') expect(saved).not.toHaveBeenCalled();
    expect((await finish('another', true)).status).toBe(409);
    saved.mockResolvedValue(true);
    await finish(attemptId, mode !== 'retry');
    await flush();
    expect(rooms.getRoom(id)).toBeNull();
    expect(stops).toEqual(['job-0']);
  });

  it('does not close an active meeting on timeout or send a stop after leadership changes', async () => {
    const { rooms, id, leader, rpc, stops, finish, poll, flush } = await meeting();
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    const gate = Promise.withResolvers<void>();
    const list = rpc.list;
    rpc.list = async rows => { await gate.promise; return list(rows); };
    vi.useFakeTimers({ toFake: ['performance'] });
    await finish(attemptId);
    await flush();
    await vi.advanceTimersByTimeAsync(91_000);
    await poll();
    expect(rooms.getRoom(id)?.finishPhase).toBe('review');
    expect((await finish(attemptId, true)).status).toBe(409);
    gate.resolve();
    await flush();
    expect(stops).toEqual([]);
    const next = Promise.withResolvers<void>();
    rpc.list = async rows => { await next.promise; return list(rows); };
    await finish(attemptId);
    await flush();
    leader.term++;
    next.resolve();
    await flush();
    await poll();
    expect(stops).toEqual([]);
    expect(rooms.getRoom(id)).not.toBeNull();
  });

  it.each(['EGRESS_COMPLETE', 'EGRESS_FAILED'])('retains a late %s for storage verification', async status => {
    const { rooms, id, admin, rows, rpc, stops, saved, finish, poll, flush } = await meeting();
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    vi.useFakeTimers({ toFake: ['performance'] });
    rpc.stop = async () => { throw new Error('lost reply'); };
    await finish(attemptId);
    await flush();
    await vi.advanceTimersByTimeAsync(91_000);
    await poll();
    expect(await renderRooms(admin)).toContain('状態を照合');
    rows[0] = terminal(rows[0], status);
    await poll();
    expect(rooms.getRoom(id)?.recordingAttempt?.attemptId).toBe(attemptId);
    expect((await finish(null)).status).toBe(409);
    await finish(attemptId);
    await flush();
    expect(rooms.getRoom(id)).not.toBeNull();
    expect(stops).toEqual(['job-0']);
    if (status === 'EGRESS_COMPLETE') {
      expect(saved).toHaveBeenCalledWith(rows[0].roomComposite.fileOutputs[0].filepath);
      saved.mockResolvedValue(true);
      await poll();
      expect(rooms.getRoom(id)).toBeNull();
    } else {
      expect(rooms.getRoom(id)?.finishPhase).toBe('failed');
      expect(saved).not.toHaveBeenCalled();
    }
  });

  it('requires a JSON finish request and refuses cross-site submissions', async () => {
    const { rooms, admin, id } = await meeting();
    for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }]) {
      const res = await admin.request('/api/rooms/' + id + '/finish', {
        method: 'POST', headers, body: JSON.stringify({ term: 1, attemptId: null }),
      });
      expect([403, 415]).toContain(res.status);
      expect(rooms.getRoom(id)).not.toBeNull();
    }
  });

  it('does not authorize operator clearance through a background lookup', async () => {
    const { rooms, id, rpc, rows, poll } = await meeting();
    rpc.start = async () => { throw new Error('lost'); };
    await expect(rooms.startRecording(id)).rejects.toThrow();
    const original = rows.pop()!;
    await poll();
    expect(rooms.getRoom(id)?.recordingAttempt?.mayClear).toBe(false);
    rows.push(original);
    await poll();
    expect(rooms.getRoom(id)?.recordingAttempt?.state).toBe('active');
  });

  it('reconciles pending manual and detached stops without repeating them', async () => {
    const { rooms, create, id, rows, rpc, stops, poll } = await meeting();
    rpc.stop = async () => { throw new Error('lost'); };
    await rooms.startRecording(id);
    await expect(rooms.stopRecording(id)).rejects.toThrow();
    const other = await create();
    await rooms.startRecording(other.id);
    await rooms.deleteRoom(other.id);
    await poll();
    expect(rooms.unresolvedRecordings()).toHaveLength(1);
    rows[0] = terminal(rows[0]);
    rows[1] = terminal(rows[1]);
    await poll();
    expect(rooms.unresolvedRecordings()).toEqual([]);
    expect(rooms.getRoom(id)?.recordingAttempt).toBeUndefined();
    expect(stops).toEqual(['job-0', 'job-1']);
  });

  it('only accepts nonempty objects for the exact recording key', async () => {
    const { config } = await setup();
    const recorder = new RecordingService(config);
    const send = vi.spyOn(S3Client.prototype, 'send')
      .mockResolvedValueOnce({ ContentLength: 0 })
      .mockResolvedValueOnce({ ContentLength: 1024 });
    const key = 'recordings/meeting/attempt.ogg';
    await expect(recorder.isSaved('outside/attempt.ogg')).rejects.toThrow();
    expect(await recorder.isSaved(key)).toBe(false);
    expect(await recorder.isSaved(key)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [command] of send.mock.calls) {
      expect(command).toBeInstanceOf(HeadObjectCommand);
      expect(command.input).toEqual({ Bucket: 'fixture', Key: key });
    }
  });

  it('defers finishing until an outstanding start resolves and blocks new joins', async () => {
    const { rooms, id, rpc, stops, saved, finish, poll, flush } = await meeting();
    const gate = Promise.withResolvers<void>();
    rpc.start = async row => { await gate.promise; return Response.json(row); };
    const start = rooms.startRecording(id);
    await flush();
    const attemptId = rooms.getRoom(id)!.recordingAttempt!.attemptId;
    await finish(attemptId);
    await poll();
    expect(stops).toEqual([]);
    await expect(rooms.joinAgent(id)).rejects.toThrow('ending');
    await expect(rooms.issueParticipantToken(id, 'guest')).rejects.toThrow('ending');
    saved.mockResolvedValue(true);
    gate.resolve();
    await start;
    await poll();
    expect(stops).toEqual(['job-0']);
    expect(rooms.getRoom(id)).toBeNull();
  });

  it('returns control on a definite stop refusal without retrying it', async () => {
    const { rooms, id, rpc, stops, finish, poll, flush } = await meeting();
    const { attemptId } = (await rooms.startRecording(id)).recordingAttempt!;
    rpc.stop = async () => Response.json({ code: 'permission_denied' }, { status: 403 });
    await finish(attemptId);
    await flush();
    await poll();
    expect(rooms.getRoom(id)?.finishPhase).toBe('review');
    expect(rooms.getRoom(id)?.recordingAttempt?.retryId).toBeTruthy();
    await finish(attemptId);
    await poll();
    expect(stops).toEqual(['job-0']);
  });

  it('finishes a meeting without a recording immediately', async () => {
    const { rooms, id, finish, saved } = await meeting();
    expect((await finish(null)).status).toBe(200);
    expect(rooms.getRoom(id)).toBeNull();
    expect(saved).not.toHaveBeenCalled();
  });

  async function delayedDeletion(outcome: 'exact' | 'wrong-id' | 'wrong-path' | 'no-end') {
    const data = await setup();
    const { rooms, config, id, rpc, stops } = data;
    const leader = { enabled: true, identity: 'owner', term: 1, isLeader: () => true };
    const admin = createAdminApp(config, rooms, leader);
    const { recordingAttempt } = await rooms.startRecording(id);
    const remove = () => admin.request('/api/rooms/' + id, { method: 'DELETE' });
    const list = async () => (await (await admin.request('/api/rooms?recordings=1')).json()).unresolved;
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const listNow = rpc.list;
    rpc.list = async (items) => {
      await wait(6000);
      return listNow(items);
    };
    rpc.stop = async (row) => {
      await wait(7000);
      const result = terminal(row);
      if (outcome === 'wrong-id') result.egressId = 'foreign';
      if (outcome === 'wrong-path') {
        result.roomComposite = { ...row.roomComposite, fileOutputs: [{ filepath: 'foreign' }] };
      }
      if (outcome === 'no-end') delete result.endedAt;
      return Response.json(result);
    };
    const deletion = Promise.resolve(remove()).then((response) => ({ response, elapsed: performance.now() }));
    await vi.advanceTimersByTimeAsync(5999);
    expect(stops).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stops).toEqual(['job-0']);
    await vi.advanceTimersByTimeAsync(6000);
    const { response, elapsed } = await deletion;
    expect(elapsed).toBe(12000);
    expect(response.status).toBe(202);
    const original = { attemptId: recordingAttempt!.attemptId, timedOut: true };
    expect(await response.json()).toMatchObject({ ok: false, unresolved: original });
    rpc.list = listNow;
    return { ...data, admin, leader, original, remove, list };
  }

  it.each(['delete', 'list'])('reflects a late terminal reply on the first %s without a check', async (first) => {
    const { remove, list, stops, queries } = await delayedDeletion('exact');
    await vi.advanceTimersByTimeAsync(999);
    expect((await remove()).status).toBe(202);
    await vi.advanceTimersByTimeAsync(1001);
    if (first === 'list') expect(await list()).toEqual([]);
    const repeated = await remove();
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({ ok: true });
    expect(await list()).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(stops).toEqual(['job-0']);
  });

  it.each(['wrong-id', 'wrong-path', 'no-end'] as const)(
    'keeps deletion pending after a late %s reply',
    async (outcome) => {
      const { remove, list, original, stops, queries } = await delayedDeletion(outcome);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await list()).toMatchObject([original]);
      const repeated = await remove();
      expect(repeated.status).toBe(202);
      expect(await repeated.json()).toMatchObject({ ok: false, unresolved: original });
      expect(queries).toHaveLength(1);
      expect(stops).toEqual(['job-0']);
    },
  );

  it('keeps a new recording in a room with the same title across a late completion', async () => {
    const { rooms, create, leader, remove, list, stops } = await delayedDeletion('exact');
    leader.term += 2;
    const next = await create();
    const { recordingAttempt } = await rooms.startRecording(next.id);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await list()).toEqual([]);
    expect((await remove()).status).toBe(200);
    expect(rooms.getRoom(next.id)?.recordingAttempt).toEqual(recordingAttempt);
    expect(stops).toEqual(['job-0']);
  });

  it('keeps a pending replacement when a room ID is reused before a late completion', async () => {
    const { id, rooms, create, rows, leader, remove, list, stops } = await delayedDeletion('exact');
    leader.term += 2;
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
    expect((await create()).id).toBe(id);
    const { recordingAttempt } = await rooms.startRecording(id, 'ogg');
    rows[1].status = 'EGRESS_STARTING';
    expect((await remove()).status).toBe(202);
    await vi.advanceTimersByTimeAsync(2000);
    const replacement = { attemptId: recordingAttempt!.attemptId, stopState: 'unsent' };
    expect(await list()).toMatchObject([replacement]);
    expect(await (await remove()).json()).toMatchObject({ ok: false, unresolved: replacement });
    expect(stops).toEqual(['job-0']);
  });

  it('does not forget an older pending operation when another generation closes', async () => {
    const { id, rooms, create, rows, leader, original, list, stops } = await delayedDeletion('wrong-id');
    leader.term += 2;
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
    expect((await create()).id).toBe(id);
    const { recordingAttempt } = await rooms.startRecording(id, 'ogg');
    rows[1] = terminal(rows[1]);
    await rooms.recordingAction(recordingAttempt!.attemptId, 'check', () => true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await list()).toMatchObject([original]);
    expect(stops).toEqual(['job-0']);
  });

  async function dashboard(
    fetch: (path: string) => Promise<Response | undefined>,
    recordings = () => Response.json({ recordings: [] }),
  ) {
    const { config, rooms } = await setup();
    const admin = createAdminApp(config, rooms);
    const page = await (await admin.request('/')).text();
    const script = page.split('<script>')[1].split('</script>')[0];
    expect(page).toContain('id="roomRefreshError"');
    const interval = script.lastIndexOf('setInterval(');
    const elements: Record<string, { textContent: string; innerHTML: string; addEventListener: () => void }> = {};
    const element = (id: string) => elements[id] ??= {
      textContent: '', innerHTML: '', addEventListener: vi.fn(),
    };
    const window = {} as { doAction: (path: string) => Promise<void> };
    let tick!: () => Promise<void>;
    const context = createContext({
      Date,
      document: { getElementById: element },
      window,
      setInterval: (refresh: () => Promise<void>, delay: number) => {
        expect(delay).toBe(5000);
        tick = refresh;
      },
      fetch: async (path: string) => {
        if (path === '/api/recordings') return recordings();
        return (await fetch(path)) ?? admin.request(path);
      },
    });
    await runInContext(script.slice(0, interval), context);
    runInContext(script.slice(interval), context);
    return { element, tick, window };
  }

  it('refreshes playable recordings after a meeting closes and ignores late list results', async () => {
    const slow = Promise.withResolvers<Response>();
    const recording = { attemptId: 'test', state: 'active', format: 'mp4', stopState: 'unsent' };
    let open = true;
    const files = (name: string) => Response.json({ recordings: [
      { key: name, name, kind: 'video', size: 100 },
      { key: 'manifest.json', name: 'manifest.json', kind: 'other', size: 10 },
    ] });
    const list = vi.fn().mockReturnValueOnce(files('old.mp4')).mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(files('saved.mp4'));
    const { element, tick } = await dashboard(async path => {
      if (path.startsWith('/api/rooms')) return Response.json({
        rooms: open ? [{ id: 'room', recordingAttempt: recording, recordings: [] }] : [], unresolved: [], term: 1,
      });
    }, list);
    expect(element('recordingsContainer').innerHTML).toContain('old.mp4');
    open = false;
    await tick();
    expect(list).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    await tick();
    expect(list).toHaveBeenCalledTimes(3);
    await new Promise(resolve => setImmediate(resolve));
    slow.resolve(files('late.mp4'));
    await new Promise(resolve => setImmediate(resolve));
    expect(element('recordingsContainer').innerHTML).toContain('saved.mp4');
    expect(element('recordingsContainer').innerHTML).not.toMatch(/late.mp4|manifest.json/);
  });

  it.each(['initial', 'periodic', 'config'])('recovers from a failed %s refresh without hiding action errors', async (mode) => {
    let fail = mode !== 'periodic';
    const { element, tick } = await dashboard(async path => {
      if (fail && mode === 'config' && path === '/api/config') throw new Error('offline');
      if (fail && path.startsWith('/api/rooms')) return Response.json({ error: 'standby' }, { status: 503 });
    });
    if (mode === 'periodic') {
      expect(element('roomsContainer').innerHTML).toContain('meeting');
      element('error').textContent = 'action failed';
      fail = true;
      await tick();
      expect(element('roomsContainer').innerHTML).toContain('meeting');
    }
    expect(element('roomRefreshError').textContent).toContain(mode === 'config' ? 'offline' : 'standby');
    fail = false;
    await tick();
    expect(element('roomsContainer').innerHTML).toContain('meeting');
    expect(element('roomRefreshError').textContent).toBe('');
    if (mode === 'periodic') expect(element('error').textContent).toBe('action failed');
  });

  it('allows overdue recovery only while serving and rejects it during shutdown', async () => {
    const { request, rooms, id, rows, active, stops, queries, rpc } = await pending();
    const gate = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const lookup = Promise.withResolvers<Response>();
    const list = rpc.list;
    rpc.list = () => lookup.promise;
    const deletion = rooms.deleteRoom(id);
    await vi.advanceTimersByTimeAsync(12000);
    expect(await deletion).toMatchObject({ stopState: 'unsent', timedOut: true });
    lookup.resolve(Response.json({ items: [] }));
    rpc.list = list;
    await vi.advanceTimersByTimeAsync(0);
    rows.push({ ...active, status: 'EGRESS_STARTING' });
    expect((await request('check')).status).toBe(200);
    const before = queries.length;
    const shutdown = rooms.shutdown(() => gate.promise);
    expect((await request('check')).status).toBe(409);
    expect((await request('stop')).status).toBe(409);
    expect(queries).toHaveLength(before);
    gate.resolve();
    expect(await shutdown).toHaveLength(1);
    expect(stops).toEqual([]);
  });

  it.each(['EGRESS_FAILED', 'EGRESS_ACTIVE'])('revokes REC after contradictory %s evidence', async (status) => {
    const { rooms, id, rows, stops, config } = await setup();
    const admin = createAdminApp(config, rooms);
    const { recordingAttempt } = await rooms.startRecording(id);
    const check = () => rooms.recordingAction(recordingAttempt!.attemptId, 'check', () => true);
    expect(await renderRooms(admin)).toContain('REC (MP4)');
    const active = rows[0];
    rows[0] = { ...active, status, endedAt: status === 'EGRESS_FAILED' ? '0' : '1' };
    expect(await check()).toMatchObject({ state: 'unconfirmed', stopState: 'unsent' });
    const html = await renderRooms(admin);
    expect(html).not.toContain('REC (');
    expect(html).toContain('未確認（MP4）');
    await expect(rooms.startRecording(id)).rejects.toThrow();
    rows[0] = active;
    expect((await check()).state).toBe('active');
    expect(await renderRooms(admin)).toContain('REC (MP4)');
    expect(rooms.getRoom(id)?.recordings).toHaveLength(1);
    expect(stops).toEqual([]);
  });

  it.each(['remove', 'stopAll', 'no recording'])('isolates reused room IDs during %s', async (mode) => {
    const { rooms, id, rows, create, config, stops, queries } = await setup();
    const admin = createAdminApp(config, rooms);
    const remove = () => admin.request('/api/rooms/' + id, { method: 'DELETE' });
    const first = (await rooms.startRecording(id)).recordingAttempt!.attemptId;
    rows[0].status = 'EGRESS_STARTING';
    expect((await remove()).status).toBe(202);
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
    expect((await create()).id).toBe(id);
    const pendingIds = () => rooms.unresolvedRecordings().map(a => a.attemptId);
    if (mode === 'no recording') {
      expect((await remove()).status).toBe(200);
      expect((await remove()).status).toBe(200);
      expect(pendingIds()).toEqual([first]);
      return;
    }
    const second = (await rooms.startRecording(id, 'ogg')).recordingAttempt!.attemptId;
    rows[1].status = 'EGRESS_STARTING';
    if (mode === 'stopAll') {
      expect((await rooms.stopAll()).map(a => a.attemptId)).toEqual([first, second]);
      expect(queries.map(q => q.egressId)).toEqual(['job-0', 'job-0', 'job-1']);
    } else {
      expect((await remove()).status).toBe(202);
    }
    expect(pendingIds()).toEqual([first, second]);
    expect(await (await remove()).json()).toMatchObject({ unresolved: { attemptId: second } });
    rows[1] = terminal(rows[1]);
    expect((await rooms.recordingAction(second, 'check', () => true)).state).toBe('ended');
    expect((await remove()).status).toBe(200);
    expect(pendingIds()).toEqual([first]);
    rows[0].status = 'EGRESS_ACTIVE';
    expect((await rooms.recordingAction(first, 'check', () => true)).state).toBe('active');
    await rooms.recordingAction(first, 'stop', () => true);
    expect(stops).toEqual(['job-0']);
    expect(pendingIds()).toEqual([]);
  });

  it('returns the original deletion result across overlapping generations', async () => {
    const { rooms, id, create, rpc, rows, stops } = await setup();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = (await rooms.startRecording(id)).recordingAttempt!.attemptId;
    rpc.stop = async () => {
      entered.resolve();
      await release.promise;
      throw new Error('lost');
    };
    const deletion = rooms.deleteRoom(id);
    await entered.promise;
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
    await create();
    const second = (await rooms.startRecording(id)).recordingAttempt!.attemptId;
    rows[1].status = 'EGRESS_STARTING';
    expect((await rooms.deleteRoom(id))?.attemptId).toBe(second);
    release.resolve();
    expect((await deletion)?.attemptId).toBe(first);
    rows[0] = terminal(rows[0]);
    await rooms.recordingAction(first, 'check', () => true);
    expect((await rooms.deleteRoom(id))?.attemptId).toBe(second);
    expect(stops).toEqual(['job-0']);
  });

  it.each(['success', 'failure', 'detached', 'replacement'])('reports a term change after provider start (%s)', async (mode) => {
    const { config, rooms, id, create, rpc, rows, methods, stops } = await setup();
    const leader = { enabled: true, identity: 'test', term: 1, isLeader: () => true };
    const admin = createAdminApp(config, rooms, leader);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    rpc.start = async row => {
      entered.resolve();
      await release.promise;
      if (mode === 'failure') throw new Error('lost');
      return Response.json(row);
    };
    const response = admin.request('/api/rooms/' + id + '/recording/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    await entered.promise;
    leader.term += 2;
    const attemptId = rooms.getRoom(id)!.recordingAttempt!.attemptId;
    expect(rows[0].roomComposite.fileOutputs[0].filepath).toContain(attemptId);
    const cleanup = mode === 'detached' ? rooms.stopAll() : mode === 'replacement' ? rooms.deleteRoom(id) : undefined;
    if (mode === 'replacement') {
      vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
      expect((await create()).id).toBe(id);
      rpc.start = async row => Response.json(row);
      const next = await rooms.startRecording(id);
      expect(next.recordingAttempt!.attemptId).not.toBe(attemptId);
    }
    release.resolve();
    const result = await response;
    await cleanup;
    expect(result.status).toBe(503);
    expect(result.headers.has('Retry-After')).toBe(false);
    expect(await result.json()).toMatchObject({
      error: expect.stringMatching(/leadership changed.*do not retry/i), attemptId,
    });
    expect(methods.filter(method => method === 'StartRoomCompositeEgress')).toHaveLength(mode === 'replacement' ? 2 : 1);
    expect(rows.filter(row => row.roomComposite.fileOutputs[0].filepath.includes(attemptId))).toHaveLength(1);
    expect(stops).toEqual(cleanup ? ['job-0'] : []);
  });

  it('keeps rendering ordered polls slower than the refresh interval', async () => {
    const slow = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    let calls = 0;
    const { tick, element } = await dashboard(async path => {
      if (!path.startsWith('/api/rooms')) return;
      calls += 1;
      if (calls > 1) return slow[calls - 2].promise;
    });
    const first = tick();
    const second = tick();
    slow[0].resolve(Response.json({ rooms: [{ title: 'first', recordings: [] }], unresolved: [] }));
    await first;
    const interim = element('roomsContainer').innerHTML;
    slow[1].resolve(Response.json({ rooms: [{ title: 'second', recordings: [] }], unresolved: [] }));
    await second;
    expect(interim).toContain('first');
    expect(element('roomsContainer').innerHTML).toContain('second');
  });

  it.each(['old list', 'old error', 'new error', 'action error'])(
    'orders poll and action refreshes (%s)',
    async mode => {
      const old = Promise.withResolvers<Response>();
      const list = (title: string, retry = false) => Response.json({
        rooms: [{ title, recordings: [] }], term: 1,
        unresolved: retry ? [{ format: 'mp4', stopState: 'rejected', retryId: 'expired' }] : [],
      });
      let calls = 0;
      const { element, tick, window } = await dashboard(async path => {
        if (path === '/action') return mode === 'action error'
          ? Response.json({ error: 'denied' }, { status: 409 }) : Response.json({ ok: true });
        if (!path.startsWith('/api/rooms')) return;
        if (++calls === 1) return list('original');
        if (calls === 2) return old.promise;
        if (calls === 3 && (mode === 'new error' || mode === 'action error')) throw new Error('offline');
        return list('updated');
      });
      const poll = tick();
      await window.doAction('/action');
      if (mode === 'old error') old.reject(new Error('late'));
      else old.resolve(list('stale', true));
      await poll;
      const failed = mode === 'new error' || mode === 'action error';
      expect(element('roomsContainer').innerHTML).toContain(failed ? 'original' : 'updated');
      expect(element('pendingRecordings').innerHTML).toBe('');
      expect(element('roomRefreshError').textContent.includes('offline')).toBe(failed);
      expect(element('roomRefreshError').textContent).not.toContain('late');
      await tick();
      expect(element('roomsContainer').innerHTML).toContain('updated');
      expect(element('roomRefreshError').textContent).toBe('');
      expect(element('error').textContent).toBe(mode === 'action error' ? 'denied' : '');
    },
  );

  it.each([
    'delete', 'list', 'wrong-id', 'wrong-output', 'no-end', 'active', 'ending', 'replacement',
    'invalidated', 'follow-up', 'follow-up-active', 'follow-up-invalidated',
  ])(
    'handles late cleanup lookup evidence (%s)',
    async mode => {
      const { rooms, id, config, create, rpc, rows, queries, stops } = await setup();
      const leader = { enabled: true, identity: 'test', term: 1, isLeader: () => true };
      const admin = createAdminApp(config, rooms, leader);
      const remove = () => admin.request('/api/rooms/' + id, { method: 'DELETE' });
      const list = async () => (await (await admin.request('/api/rooms?recordings=1')).json()).unresolved;
      const starts = vi.spyOn(RecordingService.prototype, 'startRecording');
      const first = (await rooms.startRecording(id)).recordingAttempt!.attemptId;
      const response = Promise.withResolvers<Response>();
      const followUp = mode.startsWith('follow-up');
      const listNow = rpc.list;
      rpc.stop = async row => Response.json({ ...row, status: 'EGRESS_ENDING' });
      rpc.list = items => followUp && !stops.length ? listNow(items) : response.promise;
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      const deletion = remove();
      await vi.advanceTimersByTimeAsync(12000);
      const pending = await deletion;
      expect(pending.status).toBe(202);
      expect(await pending.json()).toMatchObject({ unresolved: { attemptId: first, timedOut: true } });
      expect(queries).toHaveLength(followUp ? 2 : 1);
      const result = terminal(rows[0]);
      if (mode === 'wrong-id') result.egressId = 'other';
      if (mode === 'wrong-output') result.roomComposite = { ...result.roomComposite, fileOutputs: [{ filepath: 'other' }] };
      if (mode === 'no-end') delete result.endedAt;
      if (mode.endsWith('invalidated')) starts.mock.results[0].value.revision++;
      if (mode.endsWith('active') || mode === 'ending') {
        result.status = mode === 'ending' ? 'EGRESS_ENDING' : 'EGRESS_ACTIVE';
        delete result.endedAt;
      }
      let replacement: string | undefined;
      if (mode === 'replacement') {
        leader.term += 2;
        vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(id, 'base64url'));
        expect((await create()).id).toBe(id);
        replacement = (await rooms.startRecording(id, 'ogg')).recordingAttempt!.attemptId;
        rows[1].status = 'EGRESS_STARTING';
        rpc.list = listNow;
        expect((await remove()).status).toBe(202);
      }
      const before = queries.length;
      response.resolve(Response.json({ items: [result] }));
      await vi.advanceTimersByTimeAsync(2000);
      if (mode === 'list') expect(await list()).toEqual([]);
      const retired = mode === 'list' || mode === 'delete' || mode === 'follow-up';
      const repeated = await remove();
      expect(repeated.status).toBe(retired ? 200 : 202);
      const expected = { attemptId: replacement ?? first, stopState: followUp ? 'accepted' : 'unsent' };
      if (!retired) expect(await repeated.json()).toMatchObject({ unresolved: expected });
      expect(await list()).toMatchObject(retired ? [] : [expected]);
      expect(queries).toHaveLength(before);
      expect(stops).toEqual(followUp ? ['job-0'] : []);
    },
  );

  it.each([11999, 12000, 12001])('checks the stop deadline after selection at %i ms', async elapsed => {
    const { rooms, id, queries, stops } = await setup();
    await rooms.startRecording(id);
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const list = EgressClient.prototype.listEgress;
    vi.spyOn(EgressClient.prototype, 'listEgress').mockImplementationOnce(async function (this: EgressClient, options) {
      const [row] = await list.call(this, options);
      const { endedAt } = row;
      Object.defineProperty(row, 'endedAt', {
        get() {
          now = elapsed;
          return endedAt;
        },
      });
      return [row];
    });
    const pending = await rooms.deleteRoom(id);
    expect(now).toBe(elapsed);
    expect(stops).toEqual(elapsed < 12000 ? ['job-0'] : []);
    expect(queries).toHaveLength(1);
    if (elapsed < 12000) expect(pending).toBeUndefined();
    else expect(pending).toMatchObject({ stopState: 'unsent', timedOut: true });
  });

  it('displays the original attempt ID from a start error across dashboard refreshes', async () => {
    const attemptId = randomUUID();
    const { window, tick, element } = await dashboard(async path => {
      if (path === '/start') return Response.json({ error: 'Do not retry.', attemptId }, { status: 503 });
    });
    await window.doAction('/start');
    await tick();
    expect(element('error').textContent).toContain('Do not retry.');
    expect(element('error').textContent).toContain(attemptId);
  });
});
