import posix from 'node:path/posix';
import type { Config, ServerConfig, ServerId } from '../shared/config.js';
import { AppError } from '../shared/contracts.js';

const controls = /[\x00-\x1f\x7f]/u; // eslint-disable-line no-control-regex

export function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(root === '/' ? '/' : `${root}/`);
}

export function validRemoteName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !controls.test(name);
}

function deny(message: string): never {
  throw new AppError(message, 403, 'PATH_DENIED');
}

function clean(input: string, root: string): string {
  if (!isWithin(root, input)) deny('Path is outside configured roots.');
  const relative = input === root ? '' : input.slice(root === '/' ? 1 : root.length + 1);
  const parts: string[] = [];
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) deny('Path traversal would leave the configured root.');
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length ? posix.join(root, ...parts) : root;
}

export function resolveRemotePath(config: ServerConfig, input: string, base = config.home): string {
  if (typeof input !== 'string' || controls.test(input) || input.length > 4096 || Buffer.from(input).toString('utf8') !== input) {
    deny('Unsupported remote path.');
  }
  if (!input) input = config.home;
  const aliases: Record<string, string | undefined> = {
    '$cat': config.aliases.cat, '$spool': config.aliases.spool, '$data': config.aliases.data,
    sysout: config.aliases.out, 'data/file': config.aliases.file, ...config.aliases, '~': config.home,
  };
  const alias = input.startsWith('/') ? undefined : Object.keys(aliases)
    .sort((a, b) => b.length - a.length).find((key) => aliases[key] && isWithin(key, input));
  const absolute = alias
    ? `${aliases[alias]}${input.slice(alias.length)}`
    : input.startsWith('/') ? input : `${base === '/' ? '' : base}/${input}`;
  if (!absolute.startsWith('/') || absolute.startsWith('//')) deny('Expected a POSIX absolute path.');
  const roots = config.allowedRoots.map((root) => posix.normalize(root).replace(/\/$/u, '') || '/')
    .sort((a, b) => b.length - a.length);
  const root = roots.find((item) => isWithin(item, absolute));
  if (!root) deny('Path is outside configured roots.');
  return clean(absolute, root);
}

export function translateRemotePath(config: Config, source: ServerId, target: ServerId, input: string): string {
  if ((source !== 'd1be' && source !== 'd2be') || (target !== 'd1be' && target !== 'd2be')) {
    deny('Region translation is only available between backend environments.');
  }
  const from = config.servers[source];
  const to = config.servers[target];
  const path = resolveRemotePath(from, input);
  if (!isWithin(from.root, path)) deny('Path is outside the configured region root.');
  const relative = posix.relative(from.root, path);
  return resolveRemotePath(to, posix.join(to.root, relative));
}
