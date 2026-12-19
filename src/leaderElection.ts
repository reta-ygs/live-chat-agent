import fs from 'node:fs/promises';
import os from 'node:os';

export interface LeaderStatus {
  readonly enabled: boolean;
  readonly identity: string;
  readonly term?: number;
  isLeader(): boolean;
}

export interface LeaderElectionOptions {
  enabled: boolean;
  leaseName: string;
  namespace?: string;
  identity?: string;
  leaseDurationSeconds: number;
  renewIntervalMs: number;
  apiUrl?: string;
  tokenPath?: string;
  namespacePath?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onGainLeadership?: () => void | Promise<void>;
  onLoseLeadership?: () => void | Promise<void>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

interface LeaseSpec {
  holderIdentity?: string | null;
  leaseDurationSeconds?: number;
  acquireTime?: string | null;
  renewTime?: string | null;
  leaseTransitions?: number;
}

interface LeaseObject {
  apiVersion: 'coordination.k8s.io/v1';
  kind: 'Lease';
  metadata: {
    name: string;
    namespace: string;
    resourceVersion?: string;
  };
  spec?: LeaseSpec;
}

const DEFAULT_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const DEFAULT_NAMESPACE_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

export function formatMicroTime(ms: number): string {
  return new Date(ms).toISOString().replace(/Z$/, '000Z');
}

function buildDefaultApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.KUBERNETES_SERVICE_HOST?.trim();
  const port = env.KUBERNETES_SERVICE_PORT?.trim() || '443';
  if (!host) {
    throw new Error('KUBERNETES_SERVICE_HOST is not set; cannot run Kubernetes leader election.');
  }
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `https://${formattedHost}:${port}`;
}

export class KubernetesLeaseLeaderElection implements LeaderStatus {
  readonly enabled: boolean;
  readonly identity: string;
  term = 0;

  private readonly leaseName: string;
  private readonly explicitNamespace?: string;
  private readonly leaseDurationSeconds: number;
  private readonly renewIntervalMs: number;
  private readonly explicitApiUrl?: string;
  private readonly tokenPath: string;
  private readonly namespacePath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onGainLeadership?: () => void | Promise<void>;
  private readonly onLoseLeadership?: () => void | Promise<void>;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  private leader = false;
  private lastRenewedAtMs = 0;
  private namespace = '';
  private apiUrl = '';
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private shutdownSignal?: AbortSignal;
  private tickInFlight: Promise<void> | null = null;

  constructor(options: LeaderElectionOptions) {
    this.enabled = options.enabled;
    this.leaseName = options.leaseName;
    this.explicitNamespace = options.namespace?.trim() || undefined;
    this.identity = options.identity?.trim() || os.hostname();
    this.leaseDurationSeconds = Math.max(3, options.leaseDurationSeconds);
    this.renewIntervalMs = Math.max(500, options.renewIntervalMs);
    this.explicitApiUrl = options.apiUrl?.trim() || undefined;
    this.tokenPath = options.tokenPath ?? DEFAULT_TOKEN_PATH;
    this.namespacePath = options.namespacePath ?? DEFAULT_NAMESPACE_PATH;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.onGainLeadership = options.onGainLeadership;
    this.onLoseLeadership = options.onLoseLeadership;
    this.logger = options.logger ?? console;

    if (!this.enabled) {
      this.leader = true;
    }
  }

  isLeader(): boolean {
    return this.leader && !this.shutdownSignal?.aborted;
  }

  async start(): Promise<void> {
    if (!this.enabled || this.running) {
      return;
    }
    this.apiUrl = (this.explicitApiUrl ?? buildDefaultApiUrl()).replace(/\/+$/, '');
    this.namespace = this.explicitNamespace ?? (await fs.readFile(this.namespacePath, 'utf8')).trim();
    if (!this.namespace) {
      throw new Error('Leader election namespace could not be determined.');
    }

    this.shutdownSignal = undefined;
    this.running = true;
    await this.runTick();

    if (this.running) {
      this.timer = setInterval(() => {
        void this.runTick();
      }, this.renewIntervalMs);
      this.timer.unref?.();
    }
  }

