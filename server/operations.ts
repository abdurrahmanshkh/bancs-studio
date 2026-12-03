import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { type Capability, type Config, requireCapability, serverId, type ServerId } from '../shared/config.js';
import { AppError, type StudioEvent } from '../shared/contracts.js';
import { parseClp, parseDdl, parseSql } from './db2.js';
import { isWithin, resolveRemotePath } from './paths.js';
import type { RemoteAdapter, RemoteEntry, RemoteListing, RemoteRunOptions } from './remote.js';
import { appendJson, readJson, writeJson } from './vault.js';

const operationInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('compile'), server: serverId, path: z.string().min(1).max(4096), revision: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict(),
  z.object({ kind: z.literal('batch'), server: serverId, path: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal('restart'), server: serverId, reason: z.string().trim().min(5).max(400) }).strict(),
  z.object({ kind: z.literal('frontendStart'), server: serverId }).strict(),
  z.object({ kind: z.literal('status'), server: serverId }).strict(),
  z.object({ kind: z.literal('sql'), server: serverId, sql: z.string().min(1).max(128_000) }).strict(),
]);
export type OperationInput = z.infer<typeof operationInput>;
export type OperationState = 'QUEUED' | 'PREPARING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' |
  'CANCELLATION_REQUESTED' | 'CANCELLED' | 'TIMED_OUT' | 'DISCONNECTED' | 'OUTCOME_UNKNOWN' | 'RECOVERY_REQUIRED';

export type Operation = {
  id: string;
  kind: OperationInput['kind'];
  server: ServerId;
  mode: RemoteAdapter['mode'];
  target: string;
  state: OperationState;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  acknowledgedAt?: string;
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  details?: string;
  result?: unknown;
};

export type OperationReview = {
  token: string;
  expiresAt: string;
  phrase: string;
  target: string;
  details: string;
  server: ServerId;
  mode: RemoteAdapter['mode'];
  running: { kind: OperationInput['kind']; target: string; state: OperationState }[];
  revision?: string;
  recentResult?: string;
};

type Planned = {
  input: OperationInput;
  cwd: string;
  target: string;
  details: string;
  key: string;
  mutates: boolean;
  configDigest: string;
  mode: RemoteAdapter['mode'];
  revision?: string;
};

type Pending = { op: Operation; plan: Planned; controller: AbortController; done: Promise<Operation>; resolve: (op: Operation) => void };
type PrepareEntry = { plan: Planned; review: OperationReview; expires: number };
type JournalRecord = Omit<Operation, 'stdout' | 'stderr' | 'result'> & { mutates: boolean };
type LogOptions = { lines?: number; direction?: 'head' | 'tail' };
type SchemaEntry = Pick<RemoteEntry, 'name' | 'path' | 'size' | 'modifiedAt'> & { candidate: string };
type SchemaIndex = { server: ServerId; mode: RemoteAdapter['mode']; timestamp: string | null; entries: SchemaEntry[]; truncated: boolean };

const restartWarning = 'WARNING: This operation will stop and restart the shared D1 backend environment. It may interrupt other developers, running jobs, active sessions or ongoing work. Confirm that you have the required authorisation and have coordinated with the team before proceeding.';
const maxOutput = 256_000;
const ending = new Set<OperationState>(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'DISCONNECTED', 'OUTCOME_UNKNOWN', 'RECOVERY_REQUIRED']);
const linkErrors = new Set(['SSH_TIMEOUT', 'SSH_DISCONNECTED', 'SSH_CANCELLED', 'SSH_UNKNOWN']);
const cancelledMessage = 'Local waiting stopped. The remote process may still be running.';
const now = () => new Date().toISOString();
const digest = (input: Buffer | string) => createHash('sha256').update(input).digest('hex');

function isUnresolved(op: Pick<Operation, 'state' | 'acknowledgedAt'>): boolean {
  return !op.acknowledgedAt && (op.state === 'OUTCOME_UNKNOWN' || op.state === 'RECOVERY_REQUIRED');
}

function errorText(error: unknown): string {
  return error instanceof AppError ? sanitizeOutput(error.message).slice(0, 4000) : 'The operation failed. Check the configured handler and connection.';
}

export function sanitizeOutput(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B[PX^_][^\u001B]*(?:\u001B\\)?/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/gu, '\uFFFD');
}

function validateServer(input: unknown): ServerId {
  const parsed = serverId.safeParse(input);
  if (!parsed.success) throw new AppError('Choose a configured server.', 400, 'INVALID_SERVER');
  return parsed.data;
}

function inputValue(input: unknown): OperationInput {
  const parsed = operationInput.safeParse(input);
  if (!parsed.success) throw new AppError('Invalid operation input or missing required fields.', 400, 'INVALID_OPERATION');
  return parsed.data;
}

function combinationDigest(config: Config, server: ServerId): string {
  return digest(JSON.stringify({ mode: config.mode, enabled: config.enabled, storageApproved: config.storageApproved, server: config.servers[server] }));
}

