import { AppError } from '../shared/contracts.js';
import type { ServerId } from '../shared/config.js';

export interface RemoteEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modifiedAt: string;
  permissions?: string;
  owner?: string;
  group?: string;
  links?: number;
}

export interface RemoteRead { entry: RemoteEntry; bytes: Buffer; truncated: boolean }
export interface RemoteListing { path: string; entries: RemoteEntry[]; truncated: boolean }
export interface RemoteDiagnostics {
  mode: 'simulation' | 'live';
  server: ServerId;
  connected: boolean;
  platform: string;
  homeAccessible: boolean;
  utilities: Record<string, boolean>;
  handlers: Partial<Record<RemoteAction, boolean>>;
  notes: string[];
}
export interface SearchQuery {
  text: string;
  kind?: 'name' | 'content';
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  extensions?: string[];
  exclude?: string[];
  limit?: number;
  depth?: number;
}
export interface SearchHit { path: string; line?: number; text: string }
export interface SearchResult { hits: SearchHit[]; truncated: boolean; scanned: number; source: 'live' | 'simulation' }
export type RemoteAction = 'compile' | 'db2' | 'batch' | 'restart' | 'frontendStart' | 'status';
export interface RemoteRunOptions {
  cwd?: string;
  args?: string[];
  input?: string;
  signal?: AbortSignal;
  onOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
}
export interface RemoteRunResult { exitCode: number; stdout: string; stderr: string; truncated: boolean }
export interface RemoteReadOptions { offset?: number; limit?: number; signal?: AbortSignal }
export interface Replacement { hash: string; entry: RemoteEntry }

export interface RemoteAdapter {
  readonly mode: 'simulation' | 'live';
  list(server: ServerId, path: string, signal?: AbortSignal): Promise<RemoteListing>;
  stat(server: ServerId, path: string): Promise<RemoteEntry>;
  read(server: ServerId, path: string, options?: RemoteReadOptions): Promise<RemoteRead>;
  diagnostics(server: ServerId): Promise<RemoteDiagnostics>;
  verifyReplacement?(server: ServerId, path: string, expected: Replacement): Promise<void>;
  replace(server: ServerId, path: string, candidate: Buffer, expected: Replacement): Promise<RemoteEntry>;
  search(server: ServerId, path: string, query: SearchQuery, signal?: AbortSignal): Promise<SearchResult>;
  run(server: ServerId, action: RemoteAction, options?: RemoteRunOptions): Promise<RemoteRunResult>;
}

export function readBounds(options: RemoteReadOptions | undefined, maximum: number) {
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? maximum;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new AppError('Invalid byte range.', 400, 'INVALID_RANGE');
  }
  return { offset, limit: Math.min(limit, maximum) };
}

export function runtimeScope(server: ServerId, action: RemoteAction): void {
  const backend = server === 'd1be' || server === 'd2be';
  const allowed = action === 'status'
    || (action === 'db2' && backend)
    || ((action === 'compile' || action === 'batch' || action === 'restart') && server === 'd1be')
    || (action === 'frontendStart' && !backend);
  if (!allowed) throw new AppError('This operation is unavailable on the selected server.', 403, 'CAPABILITY_DISABLED');
}

function safeRegex(text: string, flags: string): RegExp {
  // Support a bounded subset with no nested repetition, backreferences, or lookarounds.
  if (/[(){}]|\\[1-9]|(?:[+*?]){2}/u.test(text)) {
    throw new AppError('Regular expressions support character classes, anchors, alternation, and single quantifiers.', 400, 'SEARCH_PATTERN');
  }
  const quantifiers = text.match(/[+*?]/gu)?.length ?? 0;
  if (quantifiers > 1 || (/[+*]/u.test(text) && (!text.startsWith('^') || text.includes('|')))) {
    throw new AppError('Use one anchored repeating search expression without alternation.', 400, 'SEARCH_PATTERN');
  }
  try {
    return new RegExp(text, flags);
  } catch {
    throw new AppError('Invalid regular expression.', 400, 'SEARCH_PATTERN');
  }
}

