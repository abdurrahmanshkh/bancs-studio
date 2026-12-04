import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import posix from 'node:path/posix';
import { StringDecoder } from 'node:string_decoder';
import { configSchema, requireCapability, type Capability, type Config, type ServerConfig, type ServerId } from '../shared/config.js';
import { AppError } from '../shared/contracts.js';
import { parseSql } from './db2.js';
import { isWithin, resolveRemotePath, validRemoteName } from './paths.js';
import {
  readBounds, runtimeScope, searchRemote, type RemoteAction, type RemoteAdapter, type RemoteDiagnostics,
  type RemoteEntry, type RemoteReadOptions, type RemoteRunOptions, type RemoteRunResult, type Replacement, type SearchQuery,
} from './remote.js';

export interface SshRequest extends Pick<RemoteRunOptions, 'signal' | 'onOutput'> {
  input?: string | Buffer;
  argv: string[];
  timeoutMs: number;
  outputLimit: number;
}

export interface SshResult { stdout: Buffer; stderr: Buffer; exitCode: number; truncated: boolean }
export type SshTransport = (request: SshRequest) => Promise<SshResult>;

const launcherOptions = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
  '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-o', 'RequestTTY=no', '-o', 'RemoteCommand=none',
  '-o', 'ConnectionAttempts=1', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR',
];

