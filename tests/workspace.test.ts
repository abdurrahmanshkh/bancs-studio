import { link, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../shared/config.js';
import type { StudioEvent } from '../shared/contracts.js';
import { SimulationAdapter } from '../server/simulation.js';
import { classifyFile, codeArguments, sha256, windowsLocalName, Workspace } from '../server/workspace.js';

const source = 'src/ACCTDEMO.cbl';
const replacement = '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. REVIEWED.\n           STOP RUN.\n';

describe('managed workspace and explicit push', () => {
  let directory: string;
  let settings: ReturnType<typeof defaultConfig>;
  let adapter: SimulationAdapter;
  let workspace: Workspace;
  let events: StudioEvent[];

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'bancs-workspace-'));
    settings = defaultConfig();
    events = [];
    adapter = new SimulationAdapter(settings);
    workspace = new Workspace(directory, () => settings, () => adapter, (event) => events.push(event));
    await workspace.init();
  });

  afterEach(async () => {
    await workspace.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function edit(file = source, text = replacement) {
    const checkout = await workspace.checkout('d1be', file);
    const original = await readFile(checkout.localPath);
    await workspace.save(checkout.id, text, sha256(original));
    return { checkout, original };
  }

  it('preserves the exact checkout bytes and never overwrites an existing working copy', async () => {
    const remote = await adapter.read('d1be', 'src/display-notes.txt');
    await expect(workspace.checkout('d1be', 'src/display-notes.txt')).rejects.toMatchObject({ code: 'UNSUPPORTED_ENCODING' });
    const file = await workspace.checkout('d1be', 'src/display-notes.txt', { encoding: 'latin1' });
    expect(await readFile(file.localPath)).toEqual(remote.bytes);
    expect(await readFile(path.join(directory, 'simulation', 'baseline', file.id))).toEqual(remote.bytes);
    const status = await workspace.detail(file.id, true);
    expect(status).toMatchObject({ status: 'IN_SYNC', lineEnding: 'CRLF', finalNewline: true });
    const written = Buffer.from('Synthetic caf\xe9 updated  \r\n', 'latin1');
    await writeFile(file.localPath, written);
    expect(await workspace.checkout('d1be', file.path)).toMatchObject({ id: file.id });
    expect(await readFile(file.localPath)).toEqual(written);
    await expect(workspace.checkout('d2be', source)).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(workspace.checkout('d1be', 'spool/synthetic-output.log')).rejects.toMatchObject({ code: 'RUNTIME_READ_ONLY' });
  });

  it('observes an editor save, checkpoints the bytes, and leaves the remote version alone', async () => {
    const file = await workspace.checkout('d1be', source);
    const original = (await adapter.read('d1be', source)).bytes;
    await writeFile(file.localPath, replacement);
    const hash = sha256(replacement);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'FILE_STATUS_CHANGED', id: file.id, hash })), { timeout: 3400 });
    expect((await workspace.history(file.id)).checkpoints.some((revision) => revision.id === hash)).toBe(true);
    expect((await adapter.read('d1be', source)).bytes).toEqual(original);
    expect(await workspace.detail(file.id, true)).toMatchObject({ status: 'SAFE_TO_PUSH', localHash: hash });
    expect(await workspace.diff(file.id)).toMatchObject({ modified: replacement, added: 1, removed: 6 });
  });

  it('writes verified push history and retains new local work made during replacement', async () => {
    const { checkout, original } = await edit();
    const later = replacement.replace('REVIEWED', 'LATER');
    const review = await workspace.review(checkout.id, { description: 'Synthetic update' });
    const replace = adapter.replace.bind(adapter);
    vi.spyOn(adapter, 'replace').mockImplementationOnce(async (...args) => {
      await writeFile(checkout.localPath, later);
      return replace(...args);
    });
    const result = await workspace.confirm(review.token);
    expect(result).toMatchObject({ state: 'completed', priorHash: sha256(original), candidateHash: sha256(replacement), scope: 'simulation' });
    expect((await adapter.read('d1be', source)).bytes.toString()).toEqual(replacement);
    expect(await readFile(checkout.localPath, 'utf8')).toEqual(later);
    expect(await workspace.detail(checkout.id, true)).toMatchObject({ status: 'SAFE_TO_PUSH', baselineHash: sha256(replacement) });
    expect((await workspace.history(checkout.id)).pushes).toEqual([result]);
    const history = path.join(directory, 'simulation', 'history', checkout.id, result.id);
    expect(await readFile(path.join(history, 'server-before'))).toEqual(original);
    expect(await readFile(path.join(history, 'unified.diff'), 'utf8')).toContain('PROGRAM-ID. REVIEWED.');
    await expect(workspace.confirm(review.token)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' });
  });

  it('invalidates a candidate changed after review', async () => {
    const { checkout, original } = await edit();
    const review = await workspace.review(checkout.id, { description: 'Review these exact bytes' });
    await writeFile(checkout.localPath, replacement.replace('REVIEWED', 'CHANGED'));
    await expect(workspace.confirm(review.token)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' });
    expect((await adapter.read('d1be', source)).bytes).toEqual(original);
  });

  it('requires a fresh tag preview after changing the baseline', async () => {
    const { checkout } = await edit();
    const tag = await workspace.previewTag(checkout.id, 'DEV001');
    expect(tag.tagged.length).toBeGreaterThan(0);
    const review = await workspace.review(checkout.id, { description: 'Change the baseline while preserving the working copy' });
    await workspace.confirm(review.token);
    await expect(workspace.applyTag(checkout.id, 'DEV001', undefined, tag.hash))
      .rejects.toMatchObject({ code: 'STALE_CONFIRMATION' });
  });

  it('restores a missing working copy without writing through a local hard link', async () => {
    const { checkout, original } = await edit();
    const outsideFile = path.join(directory, 'other.txt');
    await writeFile(outsideFile, 'Leave this data alone.');
    await unlink(checkout.localPath);
    await link(outsideFile, checkout.localPath);
    await expect(workspace.review(checkout.id, { description: 'This path should be denied' }))
      .rejects.toMatchObject({ code: 'LOCAL_PATH_DENIED' });
    await unlink(checkout.localPath);
    expect(await workspace.detail(checkout.id)).toMatchObject({ status: 'LOCAL_MISSING' });
    await workspace.restore(checkout.id, sha256(original), null);
    expect(await readFile(checkout.localPath)).toEqual(original);
    expect(await readFile(outsideFile, 'utf8')).toEqual('Leave this data alone.');
  });

  it.each(['transfer-interruption', 'temporary-checksum-mismatch', 'metadata-preservation-failure'] as const)(
    'preserves the original remote bytes on %s',
    async (scenario) => {
      const { checkout, original } = await edit();
      const review = await workspace.review(checkout.id, { description: 'Preserve the original on transfer failure' });
      adapter.failNext(scenario);
      await expect(workspace.confirm(review.token)).rejects.toBeDefined();
      expect((await adapter.read('d1be', source)).bytes).toEqual(original);
      expect((await workspace.history(checkout.id)).pushes).toHaveLength(0);
      expect(await workspace.operations()).toContainEqual(expect.objectContaining({ id: review.id, state: 'failed' }));
    },
  );

  it('stops a conflicted replacement after the final remote check', async () => {
    const { checkout, original } = await edit();
    const review = await workspace.review(checkout.id, { description: 'This replacement must stop if another edit wins' });
    adapter.failNext('remote-change-during-push');
    await expect(workspace.confirm(review.token)).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' });
    const final = (await adapter.read('d1be', source)).bytes;
    expect(final).not.toEqual(original);
    expect(final.toString()).not.toEqual(replacement);
    expect(await workspace.detail(checkout.id, true)).toMatchObject({ status: 'REMOTE_CONFLICT' });
    await expect(workspace.review(checkout.id, { description: 'Conflict still exists' })).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' });
  });

  it('reconciles a lost connection on a new workspace instance without a replacement retry', async () => {
    const { checkout, original } = await edit();
    const review = await workspace.review(checkout.id, { description: 'Reconcile by read-back only' });
    adapter.failNext('connection-loss-after-replace');
    const replace = vi.spyOn(adapter, 'replace');
    await expect(workspace.confirm(review.token)).rejects.toMatchObject({ code: 'PUSH_OUTCOME_UNKNOWN' });
    expect(await readFile(path.join(directory, 'simulation', 'baseline', checkout.id))).toEqual(original);
    await workspace.close();
    workspace = new Workspace(directory, () => settings, () => adapter, (event) => events.push(event));
    await workspace.init();
    await expect(workspace.review(checkout.id, { description: 'Must wait for reconciliation' })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
    expect(await workspace.reconcile(review.id)).toMatchObject({ state: 'completed', candidateHash: sha256(replacement) });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(await workspace.detail(checkout.id, true)).toMatchObject({ status: 'IN_SYNC' });
  });

  it('accepts one same-file confirmation when requests race', async () => {
    const { checkout } = await edit();
    const { token } = await workspace.review(checkout.id, { description: 'Exactly one replacement' });
    const replace = vi.spyOn(adapter, 'replace');
    const attempts = await Promise.allSettled([workspace.confirm(token), workspace.confirm(token)]);
    expect(attempts.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('reports the completed, failed and pending portions of an ordered queue', async () => {
    const first = (await edit()).checkout;
    const second = (await edit('src/Posting Demo.cbl')).checkout;
    const third = (await edit('src/LOCALONLY.cbl')).checkout;
    const review = await workspace.reviewQueue([first.id, second.id, third.id], { description: 'Review the ordered queue' });
    expect(review.errors).toEqual([]);
    expect(review.reviews.map((row) => row.fileId)).toEqual([first.id, second.id, third.id]);
    await writeFile(second.localPath, replacement.replace('REVIEWED', 'AFTER-REVIEW'));
    const result = await workspace.confirmQueue(review.token!);
    expect(result.completed.map((row) => row.fileId)).toEqual([first.id]);
    expect(result.failed).toMatchObject({ id: second.id, code: 'STALE_CONFIRMATION' });
    expect(result.pending).toEqual([third.id]);
    await expect(workspace.confirmQueue(review.token!)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' });
  });

  it('creates a new review for rollback and blocks an intervening remote edit', async () => {
    const { checkout } = await edit();
    const review = await workspace.review(checkout.id, { description: 'Initial synthetic change' });
    const push = await workspace.confirm(review.token);
    const rollback = await workspace.review(checkout.id, { description: 'Review restoring the previous version', rollbackRevision: push.id });
    expect(rollback).toMatchObject({ kind: 'rollback', candidateHash: review.priorHash });
    const current = await adapter.read('d1be', source);
    await adapter.replace('d1be', source, Buffer.from('       PROGRAM-ID. ELSEWHERE.\n'), { hash: sha256(current.bytes), entry: current.entry });
    await expect(workspace.confirm(rollback.token)).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' });
  });

  it('binds change-set membership to one physical working copy', async () => {
    const first = await workspace.updateChangeSet({ name: 'First task', ticket: 'DEMO-1' });
    const second = await workspace.updateChangeSet({ name: 'Second task', notes: 'Synthetic test' });
    const file = await workspace.checkout('d1be', source, { changeSetId: first.id });
    const sameFile = await workspace.checkout('d1be', file.path, { changeSetId: second.id });
    expect(sameFile.localPath).toEqual(file.localPath);
    expect(await workspace.list()).toEqual([
      expect.objectContaining({ id: file.id, changeSets: expect.arrayContaining([{ id: first.id, name: first.name }, { id: second.id, name: second.name }]) }),
    ]);
  });
});

describe('workspace identities', () => {
  it('classifies matching independent edits as synchronized and avoids unverified permissions', () => {
    expect(classifyFile('a', 'b', 'b')).toEqual('IN_SYNC');
    expect(classifyFile('a', 'b', 'a')).toEqual('SAFE_TO_PUSH');
    expect(classifyFile('a', 'a', 'b')).toEqual('SERVER_AHEAD');
    expect(classifyFile('a', 'b', 'c')).toEqual('REMOTE_CONFLICT');
  });

  it('uses Windows-safe basenames and passes native paths as single arguments', () => {
    expect(windowsLocalName('CON.cob')).toEqual('_CON.cob');
    expect(windowsLocalName('COM¹.txt')).toEqual('_COM¹.txt');
    expect(windowsLocalName('meter:read.cbl. ')).toEqual('meter_read.cbl');
    expect(windowsLocalName('X'.repeat(600) + '.cbl')).toHaveLength(72);
    expect(codeArguments('C:\\Workspace Files\\name.cbl', 18, 7)).toEqual(['--reuse-window', '--goto', 'C:\\Workspace Files\\name.cbl:18:7']);
  });
});
