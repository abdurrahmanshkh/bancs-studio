import { defaultConfig } from '../shared/config.js';
import { fixtureStudio } from './fixture.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { SshTransport } from '../server/openssh.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import { apiErrors, createStudio } from '../server/app.js';
import { Settings } from '../server/settings.js';
import { lockVault } from '../server/vault.js';

const host = '127.0.0.1:4173';
const origin = `http://${host}`;

async function setup(transport?: SshTransport) {
  const vault = await mkdtemp(join(tmpdir(), 'bancs-api-'));
  const studio = transport ? await createStudio(await Settings.load(vault), host, transport) : await fixtureStudio(vault, host);
  studio.app.use(apiErrors);
  const http = request(studio.app);
  return {
    ...studio, httpRequests: http, vault,
    async login() {
      const result = await http.post('/api/session/bootstrap').set('Host', host).set('Origin', origin)
        .send({ secret: studio.launchSecret }).expect(200);
      const cookie = result.headers['set-cookie'][0].split(';')[0];
      const post = (path: string, body: unknown) => http.post(path).set('Host', host).set('Origin', origin)
        .set('Cookie', cookie).set('X-BaNCS-CSRF', result.body.csrf).send(body as object);
      const get = (path: string) => http.get(path).set('Host', host).set('Cookie', cookie);
      return { result, cookie, post, get };
    },
    async dispose() {
      await studio.close();
      if (studio.http.listening) await new Promise<void>(resolve => studio.http.close(() => resolve()));
      await rm(vault, { recursive: true, force: true });
    },
  };
}

