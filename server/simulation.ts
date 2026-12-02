import { createHash, randomUUID } from 'node:crypto';
import posix from 'node:path/posix';
import { join } from 'node:path';
import { configSchema, requireCapability, serverIds, type Config, type ServerId } from '../shared/config.js';
import type { simulationFailures } from '../shared/options.js';
import { AppError } from '../shared/contracts.js';
import { parseSql } from './db2.js';
import { isWithin, resolveRemotePath } from './paths.js';
import {
  readBounds, runtimeScope, searchRemote, type RemoteAction, type RemoteAdapter, type RemoteDiagnostics,
  type RemoteEntry, type RemoteReadOptions, type RemoteRunOptions, type RemoteRunResult, type Replacement, type SearchQuery,
} from './remote.js';
import { readJson, writeJson } from './vault.js';

export type SimulationFailure = typeof simulationFailures[number];

interface Fixture { entry: RemoteEntry; bytes: Buffer }
interface StoredFixture { entry: RemoteEntry; content: string }
const fixtureDate = '2025-01-13T08:30:00.000Z';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function syntheticProgram(region: ServerId) {
  return [
    '       IDENTIFICATION DIVISION.', '       PROGRAM-ID. ACCTDEMO.',
    '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '           COPY ACCTREC.',
    '       PROCEDURE DIVISION.', `           DISPLAY 'SYNTHETIC ${region === 'd1be' ? 'D1' : 'D2'} ACCOUNT'.`,
    '           STOP RUN.', '',
  ].join('\n');
}

function syntheticFixture(path: string, type: RemoteEntry['type'], bytes = Buffer.alloc(0), modifiedAt = fixtureDate): Fixture {
  return {
    entry: { name: posix.basename(path), path, type, size: bytes.length, modifiedAt,
      permissions: type === 'directory' ? '750' : '640', owner: 'simulation', group: 'simulation', links: 1 },
    bytes,
  };
}