export function quotePosixWord(value: string): string {
  if (value.includes('\0')) throw new AppError('Remote command argument contains an unsupported byte.', 400, 'INVALID_ARGUMENT');
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function cancelled() { return new AppError('SSH process was cancelled. Remote completion may require verification.', 409, 'SSH_CANCELLED'); }

function defaultTransport(request: SshRequest): Promise<SshResult> {
  if (request.signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const processName = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
    const child = spawn(processName, request.argv, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let cause: AppError | undefined;
    let remaining = request.outputLimit;
    let truncated = false;
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const stop = (error: AppError) => {
      cause ??= error;
      child.kill();
    };
    const timeout = setTimeout(() => stop(new AppError('SSH operation exceeded its time limit.', 504, 'SSH_TIMEOUT')), request.timeoutMs);
    const abort = () => stop(cancelled());
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    const collect = (channel: 'stdout' | 'stderr') => (chunk: Buffer) => {
      truncated ||= remaining < chunk.length;
      const retained = chunk.subarray(0, remaining);
      if (!retained.length) return;
      chunks[channel].push(retained);
      remaining -= retained.length;
      if (request.onOutput) {
        const text = decoders[channel].write(retained);
        if (text) request.onOutput(channel, text);
      }
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.stdin.on('error', () => undefined);
    child.on('error', () => { cause ??= new AppError('Windows OpenSSH could not start.', 502, 'SSH_LAUNCH'); });
    child.on('close', (code) => {
      clearTimeout(timeout);
      request.signal?.removeEventListener('abort', abort);
      if (cause) {
        reject(cause);
        return;
      }
      if (request.onOutput) {
        for (const channel of ['stdout', 'stderr'] as const) {
          const text = decoders[channel].end();
          if (text) request.onOutput(channel, text);
        }
      }
      resolve({ exitCode: code ?? 255, stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr), truncated });
    });
    child.stdin.end(request.input ?? '');
  });
}

const guardedShell = String.raw`
export LC_ALL=C
deny() { printf 'BANCS_STUDIO:%s\n' "$1" >&2; exit 71; }
need() { command -v "$1" >/dev/null 2>&1 || deny unsupported; }
hold_directory() {
  need realpath
  need readlink
  [ -d "/proc/$$/fd" ] || deny unsupported
  [ -e "$1" ] || deny missing
  [ -d "$1" ] || deny type
  actual=$(realpath -e -- "$1") || deny unsupported
  [ "$actual" = "$1" ] || deny symlink
  [ -r "$1" ] && [ -x "$1" ] || deny permission
  exec 3<"$1"
  parent_fd="/proc/$$/fd/3"
  check_parent "$1"
  [ -d "$parent_fd" ] || deny type
}
check_parent() {
  actual=$(readlink -- "$parent_fd") || deny unsupported
  [ "$actual" = "$1" ] || deny symlink
}
stat_format='%f\0%s\0%Y\0%a\0%u\0%g\0%h\0'
`;

const statScript = guardedShell + String.raw`
need stat
wanted=$1
if [ ! -L "$wanted" ] && [ -d "$wanted" ]; then
  hold_directory "$wanted"
  stat -L --printf="$stat_format" -- "$parent_fd" || deny unsupported
  check_parent "$wanted"
else
  parent=$(dirname -- "$wanted") || deny unsupported
  leaf=$(basename -- "$wanted") || deny unsupported
  hold_directory "$parent"
  candidate="$parent_fd/$leaf"
  [ -e "$candidate" ] || [ -L "$candidate" ] || deny missing
  stat --printf="$stat_format" -- "$candidate" || deny unsupported
  check_parent "$parent"
fi
`;

const readScript = guardedShell + String.raw`
need stat
need dd
wanted=$1
parent=$(dirname -- "$wanted") || deny unsupported
leaf=$(basename -- "$wanted") || deny unsupported
hold_directory "$parent"
candidate="$parent_fd/$leaf"
[ ! -L "$candidate" ] || deny symlink
[ -e "$candidate" ] || deny missing
[ -f "$candidate" ] || deny type
[ -r "$candidate" ] || deny permission
exec 4<"$candidate"
file_fd="/proc/$$/fd/4"
actual=$(readlink -- "$file_fd") || deny unsupported
[ "$actual" = "$wanted" ] || deny symlink
[ -f "$file_fd" ] || deny type
snapshot_format='%d:%i:%s:%f:%u:%g:%h:%y:%z'
before=$(stat -L --printf="$snapshot_format" -- "$file_fd") || deny unsupported
stat -L --printf="$stat_format" -- "$file_fd" || deny unsupported
dd iflag=skip_bytes,count_bytes skip="$2" count="$3" status=none <&4 || deny unsupported
after=$(stat --printf="$snapshot_format" -- "$candidate") || deny changed
[ "$before" = "$after" ] || deny changed
check_parent "$parent"
`;

const listingMaximum = 3000;
const listScript = guardedShell + String.raw`
need find
need head
hold_directory "$1"
(
  if find -H "$parent_fd" -mindepth 1 -maxdepth 1 -printf '%y\0%s\0%T@\0%m\0%U\0%G\0%n\0%f\0'; then
    printf 'V\0'
  else
    printf 'E\0'
  fi
) | head -z -n "$2" || deny unsupported
check_parent "$1"
`;

// Named BaNCS handlers must resolve to standalone absolute executables in the site's PATH.
const resolveHandler = String.raw`
resolve_handler() {
  case "$1" in
    compilecob|ks) handler=$(command -v "$1") || return 1 ;;
    *) handler=$1 ;;
  esac
  case "$handler" in /*) [ -f "$handler" ] && [ -x "$handler" ] ;; *) return 1 ;; esac
}
`;
const runScript = guardedShell + resolveHandler + String.raw`
hold_directory "$1"
action=$2
shift 2
resolve_handler "$1" || deny unsupported
cd -P -- "$parent_fd" || deny permission
if [ "$action" = batch ] || [ "$action" = compile ]; then
  [ ! -L "$2" ] && [ -f "$2" ] || deny type
  if [ "$action" = batch ]; then [ -x "$2" ] || deny permission; fi
fi
shift
exec "$handler" "$@"
`;

const checkReplacement = guardedShell + String.raw`
set -f
umask 077
for utility in getfattr getfacl lsattr sha256sum mktemp chgrp chmod mv stat sync id cat grep rm; do need "$utility"; done
parent=$1
name=$2
old_hash=$3
expected="$4:$5:$6:1"
hold_directory "$parent"
file="$parent_fd/$name"
[ ! -L "$file" ] && [ -f "$file" ] && [ -w "$file" ] || deny type
[ "$(id -u)" = "$5" ] || deny metadata
plain_file() {
  [ ! -L "$1" ] && [ -f "$1" ] || deny type
  attrs=$(getfattr -h -d -m - --absolute-names -- "$1" 2>&1) || deny metadata
  [ -z "$attrs" ] || deny metadata
  acl=$(getfacl -cpE -- "$1" 2>&1) || deny metadata
  printf '%s\n' "$acl" | grep -Eqv '^(user|group|other)::[r-][w-][x-]$'
  [ "$?" = 1 ] || deny metadata
  flags=$(lsattr -pd "$1" 2>&1) || deny metadata
  set -- $flags
  [ "$1" = 0 ] || deny metadata
  case "$2" in ''|*[!-e]*) deny metadata ;; esac
}
checksum() {
  digest=$(sha256sum < "$1") || deny changed
  [ "$digest" = "$2  -" ] || deny changed
}
metadata() {
  [ "$(stat --printf='%a:%u:%g:%h' -- "$1")" = "$expected" ] || deny metadata
}
plain_file "$file"
metadata "$file"
stamp='%d:%i:%s:%f:%u:%g:%h:%y:%z'
before=$(stat --printf="$stamp" -- "$file") || deny changed
checksum "$file" "$old_hash"
[ "$(stat --printf="$stamp" -- "$file")" = "$before" ] || deny changed
check_parent "$parent"
`;

const replacementScript = checkReplacement + String.raw`
new_hash=$7
tmp=$(mktemp -- "$parent_fd/.bancs-studio.XXXXXXXXXX") || deny permission
trap 'rm -f -- "$tmp"' EXIT
trap 'exit 72' HUP INT TERM
cat > "$tmp" || deny permission
checksum "$tmp" "$new_hash"
chgrp --reference="$file" -- "$tmp" && chmod --reference="$file" -- "$tmp" || deny metadata
plain_file "$tmp"
metadata "$tmp"
staged=$(stat --printf="$stamp" -- "$tmp") || deny changed
sync -d "$tmp" || deny unsupported
check_parent "$parent"
checksum "$file" "$old_hash"
checksum "$tmp" "$new_hash"
[ "$(stat --printf="$stamp" -- "$tmp")" = "$staged" ] || deny changed
[ "$(stat --printf="$stamp" -- "$file")" = "$before" ] || deny changed
mv -fT -- "$tmp" "$file" || exit 72
trap - EXIT
( check_parent "$parent" && plain_file "$file" && metadata "$file" && checksum "$file" "$new_hash" ) || exit 72
sync -f "$parent_fd" || exit 72
stat --printf="$stat_format" -- "$file" || exit 72
`;

const utilities = ['getfattr', 'getfacl', 'lsattr', 'sync', 'find', 'stat', 'realpath', 'readlink', 'grep', 'head', 'tail', 'dd', 'sha256sum', 'cksum', 'wc', 'mktemp', 'mv', 'chmod'];
const actions = ['compile', 'db2', 'batch', 'restart', 'frontendStart', 'status'] as const;
const diagnosticScript = resolveHandler + String.raw`
export LC_ALL=C
printf '%s\0' "$(uname -s 2>/dev/null || printf 'Unknown')"
if [ -d "$1" ] && [ -r "$1" ] && [ -x "$1" ]; then printf '1\0'; else printf '0\0'; fi
if [ -d "/proc/$$/fd" ]; then printf '1\0'; else printf '0\0'; fi
shift
while [ "$1" != "--" ]; do
  if command -v "$1" >/dev/null 2>&1; then printf '1\0'; else printf '0\0'; fi
  shift
done
shift
for item do
  if resolve_handler "$item"; then printf '1\0'; else printf '0\0'; fi
done
`;

const executablePath = /^\/(?!\/)[\w./+-]+$/u;
const genericExecutables = new Set(['sh', 'bash', 'dash', 'fish', 'ksh', 'zsh', 'csh', 'tcsh', 'busybox', 'env', 'sudo']);
function approvedExecutable(config: ServerConfig, action: RemoteAction): string | undefined {
  const value = config.commands?.[action];
  if ((action === 'compile' && value === 'compilecob') || (action === 'restart' && value === 'ks')) return value;
  return value && executablePath.test(value) && posix.normalize(value) === value && !genericExecutables.has(posix.basename(value))
    ? value : undefined;
}

const errorCodes: Record<string, [string, number, string]> = {
  unsupported: ['Remote shell or utility options are incompatible with the verified operation.', 501, 'REMOTE_UNSUPPORTED'],
  metadata: ['Replacement is limited to owned plain files with standard permissions and no extended attributes, special flags or ACLs.', 409, 'METADATA_UNSUPPORTED'],
  missing: ['Remote path was not found.', 404, 'REMOTE_MISSING'],
  type: ['Unexpected remote file type.', 400, 'REMOTE_TYPE'],
  symlink: ['Remote path resolves through a symlink or changed during verification.', 403, 'SYMLINK_DENIED'],
  permission: ['Remote account cannot access the selected path.', 403, 'REMOTE_DENIED'],
  changed: ['Remote file changed during the read. Refresh and try again.', 409, 'REMOTE_CHANGED'],
};

function checkTransport(result: SshResult, configuredHandler = false) {
  if (result.exitCode === 255) {
    if (configuredHandler) {
      throw new AppError('OpenSSH channel closed with an ambiguous handler result.', 502, 'SSH_DISCONNECTED');
    }
    const stderr = result.stderr.toString('utf8');
    if (/host key verification failed|remote host identification has changed|no [\w-]+ host key is known/iu.test(stderr)) {
      throw new AppError('OpenSSH could not verify the configured host key.', 502, 'SSH_HOST_KEY');
    }
    if (/permission denied|authentication failed|too many authentication failures/iu.test(stderr)) {
      throw new AppError('OpenSSH authentication failed. Verify the configured alias in an authorised terminal.', 502, 'SSH_AUTH');
    }
    if (/connection timed out|operation timed out/iu.test(stderr)) throw new AppError('OpenSSH could not reach the configured server in time.', 504, 'SSH_TIMEOUT');
    throw new AppError('OpenSSH connection could not be established or was interrupted.', 502, 'SSH_DISCONNECTED');
  }
  const stderr = result.stderr.toString('utf8');
  const marker = result.exitCode === 71 ? /^BANCS_STUDIO:(\w+)\r?$/mu.exec(stderr)?.[1] : undefined;
  if (marker && Object.hasOwn(errorCodes, marker)) throw new AppError(...errorCodes[marker]);
  if (!configuredHandler && (result.exitCode !== 0 || result.truncated)) {
    throw new AppError('Remote utility failed or returned an incomplete protocol response.', 502, 'REMOTE_PROTOCOL');
  }
}

function nulFields(bytes: Buffer, count?: number): { fields: Buffer[]; rest: Buffer } {
  const fields: Buffer[] = [];
  let start = 0;
  while (count === undefined || fields.length < count) {
    const end = bytes.indexOf(0, start);
    if (end < 0) break;
    fields.push(bytes.subarray(start, end));
    start = end + 1;
  }
  return { fields, rest: bytes.subarray(start) };
}

function protocol(message: string): never { throw new AppError(message, 502, 'REMOTE_PROTOCOL'); }

function numbers(fields: Buffer[]) { return fields.map((field) => field.toString('latin1')); }

function asEntry(path: string, variant: string, fields: string[], name = posix.basename(path)): RemoteEntry {
  const [size, seconds, permissions, owner, group, links] = fields;
  const modified = new Date(Number(seconds) * 1000);
  const type = variant === 'f' ? 'file' : variant === 'd' ? 'directory' : variant === 'l' ? 'symlink' : 'other';
  if (!/^\d+$/u.test(size) || !Number.isSafeInteger(Number(size)) || !/^-?\d+(?:\.\d+)?$/u.test(seconds)
    || Number.isNaN(modified.valueOf()) || !/^[0-7]{1,4}$/u.test(permissions) || !/^\d+$/u.test(owner)
    || !/^\d+$/u.test(group) || !/^\d+$/u.test(links) || !Number.isSafeInteger(Number(links))) {
    protocol('Remote file metadata could not be interpreted safely.');
  }
  return { name, path, type, size: Number(size), modifiedAt: modified.toISOString(), permissions, owner, group, links: Number(links) };
}

function statResponse(bytes: Buffer, path: string) {
  const { fields, rest } = nulFields(bytes, 7);
  const [mode, ...details] = numbers(fields);
  if (fields.length !== 7 || !/^[\da-f]+$/iu.test(mode)) protocol('Remote stat response had an unsupported format.');
  const fileType = Number.parseInt(mode, 16) & 0xf000;
  const variant = fileType === 0x8000 ? 'f' : fileType === 0x4000 ? 'd' : fileType === 0xa000 ? 'l' : '-';
  return { entry: asEntry(path, variant, details), rest };
}

export function parseDirectoryResponse(bytes: Buffer, path: string) {
  const { fields, rest } = nulFields(bytes);
  if (rest.length) protocol('Remote directory listing ended in an incomplete record.');
  const limit = listingMaximum * 8;
  const marker = fields.at(-1)?.toString('latin1');
  const limited = fields.length === limit + 8;
  const terminal = fields.length <= limit + 1 && marker === 'V';
  if (!limited && !terminal) protocol('Remote directory listing failed before all records were returned.');
  const end = limited ? limit : fields.length - 1;
  if (end % 8 !== 0) protocol('Remote directory listing had an unsupported format.');
  const entries: RemoteEntry[] = [];
  let omitted = false;
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let index = 0; index < end; index += 8) {
    const [variant, ...details] = numbers(fields.slice(index, index + 7));
    if (!/^[bcdflpsD?]$/u.test(variant)) protocol('Directory listing contains an unknown file type.');
    let name: string;
    try { name = utf8.decode(fields[index + 7]); } catch { omitted = true; continue; }
    if (!validRemoteName(name)) { omitted = true; continue; }
    entries.push(asEntry(posix.join(path, name), variant, details, name));
  }
  return { path, entries, truncated: limited || omitted };
}

