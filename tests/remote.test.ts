import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { Workspace } from '../server/workspace.js';
import { fixtureConfig } from './fixture.js';
import { parseDirectoryResponse, type SshTransport } from '../server/openssh.js';
import { resolveRemotePath, translateRemotePath } from '../server/paths.js';
import { OpenSshAdapter } from '../server/openssh.js';
import { SimulationAdapter, type SimulationFailure } from '../server/simulation.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const frame = (...fields: string[]) => Buffer.from(fields.map((value) => value + '\0').join(''));

describe('remote path resolution', () => {
  const config = fixtureConfig();
  const d1 = config.servers.d1be;

  it('resolves shortcuts and controlled parent navigation', () => {
    expect(resolveRemotePath(d1, '~')).toBe(d1.home);
    expect(resolveRemotePath(d1, '$cat/POSTING')).toBe(`${d1.aliases.cat}/POSTING`);
    expect(resolveRemotePath(d1, 'data/file/input.txt')).toBe(`${d1.aliases.file}/input.txt`);
    expect(resolveRemotePath(d1, '../sql', d1.aliases.src)).toBe(d1.aliases.sql);
    expect(resolveRemotePath(d1, './src', d1.root)).toBe(d1.aliases.src);
  });

  it('rejects root-prefix lookalikes and transient traversal even if a final path would be allowed', () => {
    for (const path of ['/fns/d1/rr/source', '/fns/d1/r/../r/source', '/fns/d2/r/src/source', '/fns/d1/r/home/../../etc']) {
      expect(() => resolveRemotePath(d1, path)).toThrow(expect.objectContaining({ code: 'PATH_DENIED' }));
    }
  });

  it('translates only the configured region component', () => {
    expect(translateRemotePath(config, 'd1be', 'd2be', 'src/part/d1/FILE.cbl')).toBe('/fns/d2/r/src/part/d1/FILE.cbl');
    expect(() => translateRemotePath(config, 'd1be', 'd2fe', 'src/FILE.cbl')).toThrow(expect.objectContaining({ code: 'PATH_DENIED' }));
  });
});

