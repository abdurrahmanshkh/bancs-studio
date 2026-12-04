import { z } from 'zod';
import { AppError } from './contracts.js';
import { capabilities, modes, serverIds } from './options.js';
import type { Capability, ServerId } from './options.js';
export { capabilities, modes, serverIds, shortcutNames } from './options.js';
export type { Capability, ServerId } from './options.js';
export const serverId = z.enum(serverIds);

const noControls = (value: string) => !Array.from(value).some(character => character < ' ' || character === '\u007f');
const absolutePosix = z.string().max(1024).refine(
  value => value.startsWith('/') && noControls(value) && !value.includes('\\')
    && (value === '/' || value.slice(1).split('/').every(part => part && part !== '.' && part !== '..')),
  'Configured paths must be absolute POSIX paths without dot segments',
);
const sshAlias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).refine(alias => !/^(d[12]fe-start)$/i.test(alias));
const command = z.string().min(1).max(4000).refine(noControls);
export const aliasName = z.string().max(80).regex(/^[A-Za-z0-9_][A-Za-z0-9_/-]*$/)
  .refine(value => value.split('/').every(Boolean) && !['__proto__', 'constructor', 'prototype'].includes(value));
export const customAliasSchema = z.object({ server: serverId, name: aliasName, path: absolutePosix.nullable() }).strict();
export const serverConfigSchema = z.object({
  alias: sshAlias, name: z.string().min(1).max(80),
  root: absolutePosix, home: absolutePosix, allowedRoots: z.array(absolutePosix).min(1).max(64),
  aliases: z.record(z.string().min(1).max(80), absolutePosix),
  logRoots: z.array(absolutePosix).max(64),
  timeoutMs: z.number().int().min(500).max(300000), maxBytes: z.number().int().min(1024).max(16 * 1024 * 1024),
  profile: z.enum(['none', 'login']), transfer: z.enum(['sftp', 'legacy']),
  commands: z.partialRecord(z.enum(['compile', 'db2', 'batch', 'restart', 'frontendStart', 'status']), command).optional(),
  plainFileWriteRoots: z.array(absolutePosix).max(16).optional(),
  dbReadOnlyVerified: z.boolean().optional(),
}).refine(server => [server.home, server.root, ...Object.values(server.aliases), ...server.logRoots, ...(server.plainFileWriteRoots ?? [])].every(
  path => server.allowedRoots.some(root => root === '/' || path === root || path.startsWith(root + '/')),
), 'Home, region root, aliases and log roots must be within an allowed root');
export type ServerConfig = z.infer<typeof serverConfigSchema>;
export const defaultRetention = { schemaIndex: true, simulationSqlHistory: true };
export const settingsSchema = z.object({
  mode: z.enum(modes), enabled: z.array(z.enum(capabilities)).max(capabilities.length), storageApproved: z.boolean(),
  retention: z.object({ schemaIndex: z.boolean(), simulationSqlHistory: z.boolean() }).strict().optional(),
}).strict();
export const configSchema = settingsSchema.extend({
  servers: z.object({ d1be: serverConfigSchema, d2be: serverConfigSchema, d1fe: serverConfigSchema, d2fe: serverConfigSchema }),
  codePath: z.string().min(1).max(1024).optional(),
}).strict().refine(config => new Set(Object.values(config.servers).map(server => server.alias.toLowerCase())).size === serverIds.length,
  'Each server profile must use a distinct SSH alias');
export type Config = z.infer<typeof configSchema>;

export function defaultConfig(): Config {
  const backend = (region: 'd1' | 'd2'): ServerConfig => {
    const root = `/fns/${region}/r`;
    const aliases = Object.fromEntries(Object.entries({
      home: 'home', src: 'src', sql: 'sql', mis: 'src/LIBRYMIS', pco: 'dbdb2/pco',
      card: 'inst/001/card', cat: 'cat', spool: 'inst/001/spool', out: 'inst/001/sysout',
      data: 'inst/001/data', file: 'inst/001/data/file',
    }).map(([alias, path]) => [alias, `${root}/${path}`]));
    return {
      alias: `${region}be`, ...(region === 'd1' ? { commands: { compile: 'compilecob', restart: 'ks' } } : {}), name: `${region.toUpperCase()} Backend`, root, home: aliases.home,
      aliases, allowedRoots: [root], logRoots: [aliases.spool, aliases.out],
      timeoutMs: 15000, maxBytes: 4 * 1024 * 1024, profile: 'none', transfer: 'sftp',
    };
  };
  const frontend = (region: 'd1' | 'd2'): ServerConfig => {
    const root = `/fns/${region}/frontend`;
    return {
      alias: `${region}fe`, name: `${region.toUpperCase()} Frontend`, root, home: root,
      aliases: { home: root }, allowedRoots: [root], logRoots: [`${root}/logs`],
      timeoutMs: 15000, maxBytes: 4 * 1024 * 1024, profile: 'none', transfer: 'sftp',
    };
  };
  return { mode: 'development', enabled: ['remote.list', 'remote.read', 'remote.search', 'remote.download', 'workspace.checkout', 'workspace.edit', 'logs.read'], storageApproved: false, retention: { ...defaultRetention },
    servers: { d1be: backend('d1'), d2be: backend('d2'), d1fe: frontend('d1'), d2fe: frontend('d2') } };
}

const inspection: readonly Capability[] = ['remote.list', 'remote.read', 'remote.search', 'remote.download', 'logs.read', 'sql.read', 'frontend.status'];
const localWork: readonly Capability[] = ['workspace.checkout', 'workspace.edit'];
const operations: readonly Capability[] = ['backend.restart', 'frontend.start'];

export function capabilityAllowed(config: Config, server: ServerId, cap: Capability): boolean {
  if (!serverIds.includes(server) || !capabilities.includes(cap)) return false;
  const frontend = server === 'd1fe' || server === 'd2fe';
  if (frontend && !['logs.read', 'remote.list', 'remote.read', 'frontend.start', 'frontend.status'].includes(cap)) return false;
  if (!frontend && (cap === 'frontend.start' || cap === 'frontend.status')) return false;
  if (server === 'd2be' && !inspection.includes(cap)) return false;
  if (cap === 'sql.persistentSession' || cap === 'remote.create') return false;
  if (config.mode === 'simulation') return true;
  if (cap === 'remote.push' || cap === 'remote.rollback') {
    if (server !== 'd1be' || !config.servers.d1be.plainFileWriteRoots?.length || !config.enabled.includes('remote.push')) return false;
  }
  if (cap === 'sql.mutate') return false;
  if (!config.storageApproved || !config.enabled.includes(cap)) return false;
  if (cap === 'sql.read' && config.servers[server].dbReadOnlyVerified !== true) return false;
  if (config.mode === 'read-only' && !inspection.includes(cap) && !localWork.includes(cap)) return false;
  if (config.mode !== 'operations' && operations.includes(cap)) return false;
  return true;
}

export function requireCapability(config: Config, server: ServerId, cap: Capability): void {
  if (!capabilityAllowed(config, server, cap)) {
    throw new AppError(`${cap} is unavailable for ${server} in ${config.mode} mode.`, 403, 'CAPABILITY_DENIED');
  }
}