export class OpenSshAdapter implements RemoteAdapter {
  readonly mode = 'live';
  private readonly config: Config;
  private inflight = 0;

  constructor(config: Config, private readonly transport: SshTransport = defaultTransport,
    private readonly liveEnabled: () => boolean = () => config.storageApproved) {
    this.config = configSchema.parse(config);
  }

  private server(server: ServerId): ServerConfig {
    if (!Object.hasOwn(this.config.servers, server)) throw new AppError('Unknown server.', 400, 'SERVER_DENIED');
    if (!this.liveEnabled() || this.config.mode === 'simulation') {
      throw new AppError('Approve local storage and configure a live mode before connecting.', 403, 'CAPABILITY_DISABLED');
    }
    return this.config.servers[server];
  }

  private frontendScope(server: ServerId, path: string, ancestors = false): string[] | undefined {
    if (server === 'd1be' || server === 'd2be') return undefined;
    const roots = this.config.servers[server].logRoots;
    if (roots.some((root) => isWithin(root, path))) return undefined;
    if (ancestors && roots.some((root) => isWithin(path, root))) return roots;
    throw new AppError('Frontend file access is scoped to configured log directories.', 403, 'PATH_DENIED');
  }

  private async execute(server: ServerId, script: string, args: string[], outputLimit: number, options: Pick<SshRequest, 'signal' | 'onOutput' | 'input'> = {}, login = false) {
    const config = this.server(server);
    if (this.inflight >= 4) throw new AppError('All SSH execution slots are busy. Try again after an active operation completes.', 429, 'SSH_BUSY');
    const remote = [login ? 'sh -l' : 'sh', '-c', quotePosixWord(script), 'bancs-studio', ...args.map(quotePosixWord)].join(' ');
    const argv = [...launcherOptions, '--', config.alias, remote];
    this.inflight++;
    try {
      return await this.transport({ argv, timeoutMs: config.timeoutMs, outputLimit,
        input: options.input, onOutput: options.onOutput, signal: options.signal });
    } finally {
      this.inflight--;
    }
  }