function db2Output(statement: string, writes: boolean, scenario?: SimulationFailure): RemoteRunResult {
  if (scenario === 'db2-syntax-error' || /\b(?:SELEKT|BAD_SQL|INVALID_COLUMN)\b/iu.test(statement)) {
    return { exitCode: 4, stdout: '', stderr: 'SQL0104N  An unexpected token was found. SQLSTATE=42601\n', truncated: false };
  }
  if (writes) {
    return { exitCode: 0, stdout: 'DB20000I  The SQL command completed successfully.\n', stderr: '', truncated: false };
  }
  const empty = scenario === 'db2-zero-rows' || /(?:WHERE\s+1\s*=\s*0|FETCH\s+FIRST\s+0)/iu.test(statement);
  const count = scenario === 'db2-large-result' ? 2000 : empty ? 0 : 3;
  if (/\bCOUNT\s*\(/iu.test(statement)) {
    return { exitCode: 0, stdout: `1\n-----------\n${String(count).padStart(11)}\n\n  1 record(s) selected.\n`, stderr: '', truncated: false };
  }
  const data = Array.from({ length: count }, (_, index) => {
    const status = index % 3 ? 'CLOSED' : 'OPEN';
    const balance = index % 3 === 1 ? '-' : index % 3 === 2 ? '9999999999999999.99' : '12345.67';
    return `${String(index + 1).padStart(10)}  ${status.padEnd(8)}  ${balance.padStart(19)}`;
  });
  const stdout = ['ACCOUNT_ID  STATUS    BALANCE', '----------  --------  -------------------', ...data, '', `  ${count} record(s) selected.`, ''].join('\n');
  return { exitCode: empty ? 1 : 0, stdout, stderr: '', truncated: false };
}

export class SimulationAdapter implements RemoteAdapter {
  readonly mode = 'simulation';
  private readonly config: Config;
  private readonly fixtures = new Map<ServerId, Map<string, Fixture>>();
  private readonly running = new Set<ServerId>(['d1be', 'd2be', 'd1fe']);
  private readonly pushInProgress = new Set<string>();
  private readonly initialized: Promise<void>;
  private failure?: SimulationFailure;

  constructor(config: Config, private readonly persistence?: string) {
    this.config = configSchema.parse(config);
    for (const server of serverIds) {
      const settings = this.config.servers[server];
      this.fixtures.set(server, new Map());
      for (const path of [...settings.allowedRoots, settings.home, ...Object.values(settings.aliases), ...settings.logRoots]) this.directory(server, path);
      if (server === 'd1be' || server === 'd2be') this.backendFixtures(server);
      else this.addFile(server, `${settings.logRoots[0] ?? settings.home}/application.log`,
        `2025-01-13T08:30:00Z INFO  Synthetic frontend ready (${server})\n2025-01-13T08:31:00Z INFO  Synthetic health check completed\n`);
    }
    this.initialized = this.restore();
    void this.initialized.catch(() => undefined);
  }

  failNext(failure: SimulationFailure) { this.failure = failure; }

  private entries(server: ServerId): Map<string, Fixture> {
    const entries = this.fixtures.get(server);
    if (!entries) throw new AppError('Unknown server.', 400, 'SERVER_DENIED');
    return entries;
  }

  private directory(server: ServerId, requested: string) {
    const config = this.config.servers[server];
    if (!config.allowedRoots.some((root) => isWithin(root, requested))) return;
    const path = resolveRemotePath(config, requested);
    const entries = this.entries(server);
    if (entries.has(path)) return;
    const parent = posix.dirname(path);
    if (parent !== path) this.directory(server, parent);
    entries.set(path, syntheticFixture(path, 'directory'));
  }

  private addFile(server: ServerId, requested: string, content: string | Buffer, modifiedAt?: string) {
    const path = resolveRemotePath(this.config.servers[server], requested);
    this.directory(server, posix.dirname(path));
    this.entries(server).set(path, syntheticFixture(path, 'file', Buffer.from(content), modifiedAt));
  }

  private backendFixtures(server: ServerId) {
    const { aliases, home } = this.config.servers[server];
    this.addFile(server, `${home}/README.txt`, 'Synthetic BaNCS Studio training workspace\nAll account and batch data shown here is fictional.\n');
    if (aliases.src) {
      const src = aliases.src;
      this.addFile(server, `${src}/ACCTDEMO.cbl`, syntheticProgram(server));
      this.addFile(server, `${src}/ACCTREC.cpy`, '       01 ACCT-RECORD.\n          05 ACCT-ID PIC 9(10).\n          05 ACCT-STATUS PIC X(8).\n');
      this.addFile(server, `${src}/Posting Demo.cbl`, "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. POST-DEMO.\n           DISPLAY 'SYNTHETIC POSTING'.\n");
      this.addFile(server, `${src}/${server === 'd1be' ? 'LOCALONLY' : 'COMPARISON'}.cbl`, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. REGIONS.\n');
      this.addFile(server, `${src}/display-notes.txt`, Buffer.from('Synthetic caf\xe9 file\r\n', 'latin1'));
      this.entries(server).set(`${src}/external-link`, syntheticFixture(`${src}/external-link`, 'symlink'));
    }
    if (aliases.mis) this.addFile(server, `${aliases.mis}/MISREPORT.cbl`, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. MISREPORT.\n');
    if (aliases.pco) this.addFile(server, `${aliases.pco}/ACCTREAD.pco`, '           EXEC SQL\n             SELECT ACCOUNT_ID FROM DEMO.ACCOUNTS\n           END-EXEC.\n');
    if (aliases.sql) {
      this.addFile(server, `${aliases.sql}/DEMO.ACCOUNTS.sql`, 'CREATE TABLE DEMO.ACCOUNTS (\n  ACCOUNT_ID BIGINT NOT NULL,\n  STATUS VARCHAR(8) NOT NULL,\n  BALANCE DECIMAL(19,2),\n  PRIMARY KEY (ACCOUNT_ID)\n);\n');
      this.addFile(server, `${aliases.sql}/DEMO.BRANCHES.sql`, 'CREATE TABLE DEMO.BRANCHES (\n  BRANCH_ID INTEGER NOT NULL,\n  BRANCH_NAME VARCHAR(40),\n  PRIMARY KEY (BRANCH_ID)\n);\n');
      this.addFile(server, `${aliases.sql}/account-summary.sql`, "SELECT ACCOUNT_ID, STATUS, BALANCE FROM DEMO.ACCOUNTS WHERE STATUS = 'OPEN';\n");
    }
    if (aliases.cat) {
      const path = resolveRemotePath(this.config.servers[server], `${aliases.cat}/ACCTDEMO`);
      this.addFile(server, path, '# Synthetic CAT fixture\nPROGRAM ACCTDEMO\nCARD ACCTDEMO.card\n');
      const fixture = this.entries(server).get(path);
      if (fixture) fixture.entry.permissions = '750';
    }
    if (aliases.card) this.addFile(server, `${aliases.card}/ACCTDEMO.card`, 'DEMO ONLY 0000000001\n');
    if (aliases.spool) this.addFile(server, `${aliases.spool}/ACCTDEMO.0001.spl`, 'SYNTHETIC BATCH OUTPUT\nACCTDEMO complete. 3 fictional records processed.\n');
    if (aliases.out) this.addFile(server, `${aliases.out}/backend.log`, '2025-01-13T08:30:00Z INFO Synthetic backend ready\n');
    if (aliases.file) this.addFile(server, `${aliases.file}/test.dat`, Buffer.from([0, 1, 2, 0, 255]));
  }

  private async restore() {
    if (!this.persistence) return;
    const overlays = await readJson<Record<string, StoredFixture>>(join(this.persistence, 'remote-files.json'), {});
    for (const [key, stored] of Object.entries(overlays)) {
      const separator = key.indexOf(':');
      const server = key.slice(0, separator) as ServerId;
      const path = key.slice(separator + 1);
      if (!serverIds.includes(server) || stored.entry.path !== path || stored.entry.type !== 'file') continue;
      const config = this.config.servers[server];
      if (!config.allowedRoots.some((root) => isWithin(root, path))) continue;
      const bytes = Buffer.from(stored.content, 'base64');
      if (resolveRemotePath(config, path) !== path || bytes.length !== stored.entry.size) continue;
      this.directory(server, posix.dirname(path));
      this.entries(server).set(path, { entry: stored.entry, bytes });
    }
    this.overlays = overlays;
  }

  private overlays: Record<string, StoredFixture> = {};
  private saveQueue = Promise.resolve();

  private async saveFile(server: ServerId, fixture: Fixture) {
    const path = fixture.entry.path;
    const save = this.saveQueue.catch(() => undefined).then(async () => {
      if (this.persistence) {
        const next = { ...this.overlays, [`${server}:${path}`]: { entry: fixture.entry, content: fixture.bytes.toString('base64') } };
        await writeJson(join(this.persistence, 'remote-files.json'), next);
        this.overlays = next;
      }
      this.entries(server).set(path, fixture);
    });
    this.saveQueue = save;
    await save;
  }

  private takeFailure(...allowed: SimulationFailure[]) {
    if (!this.failure || !allowed.includes(this.failure)) return undefined;
    const failure = this.failure;
    this.failure = undefined;
    return failure;
  }

  private connection() {
    const failure = this.takeFailure('authentication-failure', 'connection-timeout', 'permission-denied');
    if (failure === 'authentication-failure') throw new AppError('Simulated SSH authentication failed.', 502, 'SSH_AUTH');
    if (failure === 'connection-timeout') throw new AppError('Simulated SSH session timed out.', 504, 'SSH_TIMEOUT');
    if (failure === 'permission-denied') throw new AppError('Simulated permission denied.', 403, 'REMOTE_DENIED');
  }

  private fixture(server: ServerId, requested: string, allowSymlink = false): Fixture {
    const path = resolveRemotePath(this.config.servers[server], requested);
    const entries = this.entries(server);
    for (let parent = posix.dirname(path); parent !== '/'; parent = posix.dirname(parent)) {
      if (entries.get(parent)?.entry.type === 'symlink') throw new AppError('Symlink traversal is unavailable.', 403, 'SYMLINK_DENIED');
    }
    const fixture = entries.get(path);
    if (!fixture || this.takeFailure('missing-file')) throw new AppError('Remote path was not found.', 404, 'REMOTE_MISSING');
    if (fixture.entry.type === 'symlink' && !allowSymlink) throw new AppError('Symlink traversal is unavailable.', 403, 'SYMLINK_DENIED');
    return fixture;
  }

  async list(server: ServerId, requested: string, signal?: AbortSignal) {
    await this.initialized;
    if (signal?.aborted) throw new AppError('Operation was cancelled.', 409, 'SSH_CANCELLED');
    this.connection();
    const { entry } = this.fixture(server, requested);
    if (entry.type !== 'directory') throw new AppError('Expected a remote directory.', 400, 'REMOTE_TYPE');
    const entries = [...this.entries(server).values()].map((fixture) => fixture.entry)
      .filter((child) => child.path !== entry.path && posix.dirname(child.path) === entry.path)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { path: entry.path, entries: entries.slice(0, 3000).map((child) => ({ ...child })), truncated: entries.length > 3000 };
  }

  async stat(server: ServerId, requested: string) {
    await this.initialized;
    this.connection();
    return { ...this.fixture(server, requested, true).entry };
  }

  async read(server: ServerId, requested: string, options?: RemoteReadOptions) {
    await this.initialized;
    if (options?.signal?.aborted) throw new AppError('Operation was cancelled.', 409, 'SSH_CANCELLED');
    this.connection();
    let { entry, bytes } = this.fixture(server, requested);
    if (entry.type !== 'file') throw new AppError('Expected a regular remote file.', 400, 'REMOTE_TYPE');
    if (this.takeFailure('encoding-mismatch')) {
      bytes = Buffer.from([0xc3, 0x28, 0x81]);
      entry = { ...entry, size: bytes.length };
    }
    if (this.takeFailure('log-rotation')) {
      bytes = Buffer.from('Synthetic log rotated.\n');
      entry = { ...entry, size: bytes.length, modifiedAt: new Date().toISOString() };
      await this.saveFile(server, { entry, bytes });
    }
    const { offset, limit } = readBounds(options, this.config.servers[server].maxBytes);
    return { entry: { ...entry }, bytes: Buffer.from(bytes.subarray(offset, offset + limit)), truncated: offset + limit < bytes.length };
  }

  async diagnostics(server: ServerId): Promise<RemoteDiagnostics> {
    await this.initialized;
    this.connection();
    const handlers = server === 'd1be' ? { compile: true, db2: true, batch: true, restart: true, status: true }
      : server === 'd2be' ? { db2: true, status: true } : { frontendStart: true, status: true };
    return { mode: this.mode, server, connected: true, platform: 'Synthetic POSIX filesystem', homeAccessible: true,
      utilities: { find: true, stat: true, realpath: true, sha256sum: true, tail: true }, handlers,
      notes: ['Connection, files, commands, and results originate from isolated simulation fixtures.'] };
  }

  search(server: ServerId, path: string, query: SearchQuery, signal?: AbortSignal) {
    return searchRemote(this, server, path, query, signal);
  }

  async replace(server: ServerId, requested: string, candidate: Buffer, expected: Replacement): Promise<RemoteEntry> {
    await this.initialized;
    requireCapability(this.config, server, 'remote.push');
    this.connection();
    const { entry, bytes } = this.fixture(server, requested);
    if (entry.type !== 'file' || entry.links !== 1) throw new AppError('Replacement requires a regular file with one link.', 409, 'REMOTE_TYPE');
    if (candidate.length > this.config.servers[server].maxBytes) throw new AppError('Candidate exceeds the selected server size limit.', 413, 'REMOTE_SIZE');
    if (this.pushInProgress.has(entry.path)) throw new AppError('Replacement is already in progress.', 409, 'REMOTE_BUSY');
    this.pushInProgress.add(entry.path);
    try {
      const failure = this.takeFailure('transfer-interruption', 'temporary-checksum-mismatch', 'metadata-preservation-failure',
        'remote-change-during-push', 'connection-loss-after-replace', 'remote-conflict');
      const changed = (content: Buffer) => ({ entry: { ...entry, size: content.length, modifiedAt: new Date().toISOString() }, bytes: content });
      if (failure === 'remote-conflict' || failure === 'remote-change-during-push') {
        await this.saveFile(server, changed(Buffer.concat([bytes, Buffer.from('\n       *> Synthetic concurrent update.\n')])));
        throw new AppError('Remote file changed since the submitted baseline.', 409, 'REMOTE_CONFLICT');
      }
      if (hash(bytes) !== expected.hash || expected.entry.path !== entry.path || expected.entry.size !== entry.size
        || expected.entry.owner !== entry.owner || expected.entry.group !== entry.group || expected.entry.permissions !== entry.permissions) {
        throw new AppError('Remote file or metadata changed since review.', 409, 'REMOTE_CONFLICT');
      }
      if (failure === 'transfer-interruption') throw new AppError('Temporary transfer was interrupted.', 502, 'TRANSFER_INTERRUPTED');
      if (failure === 'temporary-checksum-mismatch') throw new AppError('Temporary copy checksum mismatch.', 409, 'TEMPORARY_CHECKSUM');
      if (failure === 'metadata-preservation-failure') throw new AppError('Temporary copy metadata could not be preserved.', 409, 'REMOTE_METADATA');
      const uploaded = changed(Buffer.from(candidate));
      await this.saveFile(server, uploaded);
      if (failure === 'connection-loss-after-replace') throw new AppError('Connection was lost after dispatch. Reconcile the remote version.', 502, 'PUSH_OUTCOME_UNKNOWN');
      return { ...uploaded.entry };
    } finally {
      this.pushInProgress.delete(entry.path);
    }
  }

  async run(server: ServerId, action: RemoteAction, options: RemoteRunOptions = {}): Promise<RemoteRunResult> {
    await this.initialized;
    runtimeScope(server, action);
    if (options.signal?.aborted) throw new AppError('Operation was cancelled.', 409, 'SSH_CANCELLED');
    this.connection();
    const config = this.config.servers[server];
    const cwd = this.fixture(server, options.cwd ?? config.home);
    if (cwd.entry.type !== 'directory') throw new AppError('Handler working directory is invalid.', 400, 'REMOTE_TYPE');
    let exitCode = 0;
    let stdout = '';
    let stderr = '';
    if (action === 'db2') {
      const statements = parseSql(options.input ?? options.args?.[0] ?? '');
      if (statements.length !== 1) throw new AppError('Use one SQL statement per adapter call.', 400, 'INVALID_ARGUMENT');
      const statement = statements[0];
      const writes = statement.classification === 'mutation';
      requireCapability(this.config, server, writes ? 'sql.mutate' : 'sql.read');
      ({ exitCode, stdout, stderr } = db2Output(statement.text, writes, this.takeFailure('db2-syntax-error', 'db2-zero-rows', 'db2-large-result')));
    } else if (action === 'compile') {
      const source = options.args?.[0];
      if (!source || this.takeFailure('compiler-failure')) {
        exitCode = 1;
        stderr = 'COBOL compilation failed for the synthetic source.\n';
      } else {
        const fixture = this.fixture(server, resolveRemotePath(config, source, cwd.entry.path));
        if (fixture.entry.type !== 'file') throw new AppError('Compiler input must be a source file.', 400, 'REMOTE_TYPE');
        stdout = `Compiling ${fixture.entry.name}\nCOMPILATION SUCCESSFUL\n`;
      }
    } else if (action === 'batch') {
      const job = options.args?.[0];
      if (!job || this.takeFailure('batch-failure')) {
        exitCode = 1;
        stderr = 'Synthetic job submission failed.\n';
      } else {
        const fixture = this.fixture(server, resolveRemotePath(config, job, cwd.entry.path));
        if (fixture.entry.type !== 'file') throw new AppError('CAT job must be a regular file.', 400, 'REMOTE_TYPE');
        const jobId = randomUUID().slice(0, 8);
        for (const [base, extension] of [[config.aliases.spool, 'spl'], [config.aliases.out, 'out']]) {
          if (!base) continue;
          const path = resolveRemotePath(config, `${base}/${fixture.entry.name}.${jobId}.${extension}`);
          const content = Buffer.from(`SYNTHETIC CAT JOB ${fixture.entry.name}\nJob ID: ${jobId}\nCompleted successfully.\n`);
          await this.saveFile(server, syntheticFixture(path, 'file', content, new Date().toISOString()));
        }
        stdout = `CAT submission ${jobId} accepted.\n`;
      }
    } else if (action === 'status') {
      stdout = this.running.has(server) ? 'RUNNING\n' : 'STOPPED\n';
    } else {
      this.running.add(server);
      stdout = action === 'restart' ? 'Synthetic backend restart complete.\n' : 'Synthetic frontend started.\n';
    }
    if (stdout) options.onOutput?.('stdout', stdout);
    if (stderr) options.onOutput?.('stderr', stderr);
    return { exitCode, stdout, stderr, truncated: false };
  }
}