function safeCap(config: Config, input: OperationInput): { cap: Capability; mutates: boolean } {
  switch (input.kind) {
    case 'compile': return { cap: 'compiler.execute', mutates: true };
    case 'batch': return { cap: 'batch.execute', mutates: true };
    case 'restart': return { cap: 'backend.restart', mutates: true };
    case 'frontendStart': return { cap: 'frontend.start', mutates: true };
    case 'status': return { cap: input.server === 'd1be' || input.server === 'd2be' ? 'remote.list' : 'frontend.status', mutates: false };
    case 'sql': {
      const mutates = parseSql(input.sql).some(statement => statement.classification === 'mutation');
      if (config.mode !== 'simulation' && mutates) {
        throw new AppError('Live SQL mutations require a validated transaction protocol. Live execution currently supports database-enforced read-only sessions.', 403, 'SQL_MUTATION_UNVALIDATED');
      }
      if (config.mode !== 'simulation' && config.servers[input.server].dbReadOnlyVerified !== true) {
        throw new AppError('Verify database-side read-only permissions and the configured DB2 wrapper before running live SQL.', 403, 'DB2_ROLE_UNVERIFIED');
      }
      return { cap: mutates ? 'sql.mutate' : 'sql.read', mutates };
    }
  }
}

function eligibleJob(entry: RemoteEntry): boolean {
  const permissions = entry.permissions ?? '';
  const executable = /^[0-7]{3,4}$/u.test(permissions) ? (Number.parseInt(permissions, 8) & 0o111) !== 0 : /[xs]/u.test(permissions);
  return entry.type === 'file' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(entry.name) && executable;
}

function summary(op: Operation): Operation {
  return { ...op, stdout: '', stderr: '', result: undefined };
}

function jobDirectory(config: Config, server: ServerId): string {
  const profile = config.servers[server];
  if (!profile.aliases.cat) throw new AppError('Configure the CAT directory in Settings.', 409, 'CAT_NOT_CONFIGURED');
  return resolveRemotePath(profile, profile.aliases.cat);
}

export class Operations {
  readonly schema: SchemaService;
  readonly favourites: FavouritesService;
  readonly ready: Promise<void>;
  private readonly records = new Map<string, Operation>();
  private readonly pending = new Map<string, Pending>();
  private readonly preparation = new Map<string, PrepareEntry>();
  private readonly running = new Set<ServerId>();
  private readonly inventory: string;
  private closing = false;
  private readonly history: { server: ServerId; mode: RemoteAdapter['mode']; sql: string; at: string; durationMs?: number; state: OperationState }[] = [];

  constructor(
    vaultDir: string,
    private readonly config: () => Config,
    private readonly adapter: () => RemoteAdapter,
    private readonly emit: (event: StudioEvent) => void,
  ) {
    this.inventory = join(vaultDir, 'operations');
    this.schema = new SchemaService(vaultDir, config, adapter, emit);
    this.favourites = new FavouritesService(vaultDir, config, adapter);
    this.ready = this.recover();
  }

  private journalPath(mode: RemoteAdapter['mode']): string {
    return join(this.inventory, mode, 'journal.jsonl');
  }

