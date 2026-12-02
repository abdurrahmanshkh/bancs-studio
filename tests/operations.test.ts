import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../shared/config.js';
import { AppError, type StudioEvent } from '../shared/contracts.js';
import { Operations, sanitizeOutput } from '../server/operations.js';
import type { RemoteAdapter, RemoteRunResult } from '../server/remote.js';
import { SimulationAdapter } from '../server/simulation.js';
import { appendJson } from '../server/vault.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'bancs-operations-tests-'));
  directories.push(dir);
  const config = defaultConfig();
  const adapter = new SimulationAdapter(config);
  const events: StudioEvent[] = [];
  const ops = new Operations(dir, () => config, () => adapter, event => events.push(event));
  await ops.ready;
  return { dir, config, adapter, events, ops };
}

describe('reviewed execution', () => {
  it('compiles the verified remote revision in the source directory and reports diagnostics', async () => {
    const { ops, config, adapter, events } = await fixture();
    const spy = vi.spyOn(adapter, 'run');
    const review = await ops.prepare({ kind: 'compile', server: 'd1be', path: 'src/ACCTDEMO.cbl' });
    const queued = await ops.confirm(review.token, review.phrase);
    const result = await ops.wait(queued.id);
    expect(spy).toHaveBeenCalledWith('d1be', 'compile', expect.objectContaining({ cwd: config.servers.d1be.aliases.src, args: ['ACCTDEMO.cbl'] }));
    expect(result).toMatchObject({ kind: 'compile', state: 'SUCCEEDED', result: { build: 'verified', revision: review.revision } });
    expect(events.map(event => event.type)).toEqual(expect.arrayContaining(['OPERATION_CREATED', 'OPERATION_OUTPUT', 'OPERATION_COMPLETED']));
    expect(ops.list()[0]).toMatchObject({ stdout: '', state: 'SUCCEEDED' });
    expect(ops.get(queued.id).stdout).toContain('COMPILATION SUCCESSFUL');
  });

  it('rejects execution if the remote source changed after preparation', async () => {
    const { ops, adapter } = await fixture();
    const run = vi.spyOn(adapter, 'run');
    const review = await ops.prepare({ kind: 'compile', server: 'd1be', path: 'src/ACCTDEMO.cbl' });
    const before = await adapter.read('d1be', review.target);
    await adapter.replace('d1be', review.target, Buffer.from('changed synthetic source'), {
      hash: createHash('sha256').update(before.bytes).digest('hex'), entry: before.entry,
    });
    const queued = await ops.confirm(review.token, review.phrase);
    expect(await ops.wait(queued.id)).toMatchObject({ state: 'FAILED', details: expect.stringContaining('changed after review') });
    expect(run).not.toHaveBeenCalled();
  });

  it('requires a reason, typed confirmation and a single current restart review', async () => {
    const { ops, adapter } = await fixture();
    let finish!: (result: RemoteRunResult) => void;
    const flight = new Promise<RemoteRunResult>(resolve => { finish = resolve; });
    const handler = vi.spyOn(adapter, 'run').mockImplementation(async () => flight);
    const input = { kind: 'restart', server: 'd1be', reason: 'Coordinated simulation exercise' };
    await expect(ops.start(input)).rejects.toMatchObject({ code: 'REVIEW_REQUIRED' });
    const bad = await ops.prepare(input);
    expect(bad.details).toContain('interrupt other developers');
    await expect(ops.confirm(bad.token, 'yes')).rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });
    await expect(ops.confirm(bad.token, 'ks')).rejects.toMatchObject({ code: 'STALE_REVIEW' });
    const first = await ops.prepare(input);
    const second = await ops.prepare(input);
    const queued = await ops.confirm(first.token, 'ks');
    await expect(ops.confirm(second.token, 'ks')).rejects.toMatchObject({ code: 'OPERATION_DUPLICATE' });
    finish({ exitCode: 0, stdout: 'Synthetic restart response', stderr: '', truncated: false });
    expect(await ops.wait(queued.id)).toMatchObject({ state: 'SUCCEEDED' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('records uncertainty after a dispatched mutation disconnects without retrying', async () => {
    const { ops, adapter, config, dir } = await fixture();
    const input = { kind: 'restart', server: 'd1be', reason: 'Synthetic disconnect exercise' };
    const handler = vi.spyOn(adapter, 'run').mockRejectedValue(new AppError('Transport disconnected', 502, 'SSH_DISCONNECTED'));
    const review = await ops.prepare(input);
    const queued = await ops.confirm(review.token, review.phrase);
    const result = await ops.wait(queued.id);
    expect(result.state).toBe('OUTCOME_UNKNOWN');
    expect(handler).toHaveBeenCalledTimes(1);
    const recovered = new Operations(dir, () => config, () => adapter, () => undefined);
    await recovered.ready;
    const retry = await recovered.prepare(input);
    await expect(recovered.confirm(retry.token, retry.phrase)).rejects.toMatchObject({ code: 'OPERATION_DUPLICATE' });
    expect(await recovered.acknowledge(result.id, 'Verified simulation target independently')).toMatchObject({ state: 'OUTCOME_UNKNOWN', acknowledgedAt: expect.any(String) });
  });

  it('marks interrupted persisted mutation state for recovery', async () => {
    const { adapter, config, dir } = await fixture();
    await appendJson(join(dir, 'operations', 'simulation', 'journal.jsonl'), {
      id: 'interrupted', kind: 'restart', server: 'd1be', mode: 'simulation', target: 'D1 Backend (d1be)',
      state: 'RUNNING', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), truncated: false, mutates: true,
    });
    const recovered = new Operations(dir, () => config, () => adapter, () => undefined);
    await recovered.ready;
    expect(recovered.get('interrupted')).toMatchObject({ state: 'RECOVERY_REQUIRED' });
  });

  it('stops queued work and waits for active cancellation to reach the journal during shutdown', async () => {
    const { ops, adapter, dir } = await fixture();
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const handler = vi.spyOn(adapter, 'run').mockImplementation(async (_server, _action, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new AppError('Local process stopped', 409, 'SSH_CANCELLED')), { once: true });
      signalStarted();
    }));
    const review = await ops.prepare({ kind: 'restart', server: 'd1be', reason: 'Test application shutdown' });
    const active = await ops.confirm(review.token, review.phrase);
    await started;
    const queued = await ops.start({ kind: 'status', server: 'd1be' });
    await ops.close();
    expect(ops.get(active.id).state).toBe('OUTCOME_UNKNOWN');
    expect(ops.get(queued.id).state).toBe('CANCELLED');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await readFile(join(dir, 'operations', 'simulation', 'journal.jsonl'), 'utf8')).toContain('"state":"OUTCOME_UNKNOWN"');
    await expect(ops.start({ kind: 'status', server: 'd1be' })).rejects.toMatchObject({ code: 'OPERATIONS_SHUTDOWN' });
  });

  it('runs CAT work in the configured directory and describes outputs as candidates', async () => {
    const { ops, config, adapter } = await fixture();
    const jobs = await ops.jobs('d1be');
    const path = jobs.entries[0].path;
    await expect(ops.prepare({ kind: 'batch', server: 'd1be', path: `${jobs.path}/bad;script` })).rejects.toThrow();
    await expect(ops.prepare({ kind: 'batch', server: 'd2be', path })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    const review = await ops.prepare({ kind: 'batch', server: 'd1be', path });
    const handler = vi.spyOn(adapter, 'run');
    const op = await ops.confirm(review.token, review.phrase);
    const done = await ops.wait(op.id);
    expect(handler).toHaveBeenCalledWith('d1be', 'batch', expect.objectContaining({ cwd: config.servers.d1be.aliases.cat, args: [jobs.entries[0].name] }));
    expect(done).toMatchObject({ result: { submitted: true, completion: 'unverified', candidates: expect.arrayContaining([expect.objectContaining({ nameMatch: true })]) } });
  });
});