describe('OpenSSH adapter', () => {
  function setup(transport: SshTransport) {
    const config = fixtureConfig();
    config.mode = 'development';
    config.storageApproved = true;
    config.enabled = ['remote.list', 'remote.read', 'remote.push'];
    return new OpenSshAdapter(config, transport);
  }

  it('passes exact filenames as quoted data and preserves host-key verification', async () => {
    const transport = vi.fn<SshTransport>().mockResolvedValue({
      exitCode: 0, stderr: Buffer.alloc(0), truncated: false,
      stdout: Buffer.concat([frame('81a0', '4', '1736756880', '640', '1000', '1000', '1'), Buffer.from([0, 1, 13, 255])]),
    });
    const live = setup(transport);
    const read = await live.read('d1be', "src/account '$(touch DO-NOT-RUN)'.dat");
    const [{ argv, input }] = transport.mock.calls[0];
    expect(argv).toContain('StrictHostKeyChecking=yes');
    expect(argv).toContain('BatchMode=yes');
    expect(argv.at(-2)).toBe('d1be');
    expect(argv.at(-1)).toContain("'\"'\"'$(touch DO-NOT-RUN)'\"'\"'");
    expect(input).toBeUndefined();
    expect([...read.bytes]).toEqual([0, 1, 13, 255]);
  });

  it('reads NUL-delimited files without splitting spaces, omits unsupported names, and rejects partial rows', () => {
    const path = '/fns/d1/r/src';
    const row = (type: string, name: string) => frame(type, '7', '1736756880.001', '640', '1000', '1000', '1', name);
    const output = Buffer.concat([row('f', 'space name.cbl'), row('l', 'link'), row('f', 'control\nline'), frame('V')]);
    expect(parseDirectoryResponse(output, path)).toMatchObject({ truncated: true, entries: [
      { name: 'space name.cbl', type: 'file', path: `${path}/space name.cbl` }, { name: 'link', type: 'symlink' },
    ] });
    expect(() => parseDirectoryResponse(Buffer.concat([output, Buffer.from('x')]), path)).toThrow(expect.objectContaining({ code: 'REMOTE_PROTOCOL' }));
    expect(() => parseDirectoryResponse(Buffer.concat([row('f', 'sample.cbl'), frame('E')]), path)).toThrow(expect.objectContaining({ code: 'REMOTE_PROTOCOL' }));
  });

  it('blocks D2 replacement, unsupported live replacement and unsafe paths without invoking SSH', async () => {
    const transport = vi.fn<SshTransport>();
    const adapter = setup(transport);
    const entry = { name: 'file', path: '/fns/d1/r/src/file', size: 0, type: 'file' as const, modifiedAt: '2026-01-01T00:00:00Z' };
    await expect(adapter.replace('d2be', entry.path, Buffer.alloc(0), { entry, hash: '' })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(adapter.replace('d1be', entry.path, Buffer.alloc(0), { entry, hash: '' })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(adapter.read('d1be', '../../../../../etc/passwd')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('scopes live frontend file access to approved log roots', async () => {
    const transport = vi.fn<SshTransport>();
    const live = setup(transport);
    await expect(live.read('d1fe', 'application/config.ini')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    await expect(live.list('d1fe', 'application')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('categorizes host-key and symlink failures separately', async () => {
    const transport = vi.fn<SshTransport>();
    transport.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: Buffer.from('Host key verification failed.'), exitCode: 255, truncated: false });
    transport.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: Buffer.from('BANCS_STUDIO:symlink\n'), exitCode: 71, truncated: false });
    const live = setup(transport);
    await expect(live.read('d1be', 'src/example')).rejects.toMatchObject({ code: 'SSH_HOST_KEY' });
    await expect(live.read('d1be', 'src/example')).rejects.toMatchObject({ code: 'SYMLINK_DENIED' });
  });
});

describe('isolated remote simulation', () => {
  it('browses D1, compares against distinct D2 bytes, searches source lines, and rejects symlinks', async () => {
    const sim = new SimulationAdapter(fixtureConfig());
    const path = 'src/ACCTDEMO.cbl';
    expect(await sim.list('d1be', 'src')).toMatchObject({ truncated: false, entries: expect.arrayContaining([expect.objectContaining({ name: 'ACCTDEMO.cbl' })]) });
    const [d1, d2] = await Promise.all([sim.read('d1be', path), sim.read('d2be', path)]);
    expect(hash(d1.bytes)).not.toBe(hash(d2.bytes));
    expect(await sim.search('d1be', 'src', { text: 'SYNTHETIC', extensions: ['cbl'] })).toMatchObject({
      source: 'simulation', hits: expect.arrayContaining([expect.objectContaining({ path: d1.entry.path, line: 7 })]),
    });
    expect(await sim.stat('d1be', 'src/external-link')).toMatchObject({ type: 'symlink' });
    await expect(sim.read('d1be', 'src/external-link')).rejects.toMatchObject({ code: 'SYMLINK_DENIED' });
  });

  it.each<[SimulationFailure, string]>([
    ['transfer-interruption', 'TRANSFER_INTERRUPTED'],
    ['temporary-checksum-mismatch', 'TEMPORARY_CHECKSUM'],
    ['metadata-preservation-failure', 'REMOTE_METADATA'],
  ])('preserves the original when %s occurs', async (failure, code) => {
    const sim = new SimulationAdapter(fixtureConfig());
    const path = 'src/ACCTDEMO.cbl';
    const before = await sim.read('d1be', path);
    sim.failNext(failure);
    await expect(sim.replace('d1be', path, Buffer.from('candidate'), { entry: before.entry, hash: hash(before.bytes) })).rejects.toMatchObject({ code });
    expect((await sim.read('d1be', path)).bytes).toEqual(before.bytes);
  });

  it('persists a replacement that lost connection so a fresh adapter can reconcile it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'bancs-studio-remote-'));
    try {
      const config = fixtureConfig();
      const sim = new SimulationAdapter(config, folder);
      const path = 'src/ACCTDEMO.cbl';
      const before = await sim.read('d1be', path);
      const candidate = Buffer.concat([before.bytes, Buffer.from('       *> Simulation test.\n')]);
      sim.failNext('connection-loss-after-replace');
      await expect(sim.replace('d1be', path, candidate, { entry: before.entry, hash: hash(before.bytes) })).rejects.toMatchObject({ code: 'PUSH_OUTCOME_UNKNOWN' });
      const recovered = await new SimulationAdapter(config, folder).read('d1be', path);
      expect(recovered.bytes).toEqual(candidate);
    } finally {
      await rm(join(folder, 'remote-files.json'), { force: true });
      await rmdir(folder);
    }
  });

  it('produces CAT artifacts, DB2 output, and rejects D2 execution with remote side effects', async () => {
    const config = fixtureConfig();
    const sim = new SimulationAdapter(config);
    const result = await sim.run('d1be', 'batch', { cwd: config.servers.d1be.aliases.cat, args: ['ACCTDEMO'] });
    expect(result.stdout).toMatch(/CAT submission [\da-f]+ accepted/u);
    expect((await sim.list('d1be', 'spool')).entries).toHaveLength(2);
    expect(await sim.run('d2be', 'db2', { input: 'SELECT COUNT(*) FROM DEMO.ACCOUNTS' })).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('1 record(s) selected.') });
    await expect(sim.run('d2be', 'db2', { input: 'DELETE FROM DEMO.ACCOUNTS' })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(sim.run('d2be', 'batch', { cwd: config.servers.d2be.aliases.cat, args: ['ACCTDEMO'] })).rejects.toMatchObject({ code: 'CAPABILITY_DISABLED' });
  });
});

it.skipIf(process.env.BANCS_TEST_GNU !== '1')('validates the read protocol against a disposable local GNU/Linux shell', async () => {
  const execute = promisify(execFile);
  const localShell = async (script: string, ...args: string[]) => {
    const shell = process.platform === 'win32' ? 'wsl.exe' : 'sh';
    const shellArgs = [...(process.platform === 'win32' ? ['--exec', 'sh'] : []), '-c', script, 'bancs-test', ...args];
    const options = { encoding: 'buffer' as const, windowsHide: true, timeout: 10_000 };
    try {
      const result = await execute(shell, shellArgs, options);
      return { ...result, exitCode: 0, truncated: false };
    } catch (caught) {
      const error = caught as { code?: number; stdout: Buffer; stderr: Buffer };
      return { exitCode: error.code ?? 255, stdout: error.stdout, stderr: error.stderr, truncated: false };
    }
  };
  const root = `/tmp/bancs-studio-fixture-${randomUUID()}`;
  const fixture = await localShell(
    'set -e; umask 077; mkdir "$1" "$1/approved" "$1/outside"; printf "alpha\\r\\nbeta\\n" > "$1/approved/quoted file.cbl"; printf "outside\\n" > "$1/outside/fixture.txt"; ln -s "$1/outside/fixture.txt" "$1/approved/link"; ln -s "$1/outside" "$1/approved/link-dir"; printf \'#!/bin/sh\\nprintf "%%s:%%s\\\\n" "$PWD" "$1"\\n\' > "$1/approved/fixture-handler"; chmod 700 "$1/approved/fixture-handler"', root,
  );
  expect(fixture.exitCode, fixture.stderr.toString('utf8')).toBe(0);
  const config = fixtureConfig();
  config.mode = 'development';
  config.storageApproved = true;
  config.enabled = ['remote.list', 'remote.read', 'compiler.execute'];
  const approved = `${root}/approved`;
  config.servers.d1be = { ...config.servers.d1be, root: approved, home: approved, allowedRoots: [approved], aliases: {}, logRoots: [], commands: { compile: `${approved}/fixture-handler` } };
  const adapter = new OpenSshAdapter(config, ({ argv }) => localShell(argv.at(-1)!));
  try {
    const listing = await adapter.list('d1be', approved);
    expect(listing.entries.map((entry) => [entry.name, entry.type]).sort()).toEqual([
      ['fixture-handler', 'file'], ['link', 'symlink'], ['link-dir', 'symlink'], ['quoted file.cbl', 'file'],
    ]);
    const read = await adapter.read('d1be', `${approved}/quoted file.cbl`, { offset: 1, limit: 6 });
    expect(read.bytes.toString('utf8')).toBe('lpha\r\n');
    expect(read.truncated).toBe(true);
    await expect(adapter.read('d1be', `${approved}/link`)).rejects.toMatchObject({ code: 'SYMLINK_DENIED' });
    await expect(adapter.read('d1be', `${approved}/link-dir/fixture.txt`)).rejects.toMatchObject({ code: 'SYMLINK_DENIED' });
    expect(await adapter.run('d1be', 'compile', { cwd: approved, args: ['quoted file.cbl'] })).toMatchObject({
      exitCode: 0, stdout: `${approved}:quoted file.cbl\n`,
    });
    if (process.env.BANCS_TEST_WRITE_UTILS) {
      const toolPath = process.env.BANCS_TEST_WRITE_UTILS;
      config.servers.d1be.plainFileWriteRoots = [approved];
      config.enabled.push('remote.push', 'remote.rollback', 'workspace.checkout', 'workspace.edit');
      const publisher = new OpenSshAdapter(config, ({ argv, input }) => localShell(
        'PATH="$1:$PATH"; export PATH; printf %s "$3" | base64 -d | sh -c "$2"', toolPath, argv.at(-1)!,
        Buffer.from(input ?? '').toString('base64'),
      ));
      const path = approved + '/quoted file.cbl';
      const old = await publisher.read('d1be', path);
      const expected = { entry: old.entry, hash: hash(old.bytes) };
      const candidate = Buffer.from([0, 10, 13, 255, 65]);
      await localShell('PATH="$1:$PATH"; setfattr -n user.test -v keep "$2"', toolPath, path);
      await expect(publisher.replace('d1be', path, candidate, expected)).rejects.toMatchObject({ code: 'METADATA_UNSUPPORTED' });
      expect((await publisher.read('d1be', path)).bytes).toEqual(old.bytes);
      await localShell('PATH="$1:$PATH"; setfattr -x user.test "$2"', toolPath, path);
      const final = await publisher.replace('d1be', path, candidate, expected);
      expect(final).toMatchObject({ owner: old.entry.owner, group: old.entry.group, permissions: old.entry.permissions, size: candidate.length });
      expect((await publisher.read('d1be', path)).bytes).toEqual(candidate);
      await expect(publisher.replace('d1be', path, old.bytes, expected)).rejects.toMatchObject({ code: 'REMOTE_CHANGED' });
      await publisher.replace('d1be', path, old.bytes, { entry: final, hash: hash(candidate) });
      expect((await publisher.read('d1be', path)).bytes).toEqual(old.bytes);
      const vault = await mkdtemp(join(tmpdir(), 'bancs-live-publish-'));
      const workspace = new Workspace(vault, () => config, () => publisher, () => {});
      try {
        await workspace.init();
        const file = await workspace.checkout('d1be', path);
        await writeFile(file.localPath, 'updated local source\n');
        const prepared = await workspace.review(file.id, { description: 'Disposable source update' });
        const revision = await workspace.confirm(prepared.token);
        expect(revision.state).toBe('completed');
        expect((await publisher.read('d1be', path)).bytes.toString()).toBe('updated local source\n');
        const undo = await workspace.review(file.id, { description: 'Restore the disposable original', rollbackRevision: revision.id });
        expect((await workspace.confirm(undo.token)).state).toBe('completed');
        expect((await publisher.read('d1be', path)).bytes).toEqual(old.bytes);
      } finally { await workspace.close(); await rm(vault, { recursive: true, force: true }); }

    }
    const installed = await localShell('ln -s "$1/fixture-handler" "$1/compilecob"', approved);
    expect(installed.exitCode).toBe(0);
    config.servers.d1be.commands = { compile: 'compilecob' };
    const named = new OpenSshAdapter(config, ({ argv }) => localShell('PATH="$1:$PATH"; export PATH; sh -c "$2"', approved, argv.at(-1)!));
    expect(await named.run('d1be', 'compile', { cwd: approved, args: ['quoted file.cbl'] })).toMatchObject({
      exitCode: 0, stdout: `${approved}:quoted file.cbl\n`,
    });
  } finally {
    const cleanup = await localShell('rm -f -- "$1/approved/compilecob" "$1/approved/quoted file.cbl" "$1/approved/fixture-handler" "$1/approved/link" "$1/approved/link-dir" "$1/outside/fixture.txt"; rmdir -- "$1/approved" "$1/outside" "$1"', root);
    expect(cleanup.exitCode).toBe(0);
  }
}, 60_000);