  private async recover(): Promise<void> {
    for (const mode of ['simulation', 'live'] as const) {
      const latest = new Map<string, JournalRecord>();
      try {
        const source = createReadStream(this.journalPath(mode), { encoding: 'utf8' });
        for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
          let record: JournalRecord;
          try {
            record = JSON.parse(line) as JournalRecord;
          } catch {
            // An interrupted append may leave an unusable trailing record.
            continue;
          }
          if (typeof record?.id !== 'string' || record.mode !== mode) continue;
          latest.delete(record.id);
          latest.set(record.id, record);
          if (latest.size > 500) {
            const firstTerminal = [...latest.values()].find(item => ending.has(item.state) && !isUnresolved(item));
            if (firstTerminal) latest.delete(firstTerminal.id);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      for (const { mutates, ...record } of latest.values()) {
        const op: Operation = { ...record, stdout: '', stderr: '' };
        if (!ending.has(op.state)) {
          const uncertain = mutates && (op.state === 'RUNNING' || op.state === 'CANCELLATION_REQUESTED');
          op.state = uncertain ? 'RECOVERY_REQUIRED' : 'CANCELLED';
          op.details = uncertain ? 'The app stopped while a mutation was running. Verify the remote outcome before repeating it.' : 'The application stopped before this operation completed.';
          op.updatedAt = now();
          op.endedAt = op.updatedAt;
          await this.write(op, mutates);
          if (uncertain) this.emit({ type: 'RECOVERY_REQUIRED', id: op.id, operation: op });
        } else if (isUnresolved(op)) {
          op.details = 'Verify the remote outcome before repeating this operation.';
        }
        this.records.set(op.id, op);
      }
    }
  }

  private async write(op: Operation, mutates: boolean): Promise<void> {
    const record: JournalRecord = {
      id: op.id, kind: op.kind, server: op.server, mode: op.mode, target: op.target, state: op.state,
      createdAt: op.createdAt, updatedAt: op.updatedAt, startedAt: op.startedAt, endedAt: op.endedAt,
      acknowledgedAt: op.acknowledgedAt, exitCode: op.exitCode, truncated: op.truncated, mutates,
    };
    await appendJson(this.journalPath(op.mode), record);
  }

  list(): Operation[] {
    const mode = this.adapter().mode;
    return [...this.records.values()].filter(op => op.mode === mode).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 250).map(summary);
  }

  get busy(): boolean { return this.pending.size > 0; }

  get(id: string): Operation {
    const op = this.records.get(id);
    if (!op || op.mode !== this.adapter().mode) throw new AppError('Operation not found.', 404, 'OPERATION_NOT_FOUND');
    return { ...op };
  }

  get queryHistory() {
    const mode = this.adapter().mode;
    return this.history.filter(entry => entry.mode === mode).map(entry => ({ ...entry }));
  }

  clearQueryHistory(): void {
    const mode = this.adapter().mode;
    for (let index = this.history.length - 1; index >= 0; index--) {
      if (this.history[index].mode === mode) this.history.splice(index, 1);
    }
  }

  private async plan(raw: unknown): Promise<Planned> {
    if (this.closing) throw new AppError('The execution manager is shutting down.', 503, 'OPERATIONS_SHUTDOWN');
    const input = inputValue(raw);
    const config = this.config();
    const adapter = this.adapter();
    const { cap, mutates } = safeCap(config, input);
    requireCapability(config, input.server, cap);
    const server = config.servers[input.server];
    const kind = input.kind;
    const handler = kind === 'sql' ? 'db2' : kind;
    if (adapter.mode === 'live' && kind !== 'status' && !server.commands?.[handler]) {
      throw new AppError('Configure an approved handler executable for this operation.', 409, 'HANDLER_UNCONFIGURED');
    }
    let cwd = server.home;
    let target = `${server.name} (${server.alias})`;
    let details = '';
    let revision: string | undefined;
    if (kind === 'compile') {
      const path = resolveRemotePath(server, input.path);
      const fileName = posix.basename(path);
      if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}\.(?:cob|cbl|pco)$/iu.test(fileName)) {
        throw new AppError('Choose a COBOL or PCO source file with a supported name.', 400, 'INVALID_COMPILER_SOURCE');
      }
      const remote = await adapter.read(input.server, path);
      if (remote.entry.type !== 'file' || remote.entry.path !== path || remote.truncated) {
        throw new AppError('Compilation requires a regular source file within the complete revision verification limit.', 409, 'COMPILER_SOURCE_UNVERIFIED');
      }
      revision = digest(remote.bytes);
      if (input.revision && input.revision !== revision) throw new AppError('The expected source revision has changed. Review the remote source again.', 409, 'REVISION_CHANGED');
      cwd = posix.dirname(remote.entry.path);
      target = remote.entry.path;
      details = `Compile the remote source revision ${revision} from ${cwd}. Local edits must be pushed separately.`;
    } else if (kind === 'batch') {
      cwd = jobDirectory(config, input.server);
      const path = resolveRemotePath(server, input.path, cwd);
      if (posix.dirname(path) !== cwd) throw new AppError('Choose a CAT job in the configured CAT directory.', 400, 'INVALID_BATCH_JOB');
      const entry = await adapter.stat(input.server, path);
      if (entry.path !== path || !eligibleJob(entry)) throw new AppError('The selected CAT entry is not an eligible executable job.', 400, 'INVALID_BATCH_JOB');
      const job = await adapter.read(input.server, path);
      if (job.truncated || job.entry.path !== path || !eligibleJob(job.entry)) throw new AppError('The CAT job revision could not be verified.', 409, 'BATCH_JOB_UNVERIFIED');
      revision = digest(job.bytes);
      target = path;
      details = `Submit ${entry.name} from ${cwd}. Job revision ${revision}. New output files may belong to other developers.`;
    } else if (kind === 'restart') {
      const connection = await adapter.diagnostics(input.server);
      if (!connection.connected || !connection.homeAccessible || connection.server !== 'd1be' || (adapter.mode === 'live' && !connection.handlers.restart)) {
        throw new AppError('Fresh D1 identification and a configured restart handler are required.', 409, 'RESTART_UNVERIFIED');
      }
      target = `${server.name} (${server.alias})`;
      details = `${restartWarning}\nReason: ${input.reason}\nWorking directory: ${cwd}`;
    } else if (kind === 'frontendStart') {
      details = `Start the configured frontend service from ${cwd}. Verify application health separately.`;
    } else if (kind === 'status') {
      details = 'Run the configured application health check.';
    } else {
      const statements = parseSql(input.sql);
      target = `${server.name} DB2`;
      details = `${adapter.mode === 'simulation' ? 'Simulation' : 'Database-enforced read-only, stateless'} · ${statements.length} statement(s). Each statement runs in its own invocation, in order. A script is not atomic.\n\n${statements.map(statement => `[${statement.classification}] ${statement.text}`).join('\n\n')}`;
    }
    const key = `${input.server}:${input.kind}:${input.kind === 'sql' ? digest(input.sql) : target}`;
    return { input, target, cwd, details, mutates, mode: adapter.mode, configDigest: combinationDigest(config, input.server), revision, key };
  }

  async prepare(input: unknown): Promise<OperationReview> {
    await this.ready;
    const timestamp = Date.now();
    for (const [token, entry] of this.preparation) if (entry.expires < timestamp) this.preparation.delete(token);
    if (this.preparation.size >= 50) throw new AppError('Too many open operation reviews. Let older reviews expire.', 429, 'REVIEWS_LIMIT');
    const plan = await this.plan(input);
    const expires = Date.now() + (plan.input.kind === 'restart' ? 45_000 : 90_000);
    const phrase = plan.input.kind === 'restart' ? 'ks' : plan.input.kind === 'sql' && plan.mutates ? 'RUN MUTATING SQL' : 'CONFIRM';
    const review: OperationReview = {
      token: randomUUID(), expiresAt: new Date(expires).toISOString(), phrase, target: plan.target,
      details: plan.details, server: plan.input.server, mode: plan.mode, revision: plan.revision,
      running: this.list().filter(op => op.server === plan.input.server && !ending.has(op.state)).map(({ kind, target, state }) => ({ kind, target, state })),
    };
    this.preparation.set(review.token, { plan, review, expires });
    return review;
  }

  async confirm(token: string, phrase: string): Promise<Operation> {
    await this.ready;
    const selected = this.preparation.get(token);
    this.preparation.delete(token);
    if (!selected || selected.expires < Date.now()) throw new AppError('The review expired. Prepare a new review.', 409, 'STALE_REVIEW');
    if (selected.review.phrase !== phrase) throw new AppError('The confirmation phrase did not match. Prepare a new review.', 409, 'CONFIRMATION_MISMATCH');
    this.validatePlan(selected.plan);
    return this.queue(selected.plan);
  }

  async start(input: unknown): Promise<Operation> {
    await this.ready;
    const parsed = inputValue(input);
    const statements = parsed.kind === 'sql' ? parseSql(parsed.sql) : [];
    if (parsed.kind !== 'status' && (statements.length !== 1 || statements[0].classification !== 'read')) {
      throw new AppError('Review and confirm this operation before starting it.', 409, 'REVIEW_REQUIRED');
    }
    return this.queue(await this.plan(parsed));
  }

  private validatePlan(plan: Planned): void {
    const config = this.config();
    if (this.adapter().mode !== plan.mode || combinationDigest(config, plan.input.server) !== plan.configDigest) {
      throw new AppError('Settings changed since the review. Prepare the operation again.', 409, 'OPERATION_SETTINGS_CHANGED');
    }
    requireCapability(config, plan.input.server, safeCap(config, plan.input).cap);
  }

  private async queue(plan: Planned): Promise<Operation> {
    if (this.closing) throw new AppError('The execution manager is shutting down.', 503, 'OPERATIONS_SHUTDOWN');
    this.validatePlan(plan);
    if (this.pending.size >= 32) throw new AppError('The operation queue is full.', 429, 'QUEUE_FULL');
    const duplicate = [...this.pending.values()].some(record => record.plan.key === plan.key && record.plan.mode === plan.mode);
    const unresolved = [...this.records.values()].some(op => op.mode === plan.mode && op.server === plan.input.server && op.kind === plan.input.kind && op.target === plan.target && isUnresolved(op));
    if (duplicate || (plan.mutates && unresolved)) throw new AppError('This operation is already pending or requires recovery.', 409, 'OPERATION_DUPLICATE');
    const time = now();
    const op: Operation = { id: randomUUID(), kind: plan.input.kind, server: plan.input.server, mode: plan.mode, target: plan.target, state: 'QUEUED', createdAt: time, updatedAt: time, stdout: '', stderr: '', truncated: false };
    let resolve!: Pending['resolve'];
    const done = new Promise<Operation>(finish => { resolve = finish; });
    const item = { op, plan, controller: new AbortController(), done, resolve };
    this.pending.set(op.id, item);
    try {
      await this.write(op, plan.mutates);
    } catch (error) {
      this.pending.delete(op.id);
      throw error;
    }
    this.records.set(op.id, op);
    if (this.records.size > 1000) {
      const oldest = [...this.records.values()].find(record => ending.has(record.state) && !isUnresolved(record));
      if (oldest) this.records.delete(oldest.id);
    }
    this.emit({ type: 'OPERATION_CREATED', id: op.id, operation: { ...op } });
    this.drain(op.server);
    return { ...op };
  }

  private async transition(item: Pending, state: OperationState, details?: string): Promise<void> {
    const { op, plan } = item;
    op.state = state;
    op.updatedAt = now();
    if (state === 'RUNNING') op.startedAt = op.updatedAt;
    if (ending.has(state)) op.endedAt = op.updatedAt;
    if (details) op.details = details;
    const snapshot = { ...op };
    await this.write(snapshot, plan.mutates);
    this.emit({ type: ending.has(state) ? 'OPERATION_COMPLETED' : 'OPERATION_STATE_CHANGED', id: op.id, operation: summary(snapshot) });
  }

  private drain(server: ServerId): void {
    if (this.closing || this.running.has(server)) return;
    const item = [...this.pending.values()].find(record => record.op.server === server && record.op.state === 'QUEUED' && this.records.has(record.op.id));
    if (!item) return;
    this.running.add(server);
    void this.execute(item).finally(() => {
      this.pending.delete(item.op.id);
      this.running.delete(server);
      item.resolve({ ...item.op });
      this.trimPayloads();
      this.drain(server);
    });
  }

  private trimPayloads(): void {
    const completed = [...this.records.values()].filter(op => ending.has(op.state) && (op.stdout || op.stderr || op.result));
    completed.sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
    for (const op of completed.slice(20)) Object.assign(op, summary(op));
  }

  async wait(id: string): Promise<Operation> {
    this.get(id);
    return this.pending.get(id)?.done ?? this.get(id);
  }

  async cancel(id: string): Promise<Operation> {
    this.get(id);
    const item = this.pending.get(id);
    if (item) await this.cancelItem(item);
    return this.get(id);
  }

  private async cancelItem(item: Pending): Promise<void> {
    if (ending.has(item.op.state) || item.op.state === 'CANCELLATION_REQUESTED') return;
    if (item.op.state === 'QUEUED') {
      try {
        await this.transition(item, 'CANCELLED');
      } finally {
        this.pending.delete(item.op.id);
        item.resolve({ ...item.op });
      }
    } else {
      try {
        await this.transition(item, 'CANCELLATION_REQUESTED', cancelledMessage);
      } finally {
        item.controller.abort();
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.ready;
    this.preparation.clear();
    const records = [...this.pending.values()];
    await Promise.allSettled(records.map(item => this.cancelItem(item)));
    await Promise.all(records.map(item => item.done));
  }

  async acknowledge(id: string, reason: string): Promise<Operation> {
    const op = this.get(id);
    if (!isUnresolved(op) || typeof reason !== 'string' || reason.trim().length < 8 || reason.length > 500) {
      throw new AppError('A reviewed uncertain operation and a reason of at least eight characters are required.', 409, 'OPERATION_RECOVERY');
    }
    const record = this.records.get(id)!;
    const updated: Operation = { ...record, acknowledgedAt: now(), updatedAt: now(), details: `Remote outcome acknowledged by the user: ${reason.trim()}` };
    await this.write(updated, true);
    Object.assign(record, updated);
    this.emit({ type: 'OPERATION_STATE_CHANGED', id, operation: { ...record } });
    return this.get(id);
  }

  private recordOutput(op: Operation, channel: 'stdout' | 'stderr', output: string): void {
    const available = maxOutput - op[channel].length;
    if (output.length > available) op.truncated = true;
    if (available <= 0) return;
    const chunk = sanitizeOutput(output).slice(0, available);
    op[channel] += chunk;
    this.emit({ type: 'OPERATION_OUTPUT', operationId: op.id, id: op.id, channel, text: chunk });
  }

  private async execute(item: Pending): Promise<void> {
    const { plan, op, controller } = item;
    const { input } = plan;
    let dispatched = false;
    try {
      await this.transition(item, 'PREPARING');
      this.validatePlan(plan);
      const adapter = this.adapter();
      const config = this.config();
      const before = input.kind === 'batch' ? await this.batchOutputs(adapter, config, input.server) : undefined;
      let compilePath: string | undefined;
      if (input.kind === 'compile') {
        const remote = await adapter.read(input.server, plan.target);
        if (remote.truncated || remote.entry.path !== plan.target || remote.entry.type !== 'file' || digest(remote.bytes) !== plan.revision) {
          throw new AppError('The remote source changed after review. Compile was not started.', 409, 'REVISION_CHANGED');
        }
        compilePath = remote.entry.path;
      } else if (input.kind === 'batch') {
        const job = await adapter.read(input.server, plan.target);
        if (job.truncated || job.entry.path !== plan.target || !eligibleJob(job.entry) || digest(job.bytes) !== plan.revision) {
          throw new AppError('The reviewed CAT job changed or is no longer executable.', 409, 'INVALID_BATCH_JOB');
        }
      } else if (input.kind === 'restart') {
        const current = await adapter.diagnostics(input.server);
        if (!current.connected || !current.homeAccessible || current.server !== 'd1be' || (adapter.mode === 'live' && !current.handlers.restart)) {
          throw new AppError('D1 identification changed after review. Restart was not started.', 409, 'RESTART_UNVERIFIED');
        }
      }
      if (controller.signal.aborted || op.state === 'CANCELLATION_REQUESTED') throw new AppError(cancelledMessage, 409, 'SSH_CANCELLED');
      this.validatePlan(plan);
      await this.transition(item, 'RUNNING');
      if (controller.signal.aborted || (op.state as OperationState) === 'CANCELLATION_REQUESTED') throw new AppError(cancelledMessage, 409, 'SSH_CANCELLED');
      this.validatePlan(plan);
      const options: RemoteRunOptions = { cwd: plan.cwd, signal: controller.signal, onOutput: (channel, text) => this.recordOutput(op, channel, text) };
      dispatched = true;
      if (input.kind === 'sql') {
        await this.runSql(item, adapter, options);
        return;
      }
      const actionOptions: RemoteRunOptions = { ...options };
      if (compilePath) actionOptions.args = [posix.basename(compilePath)];
      if (input.kind === 'batch') actionOptions.args = [posix.basename(plan.target)];
      if (input.kind === 'status' && adapter.mode === 'live' && !config.servers[input.server].commands?.status) {
        op.result = { status: 'UNKNOWN' };
        await this.transition(item, 'SUCCEEDED', 'No verified application status handler is configured.');
        return;
      }
      const outcome = await adapter.run(input.server, input.kind, actionOptions);
      op.exitCode = outcome.exitCode;
      this.captureFallback(op, outcome);
      if (input.kind === 'compile') {
        const diagnostics = parseCompilerDiagnostics(`${op.stdout}\n${op.stderr}`);
        const build = op.exitCode !== 0 ? 'failed' : adapter.mode === 'simulation' && /COMPILATION SUCCESSFUL/iu.test(op.stdout) ? 'verified' : 'unverified';
        op.result = { build, revision: plan.revision, path: compilePath, cwd: plan.cwd, diagnostics };
      } else if (input.kind === 'batch') {
        const after = await this.batchOutputs(adapter, config, input.server);
        const found = [...after.entries.values()].filter(entry => {
          const prior = before?.entries.get(entry.path);
          return !prior || prior.modifiedAt !== entry.modifiedAt || prior.size !== entry.size;
        }).map(entry => ({ ...entry, new: !before?.entries.has(entry.path), nameMatch: entry.name.toLowerCase().includes(posix.basename(plan.target).toLowerCase()) }));
        op.result = { submitted: op.exitCode === 0, completion: 'unverified', candidates: found, inventoryIncomplete: before?.incomplete || after.incomplete };
      } else if (input.kind === 'status') {
        const reported = op.stdout.trim();
        const status = op.exitCode === 0 && ['RUNNING', 'STOPPED', 'STARTING'].includes(reported) ? reported : 'UNKNOWN';
        op.result = { status };
      } else {
        op.result = { verification: 'pendingHealthCheck' };
      }
      if (op.exitCode !== 0 && plan.mutates && (input.kind === 'restart' || input.kind === 'frontendStart') && adapter.mode === 'live') {
        await this.transition(item, 'OUTCOME_UNKNOWN', 'The handler reported an error after dispatch. Verify service health before repeating this action.');
        return;
      }
      const acknowledgement = input.kind === 'compile' && adapter.mode === 'live' ? 'The compiler handler returned. Build success requires validation of its result conventions.'
        : input.kind === 'batch' ? 'Job submission returned. Inspect candidate output and verify completion separately.'
          : undefined;
      await this.transition(item, op.exitCode === 0 ? 'SUCCEEDED' : 'FAILED', acknowledgement);
    } catch (error) {
      const code = error instanceof AppError ? error.code : '';
      let state: OperationState;
      if (plan.mutates && dispatched && (linkErrors.has(code) || code === '')) state = 'OUTCOME_UNKNOWN';
      else if (code === 'SSH_TIMEOUT') state = 'TIMED_OUT';
      else if (code === 'SSH_DISCONNECTED') state = 'DISCONNECTED';
      else if (code === 'SSH_CANCELLED' || controller.signal.aborted) state = 'CANCELLED';
      else state = 'FAILED';
      if (input.kind === 'status' && ['SSH_AUTH', 'SSH_TIMEOUT', 'SSH_DISCONNECTED', 'SSH_HOST_KEY'].includes(code)) op.result = { status: 'CONNECTION_FAILED' };
      const message = state === 'OUTCOME_UNKNOWN' ? `${errorText(error)} Verify the remote outcome before repeating this action.` : errorText(error);
      try {
        await this.transition(item, state, message);
      } catch {
        op.state = dispatched && plan.mutates ? 'RECOVERY_REQUIRED' : state;
        op.details = 'The local operation journal could not record the final state. Check local storage and verify the operation outcome.';
        this.emit({ type: 'RECOVERY_REQUIRED', id: op.id, operation: { ...op } });
      }
    } finally {
      if (input.kind === 'sql' && plan.mode === 'simulation' && this.config().retention?.simulationSqlHistory !== false) {
        this.history.unshift({ server: input.server, mode: plan.mode, sql: input.sql, at: op.createdAt, state: op.state,
          durationMs: op.startedAt && op.endedAt ? Date.parse(op.endedAt) - Date.parse(op.startedAt) : undefined });
        if (this.history.length > 100) this.history.pop();
      }
    }
  }

  private captureFallback(op: Operation, result: { stdout: string; stderr: string; truncated: boolean }): void {
    if (!op.stdout && result.stdout) this.recordOutput(op, 'stdout', result.stdout);
    if (!op.stderr && result.stderr) this.recordOutput(op, 'stderr', result.stderr);
    op.truncated ||= result.truncated;
  }

  private async runSql(item: Pending, adapter: RemoteAdapter, options: RemoteRunOptions): Promise<void> {
    const { op, plan, controller } = item;
    if (plan.input.kind !== 'sql') return;
    const results: ReturnType<typeof parseClp>[] = [];
    const statements = parseSql(plan.input.sql);
    for (const statement of statements) {
      this.validatePlan(plan);
      if (controller.signal.aborted) throw new AppError(cancelledMessage, 409, 'SSH_CANCELLED');
      const previousOut = op.stdout.length;
      const previousErr = op.stderr.length;
      const outcome = await adapter.run(plan.input.server, 'db2', { ...options, input: statement.text });
      op.exitCode = outcome.exitCode;
      if (op.stdout.length === previousOut && outcome.stdout) this.recordOutput(op, 'stdout', outcome.stdout);
      if (op.stderr.length === previousErr && outcome.stderr) this.recordOutput(op, 'stderr', outcome.stderr);
      op.truncated ||= outcome.truncated;
      const parsed = parseClp(sanitizeOutput(outcome.stdout), sanitizeOutput(outcome.stderr), outcome.exitCode, op.truncated, 500);
      results.push(parsed);
      op.result = { results, attempted: results.length, total: statements.length, transaction: 'stateless', autoCommit: adapter.mode === 'simulation' ? 'simulated' : 'database-enforced read-only' };
      if (parsed.status === 'systemError' || parsed.status === 'error' || op.truncated) {
        const state = plan.mutates && (op.truncated || parsed.status === 'systemError') ? 'OUTCOME_UNKNOWN' : 'FAILED';
        await this.transition(item, state, op.truncated ? 'Output exceeded the configured limit. The remote operation may still be running.' : 'DB2 reported an error. Subsequent statements were skipped.');
        return;
      }
    }
    await this.transition(item, 'SUCCEEDED');
  }

  async jobs(server: ServerId): Promise<RemoteListing> {
    const selected = validateServer(server);
    const config = this.config();
    if (selected !== 'd1be' && selected !== 'd2be') throw new AppError('CAT browsing is available for backend servers.', 400, 'INVALID_SERVER');
    requireCapability(config, selected, 'remote.list');
    const directory = jobDirectory(config, selected);
    const listing = await this.adapter().list(selected, directory);
    return { ...listing, entries: listing.entries.filter(eligibleJob) };
  }

  private async batchOutputs(adapter: RemoteAdapter, config: Config, server: ServerId) {
    const entries = new Map<string, RemoteEntry>();
    const { aliases } = config.servers[server];
    const paths = [aliases.spool, aliases.out].filter(Boolean);
    let incomplete = false;
    for (const path of paths) {
      try {
        const result = await adapter.list(server, path);
        incomplete ||= result.truncated || result.entries.length > 200;
        for (const entry of result.entries.slice(0, 200)) if (entry.type === 'file') entries.set(entry.path, entry);
      } catch {
        incomplete = true;
      }
    }
    return { entries, incomplete };
  }

  async logs(server: ServerId, rawPath: string, options: LogOptions = {}) {
    const selected = validateServer(server);
    const config = this.config();
    requireCapability(config, selected, 'logs.read');
    const lines = options.lines ?? 200;
    const direction = options.direction ?? 'tail';
    if (!Number.isInteger(lines) || lines < 1 || lines > 2000 || (direction !== 'head' && direction !== 'tail')) {
      throw new AppError('Enter a line limit between 1 and 2000 and choose head or tail.', 400, 'LOG_LIMIT');
    }
    const profile = config.servers[selected];
    const path = resolveRemotePath(profile, rawPath);
    if (!profile.logRoots.some(root => isWithin(root, path))) throw new AppError('Choose a file in a configured log directory.', 403, 'LOG_PATH_DENIED');
    const adapter = this.adapter();
    const entry = await adapter.stat(selected, path);
    if (entry.type !== 'file' || !profile.logRoots.some(root => isWithin(root, entry.path))) throw new AppError('The selected log is not a regular file in a configured log directory.', 403, 'LOG_PATH_DENIED');
    const byteLimit = Math.min(256_000, profile.maxBytes);
    const offset = direction === 'tail' ? Math.max(entry.size - byteLimit, 0) : 0;
    const read = await adapter.read(selected, entry.path, { offset, limit: byteLimit });
    if (!profile.logRoots.some(root => isWithin(root, read.entry.path))) throw new AppError('The log changed paths during reading.', 409, 'LOG_PATH_CHANGED');
    const decoded = sanitizeOutput(read.bytes.toString('utf8')).replace(/\r\n/gu, '\n');
    const rawLines = decoded.split('\n');
    if (offset > 0) rawLines.shift();
    if (rawLines.at(-1) === '') rawLines.pop();
    const rendered = direction === 'tail' ? rawLines.slice(-lines) : rawLines.slice(0, lines);
    return { entry: read.entry, text: rendered.join('\n'), truncated: read.truncated || offset > 0 || rawLines.length > rendered.length, mode: adapter.mode };
  }
}

export function parseCompilerDiagnostics(text: string): { file?: string; line: number; severity: 'warning' | 'error'; message: string }[] {
  return text.split(/\r?\n/u).flatMap(line => {
    const match = /^(?:(.+?):)?(?:(?:line\s+)?(\d+)):\s*(error|warning)\s*(?::|\b)\s*(.+)$/iu.exec(line);
    if (!match) return [];
    return [{ file: match[1], line: Number(match[2]), severity: match[3].toLowerCase() as 'warning' | 'error', message: match[4] }];
  }).slice(0, 200);
}

class SchemaService {
  private readonly syncing = new Set<string>();
  private readonly indexes = new Map<string, SchemaIndex>();
  private readonly ddlCache = new Map<string, { stamp: string; data: ReturnType<typeof parseDdl> & { raw: string; entry: RemoteEntry } }>();

  constructor(private readonly vault: string, private readonly config: () => Config, private readonly adapter: () => RemoteAdapter, private readonly emit: (event: StudioEvent) => void) {}

  private binding(server: ServerId, authorize = true) {
    const selected = validateServer(server);
    if (selected !== 'd1be' && selected !== 'd2be') throw new AppError('Schema browsing is available on backend servers.', 400, 'INVALID_SERVER');
    const config = this.config();
    if (authorize) requireCapability(config, selected, 'remote.list');
    const profile = config.servers[selected];
    if (!profile.aliases.sql) throw new AppError('Configure a schema directory using the sql alias.', 409, 'SCHEMA_NOT_CONFIGURED');
    const directory = resolveRemotePath(profile, profile.aliases.sql);
    const adapter = this.adapter();
    const key = digest(JSON.stringify([adapter.mode, selected, profile.alias, directory]));
    return { selected, config, profile, directory, adapter, key, file: join(this.vault, 'schema-cache', adapter.mode, selected, `${key}.json`) };
  }

  async list(server: ServerId): Promise<SchemaIndex> {
    const context = this.binding(server);
    const index = this.indexes.get(context.key);
    if (index) return index;
    const empty = { server: context.selected, mode: context.adapter.mode, timestamp: null, entries: [], truncated: false };
    return context.config.retention?.schemaIndex === false ? empty : readJson<SchemaIndex>(context.file, empty);
  }

  async clear(server: ServerId): Promise<void> {
    const context = this.binding(server, false);
    if (this.syncing.has(context.key)) throw new AppError('Wait for the schema refresh before clearing its cache.', 409, 'SCHEMA_BUSY');
    this.syncing.add(context.key);
    try {
      await unlink(context.file).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      this.indexes.delete(context.key);
      for (const key of this.ddlCache.keys()) if (key.startsWith(context.key + ':')) this.ddlCache.delete(key);
    } finally {
      this.syncing.delete(context.key);
    }
  }

  async sync(server: ServerId): Promise<SchemaIndex> {
    const context = this.binding(server);
    if (this.syncing.has(context.key)) throw new AppError('A schema refresh is already running.', 409, 'SCHEMA_BUSY');
    this.syncing.add(context.key);
    const report = (state: string, count: number) => this.emit({ type: 'SCHEMA_INDEX_PROGRESS', server, state, count });
    try {
      report('RUNNING', 0);
      const listing = await context.adapter.list(context.selected, context.directory);
      const entries = listing.entries.filter(entry => entry.type === 'file' && /\.sql$/iu.test(entry.name) && !/(?:^|_)ddl\.sql$/iu.test(entry.name))
        .map(({ name, path, size, modifiedAt }) => ({ name, path, size, modifiedAt, candidate: name.slice(0, -4).toUpperCase() }))
        .sort((a, b) => a.candidate.localeCompare(b.candidate));
      const index: SchemaIndex = { server, mode: context.adapter.mode, timestamp: now(), entries, truncated: listing.truncated };
      if (context.config.retention?.schemaIndex !== false) {
        requireCapability(this.config(), context.selected, 'remote.list');
        await writeJson(context.file, index);
      }
      this.indexes.set(context.key, index);
      report('SUCCEEDED', entries.length);
      return index;
    } catch (error) {
      report('FAILED', 0);
      throw error;
    } finally {
      this.syncing.delete(context.key);
    }
  }

  async ddl(server: ServerId, rawPath: string) {
    const context = this.binding(server);
    requireCapability(context.config, context.selected, 'remote.read');
    const path = resolveRemotePath(context.profile, rawPath, context.directory);
    if (posix.dirname(path) !== context.directory || !/\.sql$/iu.test(path) || /(?:^|_)ddl\.sql$/iu.test(posix.basename(path))) {
      throw new AppError('Select an individual DDL file in the schema directory.', 403, 'DDL_PATH_DENIED');
    }
    const entry = await context.adapter.stat(context.selected, path);
    if (entry.type !== 'file' || entry.path !== path) throw new AppError('The selected DDL file could not be verified.', 409, 'DDL_UNVERIFIED');
    const key = `${context.key}:${path}`;
    const stamp = `${entry.modifiedAt}:${entry.size}`;
    const cached = this.ddlCache.get(key);
    if (cached?.stamp === stamp) return { ...cached.data, cached: true };
    const read = await context.adapter.read(context.selected, path, { limit: 512_000 });
    if (read.entry.path !== path || read.entry.modifiedAt !== entry.modifiedAt || read.entry.size !== entry.size) {
      throw new AppError('The DDL changed during retrieval. Refresh the schema index and retry.', 409, 'DDL_CHANGED');
    }
    if (read.truncated) throw new AppError('The DDL exceeds the individual file limit.', 413, 'DDL_LIMIT');
    let raw: string;
    try { raw = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes); }
    catch { throw new AppError('The DDL file is not valid UTF-8. Inspect its bytes through the explorer.', 422, 'DDL_ENCODING'); }
    const data = { raw, entry: read.entry, ...parseDdl(raw) };
    this.ddlCache.set(key, { stamp, data });
    if (this.ddlCache.size > 20) this.ddlCache.delete(this.ddlCache.keys().next().value!);
    return { ...data, cached: false };
  }
}