  async stop(signal?: AbortSignal): Promise<void> {
    if (!this.enabled) {
      return;
    }
    this.shutdownSignal = signal;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickInFlight) {
      await this.tickInFlight.catch(() => {});
    }
    if (this.leader) {
      await this.releaseLease().catch((err) => {
        this.logger.warn(
          `[leader-election] Failed to release lease on shutdown: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      await this.setLeader(false);
    }
  }

  async runTick(): Promise<void> {
    if (!this.enabled || !this.running) {
      return;
    }
    if (this.tickInFlight) {
      return this.tickInFlight;
    }
    this.tickInFlight = this.syncLease().finally(() => {
      this.tickInFlight = null;
    });
    return this.tickInFlight;
  }

  private async setLeader(next: boolean): Promise<void> {
    if (this.leader === next) {
      return;
    }
    this.leader = next;
    this.term++;
    if (next) {
      this.logger.log(`[leader-election] Acquired leadership (identity=${this.identity}, lease=${this.namespace}/${this.leaseName})`);
      await this.onGainLeadership?.();
    } else {
      this.logger.warn(`[leader-election] Lost leadership (identity=${this.identity}, lease=${this.namespace}/${this.leaseName})`);
      await this.onLoseLeadership?.();
    }
  }

  private isLeaseExpired(spec: LeaseSpec | undefined, nowMs: number): boolean {
    if (!spec?.holderIdentity) {
      return true;
    }
    if (!spec.renewTime) {
      return true;
    }
    const renewMs = Date.parse(spec.renewTime);
    if (!Number.isFinite(renewMs)) {
      return true;
    }
    const durationSec = spec.leaseDurationSeconds ?? this.leaseDurationSeconds;
    return nowMs >= renewMs + durationSec * 1000;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    this.shutdownSignal?.throwIfAborted();
    const token = (await fs.readFile(this.tokenPath, 'utf8')).trim();
    this.shutdownSignal?.throwIfAborted();
    const timeoutMs = Math.min(Math.max(this.renewIntervalMs, 2000), 5000);
    const timeout = AbortSignal.timeout(timeoutMs);
    return this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: this.shutdownSignal ? AbortSignal.any([this.shutdownSignal, timeout]) : timeout,
    });
  }

  private get leasesCollectionPath(): string {
    return `/apis/coordination.k8s.io/v1/namespaces/${encodeURIComponent(this.namespace)}/leases`;
  }

  private get leaseResourcePath(): string {
    return `${this.leasesCollectionPath}/${encodeURIComponent(this.leaseName)}`;
  }

  private async syncLease(): Promise<void> {
    const nowMs = this.now();
    try {
      const getRes = await this.request('GET', this.leaseResourcePath);

      if (getRes.status === 404) {
        const microNow = formatMicroTime(nowMs);
        const createdLease: LeaseObject = {
          apiVersion: 'coordination.k8s.io/v1',
          kind: 'Lease',
          metadata: {
            name: this.leaseName,
            namespace: this.namespace,
          },
          spec: {
            holderIdentity: this.identity,
            leaseDurationSeconds: this.leaseDurationSeconds,
            acquireTime: microNow,
            renewTime: microNow,
            leaseTransitions: 0,
          },
        };
        const createRes = await this.request('POST', this.leasesCollectionPath, createdLease);
        if (createRes.ok) {
          this.lastRenewedAtMs = nowMs;
          await this.setLeader(true);
        } else if (createRes.status === 409) {
          await this.setLeader(false);
        } else {
          throw new Error(`POST lease failed with HTTP ${createRes.status}`);
        }
        return;
      }

      if (!getRes.ok) {
        throw new Error(`GET lease failed with HTTP ${getRes.status}`);
      }

      const existing = (await getRes.json()) as LeaseObject;
      const spec = existing.spec ?? {};
      const microNow = formatMicroTime(nowMs);

      if (spec.holderIdentity === this.identity) {
        const updated: LeaseObject = {
          ...existing,
          apiVersion: 'coordination.k8s.io/v1',
          kind: 'Lease',
          spec: {
            ...spec,
            holderIdentity: this.identity,
            leaseDurationSeconds: this.leaseDurationSeconds,
            acquireTime: spec.acquireTime ?? microNow,
            renewTime: microNow,
          },
        };
        const putRes = await this.request('PUT', this.leaseResourcePath, updated);
        if (putRes.ok) {
          this.lastRenewedAtMs = nowMs;
          await this.setLeader(true);
        } else if (putRes.status === 409) {
          await this.setLeader(false);
        } else {
          throw new Error(`PUT lease renew failed with HTTP ${putRes.status}`);
        }
        return;
      }

      if (this.isLeaseExpired(spec, nowMs)) {
        const hadHolder = Boolean(spec.holderIdentity);
        const updated: LeaseObject = {
          ...existing,
          apiVersion: 'coordination.k8s.io/v1',
          kind: 'Lease',
          spec: {
            ...spec,
            holderIdentity: this.identity,
            leaseDurationSeconds: this.leaseDurationSeconds,
            acquireTime: microNow,
            renewTime: microNow,
            leaseTransitions: (spec.leaseTransitions ?? 0) + (hadHolder ? 1 : 0),
          },
        };
        const putRes = await this.request('PUT', this.leaseResourcePath, updated);
        if (putRes.ok) {
          this.lastRenewedAtMs = nowMs;
          await this.setLeader(true);
        } else if (putRes.status === 409) {
          await this.setLeader(false);
        } else {
          throw new Error(`PUT lease acquire failed with HTTP ${putRes.status}`);
        }
        return;
      }

      await this.setLeader(false);
    } catch (err) {
      this.logger.warn(
        `[leader-election] Lease sync error: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (this.leader) {
        const deadlineMs = this.lastRenewedAtMs + Math.max(1000, this.leaseDurationSeconds * 1000 - 1000);
        if (nowMs >= deadlineMs) {
          await this.setLeader(false);
        }
      }
    }
  }

  private async releaseLease(): Promise<void> {
    const getRes = await this.request('GET', this.leaseResourcePath);
    if (!getRes.ok) {
      return;
    }
    const existing = (await getRes.json()) as LeaseObject;
    if (existing.spec?.holderIdentity !== this.identity) {
      return;
    }
    const updated: LeaseObject = {
      ...existing,
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      spec: {
        ...existing.spec,
        holderIdentity: '',
        renewTime: formatMicroTime(this.now()),
      },
    };
    await this.request('PUT', this.leaseResourcePath, updated);
  }
}