  async list(server: ServerId, requested: string, signal?: AbortSignal) {
    const path = resolveRemotePath(this.server(server), requested);
    const roots = this.frontendScope(server, path, true);
    const result = await this.execute(server, listScript, [path, String((listingMaximum + 1) * 8)], 2 * 1024 * 1024, { signal });
    checkTransport(result);
    const listing = parseDirectoryResponse(result.stdout, path);
    if (roots) listing.entries = listing.entries.filter((entry) => roots.some((root) => isWithin(entry.path, root)));
    return listing;
  }

  async stat(server: ServerId, requested: string) {
    const path = resolveRemotePath(this.server(server), requested);
    this.frontendScope(server, path, true);
    const result = await this.execute(server, statScript, [path], 64 * 1024);
    checkTransport(result);
    const { entry, rest } = statResponse(result.stdout, path);
    if (rest.length) protocol('Remote stat response contained unexpected data.');
    return entry;
  }

  async read(server: ServerId, requested: string, options?: RemoteReadOptions) {
    const config = this.server(server);
    const path = resolveRemotePath(config, requested);
    this.frontendScope(server, path);
    const { offset, limit } = readBounds(options, config.maxBytes);
    const result = await this.execute(server, readScript, [path, String(offset), String(limit)], limit + 64 * 1024, { signal: options?.signal });
    checkTransport(result);
    const { entry, rest: bytes } = statResponse(result.stdout, path);
    if (entry.type !== 'file' || bytes.length !== Math.min(limit, Math.max(0, entry.size - offset))) {
      protocol('Remote read did not return the requested number of bytes. Refresh the file before continuing.');
    }
    return { entry, bytes, truncated: offset + limit < entry.size };
  }