const favouriteInput = z.object({ id: z.uuid().optional(), name: z.string().trim().min(1).max(100), sql: z.string().min(1).max(128_000), category: z.string().trim().max(80).optional() }).strict();
type Favourite = { id: string; name: string; sql: string; category?: string; updatedAt: string };

class FavouritesService {
  private writes = Promise.resolve<unknown>(undefined);
  constructor(private readonly vault: string, private readonly config: () => Config, private readonly adapter: () => RemoteAdapter) {}

  private file(): string {
    const mode = this.adapter().mode;
    if (mode === 'live' && !this.config().storageApproved) throw new AppError('Approve local storage before managing saved queries.', 403, 'FAVOURITES_STORAGE');
    return join(this.vault, 'sql-history', mode, 'favourites.json');
  }

  list(): Promise<Favourite[]> {
    return readJson(this.file(), []);
  }

  save(input: unknown): Promise<Favourite> {
    const file = this.file();
    const parsed = favouriteInput.safeParse(input);
    if (!parsed.success) throw new AppError('Enter a favourite name and query, with an optional category.', 400, 'INVALID_FAVOURITE');
    const favourite = { ...parsed.data, id: parsed.data.id ?? randomUUID(), updatedAt: now() };
    const action = this.writes.catch(() => undefined).then(async () => {
      const previous = await readJson<Favourite[]>(file, []);
      const items = previous.filter(item => item.id !== favourite.id);
      if (items.length >= 100) throw new AppError('Delete an older favourite before saving another.', 409, 'FAVOURITES_LIMIT');
      await writeJson(file, [favourite, ...items]);
      return favourite;
    });
    this.writes = action;
    return action;
  }

  remove(id: string): Promise<void> {
    const file = this.file();
    const action = this.writes.catch(() => undefined).then(async () => {
      const previous = await readJson<Favourite[]>(file, []);
      await writeJson(file, previous.filter(item => item.id !== id));
    });
    this.writes = action;
    return action;
  }
}
