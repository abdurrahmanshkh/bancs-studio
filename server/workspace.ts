import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import posix from 'node:path/posix';
import { promisify } from 'node:util';
import { requireCapability } from '../shared/config.js';
import type { Config, ServerId } from '../shared/config.js';
import { AppError } from '../shared/contracts.js';
import type { StudioEvent } from '../shared/contracts.js';
import { isWithin, resolveRemotePath, translateRemotePath } from './paths.js';
import type { RemoteAdapter, RemoteEntry, RemoteRead } from './remote.js';
import {
  decodeSource, describeSource, encodeSource, mergeSource, previewTag as stamp,
  sourceDependencies, sourceProfile, textDiff, validateSource,
} from './source.js';
import type { Encoding, SourceProfile } from './source.js';
import { appendJson, atomicWrite, readJson, writeJson } from './vault.js';

const execFileAsync = promisify(execFile);
const checkoutServer: ServerId = 'd1be';
const confirmationLifetime = 5 * 60 * 1000;
const checkpointLimit = 40;
const workingLimit = 12 * 1024 * 1024;
const hexId = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Scope = 'simulation' | 'live';
type RemoteStatus = 'IN_SYNC' | 'SAFE_TO_PUSH' | 'SERVER_AHEAD' | 'REMOTE_CONFLICT';
type PushState = 'prepared' | 'expired' | 'replacing' | 'failed' | 'unknown' | 'verified' | 'completed';
type DiffMode = 'remote-local' | 'baseline-local' | 'baseline-remote' | 'd2-local' | 'd2-d1' | 'revision-local' | 'revision-remote' | 'revision-revision';

interface Checkout {
  id: string;
  server: ServerId;
  path: string;
  name: string;
  localName: string;
  checkedOutAt: string;
  encoding?: Encoding;
  profile: SourceProfile;
}

interface Checkpoint {
  id: string;
  timestamp: string;
  reason: string;
}

interface ChangeSet {
  id: string;
  name: string;
  ticket: string;
  description: string;
  notes: string;
  fileIds: string[];
  archived: boolean;
  updatedAt: string;
}

interface PushOperation {
  id: string;
  fileId: string;
  server: ServerId;
  path: string;
  state: PushState;
  kind: 'push' | 'rollback';
  scope: Scope;
  configDigest: string;
  targetDigest: string;
  tokenDigest: string;
  checkedAt: string;
  expiresAt: string;
  description: string;
  changeSetId?: string;
  localHash: string;
  baselineHash: string;
  priorHash: string;
  candidateHash: string;
  originalEntry: RemoteEntry;
  finalEntry?: RemoteEntry;
  error?: string;
  completedAt?: string;
}

interface PushReview {
  description: string;
  changeSetId?: string;
  normalizeLf?: boolean;
  rollbackRevision?: string;
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function classifyFile(baseline: string, local: string, remote: string): RemoteStatus {
  if (local === remote) return 'IN_SYNC';
  if (remote === baseline) return 'SAFE_TO_PUSH';
  if (local === baseline) return 'SERVER_AHEAD';
  return 'REMOTE_CONFLICT';
}

export function windowsLocalName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/[ .]+$/u, '') || 'source';
  const extension = path.extname(cleaned).slice(0, 13);
  let stem = cleaned.slice(0, cleaned.length - path.extname(cleaned).length).slice(0, 68).replace(/[ .]+$/u, '');
  if (!stem || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(stem)) stem = `_${stem}`;
  return stem + extension;
}

export function codeArguments(file: string, line?: number, column?: number): string[] {
  if (line === undefined && column === undefined) return ['--reuse-window', file];
  if (!Number.isSafeInteger(line) || (line ?? 0) < 1 || (column !== undefined && (!Number.isSafeInteger(column) || column < 1))) {
    throw new AppError('Editor line and column must be positive integers.');
  }
  return ['--reuse-window', '--goto', `${file}:${line}:${column ?? 1}`];
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

async function readInBatches<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += 4) {
    results.push(...await Promise.all(items.slice(index, index + 4).map(read)));
  }
  return results;
}

function displayOperation(operation: PushOperation) {
  const {
    id, fileId, server, path: target, state, kind, scope, checkedAt, expiresAt, description, changeSetId,
    priorHash, candidateHash, originalEntry, finalEntry, error, completedAt,
  } = operation;
  return {
    id, fileId, server, path: target, state, kind, scope, checkedAt, expiresAt, description, changeSetId,
    priorHash, candidateHash, originalEntry, finalEntry, error, completedAt,
  };
}

function matchingMetadata(before: RemoteEntry, after: RemoteEntry): boolean {
  return before.path === after.path && after.type === 'file' &&
    (['permissions', 'owner', 'group', 'links'] as const).every((field) => before[field] === after[field]);
}

function validateRemoteRead(result: RemoteRead, expectedPath?: string): RemoteRead {
  if (result.entry.type !== 'file' || (expectedPath && result.entry.path !== expectedPath)) {
    throw new AppError('The remote target is not the expected regular file.', 409, 'TARGET_CHANGED');
  }
  if (result.truncated || result.entry.size !== result.bytes.length) {
    throw new AppError('A complete, stable remote file snapshot is required.', 409, 'INCOMPLETE_SNAPSHOT');
  }
  return result;
}

function editablePath(config: Config, target: string) {
  const server = config.servers[checkoutServer];
  const roots = [...server.logRoots, ...['spool', 'out', 'data', 'file'].map((name) => server.aliases[name])];
  if (roots.some((root) => root && isWithin(root, target))) {
    throw new AppError('This runtime directory is available for inspection only.', 403, 'RUNTIME_READ_ONLY');
  }
}

function requireSource(text: string, profile: SourceProfile, baseline?: string) {
  const warnings = validateSource(text, profile, baseline);
  if (warnings.some((item) => item.severity === 'error')) throw new AppError('Resolve merge markers before accepting this version.', 422, 'UNRESOLVED_MERGE');
  return warnings;
}

export class Workspace {
  private readonly locks = new Set<string>();
  private readonly watches: FSWatcher[] = [];
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly observed = new Map<string, string | null>();
  private readonly checkpointQueues = new Map<string, Promise<string>>();
  private readonly pushQueues = new Map<string, { scope: Scope; entries: Array<{ id: string; token: string }>; expires: number }>();

  constructor(
    private readonly directory: string,
    private readonly config: () => Config,
    private readonly adapter: () => RemoteAdapter,
    private readonly emit: (event: StudioEvent) => void,
  ) {}

  private scope(): Scope {
    return this.config().mode === 'simulation' ? 'simulation' : 'live';
  }

  private root(scope: Scope): string {
    return path.resolve(this.directory, scope);
  }

  private at(scope: Scope, ...parts: string[]): string {
    return path.join(this.root(scope), ...parts);
  }

  private ensure(scope: Scope, capability: Parameters<typeof requireCapability>[2]) {
    if (scope !== this.scope()) throw new AppError('The workspace mode changed. Reopen the file in the active mode.', 409, 'MODE_CHANGED');
    const config = this.config();
    requireCapability(config, checkoutServer, capability);
    return config;
  }