  async diagnostics(server: ServerId): Promise<RemoteDiagnostics> {
    const config = this.server(server);
    const commands = actions.map((action) => approvedExecutable(config, action) ?? '');
    const args = [resolveRemotePath(config, config.home), ...utilities, '--', ...commands];
    const result = await this.execute(server, diagnosticScript, args, 64 * 1024, {}, config.profile === 'login');
    checkTransport(result);
    const { fields, rest } = nulFields(result.stdout);
    if (rest.length || fields.length !== utilities.length + actions.length + 3) protocol('Remote diagnostics returned an unexpected response.');
    const [platform, homeAccessible, procAvailable, ...checks] = fields.map((field) => field.toString('utf8'));
    const notes = ['Remote utility detection checks presence. Read operations also verify framing and compatible GNU options at execution time.',
      'D1 replacement requires approved plain-file write roots and GNU/Linux metadata checks. Verify the filesystem policy with your administrator.',
      `Configured transfer: ${config.transfer}. Bounded inspections use SSH streams.`];
    if (procAvailable !== '1') notes.push('Remote path verification requires a Linux /proc file descriptor view.');
    return { mode: this.mode, server, connected: true, platform, homeAccessible: homeAccessible === '1',
      utilities: Object.fromEntries(utilities.map((utility, index) => [utility, checks[index] === '1'])),
      handlers: Object.fromEntries(actions.map((action, index) => [action, checks[utilities.length + index] === '1'])), notes };
  }

