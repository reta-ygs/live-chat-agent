import { randomUUID } from 'node:crypto';
import { EgressClient, EgressStatus, ServerError, type EgressInfo } from 'livekit-server-sdk';
import type { RecordingInfo } from './recordingService.js';

const GO_ZERO_TIME_UNIX_NANOS = BigInt.asIntN(64, BigInt(Date.parse('0001-01-01T00:00:00Z')) * 1_000_000n);

function isUnsetEndTime(endedAt: bigint): boolean {
  return endedAt === 0n || endedAt === GO_ZERO_TIME_UNIX_NANOS;
}

const terminal = new Set([
  EgressStatus.EGRESS_COMPLETE,
  EgressStatus.EGRESS_FAILED,
  EgressStatus.EGRESS_ABORTED,
  EgressStatus.EGRESS_LIMIT_REACHED,
]);

export type RecordingSummary = ReturnType<RecordingAttempt['summary']>;

type StopRequest =
  | { automatic: true; valid: () => boolean; ownsAttempt: () => boolean }
  | { automatic: false; valid: () => boolean; retryId?: string };

export class RecordingAttempt {
  readonly started: Promise<RecordingInfo | undefined>;
  closed = false;
  completed = false;
  cancelled = false;
  private uncertain = false;
  private observedActive = false;
  private id?: string;
  private checking?: Promise<void>;
  private retryId?: string;
  private stopState: 'unsent' | 'rejected' | 'unknown' | 'accepted' = 'unsent';
  private busy = false;
  private settled = false;
  private checkedHistory?: string;
  timedOut = false;
  revision = 0;
  private info?: RecordingInfo;

  constructor(
    private readonly client: EgressClient,
    private readonly commandClient: EgressClient,
    private readonly roomName: string,
    readonly path: string,
    readonly attemptId: string,
    start: Promise<EgressInfo>,
    private readonly details: Pick<RecordingInfo, 'format' | 'filepath'>,
    private readonly regional: boolean,
    private readonly history: Map<string, string>,
  ) {
    this.started = start
      .then(
        (result) => {
          if (!this.matches(result)) throw new Error('Recording identity unconfirmed.');
          this.id = result.egressId;
          if (this.finish(result)) throw new Error('Recording ended before it became available.');
          if (!this.live(result)) throw new Error('Recording state unconfirmed.');
          return this.observe(result);
        },
        (error) => {
          if (
            error instanceof ServerError &&
            ((error.status === 400 && error.code === 'invalid_argument') ||
              (error.status === 401 && error.code === 'unauthenticated') ||
              (error.status === 403 && error.code === 'permission_denied'))
          ) {
            this.closed = true;
            throw new Error('Recording start rejected.');
          }
          throw new Error('Recording start unconfirmed.');
        },
      )
      .catch((error) => {
        this.uncertain = !this.closed;
        throw error;
      })
      .finally(() => {
        this.settled = true;
      });
  }

  private observe(result: EgressInfo): RecordingInfo | undefined {
    this.uncertain = false;
    this.observedActive = result.status === EgressStatus.EGRESS_ACTIVE && isUnsetEndTime(result.endedAt);
    if (!this.observedActive) return;
    if (this.info) return this.info;
    this.info = {
      ...this.details,
      egressId: result.egressId,
      roomName: this.roomName,
      startedAt: new Date().toISOString(),
      status: 'recording',
    };
    return this.info;
  }

  get startSettled(): boolean {
    return this.settled;
  }

  get inFlight(): boolean {
    return Boolean(this.checking) || this.busy;
  }

  summary() {
    return {
      attemptId: this.attemptId,
      roomName: this.roomName,
      format: this.details.format,
      egressId: this.id,
      stopState: this.stopState,
      retryId: this.stopState === 'rejected' && !this.closed && !this.inFlight ? this.retryId : undefined,
      timedOut: this.timedOut,
      state: this.closed
        ? 'ended'
        : !this.settled
          ? 'starting'
          : this.observedActive && this.stopState === 'unsent'
            ? 'active'
            : this.uncertain || this.cancelled || this.timedOut ? 'unconfirmed' : 'starting',
      mayClear: this.checkedHistory !== undefined && this.uncertain && !this.id && this.stopState === 'unsent' && !this.busy,
    };
  }

  async check(valid: () => boolean, clear: boolean, background = false): Promise<RecordingInfo | undefined> {
    if (!this.settled || this.busy || this.checking || (clear && this.closed))
      throw new Error('Recording operation busy.');
    if (this.closed) return;
    if (clear && !this.summary().mayClear) throw new Error('Independent confirmation required.');
    this.busy = true;
    const previous = this.checkedHistory;
    this.checkedHistory = undefined;
    try {
      const rows = await this.list();
      if (!valid()) throw new Error('Recording operation changed.');
      if (!this.id && this.uncertain) {
        const history = this.terminalHistory(rows);
        if (history !== undefined) {
          if (clear && history !== previous) throw new Error('Recording history changed.');
          if (clear) this.closed = true;
          else if (!background) this.checkedHistory = history;
          return;
        }
      }
      if (clear) throw new Error('Cannot confirm an absent recording.');
      const current = this.select(rows);
      this.id = current.egressId;
      if (this.finish(current)) return;
      if (current.status === EgressStatus.EGRESS_ENDING) {
        this.stopState = 'accepted';
        this.cancelled = true;
      }
      if (!this.live(current) || !isUnsetEndTime(current.endedAt) || this.stopState !== 'unsent') {
        this.observedActive = false;
        this.uncertain = true;
        return;
      }
      return this.observe(current);
    } finally {
      this.busy = false;
    }
  }