  private readRemote(scope: Scope, server: ServerId, target: string) {
    if (scope !== this.scope()) throw new AppError('The workspace mode changed. Reopen the file in the active mode.', 409, 'MODE_CHANGED');
    requireCapability(this.config(), server, 'remote.read');
    const adapter = this.adapter();
    if (adapter.mode !== scope) throw new AppError('The active remote adapter does not match the workspace mode.', 409, 'MODE_CHANGED');
    return adapter.read(server, target);
  }

  private async locked<T>(scope: Scope, id: string, fn: () => Promise<T>): Promise<T> {
    const key = `${scope}:${id}`;
    if (this.locks.has(key)) throw new AppError('Another workspace operation is active for this file.', 409, 'FILE_BUSY');
    this.locks.add(key);
    try {
      return await fn();
    } finally {
      this.locks.delete(key);
    }
  }

  async init() {
    const scope = this.scope();
    const workspaceDir = this.at(scope, 'workspace');
    for (const folder of ['workspace', 'manifest', 'baseline', 'local-revisions', 'history', 'pending-pushes']) {
      await mkdir(this.at(scope, folder), { recursive: true });
    }
    const settings = path.join(workspaceDir, '.vscode', 'settings.json');
    if (!await readJson<object | null>(settings, null)) {
      await writeJson(settings, {
        'editor.formatOnSave': false,
        'editor.formatOnPaste': false,
        'editor.trimAutoWhitespace': false,
        'editor.detectIndentation': false,
        'editor.insertSpaces': false,
        'files.trimTrailingWhitespace': false,
        'files.insertFinalNewline': false,
        'files.trimFinalNewlines': false,
        'editor.rulers': [6, 7, 11, 72, 80],
      });
    }
    for (const op of await this.operationsRaw(scope)) {
      if (op.state === 'prepared') {
        await this.setOperation(scope, { ...op, state: 'expired', error: 'Review expired when the application restarted.' });
        await this.removeSnapshots(scope, op);
      } else if (op.state === 'replacing' || op.state === 'verified') {
        await this.setOperation(scope, { ...op, state: 'unknown', error: 'A transfer was interrupted before its local journal was finalized.' });
      }
    }
    for (const file of await this.entries(scope)) {
      const bytes = await this.readWorking(scope, file).catch(() => null);
      this.observed.set(`${scope}:${file.id}`, bytes ? sha256(bytes) : null);
    }
    const watcher = watch(workspaceDir, { recursive: true }, (_event, filename) => {
      const id = filename?.toString().split(/[/\\]/u)[0];
      if (!id || !hexId.test(id)) return;
      const key = `${scope}:${id}`;
      const existing = this.pending.get(key);
      if (existing) clearTimeout(existing);
      this.pending.set(key, setTimeout(() => {
        this.pending.delete(key);
        void this.observe(scope, id).catch((error: unknown) => {
          this.emit({ type: 'WORKSPACE_UPDATED', id, scope, error: error instanceof Error ? error.message : 'Workspace scan failed.' });
        });
      }, 450));
    });
    watcher.on('error', (error) => {
      this.emit({ type: 'WORKSPACE_UPDATED', scope, error: `File watcher: ${error.message}` });
    });
    this.watches.push(watcher);
  }

  async close() {
    for (const watcher of this.watches.splice(0)) watcher.close();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.pushQueues.clear();
    await Promise.allSettled(this.checkpointQueues.values());
  }

  private async manifests<T>(directory: string): Promise<T[]> {
    const names = await readdir(directory);
    const entries: (T | null)[] = await readInBatches(names.filter((name) => name.endsWith('.json')),
      (name) => readJson<T | null>(path.join(directory, name), null),
    );
    return entries.filter((value): value is T => value !== null);
  }

  private async entries(scope: Scope): Promise<Checkout[]> {
    const names = await readdir(this.at(scope, 'manifest'));
    return readInBatches(names.filter(name => name.endsWith('.json')), name => this.file(scope, name.slice(0, -5)));
  }

  private async file(scope: Scope, id: string): Promise<Checkout> {
    if (!hexId.test(id)) throw new AppError('Invalid workspace file identifier.');
    const file = await readJson<Checkout | null>(this.at(scope, 'manifest', `${id}.json`), null);
    if (!file) throw new AppError('This file is outside the managed workspace.', 404, 'FILE_NOT_FOUND');
    if (file.id !== id || file.server !== checkoutServer || file.localName !== windowsLocalName(file.name) ||
        file.id !== sha256(`${file.server}\0${file.path}`)) {
      throw new AppError('The workspace file manifest is inconsistent.', 409, 'RECOVERY_REQUIRED');
    }
    return file;
  }

  private localPath(scope: Scope, file: Checkout): string {
    return this.at(scope, 'workspace', file.id, file.localName);
  }

  private async ensureWorkingDirectory(scope: Scope, file: Checkout) {
    const base = this.at(scope, 'workspace');
    const stat = await lstat(base);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError('The managed workspace is redirected.', 403, 'LOCAL_PATH_DENIED');
    try {
      await mkdir(path.dirname(this.localPath(scope, file)), { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  }

  private async workingPath(scope: Scope, file: Checkout, allowMissing = false): Promise<string> {
    const filename = this.localPath(scope, file);
    const expected = path.dirname(filename);
    let current = this.root(scope);
    for (const segment of ['workspace', file.id]) {
      current = path.join(current, segment);
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError('The managed workspace contains a redirected directory.', 403, 'LOCAL_PATH_DENIED');
    }
    if (await realpath(expected) !== path.join(await realpath(this.root(scope)), 'workspace', file.id)) {
      throw new AppError('The local file resolved outside its managed directory.', 403, 'LOCAL_PATH_DENIED');
    }
    const stat = await lstat(filename).catch((error: unknown) => {
      if (allowMissing && hasCode(error, 'ENOENT')) return null;
      throw error;
    });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) {
      throw new AppError('The managed workspace entry must be a regular, unlinked file.', 403, 'LOCAL_PATH_DENIED');
    }
    return filename;
  }

  private async readWorking(scope: Scope, file: Checkout): Promise<Buffer | null> {
    try {
      const filename = await this.workingPath(scope, file);
      const resolved = await lstat(filename);
      const handle = await open(filename, 'r');
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.nlink !== 1 || before.ino !== resolved.ino || before.dev !== resolved.dev) {
          throw new AppError('The managed file changed while it was opened.', 409, 'LOCAL_CHANGED');
        }
        if (before.size > workingLimit) throw new AppError('The working copy exceeds the 12 MiB workspace limit.', 413, 'SIZE_LIMIT');
        const bytes = Buffer.alloc(before.size);
        const result = await handle.read(bytes, 0, bytes.length, 0);
        const after = await handle.stat();
        if (result.bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
          throw new AppError('The working copy changed while it was read. Refresh after the editor finishes saving.', 409, 'LOCAL_CHANGED');
        }
        return bytes;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  private async requireWorking(scope: Scope, file: Checkout): Promise<Buffer> {
    const bytes = await this.readWorking(scope, file);
    if (bytes === null) throw new AppError('The working copy is missing. Restore it from a checkpoint.', 409, 'LOCAL_MISSING');
    return bytes;
  }

  private async baseline(scope: Scope, file: Checkout): Promise<Buffer> {
    try {
      return await readFile(this.at(scope, 'baseline', file.id));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) throw new AppError('The original baseline is missing, so this file cannot be pushed.', 409, 'RECOVERY_REQUIRED');
      throw error;
    }
  }

  private async revisions(scope: Scope, id: string): Promise<Checkpoint[]> {
    const directory = this.at(scope, 'local-revisions', id);
    try {
      return (await this.manifests<Checkpoint>(directory)).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    }
  }

  private async checkpoint(scope: Scope, file: Checkout, bytes: Buffer, reason: string) {
    const key = `${scope}:${file.id}`;
    const queue = this.checkpointQueues.get(key) ?? Promise.resolve('');
    const next = queue.catch(() => '').then(() => this.writeCheckpoint(scope, file, bytes, reason));
    this.checkpointQueues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.checkpointQueues.get(key) === next) this.checkpointQueues.delete(key);
    }
  }