describe('authenticated loopback API', () => {
  test('opens the existing D1 alias after storage approval and retries a failed connection', async () => {
    const file = Buffer.from('       IDENTIFICATION DIVISION.\n');
    const fields = (...values: string[]) => Buffer.from(values.join('\0') + '\0');
    let available = false;
    const context = await setup(async ({ argv }) => {
      expect(argv.at(-2)).toBe('d1be');
      const list = argv.at(-1)!.includes('find -H');
      return { exitCode: available ? 0 : 255, stderr: Buffer.from(available ? '' : 'Permission denied'), truncated: false,
        stdout: list ? fields('f', String(file.length), '1700000000', '640', '1000', '1000', '1', 'OFFICE.cbl', 'V')
          : Buffer.concat([fields('81a0', String(file.length), '1700000000', '640', '1000', '1000', '1'), file]) };
    });
    try {
      const { post: live, get } = await context.login();
      expect((await get('/api/config')).body.mode).toBe('development');
      await live('/api/files/list', { server: 'd1be', path: 'src' }).expect(403);
      await live('/api/config/approve-storage', {}).expect(200);
      await live('/api/files/list', { server: 'd1be', path: 'src' }).expect(502);
      available = true;
      await live('/api/files/list', { server: 'd1be', path: 'src' }).expect(200);
      available = false;
      await live('/api/files/list', { server: 'd1be', path: 'src', refresh: true }).expect(502);
      available = true;
      await live('/api/config/enable-source-publishing', { path: '/outside' }).expect(409);
      const staged = await live('/api/config/enable-source-publishing', { path: '/fns/d1/r/src' }).expect(200);
      expect(staged.body.availability.d1be).not.toContain('remote.push');
      const restarted = await Settings.load(context.vault);
      expect(restarted.describe().availability.d1be).toContain('remote.push');
      expect(restarted.describe().availability.d2be).not.toContain('remote.push');
      expect(restarted.current().servers.d1be.plainFileWriteRoots).toEqual(['/fns/d1/r/src']);
      const checkout = await live('/api/workspace/checkout', { server: 'd1be', path: 'src/OFFICE.cbl' }).expect(200);
      const id = checkout.body.id;
      const detail = await live('/api/workspace/detail', { id }).expect(200);
      await live('/api/workspace/save', { id, text: detail.body.text + '      * edit', expectedHash: detail.body.localHash }).expect(200);
      expect((await Settings.load(context.vault)).current().mode).toBe('development');
      await live('/api/environment', { environment: 'simulation' }).expect(404);
      expect((await get('/api/workspace')).body).toHaveLength(1);
    } finally { await context.dispose(); }
  });

  test('upgrades an older vault while preserving its profiles and staged settings', async () => {
    const vault = await mkdtemp(join(tmpdir(), 'bancs-upgrade-'));
    try {
      const legacy = defaultConfig();
      legacy.mode = 'simulation';
      legacy.servers.d1be.alias = 'office-d1';
      await writeFile(join(vault, 'config.json'), JSON.stringify(legacy));
      const settings = await Settings.load(vault);
      expect(settings.current()).toMatchObject({ mode: 'development', storageApproved: false, servers: { d1be: { alias: 'office-d1' } } });
      await settings.updateAlias({ server: 'd1be', name: 'work', path: '/fns/d1/r/src' });
      await settings.approveStorage();
      expect(settings.current().servers.d1be.aliases.work).toBeUndefined();
      expect(settings.describe().availability.d2be).not.toContain('workspace.edit');
      await expect(settings.update({ mode: 'simulation', storageApproved: true, enabled: [] })).rejects.toThrow();
      const restarted = await Settings.load(vault);
      expect(restarted.current().storageApproved).toBe(true);
      expect(restarted.current().servers.d1be.aliases.work).toBe('/fns/d1/r/src');
    } finally { await rm(vault, { recursive: true, force: true }); }
  });

  test('recovers a legacy lock and a force-terminated owner without manual cleanup', async () => {
    const vault = await mkdtemp(join(tmpdir(), 'bancs-restart-'));
    const script = "import {lockVault} from './server/vault.ts'; await lockVault(process.argv[1]); console.log('ready');";
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, vault], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('Lock owner exited early'); })]);
      await expect(lockVault(vault)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      await (await lockVault(vault))();
      await writeFile(join(vault, 'instance.lock'), JSON.stringify({ pid: child.pid }));
      await (await lockVault(vault))();
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await rm(vault, { recursive: true, force: true });
    }
  });
  test('requires host, session, write origin and CSRF, and consumes a launch secret once', async () => {
    const context = await setup();
    try {
      await context.httpRequests.get('/api/config').set('Host', 'attacker.invalid').expect(403);
      await context.httpRequests.get('/api/config').set('Host', host).expect(401);
      const { result, post, cookie, get } = await context.login();
      expect(result.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Strict/);
      await get('/api/config').expect(200);
      await context.httpRequests.post('/api/session/bootstrap').set('Host', host).set('Origin', origin).send({ secret: context.launchSecret }).expect(401);
      await context.httpRequests.post('/api/files/list').set('Host', host).set('Cookie', cookie).set('Origin', 'https://other.invalid')
        .set('X-BaNCS-CSRF', result.body.csrf).send({ server: 'd1be', path: 'src' }).expect(403);
      await context.httpRequests.post('/api/files/list').set('Host', host).set('Cookie', cookie).set('Origin', origin)
        .send({ server: 'd1be', path: 'src' }).expect(403);
      await post('/api/files/list', { server: 'unknown', path: 'src' }).expect(400);
      await post('/api/files/list', { server: 'd1be', path: '/fns/d1/r/src/../../outside' }).expect(403);
      await post('/api/files/list', { server: 'd1be', path: 'src' }).expect(200);
    } finally { await context.dispose(); }
  });

  test('rejects unauthenticated WebSocket upgrades and accepts the local authenticated session', async () => {
    const context = await setup();
    try {
      const { cookie } = await context.login();
      await new Promise<void>(resolve => { context.http.listen(0, '127.0.0.1', resolve); });
      const address = context.http.address();
      if (!address || typeof address === 'string') throw new Error('Loopback address unavailable');
      const url = `ws://127.0.0.1:${address.port}/events`;
      async function handshake(authenticated: boolean) {
        const socket = new WebSocket(url, { headers: { Host: host, Origin: origin, ...(authenticated ? { Cookie: cookie } : {}) } });
        return new Promise<number>((resolve, reject) => {
          socket.once('open', () => { socket.close(); resolve(101); });
          socket.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode ?? 0); });
          socket.once('error', reject);
        });
      }
      expect(await handshake(false)).toBe(403);
      expect(await handshake(true)).toBe(101);
    } finally { await context.dispose(); }
  });

  test('checks D2 rights at the API and reviews the exact D1 source through verified simulation replacement', async () => {
    const context = await setup();
    try {
      const { post, get } = await context.login();
      const part = 'src/ACCTDEMO.cbl';
      await post('/api/workspace/checkout', { server: 'd2be', path: part }).expect(403);
      await post('/api/operations/prepare', { server: 'd2be', kind: 'compile', path: part }).expect(403);
      const listed = await post('/api/files/list', { server: 'd1be', path: 'src' }).expect(200);
      const path = listed.body.entries.find((entry: { name: string }) => entry.name === 'ACCTDEMO.cbl').path;
      const checkout = await post('/api/workspace/checkout', { server: 'd1be', path }).expect(200);
      const id = checkout.body.id;
      const loaded = await post('/api/workspace/detail', { id }).expect(200);
      const edited = loaded.body.text + '\n      * API TEST';
      await post('/api/workspace/save', { id, expectedHash: loaded.body.localHash, text: edited }).expect(200);
      const review = await post('/api/push/prepare', { id, description: 'Synthetic acceptance test' }).expect(200);
      expect(review.body.patch).toContain('API TEST');
      await post('/api/push/confirm', { token: review.body.token }).expect(200);
      await post('/api/push/confirm', { token: review.body.token }).expect(response => expect(response.status).toBeGreaterThanOrEqual(400));
      const fetched = await post('/api/files/read', { server: 'd1be', path }).expect(200);
      expect(fetched.body.source.text).toBe(edited);
      const history = await get(`/api/history?id=${id}`).expect(200);
      expect(history.body.pushes).toHaveLength(1);
    } finally { await context.dispose(); }
  });

  test('refuses a second writer to the same vault', async () => {
    const path = await mkdtemp(join(tmpdir(), 'bancs-lock-'));
    const release = await lockVault(path);
    try { await expect(lockVault(path)).rejects.toMatchObject({ code: 'VAULT_LOCKED' }); }
    finally { await release(); await rm(path, { recursive: true, force: true }); }
  });

  test('stages shortcuts, clears schema data and rejects the retired scenario endpoint', async () => {
    const context = await setup();
    try {
      const { post, get } = await context.login();
      await post('/api/config/aliases', { server: 'd1be', name: 'scratch', path: '/outside' }).expect(400);
      const config = await post('/api/config/aliases', { server: 'd1be', name: 'scratch', path: '/fns/d1/r/src' }).expect(200);
      expect(config.body.pendingAliases.d1be.scratch).toBe('/fns/d1/r/src');
      expect(config.body.servers.d1be.aliases.scratch).toBeUndefined();
      expect(config.body.requiresRestart).toBe(true);
      await post('/api/simulation/scenario', { scenario: 'authentication-failure' }).expect(404);
      await post('/api/diagnostics/remote', { server: 'd1be' }).expect(200);
      const schema = await post('/api/schema/sync', { server: 'd1be' }).expect(200);
      expect(schema.body.entries.length).toBeGreaterThan(0);
      await post('/api/vault/clear-cache', { server: 'd1be', scope: 'schema' }).expect(200);
      const cleared = await post('/api/schema/list', { server: 'd1be' }).expect(200);
      expect(cleared.body.entries).toEqual([]);
      const latest = await get('/api/config').expect(200);
      expect(latest.body.availability.d2be).not.toContain('compiler.execute');
    } finally { await context.dispose(); }
  });

  test('disables a trusted live configuration without dispatching SSH', async () => {
    const context = await setup();
    try {
      const { post } = await context.login();
      await post('/api/config', { mode: 'read-only', storageApproved: false, enabled: ['remote.list'] }).expect(400);
      await post('/api/config', { mode: 'read-only', storageApproved: true, enabled: ['remote.list', 'remote.push'] }).expect(200);
      const live = await createStudio(await Settings.load(context.vault), host);
      live.app.use(apiErrors);
      const calls = request(live.app);
      const auth = await calls.post('/api/session/bootstrap').set('Host', host).set('Origin', origin)
        .send({ secret: live.launchSecret }).expect(200);
      const action = (route: string, payload: object) => calls.post(route).set('Host', host).set('Origin', origin)
        .set('Cookie', auth.headers['set-cookie'][0].split(';')[0]).set('X-BaNCS-CSRF', auth.body.csrf).send(payload);
      try {
        await action('/api/simulation/scenario', { scenario: 'authentication-failure' }).expect(404);
        await action('/api/config/disable-live', {}).expect(200);
        await action('/api/diagnostics/remote', { server: 'd1be' }).expect(403);
        await action('/api/files/list', { server: 'd1be', path: 'src' }).expect(403);
      } finally { await live.close(); }
    } finally { await context.dispose(); }
  });
});