  search(server: ServerId, path: string, query: SearchQuery, signal?: AbortSignal) {
    return searchRemote(this, server, path, query, signal);
  }

  private replacementArgs(server: ServerId, requested: string, expected: Replacement) {
    const profile = this.server(server);
    const path = resolveRemotePath(profile, requested);
    const runtime = [...profile.logRoots, profile.aliases.spool, profile.aliases.out, profile.aliases.data, profile.aliases.file];
    if (!profile.plainFileWriteRoots?.some(root => path !== root && isWithin(root, path)) || runtime.some(root => root && isWithin(root, path))) {
      throw new AppError('The file is outside the approved D1 source publishing directories.', 403, 'PATH_DENIED');
    }
    const entry = expected.entry;
    if (entry.path !== path || entry.type !== 'file' || entry.links !== 1 || !entry.permissions || !/^[0-7]{1,3}$/.test(entry.permissions)
      || (parseInt(entry.permissions, 8) & 0o022) !== 0 || !entry.owner || !entry.group || !/^[a-f0-9]{64}$/.test(expected.hash)) {
      throw new AppError('Replacement requires a complete reviewed, single-link regular file writable only by its owner.', 409, 'REPLACEMENT_DENIED');
    }
    return [posix.dirname(path), posix.basename(path), expected.hash, entry.permissions, entry.owner, entry.group];
  }

  async verifyReplacement(server: ServerId, path: string, expected: Replacement) {
    requireCapability({ ...this.config, storageApproved: this.liveEnabled() }, server, 'remote.read');
    const result = await this.execute(server, checkReplacement, this.replacementArgs(server, path, expected), 64 * 1024);
    checkTransport(result);
  }

