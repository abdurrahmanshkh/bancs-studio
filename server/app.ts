import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { capabilityAllowed, customAliasSchema, requireCapability, serverId, settingsSchema } from '../shared/config.js';
import { simulationFailures } from '../shared/options.js';
import { AppError } from '../shared/contracts.js';
import type { StudioEvent } from '../shared/contracts.js';
import { Operations } from './operations.js';
import { resolveRemotePath, translateRemotePath } from './paths.js';
import { OpenSshAdapter, SimulationAdapter } from './remote.js';
import type { RemoteAdapter, RemoteListing } from './remote.js';
import type { SshTransport } from './openssh.js';
import { clientSecurity } from './session.js';
import { Settings } from './settings.js';
import { decodeSource } from './source.js';
import { Workspace } from './workspace.js';
import { localTools } from './system.js';

const pathInput = z.string().min(1).max(4096);
const serverPath = z.object({ server: serverId, path: pathInput, base: pathInput.optional() }).strict();
const queryText = z.string().max(64 * 1024);
const editText = z.string().max(16 * 1024 * 1024);
const identifier = z.string().min(1).max(128);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const encoding = z.enum(['utf8', 'utf16le', 'utf16be', 'latin1', 'windows1252']);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sourceProfile = z.enum(['fixed', 'extended', 'free', 'copybook', 'pco', 'sql', 'cat', 'card', 'plain']);
const workspaceDiffInput = z.object({
  id: identifier,
  mode: z.enum(['baseline-local', 'remote-local', 'baseline-remote', 'd2-local', 'd2-d1',
    'revision-local', 'revision-remote', 'revision-revision']).optional(),
  leftRevision: identifier.optional(),
  rightRevision: identifier.optional(),
}).strict();
const operationInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('compile'), server: serverId, path: pathInput, revision: identifier.optional() }).strict(),
  z.object({ kind: z.literal('batch'), server: serverId, path: pathInput }).strict(),
  z.object({ kind: z.literal('restart'), server: serverId, reason: z.string().min(1).max(500) }).strict(),
  z.object({ kind: z.literal('frontendStart'), server: serverId }).strict(),
  z.object({ kind: z.literal('status'), server: serverId }).strict(),
  z.object({ kind: z.literal('sql'), server: serverId, sql: queryText }).strict(),
]);