  private singleOutput({ roomName, request }: EgressInfo): string | undefined {
    if (roomName !== this.roomName || request?.case !== 'roomComposite') return;
    const job = request.value;
    if (
      job.roomName !== this.roomName || job.output.case !== undefined || job.fileOutputs.length !== 1 ||
      job.streamOutputs.length || job.segmentOutputs.length || job.imageOutputs.length
    ) return;
    return job.fileOutputs[0].filepath;
  }

  private terminalHistory(rows: EgressInfo[]): string | undefined {
    const seen = new Set<string>();
    const snapshot: string[] = [];
    for (const row of rows) {
      const { egressId, roomId, status, startedAt, endedAt, updatedAt } = row;
      const path = this.history.get(egressId);
      if (
        !egressId.trim() || seen.has(egressId) || !path || path === this.path ||
        this.singleOutput(row) !== path || !terminal.has(status) || !(endedAt > 0n)
      ) return;
      seen.add(egressId);
      snapshot.push(JSON.stringify([
        egressId, roomId, path, status, startedAt.toString(), endedAt.toString(), updatedAt.toString(),
      ]));
    }
    return JSON.stringify(snapshot.sort());
  }

  private matches(result: EgressInfo): boolean {
    return (
      Boolean(result.egressId?.trim()) &&
      !this.history.has(result.egressId) &&
      (!this.id || result.egressId === this.id) &&
      this.singleOutput(result) === this.path
    );
  }

  private live(result: EgressInfo): boolean {
    return result.status === EgressStatus.EGRESS_ACTIVE || result.status === EgressStatus.EGRESS_STARTING;
  }

  private finish(result: EgressInfo): boolean {
    if (!terminal.has(result.status) || !(result.endedAt > 0n)) return false;
    this.completed = result.status === EgressStatus.EGRESS_COMPLETE;
    this.history.set(result.egressId, this.path);
    this.closed = true;
    if (this.info) {
      this.info.status = 'stopped';
      this.info.stoppedAt = new Date().toISOString();
    }
    return true;
  }

  private async list(): Promise<EgressInfo[]> {
    return this.client.listEgress(this.id ? { egressId: this.id } : { roomName: this.roomName }).catch(() => {
      throw new Error('Recording lookup failed.');
    });
  }

  private select(rows: EgressInfo[]): EgressInfo {
    const matches = rows.filter((row) => this.matches(row));
    if (
      matches.length !== 1 ||
      (this.id && rows.length !== 1) ||
      rows.some((row) => row !== matches[0] && row.egressId === matches[0].egressId)
    ) {
      throw new Error('Recording identity unconfirmed.');
    }
    return matches[0];
  }

  stop(request: StopRequest): Promise<void> {
    const { automatic, valid } = request;
    if (!automatic) {
      const { retryId } = request;
      if (this.inFlight) return Promise.reject(new Error('Recording operation busy.'));
      if (this.stopState === 'rejected' ? !retryId || retryId !== this.retryId : retryId !== undefined)
        return Promise.reject(new Error('Refresh recording status.'));
      if (retryId) this.retryId = randomUUID();
    }
    this.cancelled = true;
    this.observedActive = false;
    this.checkedHistory = undefined;
    if (automatic && this.checking) {
      return this.checking.catch((error) => {
        if (valid() && this.stopState === 'unsent' && !this.closed) return this.stop(request);
        throw error;
      });
    }
    this.checking ??= this.reconcile(request)
      .catch(() => {
        if (this.stopState === 'rejected') throw new Error('Stop denied. Verify permissions before retrying.');
        throw new Error('Recording stop unconfirmed. Check the recording again.');
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async lookupOpenJob(request: StopRequest): Promise<EgressInfo | undefined> {
    if (!request.valid()) throw new Error('Recording operation changed.');
    const rows = await this.list();
    const ownsAttempt = request.automatic ? request.ownsAttempt : request.valid;
    if (!ownsAttempt()) throw new Error('Recording operation changed.');
    const current = this.select(rows);
    if (this.finish(current)) {
      this.id = current.egressId;
      return;
    }
    if (!request.valid()) throw new Error('Recording operation changed.');
    this.id = current.egressId;
    return current;
  }

  private async reconcile(request: StopRequest): Promise<void> {
    await this.started.catch(() => {});
    if (this.closed) return;
    const current = await this.lookupOpenJob(request);
    if (!current) return;
    const { automatic, valid } = request;
    if (current.status === EgressStatus.EGRESS_ENDING) this.stopState = 'accepted';
    if (
      (this.stopState === 'unsent' || (!automatic && this.stopState === 'rejected')) &&
      current.status === EgressStatus.EGRESS_ACTIVE && isUnsetEndTime(current.endedAt) &&
      (!automatic || !this.timedOut)
    ) {
      if (!valid()) throw new Error('Recording operation changed.');
      this.stopState = 'unknown';
      this.retryId = undefined;
      const result = await this.commandClient.stopEgress(current.egressId).catch((error) => {
        if (!this.regional && error instanceof ServerError && error.status === 403 && error.code === 'permission_denied') {
          this.stopState = 'rejected';
          this.retryId = randomUUID();
        }
        throw error;
      });
      if (!this.matches(result)) throw new Error('Recording stop identity unconfirmed.');
      this.stopState = 'accepted';
      if (this.finish(result)) return;
    }
    if (this.stopState !== 'accepted') throw new Error('Recording stop unconfirmed.');
    if (!(await this.lookupOpenJob(request))) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await this.lookupOpenJob(request)) throw new Error('Recording is not terminal.');
  }
}