function matcher(query: SearchQuery): (text: string) => boolean {
  if (!query.text || query.text.length > 160 || /[\r\n\0]/u.test(query.text)) {
    throw new AppError('Enter a search term of 1–160 characters on a single line.', 400, 'SEARCH_PATTERN');
  }
  const flags = query.caseSensitive ? 'u' : 'iu';
  if (query.regex) {
    const expression = safeRegex(query.text, flags);
    return (text) => expression.test(text);
  }
  if (query.wholeWord) {
    const escaped = query.text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const expression = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?:$|[^\\p{L}\\p{N}_])`, flags);
    return (text) => expression.test(text);
  }
  const term = query.caseSensitive ? query.text : query.text.toLowerCase();
  return (text) => (query.caseSensitive ? text : text.toLowerCase()).includes(term);
}

function checkCancelled(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new AppError('Search was cancelled.', 409, 'SSH_CANCELLED');
}

export async function searchRemote(
  adapter: RemoteAdapter, server: ServerId, path: string, query: SearchQuery, signal?: AbortSignal,
): Promise<SearchResult> {
  const matches = matcher(query);
  const limit = query.limit ?? 100;
  const depth = query.depth ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(depth) || depth < 0 || depth > 8) {
    throw new AppError('Search limit or depth is out of range.', 400, 'SEARCH_LIMIT');
  }
  const result: SearchResult = { hits: [], truncated: false, scanned: 0, source: adapter.mode };
  const deadline = AbortSignal.timeout(20_000);
  const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const queue = [{ path, depth: 0 }];
  let directories = 0;
  let bytes = 0;
  const extensions = query.extensions?.map((extension) => extension.replace(/^\.?/u, '.').toLowerCase());
  for (const next of queue) {
    checkCancelled(signal);
    if (deadline.aborted || ++directories > 60) return { ...result, truncated: true };
    const listing = await adapter.list(server, next.path, combinedSignal).catch((error: unknown) => {
      checkCancelled(signal);
      if (deadline.aborted) return null;
      throw error;
    });
    if (!listing) return { ...result, truncated: true };
    result.truncated ||= listing.truncated;
    for (const entry of listing.entries) {
      if (query.exclude?.some((pattern) => entry.name.includes(pattern))) continue;
      if (entry.type === 'directory' && next.depth < depth) {
        queue.push({ path: entry.path, depth: next.depth + 1 });
      }
      if (entry.type !== 'file' || (extensions?.length && !extensions.some((extension) => entry.name.toLowerCase().endsWith(extension)))) continue;
      checkCancelled(signal);
      if (deadline.aborted || result.scanned >= 160 || bytes >= 4 * 1024 * 1024) return { ...result, truncated: true };
      result.scanned++;
      if (query.kind === 'name') {
        if (matches(entry.name)) result.hits.push({ path: entry.path, text: entry.name });
      } else {
        const file = await adapter.read(server, entry.path, { limit: 128 * 1024, signal: combinedSignal }).catch((error: unknown) => {
          checkCancelled(signal);
          if (deadline.aborted || (error instanceof AppError && ['REMOTE_MISSING', 'REMOTE_DENIED', 'SYMLINK_DENIED', 'REMOTE_CHANGED'].includes(error.code))) return null;
          throw error;
        });
        if (!file) { result.truncated = true; continue; }
        result.truncated ||= file.truncated;
        bytes += file.bytes.length;
        if (file.bytes.includes(0)) continue;
        let content: string;
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
        } catch {
          result.truncated = true;
          continue;
        }
        const lines = content.split(/\r?\n/u);
        if (file.truncated) lines.pop();
        for (const [index, text] of lines.entries()) {
          if (text.length > 8192) result.truncated = true;
          if (matches(text.slice(0, 8192))) result.hits.push({ path: entry.path, line: index + 1, text: text.slice(0, 1000) });
          if (result.hits.length === limit) return { ...result, truncated: true };
        }
      }
      if (result.hits.length === limit) return { ...result, truncated: true };
    }
  }
  return result;
}

export { OpenSshAdapter } from './openssh.js';