describe('query, schema and log services', () => {
  it('streams simulated queries and keeps result data and SQL out of the journal', async () => {
    const { ops, dir, adapter } = await fixture();
    adapter.failNext('db2-large-result');
    const sql = "SELECT * FROM DEMO.ACCOUNTS WHERE STATUS <> 'test-only secret'";
    const queued = await ops.start({ kind: 'sql', server: 'd1be', sql });
    const result = await ops.wait(queued.id);
    expect(result).toMatchObject({ mode: 'simulation', state: 'SUCCEEDED', result: { results: [{ structured: true, rowCount: 2000, truncated: true }] } });
    const journal = await readFile(join(dir, 'operations', 'simulation', 'journal.jsonl'), 'utf8');
    expect(journal).not.toContain(sql);
    expect(journal).not.toContain('ACCOUNT_ID');
    await expect(ops.prepare({ kind: 'sql', server: 'd2be', sql: 'DELETE FROM DEMO.ACCOUNTS' })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  });

  it('gates live SQL before executable dispatch', async () => {
    const { adapter, config, dir } = await fixture();
    config.mode = 'development';
    config.storageApproved = true;
    config.enabled = ['sql.read', 'sql.mutate'];
    const live = { mode: 'live', run: vi.fn() } as unknown as RemoteAdapter;
    const ops = new Operations(dir, () => config, () => live, () => undefined);
    await ops.ready;
    await expect(ops.prepare({ kind: 'sql', server: 'd1be', sql: 'DELETE FROM DEMO.ACCOUNTS' })).rejects.toMatchObject({ code: 'SQL_MUTATION_UNVALIDATED' });
    await expect(ops.start({ kind: 'sql', server: 'd2be', sql: 'SELECT * FROM DEMO.ACCOUNTS' })).rejects.toMatchObject({ code: 'DB2_ROLE_UNVERIFIED' });
    expect(live.run).not.toHaveBeenCalled();
    expect(adapter.mode).toBe('simulation');
  });

  it('indexes filenames first and verifies a DDL file before presenting parsed metadata', async () => {
    const { ops, adapter } = await fixture();
    const read = vi.spyOn(adapter, 'read');
    expect((await ops.schema.list('d1be')).entries).toEqual([]);
    const synced = await ops.schema.sync('d1be');
    expect(read).not.toHaveBeenCalled();
    const row = synced.entries.find(entry => entry.candidate === 'DEMO.ACCOUNTS')!;
    const definition = await ops.schema.ddl('d1be', row.path);
    expect(definition).toMatchObject({ cached: false, incomplete: false, tables: [{ name: 'ACCOUNTS', schema: 'DEMO' }] });
    expect((await ops.schema.ddl('d1be', row.path)).cached).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(ops.schema.ddl('d1be', 'src/ACCTDEMO.cbl')).rejects.toMatchObject({ code: 'DDL_PATH_DENIED' });
  });

  it('restricts log inspection to configured roots and sanitizes terminal controls', async () => {
    const { ops } = await fixture();
    expect(sanitizeOutput('visible\u001B[31m colored\u001B[0m\u001B]8;;https://bad.invalid\u0007 link')).toBe('visible colored link');
    const tail = await ops.logs('d1fe', 'home/logs/application.log', { lines: 1, direction: 'tail' });
    expect(tail).toMatchObject({ text: expect.stringContaining('health check'), mode: 'simulation', truncated: true });
    await expect(ops.logs('d1be', 'src/ACCTDEMO.cbl')).rejects.toMatchObject({ code: 'LOG_PATH_DENIED' });
  });
});