  private async writeCheckpoint(scope: Scope, file: Checkout, bytes: Buffer, reason: string) {
    const id = sha256(bytes);
    const directory = this.at(scope, 'local-revisions', file.id);
    const metadata = path.join(directory, `${id}.json`);
    const timestamp = new Date().toISOString();
    if (!await readJson<Checkpoint | null>(metadata, null)) {
      await atomicWrite(path.join(directory, id), bytes);
    }
    await writeJson(metadata, { id, reason, timestamp });
    for (const stale of (await this.revisions(scope, file.id)).slice(checkpointLimit)) {
      if (!hexId.test(stale.id)) continue;
      await rm(path.join(directory, `${stale.id}.json`), { force: true });
      await rm(path.join(directory, stale.id), { force: true });
    }
    return id;
  }

  private async observe(scope: Scope, id: string) {
    if (scope !== this.scope()) return;
    const file = await this.file(scope, id).catch((error: unknown) => {
      if (hasCode(error, 'FILE_NOT_FOUND')) return null;
      throw error;
    });
    if (!file) return;
    const bytes = await this.readWorking(scope, file);
    const hash = bytes ? sha256(bytes) : null;
    const key = `${scope}:${id}`;
    if (this.observed.get(key) === hash) return;
    if (bytes && (scope === 'simulation' || this.config().storageApproved)) await this.checkpoint(scope, file, bytes, 'Editor save');
    this.observed.set(key, hash);
    this.emit({ type: 'FILE_STATUS_CHANGED', scope, id, hash });
  }

  async checkout(server: ServerId, input: string, options: { encoding?: Encoding; profile?: SourceProfile; changeSetId?: string; open?: boolean } = {}) {
    const scope = this.scope();
    const config = this.ensure(scope, 'workspace.checkout');
    if (server !== checkoutServer) throw new AppError('File checkout is available only for D1 Backend.', 403, 'CAPABILITY_DENIED');
    const remotePath = resolveRemotePath(config.servers[server], input);
    editablePath(config, remotePath);
    const id = sha256(`${server}\0${remotePath}`);
    const result = await this.locked(scope, id, async () => {
      const manifest = this.at(scope, 'manifest', `${id}.json`);
      const existing = await readJson<Checkout | null>(manifest, null);
      if (existing) return this.file(scope, id);
      if (options.changeSetId) await this.changeSet(scope, options.changeSetId);
      const result = validateRemoteRead(await this.readRemote(scope, server, remotePath), remotePath);
      const source = decodeSource(result.bytes, options.encoding);
      this.ensure(scope, 'workspace.checkout');
      const name = posix.basename(remotePath);
      const file: Checkout = {
        id, server, path: remotePath, name, localName: windowsLocalName(name), encoding: source.encoding,
        profile: options.profile ?? sourceProfile(name), checkedOutAt: new Date().toISOString(),
      };
      const filename = this.localPath(scope, file);
      await this.ensureWorkingDirectory(scope, file);
      await this.workingPath(scope, file, true);
      const orphaned = await this.readWorking(scope, file);
      if (orphaned && !orphaned.equals(result.bytes)) {
        throw new AppError('An earlier checkout left a different working copy. Preserve or move it before checking out again.', 409, 'RECOVERY_REQUIRED');
      }
      await atomicWrite(this.at(scope, 'baseline', id), result.bytes);
      if (!orphaned) await atomicWrite(filename, result.bytes);
      await this.checkpoint(scope, file, result.bytes, 'Initial checkout');
      await writeJson(manifest, file);
      this.observed.set(`${scope}:${id}`, sha256(result.bytes));
      this.emit({ type: 'WORKSPACE_UPDATED', scope, id });
      return file;
    });
    if (options.changeSetId) await this.linkChangeSet(scope, options.changeSetId, id);
    let editorError: string | undefined;
    if (options.open) {
      try {
        await this.open(id);
      } catch (error) {
        editorError = error instanceof Error ? error.message : 'Cannot launch VS Code.';
      }
    }
    return { ...result, localPath: this.localPath(scope, result), editorError };
  }

  async list() {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    const [sets, operations] = await Promise.all([this.listChangeSets(), this.operationsRaw(scope)]);
    return readInBatches(await this.entries(scope), async file => {
      const localPath = this.localPath(scope, file);
      try {
        const baseline = await this.baseline(scope, file);
        const local = await this.readWorking(scope, file);
        const localHash = local ? sha256(local) : null;
        const baselineHash = sha256(baseline);
        const stats = local ? await lstat(localPath) : null;
        const transfer = operations.find((op) => op.fileId === file.id && ['replacing', 'verified', 'unknown'].includes(op.state));
        return {
          ...file, localPath, localHash, baselineHash, modified: Boolean(localHash && localHash !== baselineHash),
          modifiedAt: stats?.mtime.toISOString(),
          status: transfer?.state === 'unknown' ? 'PUSH_OUTCOME_UNKNOWN'
            : transfer ? 'PUSH_IN_PROGRESS' : local ? 'REMOTE_STATUS_UNKNOWN' : 'LOCAL_MISSING',
          changeSets: sets.filter((set) => set.fileIds.includes(file.id)).map((set) => ({ id: set.id, name: set.name })),
        };
      } catch (error) {
        return { ...file, localPath, status: 'RECOVERY_REQUIRED', error: error instanceof Error ? error.message : 'Cannot read the working copy.' };
      }
    });
  }