export async function createStudio(settings: Settings, host: string, transport?: SshTransport) {
  const app = express();
  app.disable('x-powered-by');
  const http = createServer(app);
  http.requestTimeout = 30_000;
  http.headersTimeout = 10_000;
  const security = clientSecurity(host);
  const webSocket = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false });
  http.on('upgrade', (req, socket, head) => {
    if (!security.allowUpgrade(req) || webSocket.clients.size >= 12) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    webSocket.handleUpgrade(req, socket, head, connection => {
      connection.on('error', () => connection.terminate());
      connection.on('message', () => connection.close(1008, 'Client messages are unavailable.'));
    });
  });
  const emit = (event: StudioEvent) => {
    const payload = JSON.stringify(event);
    if (Buffer.byteLength(payload) > 256 * 1024) return;
    for (const socket of webSocket.clients) {
      if (socket.bufferedAmount > 1024 * 1024) socket.close(1013, 'Refresh state.');
      else if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    }
  };
  const config = settings.current;
  let adapter: RemoteAdapter = config().mode === 'simulation'
    ? new SimulationAdapter(config(), join(settings.vault, 'simulation'))
    : new OpenSshAdapter(config(), transport, () => config().storageApproved);
  const workspace = new Workspace(settings.vault, config, () => adapter, emit);
  await workspace.init();
  const operations = new Operations(settings.vault, config, () => adapter, emit);
  await operations.ready;
  const directoryCache = new Map<string, { value: RemoteListing; time: number }>();
  let remoteRequests = 0;
  let bulkRequests = 0;
  async function bounded<T>(fn: () => Promise<T>, bulk = false) {
    if (remoteRequests >= 4 || (bulk && bulkRequests >= 1)) throw new AppError('The remote queue is busy. Wait for the current request to finish.', 429);
    remoteRequests += 1;
    if (bulk) bulkRequests += 1;
    try { return await fn(); } finally { remoteRequests -= 1; if (bulk) bulkRequests -= 1; }
  }
  const pathOf = (input: z.infer<typeof serverPath>) => resolveRemotePath(config().servers[input.server], input.path, input.base);
  app.use(security.router);
  let switching = false;
  let activeRequests = 0;
  let generation = 0;
  app.use('/api', (_req, res, next) => { res.locals.generation = generation; next(); });
  app.use('/api', express.json({ limit: '20mb' }));
  app.use('/api', (_req, res, next) => {
    if (switching || res.locals.generation !== generation) throw new AppError('The environment is switching. Retry in a moment.', 409);
    next();
  });
  function route(method: 'get' | 'post', path: string, handler: (req: Request, res: Response) => unknown) {
    app[method](path, async (req, res) => {
      activeRequests++;
      try { await handler(req, res); } finally { activeRequests--; }
    });
  }
  app.post('/api/environment', async (req, res) => {
    const { environment } = z.object({ environment: z.enum(['simulation', 'd1be']) }).strict().parse(req.body);
    if (activeRequests || operations.busy) throw new AppError('An operation is in progress. Switch environments when it finishes.', 409);
    switching = true;
    try {
      const live = environment === 'd1be';
      const preset = settings.editingPreset(live);
      const next = live ? new OpenSshAdapter(preset, transport) : new SimulationAdapter(preset, join(settings.vault, 'simulation'));
      const source = preset.servers.d1be.aliases.src ?? preset.servers.d1be.home;
      const listing = live ? await next.list('d1be', source) : null;
      await settings.activate(preset);
      adapter = live ? new OpenSshAdapter(preset, transport, () => config().storageApproved) : next;
      directoryCache.clear();
      if (listing) directoryCache.set('d1be:' + source, { value: listing, time: Date.now() });
      generation++;
      security.refreshTokens();
      res.json(settings.describe());
      emit({ type: 'CONFIG_UPDATED', environmentChanged: true });
    } finally { switching = false; }
  });
  route('get', '/api/config', (_req, res) => res.json(settings.describe()));
  route('post', '/api/config', async (req, res) => {
    res.json(await settings.update(settingsSchema.parse(req.body)));
    emit({ type: 'CONFIG_UPDATED' });
  });
  route('post', '/api/config/aliases', async (req, res) => {
    res.json(await settings.updateAlias(customAliasSchema.parse(req.body)));
    emit({ type: 'CONFIG_UPDATED' });
  });
  route('post', '/api/simulation/scenario', (req, res) => {
    if (!(adapter instanceof SimulationAdapter)) throw new AppError('Scenarios are available only in simulation mode.', 403);
    const { scenario } = z.object({ scenario: z.enum(simulationFailures) }).strict().parse(req.body);
    adapter.failNext(scenario);
    res.json({ scenario });
  });
  route('post', '/api/config/disable-live', async (_req, res) => {
    res.json(await settings.update({ mode: 'simulation', enabled: [], storageApproved: false }, true));
    emit({ type: 'CONFIG_UPDATED' });
  });
  route('post', '/api/vault/clear-cache', async (req, res) => {
    const { server, scope } = z.object({ server: serverId, scope: z.enum(['explorer', 'schema', 'query-history']) }).strict().parse(req.body);
    if (scope === 'schema') await operations.schema.clear(server);
    else if (scope === 'query-history') operations.clearQueryHistory();
    else for (const key of directoryCache.keys()) if (key.startsWith(server + ':')) directoryCache.delete(key);
    res.json({ cleared: scope, server });
  });
  route('get', '/api/diagnostics/local', async (_req, res) => res.json(await localTools(settings.vault, config().codePath)));
  route('post', '/api/diagnostics/remote', async (req, res) => {
    const { server } = z.object({ server: serverId }).strict().parse(req.body);
    requireCapability(config(), server, 'remote.list');
    const diagnostics = await bounded(() => adapter.diagnostics(server));
    emit({ type: 'CONNECTION_STATE_CHANGED', server, connected: diagnostics.connected });
    res.json(diagnostics);
  });

  route('post', '/api/files/list', async (req, res) => {
    const input = serverPath.extend({ refresh: z.boolean().optional() }).parse(req.body);
    requireCapability(config(), input.server, 'remote.list');
    const path = pathOf(input);
    const key = `${input.server}:${path}`;
    const cache = directoryCache.get(key);
    if (!input.refresh && cache && Date.now() - cache.time < 10_000) {
      res.json({ ...cache.value, cached: true, stale: false, observedAt: cache.time });
      return;
    }
    try {
      const value = await bounded(() => adapter.list(input.server, path));
      const time = Date.now();
      if (directoryCache.size >= 256) directoryCache.delete(directoryCache.keys().next().value!);
      directoryCache.set(key, { value, time });
      res.json({ ...value, cached: false, stale: false, observedAt: time });
    } catch (error) {
      if (!cache) throw error;
      res.json({ ...cache.value, cached: true, stale: true, observedAt: cache.time });
    }
  });
  route('post', '/api/files/read', async (req, res) => {
    const input = serverPath.extend({ encoding: encoding.optional(), offset: z.number().int().nonnegative().optional() }).parse(req.body);
    requireCapability(config(), input.server, 'remote.read');
    const value = await bounded(() => adapter.read(input.server, pathOf(input), { offset: input.offset, limit: 512 * 1024 }));
    let source = null;
    try { source = decodeSource(value.bytes, input.encoding); }
    catch (error) { if (!(error instanceof AppError)) throw error; }
    res.json({ entry: value.entry, truncated: value.truncated, source });
  });
  route('post', '/api/files/download', async (req, res) => {
    const input = serverPath.parse(req.body);
    requireCapability(config(), input.server, 'remote.download');
    const value = await bounded(() => adapter.read(input.server, pathOf(input)));
    if (value.truncated) throw new AppError('The file exceeds the configured transfer limit.', 413);
    res.attachment(value.entry.name).type('application/octet-stream').send(value.bytes);
  });
  route('post', '/api/files/search', async (req, res) => {
    const input = serverPath.extend({ text: z.string().min(1).max(300), kind: z.enum(['name', 'content']),
      caseSensitive: z.boolean().optional(), wholeWord: z.boolean().optional(), regex: z.boolean().optional(),
      extensions: z.array(z.string().max(12)).max(12).optional(),
    }).parse(req.body);
    requireCapability(config(), input.server, 'remote.search');
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    res.json(await bounded(() => adapter.search(input.server, pathOf(input), { ...input, limit: 160 }, controller.signal), true));
  });
  route('post', '/api/files/compare', async (req, res) => {
    const input = serverPath.parse(req.body);
    const target = input.server === 'd1be' ? 'd2be' : 'd1be';
    requireCapability(config(), input.server, 'remote.list');
    requireCapability(config(), target, 'remote.list');
    const firstPath = pathOf(input);
    const otherPath = translateRemotePath(config(), input.server, target, firstPath);
    const first = await bounded(() => adapter.stat(input.server, firstPath));
    if (first.type === 'directory') {
      const [left, right] = await Promise.all([
        bounded(() => adapter.list(input.server, firstPath)), bounded(() => adapter.list(target, otherPath)),
      ]);
      const a = new Map(left.entries.map(entry => [entry.name, entry]));
      const b = new Map(right.entries.map(entry => [entry.name, entry]));
      const canVerify = capabilityAllowed(config(), input.server, 'remote.read') && capabilityAllowed(config(), target, 'remote.read');
      let compared = 0;
      const entries = [];
      for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        const primary = a.get(name);
        const secondary = b.get(name);
        let status = !primary ? 'Target only' : !secondary ? 'Source only' :
          primary.type !== secondary.type ? 'Different entry types' : primary.type === 'directory' ? 'Directory in both regions' :
            primary.size !== secondary.size ? 'Different sizes' : 'Matching type and size';
        if (canVerify && compared < 24 && primary?.type === 'file' && secondary?.type === 'file'
          && primary.size === secondary.size && primary.size <= 128 * 1024) {
          compared += 1;
          try {
            requireCapability(config(), input.server, 'remote.read');
            requireCapability(config(), target, 'remote.read');
            const [leftFile, rightFile] = await Promise.all([
              bounded(() => adapter.read(input.server, primary.path, { limit: 128 * 1024 })),
              bounded(() => adapter.read(target, secondary.path, { limit: 128 * 1024 })),
            ]);
            if (!leftFile.truncated && !rightFile.truncated) status = digest(leftFile.bytes) === digest(rightFile.bytes) ? 'Same bytes' : 'Different bytes';
          } catch { status = 'Byte verification unavailable'; }
        }
        entries.push({ name, status });
      }
      res.json({ kind: 'directory', left: firstPath, right: otherPath, truncated: left.truncated || right.truncated, entries });
      return;
    }
    requireCapability(config(), input.server, 'remote.read');
    requireCapability(config(), target, 'remote.read');
    const [left, right] = await Promise.all([
      bounded(() => adapter.read(input.server, firstPath)), bounded(() => adapter.read(target, otherPath)),
    ]);
    if (left.truncated || right.truncated) throw new AppError('One version exceeds the comparison limit.', 413);
    res.json({ kind: 'file', left: firstPath, right: otherPath, leftText: decodeSource(left.bytes).text,
      rightText: decodeSource(right.bytes).text, equal: digest(left.bytes) === digest(right.bytes) });
  });

  route('get', '/api/workspace', async (_req, res) => res.json(await workspace.list()));
  route('post', '/api/workspace/checkout', async (req, res) => {
    const input = serverPath.extend({
      encoding: encoding.optional(), changeSetId: identifier.optional(), profile: sourceProfile.optional(), open: z.boolean().optional(),
    }).parse(req.body);
    res.json(await bounded(() => workspace.checkout(input.server, pathOf(input), input)));
  });
  route('post', '/api/workspace/detail', async (req, res) => {
    const { id, fresh } = z.object({ id: identifier, fresh: z.boolean().optional() }).strict().parse(req.body);
    res.json(await (fresh ? bounded(() => workspace.detail(id, true)) : workspace.detail(id)));
  });
  route('post', '/api/workspace/save', async (req, res) => {
    const input = z.object({ id: identifier, text: editText, expectedHash: hash, normalizeLf: z.boolean().optional() }).strict().parse(req.body);
    res.json(await workspace.save(input.id, input.text, input.expectedHash, input.normalizeLf));
  });
  route('post', '/api/workspace/open', async (req, res) => {
    const input = z.object({ id: identifier, line: z.number().int().positive().optional(), column: z.number().int().positive().optional() }).strict().parse(req.body);
    res.json(await workspace.open(input.id, input.line, input.column));
  });
  route('post', '/api/workspace/open-folder', async (_req, res) => {
    res.json(await workspace.openWorkspace());
  });
  route('post', '/api/workspace/open-diff', async (req, res) => {
    const input = workspaceDiffInput.parse(req.body);
    res.json(await bounded(() => workspace.openDiff(input.id, input.mode, input.leftRevision, input.rightRevision)));
  });
  route('post', '/api/workspace/diff', async (req, res) => {
    const input = workspaceDiffInput.parse(req.body);
    res.json(await bounded(() => workspace.diff(input.id, input.mode, input.leftRevision, input.rightRevision)));
  });
  route('post', '/api/push/prepare', async (req, res) => {
    const input = z.object({ id: identifier, description: z.string().min(1).max(500), changeSetId: identifier.optional(),
      normalizeLf: z.boolean().optional(), rollbackRevision: identifier.optional() }).strict().parse(req.body);
    res.json(await bounded(() => workspace.review(input.id, input)));
  });
  route('post', '/api/push/confirm', async (req, res) => {
    const { token } = z.object({ token: hash }).strict().parse(req.body);
    try {
      res.json(await bounded(() => workspace.confirm(token)));
    } finally {
      directoryCache.clear();
    }
  });
  route('post', '/api/push/queue/prepare', async (req, res) => {
    const input = z.object({ ids: z.array(hash).min(1).max(10), description: z.string().min(1).max(500),
      changeSetId: identifier.optional(), normalizeLf: z.boolean().optional() }).strict().parse(req.body);
    res.json(await bounded(() => workspace.reviewQueue(input.ids, input), true));
  });
  route('post', '/api/push/queue/confirm', async (req, res) => {
    const { token } = z.object({ token: hash }).strict().parse(req.body);
    try {
      res.json(await bounded(() => workspace.confirmQueue(token), true));
    } finally {
      directoryCache.clear();
    }
  });
  route('get', '/api/recovery', async (_req, res) => res.json(await workspace.operations()));
  route('post', '/api/recovery', async (req, res) => {
    const { id } = z.object({ id: identifier }).strict().parse(req.body);
    res.json(await bounded(() => workspace.reconcile(id)));
  });
  route('get', '/api/history', async (req, res) => res.json(await workspace.history(identifier.optional().parse(req.query.id))));
  route('post', '/api/history/restore', async (req, res) => {
    const input = z.object({ id: identifier, revision: identifier, expectedHash: hash.nullable() }).strict().parse(req.body);
    res.json(await workspace.restore(input.id, input.revision, input.expectedHash));
  });
  route('post', '/api/workspace/merge', async (req, res) => {
    const { id } = z.object({ id: identifier }).strict().parse(req.body);
    res.json(await bounded(() => workspace.previewMerge(id)));
  });
  route('post', '/api/workspace/rebase', async (req, res) => {
    const input = z.object({ id: identifier, remoteHash: hash, localHash: hash, text: editText }).strict().parse(req.body);
    res.json(await bounded(() => workspace.rebase(input.id, input)));
  });
  route('post', '/api/workspace/tag', async (req, res) => {
    const input = z.object({ id: identifier, tag: z.string().min(1).max(8),
      lines: z.array(z.number().int().positive()).max(1000).optional(), expectedHash: hash.optional() }).strict().parse(req.body);
    res.json(await (input.expectedHash ? workspace.applyTag(input.id, input.tag, input.lines, input.expectedHash)
      : workspace.previewTag(input.id, input.tag, input.lines)));
  });
  route('get', '/api/changesets', async (_req, res) => res.json(await workspace.listChangeSets()));
  route('post', '/api/changesets', async (req, res) => {
    const input = z.object({ id: identifier.optional(), name: z.string().min(1).max(120),
      description: z.string().max(4000).optional(), ticket: z.string().max(120).optional(),
      notes: z.string().max(4000).optional(), fileIds: z.array(identifier).max(1000).optional(), archived: z.boolean().optional() }).strict().parse(req.body);
    res.json(await workspace.updateChangeSet(input));
  });

  route('get', '/api/operations', async (_req, res) => res.json(await operations.list()));
  route('get', '/api/operations/:id', async (req, res) => res.json(await operations.get(identifier.parse(req.params.id))));
  route('post', '/api/operations/start', async (req, res) => res.json(await operations.start(operationInput.parse(req.body))));
  route('post', '/api/operations/prepare', async (req, res) => res.json(await bounded(() => operations.prepare(operationInput.parse(req.body)))));
  route('post', '/api/operations/confirm', async (req, res) => {
    const { token, phrase } = z.object({ token: identifier, phrase: z.string().max(500) }).strict().parse(req.body);
    res.json(await operations.confirm(token, phrase));
  });
  route('post', '/api/operations/cancel', async (req, res) => {
    const { id } = z.object({ id: identifier }).strict().parse(req.body);
    res.json(await operations.cancel(id) ?? { cancelled: true });
  });
  route('post', '/api/operations/acknowledge', async (req, res) => {
    const { id, reason } = z.object({ id: identifier, reason: z.string().min(1).max(500) }).strict().parse(req.body);
    res.json(await operations.acknowledge(id, reason));
  });
  route('post', '/api/batch', async (req, res) => {
    const { server } = z.object({ server: serverId }).strict().parse(req.body);
    res.json(await bounded(() => operations.jobs(server)));
  });
  route('post', '/api/logs', async (req, res) => {
    const input = serverPath.extend({ lines: z.number().int().positive().max(2000).optional(),
      direction: z.enum(['head', 'tail']).optional() }).parse(req.body);
    res.json(await bounded(() => operations.logs(input.server, pathOf(input), input)));
  });
  route('post', '/api/schema/list', async (req, res) => {
    const { server } = z.object({ server: serverId }).strict().parse(req.body);
    res.json(await operations.schema.list(server));
  });
  route('post', '/api/schema/sync', async (req, res) => {
    const { server } = z.object({ server: serverId }).strict().parse(req.body);
    res.json(await bounded(() => operations.schema.sync(server), true));
  });
  route('post', '/api/schema/ddl', async (req, res) => {
    const input = serverPath.parse(req.body);
    res.json(await bounded(() => operations.schema.ddl(input.server, pathOf(input))));
  });
  route('get', '/api/sql/favourites', async (_req, res) => res.json(await operations.favourites.list()));
  route('post', '/api/sql/favourites', async (req, res) => {
    const input = z.object({ name: z.string().min(1).max(120), sql: queryText, id: identifier.optional(), category: z.string().max(80).optional() }).strict().parse(req.body);
    res.json(await operations.favourites.save(input));
  });
  route('post', '/api/sql/favourites/remove', async (req, res) => {
    const { id } = z.object({ id: identifier }).strict().parse(req.body);
    await operations.favourites.remove(id);
    res.json({ removed: true });
  });
  route('get', '/api/sql/history', (_req, res) => res.json(operations.queryHistory));
  app.use('/api', (_req, _res, next) => next(new AppError('Endpoint unavailable.', 404, 'NOT_FOUND')));
  return { app, http, launchSecret: security.secret, workspace, close: async () => {
    for (const socket of webSocket.clients) socket.terminate();
    webSocket.close();
    await operations.close();
    await workspace.close();
  } };
}

export function apiErrors(error: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) { next(error); return; }
  if (error instanceof z.ZodError) {
    res.status(400).json({ code: 'BAD_INPUT', error: `Invalid input at ${error.issues[0]?.path.join('.') || 'request'}.` });
  } else if (error instanceof AppError) {
    res.status(error.status).json({ error: error.message, code: error.code });
  } else if ((error as { type?: string })?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request exceeds the local size limit.', code: 'TOO_LARGE' });
  } else if ((error as { type?: string })?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON request.', code: 'BAD_JSON' });
  } else if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
    res.status(507).json({ error: 'The local vault is out of disk space.', code: 'VAULT_FULL' });
  } else {
    res.status(500).json({ error: 'The local operation failed. Check the vault and configuration.', code: 'LOCAL_FAILURE' });
  }
}
