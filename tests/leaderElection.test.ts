import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { formatMicroTime, KubernetesLeaseLeaderElection, type LeaderStatus } from '../src/leaderElection.js';
import { RoomManager } from '../src/roomManager.js';
import { createAdminApp, createPublicApp } from '../src/server.js';

interface StoredLease {
  apiVersion: 'coordination.k8s.io/v1';
  kind: 'Lease';
  metadata: {
    name: string;
    namespace: string;
    resourceVersion: string;
  };
  spec: {
    holderIdentity?: string;
    leaseDurationSeconds?: number;
    acquireTime?: string;
    renewTime?: string;
    leaseTransitions?: number;
  };
}

function createMockK8sFetch() {
  let stored: StoredLease | null = null;
  let version = 0;
  let failAll = false;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (failAll) {
      throw new Error('simulated network failure');
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';

    if (method === 'GET' && url.endsWith('/leases/live-chat-agent-leader')) {
      if (!stored) {
        return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      }
      return new Response(JSON.stringify(stored), { status: 200 });
    }

    if (method === 'POST' && url.endsWith('/leases')) {
      if (stored) {
        return new Response(JSON.stringify({ message: 'already exists' }), { status: 409 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as StoredLease;
      version += 1;
      stored = {
        ...body,
        metadata: {
          ...body.metadata,
          resourceVersion: String(version),
        },
      };
      return new Response(JSON.stringify(stored), { status: 201 });
    }

    if (method === 'PUT' && url.endsWith('/leases/live-chat-agent-leader')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as StoredLease;
      if (!stored || body.metadata.resourceVersion !== stored.metadata.resourceVersion) {
        return new Response(JSON.stringify({ message: 'conflict' }), { status: 409 });
      }
      version += 1;
      stored = {
        ...body,
        metadata: {
          ...body.metadata,
          resourceVersion: String(version),
        },
      };
      return new Response(JSON.stringify(stored), { status: 200 });
    }

    return new Response(JSON.stringify({ message: `unexpected ${method} ${url}` }), { status: 400 });
  }) as typeof fetch;

  return {
    fetchImpl: mockFetch,
    getLease: () => stored,
    setFailAll: (next: boolean) => {
      failAll = next;
    },
  };
}

const tempDirs: string[] = [];

async function createTokenFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-le-test-'));
  tempDirs.push(dir);
  const tokenPath = path.join(dir, 'token');
  await fs.writeFile(tokenPath, 'test-sa-token', 'utf8');
  return tokenPath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('KubernetesLeaseLeaderElection', () => {
  it('formats MicroTime with 6 fractional digits', () => {
    expect(formatMicroTime(Date.parse('2026-12-06T11:20:00.123Z'))).toBe('2026-12-06T11:20:00.123000Z');
  });

  it('acts as always-leader when disabled', async () => {
    const le = new KubernetesLeaseLeaderElection({
      enabled: false,
      leaseName: 'live-chat-agent-leader',
      leaseDurationSeconds: 10,
      renewIntervalMs: 3000,
    });
    expect(le.isLeader()).toBe(true);
    await le.start();
    expect(le.isLeader()).toBe(true);
    await le.stop();
  });

  it('elects one leader, keeps standby, and hands over immediately on graceful stop', async () => {
    const tokenPath = await createTokenFile();
    const k8s = createMockK8sFetch();
    let nowMs = Date.parse('2026-12-06T11:20:00.000Z');
    const quietLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const podA = new KubernetesLeaseLeaderElection({
      enabled: true,
      leaseName: 'live-chat-agent-leader',
      namespace: 'live-chat-agent',
      identity: 'pod-a',
      leaseDurationSeconds: 10,
      renewIntervalMs: 60_000,
      apiUrl: 'https://kubernetes.default.svc',
      tokenPath,
      fetchImpl: k8s.fetchImpl,
      now: () => nowMs,
      logger: quietLogger,
    });

    const podB = new KubernetesLeaseLeaderElection({
      enabled: true,
      leaseName: 'live-chat-agent-leader',
      namespace: 'live-chat-agent',
      identity: 'pod-b',
      leaseDurationSeconds: 10,
      renewIntervalMs: 60_000,
      apiUrl: 'https://kubernetes.default.svc',
      tokenPath,
      fetchImpl: k8s.fetchImpl,
      now: () => nowMs,
      logger: quietLogger,
    });

    await podA.start();
    await podB.start();

    expect(podA.isLeader()).toBe(true);
    expect(podB.isLeader()).toBe(false);
    expect(k8s.getLease()?.spec.holderIdentity).toBe('pod-a');

    // Graceful shutdown of podA releases lease immediately
    await podA.stop();
    expect(podA.isLeader()).toBe(false);
    expect(k8s.getLease()?.spec.holderIdentity).toBe('');

    // Next tick on podB acquires leadership immediately without waiting for lease expiry
    nowMs += 1000;
    await podB.runTick();
    expect(podB.isLeader()).toBe(true);
    expect(k8s.getLease()?.spec.holderIdentity).toBe('pod-b');

    await podB.stop();
  });

  it('takes over expired lease and steps down when renewals fail past deadline', async () => {
    const tokenPath = await createTokenFile();
    const k8s = createMockK8sFetch();
    let nowMs = Date.parse('2026-12-06T11:20:00.000Z');
    const quietLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const onLoseA = vi.fn();

    const podA = new KubernetesLeaseLeaderElection({
      enabled: true,
      leaseName: 'live-chat-agent-leader',
      namespace: 'live-chat-agent',
      identity: 'pod-a',
      leaseDurationSeconds: 10,
      renewIntervalMs: 60_000,
      apiUrl: 'https://kubernetes.default.svc',
      tokenPath,
      fetchImpl: k8s.fetchImpl,
      now: () => nowMs,
      onLoseLeadership: onLoseA,
      logger: quietLogger,
    });

    const podB = new KubernetesLeaseLeaderElection({
      enabled: true,
      leaseName: 'live-chat-agent-leader',
      namespace: 'live-chat-agent',
      identity: 'pod-b',
      leaseDurationSeconds: 10,
      renewIntervalMs: 60_000,
      apiUrl: 'https://kubernetes.default.svc',
      tokenPath,
      fetchImpl: k8s.fetchImpl,
      now: () => nowMs,
      logger: quietLogger,
    });

    await podA.start();
    await podB.start();
    expect(podA.isLeader()).toBe(true);
    expect(podB.isLeader()).toBe(false);

    // Simulate API failure on podA past lease deadline
    k8s.setFailAll(true);
    nowMs += 9500;
    await podA.runTick();
    expect(podA.isLeader()).toBe(false);
    expect(onLoseA).toHaveBeenCalledTimes(1);

    // API recovers and lease is expired -> podB takes over
    k8s.setFailAll(false);
    nowMs += 1000;
    await podB.runTick();
    expect(podB.isLeader()).toBe(true);
    expect(k8s.getLease()?.spec.holderIdentity).toBe('pod-b');
    expect(k8s.getLease()?.spec.leaseTransitions).toBe(1);

    await podA.stop();
    await podB.stop();
  });
});

describe('readiness and standby guard', () => {
  it('returns 200 on /healthz and 503 on /readyz and traffic routes while standby', async () => {
    let leader = false;
    const leaderStatus: LeaderStatus = {
      enabled: true,
      identity: 'pod-standby',
      isLeader: () => leader,
    };
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const rooms = new RoomManager(config);
    const adminApp = createAdminApp(config, rooms, leaderStatus);
    const publicApp = createPublicApp(rooms, leaderStatus);

    expect((await adminApp.request('/healthz')).status).toBe(200);
    expect((await adminApp.request('/readyz')).status).toBe(503);
    expect((await adminApp.request('/api/rooms')).status).toBe(503);
    expect((await publicApp.request('/healthz')).status).toBe(200);
    expect((await publicApp.request('/readyz')).status).toBe(503);
    expect((await publicApp.request('/')).status).toBe(503);

    leader = true;
    expect((await adminApp.request('/readyz')).status).toBe(200);
    expect((await adminApp.request('/api/rooms')).status).toBe(200);
    expect((await publicApp.request('/readyz')).status).toBe(200);
    expect((await publicApp.request('/')).status).toBe(200);
  });
});