  async detail(id: string, fresh = false) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    const file = await this.file(scope, id);
    const baseline = await this.baseline(scope, file);
    const local = await this.readWorking(scope, file);
    const baselineHash = sha256(baseline);
    const localHash = local ? sha256(local) : null;
    const base = { ...file, byteSize: local?.length, localPath: this.localPath(scope, file), baselineHash, localHash };
    if (!local) return { ...base, status: 'LOCAL_MISSING' };
    let source;
    try {
      source = decodeSource(local, file.encoding);
    } catch (error) {
      if (hasCode(error, 'UNSUPPORTED_ENCODING')) return { ...base, status: 'UNSUPPORTED_ENCODING' };
      throw error;
    }
    const before = decodeSource(baseline, file.encoding).text;
    const comparison = textDiff(before, source.text, file.path);
    const warnings = validateSource(source.text, file.profile, before);
    let status: string = 'REMOTE_STATUS_UNKNOWN';
    let remoteHash: string | undefined;
    let checkedAt: string | undefined;
    let remoteError: string | undefined;
    if (fresh) {
      try {
        const remote = validateRemoteRead(await this.readRemote(scope, file.server, file.path), file.path);
        remoteHash = sha256(remote.bytes);
        checkedAt = new Date().toISOString();
        status = classifyFile(baselineHash, localHash!, remoteHash);
        if (status === 'REMOTE_CONFLICT') this.emit({ type: 'CONFLICT_DETECTED', scope, id });
      } catch (error) {
        status = hasCode(error, 'REMOTE_MISSING') ? 'REMOTE_MISSING' : 'REMOTE_UNREACHABLE';
        remoteError = error instanceof Error ? error.message : 'Remote verification failed.';
      }
    }
    if ((await this.operationsRaw(scope)).some((op) => op.fileId === id && op.state === 'unknown')) {
      status = 'PUSH_OUTCOME_UNKNOWN';
    }
    return { ...base, ...source, ...comparison, warnings, dependencies: sourceDependencies(source.text, file.profile), status, remoteHash, checkedAt, remoteError };
  }

  async save(id: string, text: string, expectedHash: string, normalizeLf = false) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    await this.locked(scope, id, async () => {
      const file = await this.file(scope, id);
      const original = await this.requireWorking(scope, file);
      if (sha256(original) !== expectedHash) throw new AppError('The working copy changed. Reload and review your edits.', 409, 'LOCAL_CHANGED');
      const source = decodeSource(original, file.encoding);
      const uniform = (source.lineEnding === 'CRLF' || source.lineEnding === 'CR') && !normalizeLf;
      const edited = normalizeLf || uniform
        ? text.replace(/\r\n|\r|\n/g, normalizeLf ? '\n' : source.lineEnding === 'CRLF' ? '\r\n' : '\r')
        : text;
      if (source.lineEnding === 'mixed' && describeSource(edited).lineEnding !== 'mixed' && !normalizeLf) {
        throw new AppError('This file uses mixed line endings. Edit in VS Code or explicitly normalize the file.', 409, 'LINE_ENDINGS_CHANGED');
      }
      const candidate = encodeSource(edited, source.encoding, source.bom);
      await this.replaceWorking(scope, file, original, candidate, 'Before browser save');
    });
    return this.detail(id);
  }

  private async replaceWorking(scope: Scope, file: Checkout, original: Buffer | null, candidate: Buffer, reason: string) {
    if (candidate.length > workingLimit) throw new AppError('The candidate exceeds the 12 MiB workspace limit.', 413, 'SIZE_LIMIT');
    if (original?.equals(candidate)) return;
    if (original) await this.checkpoint(scope, file, original, reason);
    const current = await this.readWorking(scope, file);
    if (original ? !current?.equals(original) : current !== null) {
      throw new AppError('The working copy changed during the operation.', 409, 'LOCAL_CHANGED');
    }
    if (!original) await this.ensureWorkingDirectory(scope, file);
    await atomicWrite(await this.workingPath(scope, file, true), candidate);
    await this.checkpoint(scope, file, candidate, reason.replace('Before ', 'After '));
    this.observed.set(`${scope}:${file.id}`, sha256(candidate));
    this.emit({ type: 'FILE_STATUS_CHANGED', scope, id: file.id, hash: sha256(candidate) });
  }

  private operationsRaw(scope: Scope) {
    return this.manifests<PushOperation>(this.at(scope, 'pending-pushes'));
  }

  private revisionPath(scope: Scope, operation: PushOperation, name: string) {
    return this.at(scope, 'history', operation.fileId, operation.id, name);
  }

  private async setOperation(scope: Scope, operation: PushOperation) {
    await writeJson(this.at(scope, 'pending-pushes', `${operation.id}.json`), operation);
    await appendJson(this.at(scope, 'operations.jsonl'), {
      operationId: operation.id, fileId: operation.fileId, state: operation.state, at: new Date().toISOString(),
    });
    this.emit({
      type: operation.state === 'unknown' ? 'RECOVERY_REQUIRED' : 'OPERATION_STATE_CHANGED',
      scope, operation: displayOperation(operation),
    });
  }

  private configDigest(config: Config) {
    return sha256(JSON.stringify({ mode: config.mode, server: config.servers[checkoutServer], enabled: config.enabled }));
  }

  private targetDigest(config: Config) {
    const { alias, root } = config.servers[checkoutServer];
    return sha256(JSON.stringify({ alias, root }));
  }

  private async requireClear(scope: Scope, file: Checkout) {
    const operations = (await this.operationsRaw(scope)).filter((op) => op.fileId === file.id);
    if (operations.some((op) => ['unknown', 'replacing', 'verified'].includes(op.state))) {
      throw new AppError('Reconcile the previous transfer before changing the remote baseline.', 409, 'RECOVERY_REQUIRED');
    }
    return operations;
  }

  private async candidate(scope: Scope, operation: PushOperation, side: 'server-before' | 'pushed-after') {
    if (!hexId.test(operation.fileId) || !uuid.test(operation.id)) {
      throw new AppError('The recovery record contains an invalid identifier.', 409, 'RECOVERY_REQUIRED');
    }
    const bytes = await readFile(this.revisionPath(scope, operation, side));
    if (sha256(bytes) !== (side === 'server-before' ? operation.priorHash : operation.candidateHash)) {
      throw new AppError('A stored transfer snapshot no longer matches its recorded hash.', 409, 'RECOVERY_REQUIRED');
    }
    return bytes;
  }

  async review(id: string, options: PushReview) {
    const scope = this.scope();
    const kind = options.rollbackRevision ? 'rollback' : 'push';
    const capability = kind === 'rollback' ? 'remote.rollback' : 'remote.push';
    const config = this.ensure(scope, capability);
    const configDigest = this.configDigest(config);
    if (!options.description.trim() || options.description.length > 1000) {
      throw new AppError('A change description of 1 to 1,000 characters is required.');
    }
    return this.locked(scope, id, async () => {
      const file = await this.file(scope, id);
      editablePath(config, file.path);
      if (scope === 'live' && !config.servers.d1be.plainFileWriteRoots?.some(root => root !== file.path && isWithin(root, file.path))) {
        throw new AppError('Select a file in an approved publishing directory.', 403, 'PATH_DENIED');
      }
      const operations = await this.requireClear(scope, file);
      if (options.changeSetId) {
        const set = await this.changeSet(scope, options.changeSetId);
        if (set.archived || !set.fileIds.includes(id)) throw new AppError('Select an active change set that contains this file.');
      }
      const baseline = await this.baseline(scope, file);
      const local = await this.requireWorking(scope, file);
      let candidate = local;
      if (options.rollbackRevision) {
        const revision = operations.find((op) => op.id === options.rollbackRevision && op.state === 'completed');
        if (!revision) throw new AppError('The requested verified push revision is unavailable.', 404, 'REVISION_NOT_FOUND');
        candidate = await this.candidate(scope, revision, 'server-before');
      }
      const originalSource = decodeSource(baseline, file.encoding);
      let proposed = decodeSource(candidate, file.encoding);
      if (options.normalizeLf) {
        proposed = { ...proposed, text: proposed.text.replace(/\r\n|\r/g, '\n') };
        candidate = encodeSource(proposed.text, proposed.encoding, proposed.bom);
      }
      const warnings = requireSource(proposed.text, file.profile, originalSource.text);
      const comparison = textDiff(originalSource.text, proposed.text, file.path);
      if (comparison.added === null) throw new AppError('A full comparison could not be generated within the review limits. The file was not prepared for transfer.', 413, 'REVIEW_LIMIT');
      const remote = validateRemoteRead(await this.readRemote(scope, file.server, file.path), file.path);
      const priorHash = sha256(remote.bytes);
      const candidateHash = sha256(candidate);
      const baselineHash = sha256(baseline);
      if (priorHash === candidateHash) throw new AppError('The proposed bytes are already on the server.', 409, 'IN_SYNC');
      if (priorHash !== baselineHash) {
        this.emit({ type: 'CONFLICT_DETECTED', scope, id });
        throw new AppError('The remote file changed after checkout. Review and rebase against the current version.', 409, 'REMOTE_CONFLICT');
      }
      if (remote.entry.links !== undefined && remote.entry.links !== 1) {
        throw new AppError('Replacing this file would break a hard link.', 409, 'UNSAFE_METADATA');
      }
      await this.adapter().verifyReplacement?.(file.server, file.path, { hash: priorHash, entry: remote.entry });
      if (this.configDigest(this.ensure(scope, capability)) !== configDigest) {
        throw new AppError('Security configuration changed during review. Start a fresh review.', 409, 'CONFIG_CHANGED');
      }
      for (const old of operations.filter((op) => op.state === 'prepared')) {
        await this.setOperation(scope, { ...old, state: 'expired', error: 'A newer review replaced this one.' });
        await this.removeSnapshots(scope, old);
      }
      await this.checkpoint(scope, file, local, 'Before push review');
      const token = randomBytes(32).toString('hex');
      const checkedAt = new Date().toISOString();
      const operation: PushOperation = {
        id: randomUUID(), fileId: id, server: file.server, path: file.path, state: 'prepared', kind, scope,
        configDigest, targetDigest: this.targetDigest(config), tokenDigest: sha256(token),
        checkedAt, expiresAt: new Date(Date.now() + confirmationLifetime).toISOString(),
        description: options.description.trim(), changeSetId: options.changeSetId, localHash: sha256(local),
        baselineHash, priorHash, candidateHash, originalEntry: remote.entry,
      };
      await atomicWrite(this.revisionPath(scope, operation, 'server-before'), remote.bytes);
      await atomicWrite(this.revisionPath(scope, operation, 'pushed-after'), candidate);
      await atomicWrite(this.revisionPath(scope, operation, 'unified.diff'), comparison.patch);
      await this.setOperation(scope, operation);
      return {
        token, ...displayOperation(operation), ...comparison, warnings, localPath: this.localPath(scope, file),
        originalEncoding: originalSource.encoding, proposedEncoding: proposed.encoding,
        originalLineEnding: originalSource.lineEnding, proposedLineEnding: describeSource(proposed.text).lineEnding,
        originalFinalNewline: originalSource.finalNewline, proposedFinalNewline: describeSource(proposed.text).finalNewline,
      };
    });
  }

  async reviewQueue(ids: string[], options: Omit<PushReview, 'rollbackRevision'>) {
    const scope = this.scope();
    this.ensure(scope, 'remote.push');
    if (ids.length < 1 || ids.length > 10 || new Set(ids).size !== ids.length) {
      throw new AppError('Select between 1 and 10 distinct files to review.');
    }
    for (const [token, queue] of this.pushQueues) {
      if (queue.expires < Date.now()) this.pushQueues.delete(token);
    }
    if (this.pushQueues.size >= 16) throw new AppError('Too many active multi-file reviews. Confirm one or let the reviews expire.', 409, 'TOO_MANY_REVIEWS');
    const prepared: Array<Awaited<ReturnType<Workspace['review']>>> = [];
    const errors: Array<{ id: string; message: string }> = [];
    for (const id of ids) {
      try {
        this.ensure(scope, 'remote.push');
        prepared.push(await this.review(id, options));
      } catch (error) {
        errors.push({ id, message: error instanceof Error ? error.message : 'Cannot review this file.' });
      }
    }
    if (errors.length) {
      for (const review of prepared) {
        await this.locked(scope, review.fileId, async () => {
          const current = await this.operation(scope, review.id);
          if (current.state !== 'prepared') return;
          await this.setOperation(scope, { ...current, state: 'expired', error: 'Another file failed the queue preflight.' });
          await this.removeSnapshots(scope, current);
        });
      }
    }
    let token: string | undefined;
    if (!errors.length) {
      token = randomBytes(32).toString('hex');
      const expires = Math.min(...prepared.map((review) => Date.parse(review.expiresAt)));
      this.pushQueues.set(sha256(token), { scope, expires, entries: prepared.map((review) => ({ id: review.fileId, token: review.token })) });
    }
    return { token, errors, reviews: prepared.map(({ token: _token, ...review }) => review) };
  }

  async confirmQueue(token: string) {
    const key = sha256(token);
    const queue = this.pushQueues.get(key);
    if (!queue || queue.scope !== this.scope() || queue.expires < Date.now()) {
      throw new AppError('Prepare a new multi-file review. This confirmation is unavailable.', 409, 'STALE_CONFIRMATION');
    }
    this.ensure(queue.scope, 'remote.push');
    this.pushQueues.delete(key);
    const completed: Array<Awaited<ReturnType<Workspace['confirm']>>> = [];
    let failed: { id: string; message: string; code?: string } | undefined;
    for (const entry of queue.entries) {
      try {
        this.ensure(queue.scope, 'remote.push');
        completed.push(await this.confirm(entry.token));
      } catch (error) {
        failed = {
          id: entry.id,
          message: error instanceof Error ? error.message : 'Transfer could not be completed.',
          code: error instanceof AppError ? error.code : undefined,
        };
        break;
      }
    }
    return { completed, failed, pending: queue.entries.slice(completed.length + Number(Boolean(failed))).map(({ id }) => id) };
  }

  private async removeSnapshots(scope: Scope, operation: PushOperation) {
    if (!hexId.test(operation.fileId) || !uuid.test(operation.id)) return;
    for (const snapshot of ['server-before', 'pushed-after', 'unified.diff']) {
      await rm(this.revisionPath(scope, operation, snapshot), { force: true });
    }
  }

  async confirm(token: string) {
    const scope = this.scope();
    if (!hexId.test(token)) throw new AppError('The push confirmation is invalid.', 409, 'STALE_CONFIRMATION');
    const operation = (await this.operationsRaw(scope)).find((op) => op.tokenDigest === sha256(token));
    if (!operation) throw new AppError('The push confirmation is invalid in the active workspace.', 409, 'STALE_CONFIRMATION');
    return this.locked(scope, operation.fileId, async () => {
      const latest = await this.operation(scope, operation.id);
      if (latest.state !== 'prepared' || Date.parse(latest.expiresAt) < Date.now()) {
        if (latest.state === 'prepared') {
          await this.setOperation(scope, { ...latest, state: 'expired', error: 'Confirmation expired.' });
          await this.removeSnapshots(scope, latest);
        }
        throw new AppError('Prepare a new push review. This confirmation has expired or was consumed.', 409, 'STALE_CONFIRMATION');
      }
      const capability = latest.kind === 'rollback' ? 'remote.rollback' : 'remote.push';
      const config = this.ensure(scope, capability);
      if (this.configDigest(config) !== latest.configDigest) throw new AppError('Security configuration changed. Prepare a new review.', 409, 'STALE_CONFIRMATION');
      const file = await this.file(scope, latest.fileId);
      editablePath(config, file.path);
      if (file.path !== latest.path || file.server !== latest.server) throw new AppError('The target changed. Prepare a new review.', 409, 'STALE_CONFIRMATION');
      await this.requireClear(scope, file);
      const local = await this.requireWorking(scope, file);
      if (sha256(local) !== latest.localHash || sha256(await this.baseline(scope, file)) !== latest.baselineHash) {
        await this.setOperation(scope, { ...latest, state: 'expired', error: 'The workspace changed after review.' });
        await this.removeSnapshots(scope, latest);
        throw new AppError('The working copy or baseline changed after review. Prepare a new review.', 409, 'STALE_CONFIRMATION');
      }
      const candidate = await this.candidate(scope, latest, 'pushed-after');
      await this.candidate(scope, latest, 'server-before');
      const adapter = this.adapter();
      const remote = validateRemoteRead(await this.readRemote(scope, file.server, file.path), file.path);
      if (sha256(remote.bytes) !== latest.priorHash || !matchingMetadata(latest.originalEntry, remote.entry)) {
        await this.setOperation(scope, { ...latest, state: 'failed', error: 'Remote content or metadata changed after review.' });
        await this.removeSnapshots(scope, latest);
        throw new AppError('The remote file changed after review. No transfer was attempted.', 409, 'REMOTE_CONFLICT');
      }
      await this.setOperation(scope, { ...latest, state: 'replacing' });
      try {
        if (this.configDigest(this.ensure(scope, capability)) !== latest.configDigest) {
          throw new AppError('Security configuration changed. The transfer was stopped before starting.', 409, 'CONFIG_CHANGED');
        }
        const rebasedLocal = await this.requireWorking(scope, file);
        if (sha256(rebasedLocal) !== latest.localHash) throw new AppError('The working copy changed immediately before transfer.', 409, 'STALE_CONFIRMATION');
        if (this.configDigest(this.ensure(scope, capability)) !== latest.configDigest) {
          throw new AppError('Security configuration changed. The transfer was stopped before starting.', 409, 'CONFIG_CHANGED');
        }
      } catch (error) {
        await this.setOperation(scope, { ...latest, state: 'failed', error: error instanceof Error ? error.message : 'Transfer was cancelled before starting.' });
        await this.removeSnapshots(scope, latest);
        throw error;
      }
      try {
        await adapter.replace(file.server, file.path, candidate, { hash: latest.priorHash, entry: latest.originalEntry });
      } catch (error) {
        const uncertain = !(error instanceof AppError) || hasCode(error, 'PUSH_OUTCOME_UNKNOWN');
        await this.setOperation(scope, {
          ...latest, state: uncertain ? 'unknown' : 'failed',
          error: error instanceof Error ? error.message : 'The adapter failed during replacement.',
        });
        if (!uncertain) await this.removeSnapshots(scope, latest);
        if (uncertain) throw new AppError('The replacement outcome is unknown. Reconcile the operation before retrying.', 409, 'PUSH_OUTCOME_UNKNOWN');
        throw error;
      }
      try {
        const verified = validateRemoteRead(await this.readRemote(scope, file.server, file.path), file.path);
        if (sha256(verified.bytes) !== latest.candidateHash || !matchingMetadata(latest.originalEntry, verified.entry)) {
          throw new AppError('The observed server content or metadata does not match the reviewed upload.');
        }
        return await this.finalize(scope, file, latest, candidate, verified.entry);
      } catch (error) {
        await this.setOperation(scope, {
          ...latest, state: 'unknown', error: error instanceof Error ? error.message : 'Post-transfer verification failed.',
        });
        throw new AppError('The replacement could not be verified. Reconcile the operation before retrying.', 409, 'PUSH_OUTCOME_UNKNOWN');
      }
    });
  }

  private async finalize(scope: Scope, file: Checkout, operation: PushOperation, candidate: Buffer, entry: RemoteEntry) {
    const verified: PushOperation = { ...operation, state: 'verified', finalEntry: entry, error: undefined };
    await this.setOperation(scope, verified);
    const baseline = await this.baseline(scope, file);
    const baselineHash = sha256(baseline);
    if (baselineHash !== operation.baselineHash && baselineHash !== operation.candidateHash) {
      throw new AppError('The local baseline changed while the transfer outcome was being resolved.', 409, 'RECOVERY_REQUIRED');
    }
    await atomicWrite(this.at(scope, 'baseline', file.id), candidate);
    const completed: PushOperation = { ...verified, state: 'completed', completedAt: new Date().toISOString() };
    await writeJson(this.revisionPath(scope, operation, 'metadata.json'), displayOperation(completed));
    await this.setOperation(scope, completed);
    this.emit({ type: 'WORKSPACE_UPDATED', scope, id: file.id });
    return displayOperation(completed);
  }

  private async operation(scope: Scope, id: string) {
    if (!uuid.test(id)) throw new AppError('Invalid transfer identifier.');
    const operation = await readJson<PushOperation | null>(this.at(scope, 'pending-pushes', `${id}.json`), null);
    if (!operation || operation.scope !== scope || operation.id !== id) throw new AppError('Transfer record not found.', 404, 'OPERATION_NOT_FOUND');
    return operation;
  }

  async operations() {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    return (await this.operationsRaw(scope))
      .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))
      .map(displayOperation);
  }

  async reconcile(operationId: string) {
    const scope = this.scope();
    const config = this.ensure(scope, 'workspace.checkout');
    const current = await this.operation(scope, operationId);
    return this.locked(scope, current.fileId, async () => {
      const operation = await this.operation(scope, operationId);
      if (operation.state !== 'unknown') return displayOperation(operation);
      const file = await this.file(scope, operation.fileId);
      if (file.path !== operation.path || file.server !== operation.server || operation.targetDigest !== this.targetDigest(config)) {
        throw new AppError('The configured recovery target differs from the one used for the transfer.', 409, 'RECOVERY_REQUIRED');
      }
      const remote = validateRemoteRead(await this.readRemote(scope, file.server, operation.path), operation.path);
      const observed = sha256(remote.bytes);
      if (matchingMetadata(operation.originalEntry, remote.entry)) {
        await this.adapter().verifyReplacement?.(file.server, file.path, { hash: observed, entry: remote.entry });
        if (observed === operation.candidateHash) {
          const candidate = await this.candidate(scope, operation, 'pushed-after');
          await this.candidate(scope, operation, 'server-before');
          return this.finalize(scope, file, operation, candidate, remote.entry);
        }
        if (observed === operation.priorHash && sha256(await this.baseline(scope, file)) === operation.baselineHash) {
          const failed: PushOperation = { ...operation, state: 'failed', error: 'The server still has the original bytes and metadata.' };
          await this.setOperation(scope, failed);
          return displayOperation(failed);
        }
      }
      const conflict = { ...operation, error: 'The server matches neither recoverable outcome. Inspect the recorded snapshots and the current remote file.' };
      await this.setOperation(scope, conflict);
      return displayOperation(conflict);
    });
  }

  async history(id?: string) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    if (id) await this.file(scope, id);
    const pushes = (await this.operationsRaw(scope))
      .filter((op) => (!id || op.fileId === id) && op.state === 'completed')
      .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''))
      .map(displayOperation);
    return { pushes, checkpoints: id ? await this.revisions(scope, id) : [] };
  }

  private async revisionBytes(scope: Scope, file: Checkout, id: string) {
    if (uuid.test(id)) {
      const operation = await this.operation(scope, id);
      if (operation.fileId !== file.id || operation.state !== 'completed') throw new AppError('The push is not a verified revision of this file.', 404, 'REVISION_NOT_FOUND');
      return this.candidate(scope, operation, 'pushed-after');
    }
    if (!hexId.test(id)) throw new AppError('Invalid revision identifier.');
    try {
      const bytes = await readFile(this.at(scope, 'local-revisions', file.id, id));
      if (sha256(bytes) !== id) throw new AppError('The local revision failed its checksum.', 409, 'RECOVERY_REQUIRED');
      return bytes;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) throw new AppError('This checkpoint is unavailable.', 404, 'REVISION_NOT_FOUND');
      throw error;
    }
  }

  async restore(id: string, revisionId: string, expectedHash: string | null) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    await this.locked(scope, id, async () => {
      const file = await this.file(scope, id);
      const original = await this.readWorking(scope, file);
      if ((original ? sha256(original) : null) !== expectedHash) throw new AppError('The working copy changed after review.', 409, 'LOCAL_CHANGED');
      const bytes = await this.revisionBytes(scope, file, revisionId);
      await this.replaceWorking(scope, file, original, bytes, 'Before restoring a revision');
    });
    return this.detail(id);
  }

  async diff(id: string, mode: DiffMode = 'baseline-local', leftRevision?: string, rightRevision?: string) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    const file = await this.file(scope, id);
    const remote = async (server: ServerId) => {
      const remotePath = server === file.server ? file.path : translateRemotePath(this.config(), file.server, server, file.path);
      return validateRemoteRead(await this.readRemote(scope, server, remotePath), remotePath).bytes;
    };
    let left: Buffer;
    let right: Buffer;
    switch (mode) {
      case 'remote-local': [left, right] = await Promise.all([remote(file.server), this.requireWorking(scope, file)]); break;
      case 'baseline-local': [left, right] = await Promise.all([this.baseline(scope, file), this.requireWorking(scope, file)]); break;
      case 'baseline-remote': [left, right] = await Promise.all([this.baseline(scope, file), remote(file.server)]); break;
      case 'd2-local': [left, right] = await Promise.all([remote('d2be'), this.requireWorking(scope, file)]); break;
      case 'd2-d1': [left, right] = await Promise.all([remote('d2be'), remote(file.server)]); break;
      case 'revision-local':
      case 'revision-remote':
      case 'revision-revision': {
        if (!leftRevision || (mode === 'revision-revision' && !rightRevision)) throw new AppError('Select the historical revisions to compare.');
        left = await this.revisionBytes(scope, file, leftRevision);
        right = mode === 'revision-local' ? await this.requireWorking(scope, file)
          : mode === 'revision-remote' ? await remote(file.server)
            : await this.revisionBytes(scope, file, rightRevision!);
        break;
      }
      default: throw new AppError('Unknown workspace comparison.');
    }
    const leftSource = decodeSource(left, file.encoding);
    const rightSource = decodeSource(right, file.encoding);
    return {
      mode, path: file.path, original: leftSource.text, modified: rightSource.text,
      originalHash: sha256(left), modifiedHash: sha256(right),
      originalLineEnding: leftSource.lineEnding, modifiedLineEnding: rightSource.lineEnding,
      ...textDiff(leftSource.text, rightSource.text, file.path),
    };
  }

  async previewMerge(id: string) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    const file = await this.file(scope, id);
    const [baseline, local, remote] = await Promise.all([
      this.baseline(scope, file), this.requireWorking(scope, file), this.readRemote(scope, file.server, file.path),
    ]);
    validateRemoteRead(remote, file.path);
    const before = decodeSource(baseline, file.encoding).text;
    const mine = decodeSource(local, file.encoding).text;
    const theirs = decodeSource(remote.bytes, file.encoding).text;
    return {
      baseline: before, local: mine, remote: theirs,
      localHash: sha256(local), remoteHash: sha256(remote.bytes),
      ...mergeSource(before, mine, theirs),
    };
  }

  async rebase(id: string, input: { remoteHash: string; localHash: string; text: string }) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    await this.locked(scope, id, async () => {
      const file = await this.file(scope, id);
      await this.requireClear(scope, file);
      const local = await this.requireWorking(scope, file);
      const remote = validateRemoteRead(await this.readRemote(scope, file.server, file.path), file.path);
      if (sha256(local) !== input.localHash || sha256(remote.bytes) !== input.remoteHash) {
        throw new AppError('The local or remote file changed. Review a fresh merge.', 409, 'STALE_CONFIRMATION');
      }
      const source = decodeSource(remote.bytes, file.encoding);
      requireSource(input.text, file.profile, source.text);
      const candidate = encodeSource(input.text, source.encoding, source.bom);
      await this.replaceWorking(scope, file, local, candidate, 'Before rebase');
      await atomicWrite(this.at(scope, 'baseline', id), remote.bytes);
      this.emit({ type: 'WORKSPACE_UPDATED', scope, id });
    });
    return this.detail(id);
  }

  async previewTag(id: string, tag: string, lines?: number[]) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    const file = await this.file(scope, id);
    if (!['fixed', 'extended', 'copybook', 'pco'].includes(file.profile)) throw new AppError('Developer tagging requires a fixed-format source profile.');
    const local = await this.requireWorking(scope, file);
    const source = decodeSource(local, file.encoding);
    if (source.encoding.startsWith('utf16')) throw new AppError('Developer tagging is unavailable for multibyte fixed-format column storage.');
    const baseline = await this.baseline(scope, file);
    const before = decodeSource(baseline, file.encoding).text;
    const review = stamp(before, source.text, tag, lines);
    const localHash = sha256(local);
    const hash = sha256(JSON.stringify({ id, localHash, baselineHash: sha256(baseline), tag, review }));
    return { hash, localHash, ...review };
  }

  async applyTag(id: string, tag: string, lines: number[] | undefined, expectedHash: string) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    await this.locked(scope, id, async () => {
      const file = await this.file(scope, id);
      const review = await this.previewTag(id, tag, lines);
      if (review.hash !== expectedHash) throw new AppError('The working copy, baseline or selection changed. Preview the tags again.', 409, 'STALE_CONFIRMATION');
      const local = await this.requireWorking(scope, file);
      if (sha256(local) !== review.localHash) throw new AppError('The working copy changed. Preview the tags again.', 409, 'STALE_CONFIRMATION');
      const source = decodeSource(local, file.encoding);
      await this.replaceWorking(scope, file, local, encodeSource(review.text, source.encoding, source.bom), 'Before developer tagging');
    });
    return this.detail(id);
  }

  async listChangeSets() {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    return readJson<ChangeSet[]>(this.at(scope, 'change-sets.json'), []);
  }

  private async changeSet(scope: Scope, id: string) {
    const sets = await readJson<ChangeSet[]>(this.at(scope, 'change-sets.json'), []);
    const result = sets.find((set) => set.id === id);
    if (!result) throw new AppError('Change set not found.', 404, 'CHANGESET_NOT_FOUND');
    return result;
  }

  private async linkChangeSet(scope: Scope, setId: string, fileId: string) {
    this.ensure(scope, 'workspace.edit');
    await this.locked(scope, 'change-sets', async () => {
      const sets = await this.listChangeSets();
      const set = sets.find((item) => item.id === setId && !item.archived);
      if (!set) throw new AppError('Select an active change set.', 404, 'CHANGESET_NOT_FOUND');
      if (set.fileIds.includes(fileId)) return;
      const updated = { ...set, fileIds: [...set.fileIds, fileId], updatedAt: new Date().toISOString() };
      await writeJson(this.at(scope, 'change-sets.json'), [updated, ...sets.filter((item) => item.id !== setId)]);
      this.emit({ type: 'CHANGESET_UPDATED', scope, id: setId });
    });
  }

  async updateChangeSet(input: Partial<Omit<ChangeSet, 'updatedAt'>> & { name: string }) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.edit');
    if (!input.name.trim() || input.name.length > 150) throw new AppError('The change set name must contain 1 to 150 characters.');
    return this.locked(scope, 'change-sets', async () => {
      const sets = await this.listChangeSets();
      const existing = input.id ? sets.find((set) => set.id === input.id) : undefined;
      if (input.id && !existing) throw new AppError('Change set not found.', 404, 'CHANGESET_NOT_FOUND');
      const fileIds = [...new Set(input.fileIds ?? existing?.fileIds ?? [])];
      await Promise.all(fileIds.map((id) => this.file(scope, id)));
      const set: ChangeSet = {
        id: existing?.id ?? randomUUID(), name: input.name.trim(), ticket: input.ticket ?? existing?.ticket ?? '',
        description: input.description ?? existing?.description ?? '', notes: input.notes ?? existing?.notes ?? '',
        archived: input.archived ?? existing?.archived ?? false, fileIds, updatedAt: new Date().toISOString(),
      };
      await writeJson(this.at(scope, 'change-sets.json'), [set, ...sets.filter((item) => item.id !== set.id)]);
      this.emit({ type: 'CHANGESET_UPDATED', scope, id: set.id });
      return set;
    });
  }

  private async launchEditor(args: string[]) {
    const configured = this.config().codePath?.trim();
    let executable = configured || 'code';
    if (process.platform === 'win32') {
      if (!path.isAbsolute(executable)) {
        if (!/^code(?:-insiders)?(?:\.(?:cmd|exe))?$/i.test(executable)) throw new AppError('The configured VS Code launcher must be an absolute path.');
        try {
          const found = await execFileAsync('where.exe', [executable], { windowsHide: true, timeout: 3000 });
          const installed = found.stdout.split(/\r?\n/).map((item) => item.trim()).find((item) => /\.(?:cmd|exe)$/i.test(item));
          if (!installed) throw new Error('Launcher is unavailable.');
          executable = installed;
        } catch {
          throw new AppError('VS Code CLI was not found. Configure the installed Code.exe path in Settings.', 422, 'VSCODE_NOT_FOUND');
        }
      }
      if (/\.cmd$/i.test(executable)) {
        const name = path.basename(executable).toLowerCase();
        if (name !== 'code.cmd' && name !== 'code-insiders.cmd') throw new AppError('Configure the VS Code executable instead of a custom script.');
        executable = path.resolve(path.dirname(executable), '..', name === 'code-insiders.cmd' ? 'Code - Insiders.exe' : 'Code.exe');
      }
      if (!/\.exe$/i.test(executable)) throw new AppError('Configure a VS Code executable path.');
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (error) => reject(new AppError(`VS Code could not start: ${error.message}`, 422, 'VSCODE_NOT_FOUND')));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    return { opened: true };
  }

  async open(id: string, line?: number, column?: number) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    const filename = await this.workingPath(scope, await this.file(scope, id)).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) throw new AppError('The working copy is missing. Restore a local checkpoint before opening it.', 404, 'LOCAL_MISSING');
      throw error;
    });
    this.ensure(scope, 'workspace.checkout');
    return this.launchEditor(codeArguments(filename, line, column));
  }

  async openWorkspace() {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    return this.launchEditor(['--reuse-window', this.at(scope, 'workspace')]);
  }

  async openDiff(id: string, mode: DiffMode = 'baseline-local', leftRevision?: string, rightRevision?: string) {
    const scope = this.scope();
    this.ensure(scope, 'workspace.checkout');
    const file = await this.file(scope, id);
    const comparison = await this.diff(id, mode, leftRevision, rightRevision);
    this.ensure(scope, 'workspace.checkout');
    const before = this.at(scope, 'editor-diffs', id, `before-${file.localName}`);
    const after = this.at(scope, 'editor-diffs', id, `after-${file.localName}`);
    await atomicWrite(before, comparison.original);
    await atomicWrite(after, comparison.modified);
    return this.launchEditor(['--reuse-window', '--diff', before, after]);
  }
}