  async replace(server: ServerId, path: string, candidate: Buffer, expected: Replacement): Promise<RemoteEntry> {
    requireCapability({ ...this.config, storageApproved: this.liveEnabled() }, server, 'remote.push');
    if (candidate.length > this.server(server).maxBytes) throw new AppError('The candidate exceeds the transfer limit.', 413, 'SIZE_LIMIT');
    const digest = createHash('sha256').update(candidate).digest('hex');
    const args = [...this.replacementArgs(server, path, expected), digest];
    let result: SshResult;
    try {
      result = await this.execute(server, replacementScript, args, 64 * 1024, { input: candidate });
    } catch (error) {
      if (error instanceof AppError && ['SSH_BUSY', 'CAPABILITY_DISABLED', 'SSH_LAUNCH'].includes(error.code)) throw error;
      throw new AppError('The transfer was interrupted. Reconcile the remote revision.', 409, 'PUSH_OUTCOME_UNKNOWN');
    }
    if (result.exitCode === 71 && /^BANCS_STUDIO:\w+$/mu.test(result.stderr.toString('utf8'))) checkTransport(result);
    try {
      checkTransport(result);
      const verified = statResponse(result.stdout, path);
      if (verified.rest.length || verified.entry.type !== 'file' || verified.entry.size !== candidate.length) protocol('Incomplete replacement record.');
      return verified.entry;
    } catch {
      throw new AppError('The server did not confirm replacement. Reconcile the remote revision.', 409, 'PUSH_OUTCOME_UNKNOWN');
    }
  }

  async run(server: ServerId, action: RemoteAction, options: RemoteRunOptions = {}): Promise<RemoteRunResult> {
    const config = this.server(server);
    runtimeScope(server, action);
    const caps: Record<RemoteAction, Capability> = {
      compile: 'compiler.execute', db2: 'sql.read', batch: 'batch.execute', restart: 'backend.restart',
      frontendStart: 'frontend.start', status: server === 'd1fe' || server === 'd2fe' ? 'frontend.status' : 'remote.list',
    };
    requireCapability({ ...this.config, storageApproved: this.liveEnabled() }, server, caps[action]);
    let args = options.args ?? [];
    let input = options.input;
    const cwd = resolveRemotePath(config, options.cwd ?? config.home);
    const executable = approvedExecutable(config, action);
    if (!executable) throw new AppError('Configure an approved absolute handler executable for this operation.', 501, 'REMOTE_UNSUPPORTED');
    if (action === 'db2') {
      const statements = parseSql(options.input ?? '');
      if (!config.dbReadOnlyVerified || statements.length !== 1 || statements[0].classification !== 'read' || args.length) {
        throw new AppError('Live DB2 requires a verified read-only handler and one supported query.', 403, 'CAPABILITY_DISABLED');
      }
      input = statements[0].text;
    } else if (action === 'compile' || action === 'batch') {
      if (args.length !== 1 || (!validRemoteName(args[0]) && !args[0].startsWith('/')) || args[0].startsWith('-') || options.input) {
        throw new AppError('The handler requires exactly one source or job filename.', 400, 'INVALID_ARGUMENT');
      }
      const file = resolveRemotePath(config, posix.isAbsolute(args[0]) ? args[0] : posix.join(cwd, args[0]));
      if (posix.dirname(file) !== cwd) throw new AppError('The handler input must be in its working directory.', 403, 'PATH_DENIED');
      const entry = await this.stat(server, file);
      if (entry.type !== 'file') throw new AppError('The handler requires a regular remote file.', 400, 'REMOTE_TYPE');
      if (entry.name.startsWith('-')) throw new AppError('Handler filenames must not begin with a hyphen.', 400, 'INVALID_ARGUMENT');
      args = [entry.name];
    } else if (args.length || options.input) {
      throw new AppError('The configured operational handler accepts no parameters.', 400, 'INVALID_ARGUMENT');
    }
    const result = await this.execute(server, runScript, [cwd, action, executable, ...args], Math.min(config.maxBytes, 4 * 1024 * 1024), { ...options, input }, config.profile === 'login');
    checkTransport(result, true);
    return { exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8'), truncated: result.truncated };
  }
}
