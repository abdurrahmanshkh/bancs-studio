import type { Capability, Config, ServerId } from '../shared/config.js';
import type { RemoteEntry, RemoteListing } from '../server/remote.js';
import type { ClpResult } from '../server/db2.js';

export type SettingsData = {
  mode: Config['mode']; enabled: Capability[]; storageApproved: boolean; disabled: boolean;
  requiresRestart: boolean; vault: string; pending: Pick<Config, 'mode' | 'enabled' | 'storageApproved'> & { retention: NonNullable<Config['retention']> };
  availability: Record<ServerId, Capability[]>; pendingAliases: Record<ServerId, Record<string, string>>;
  servers: Record<ServerId, Omit<Config['servers'][ServerId], 'commands' | 'dbReadOnlyVerified'>>;
};
export type Listing = RemoteListing & { cached: boolean; stale: boolean; observedAt: number };
export type Source = { text: string; encoding: string; lineEnding: string; finalNewline: boolean; bom: boolean };
export type Preview = { entry: RemoteEntry; truncated: boolean; source: Source | null };
export type FileRecord = {
  id: string; path: string; name: string; localPath: string; server: ServerId; modified?: boolean;
  localHash?: string; baselineHash?: string; profile?: string; status: string; checkedAt?: string;
};
export type FileDetail = FileRecord & Partial<Source> & {
  byteSize?: number; dependencies?: { name: string; kind: string; line: number }[];
  warnings?: { line: number; message: string }[];
};
export type SearchHit = { path: string; text: string; line?: number };
export type Operation = {
  id: string; server: ServerId; kind: string; target: string; state: string; stdout?: string; stderr?: string;
  mode?: string; startedAt?: string; endedAt?: string; acknowledgedAt?: string; exitCode?: number; truncated?: boolean;
  error?: string; details?: string; result?: { results: ClpResult[]; attempted: number; total: number; transaction: string };
};
export type Review = {
  token: string; expiresAt: string; phrase?: string; target?: string; path?: string; description?: string;
  details?: string; candidateHash?: string; priorHash?: string; patch?: string; server?: ServerId; revision?: string;
  localPath?: string; added?: number; removed?: number; originalEncoding?: string; proposedEncoding?: string;
  originalLineEnding?: string; proposedLineEnding?: string; checkedAt?: string; changeSetId?: string;
  warnings?: { line: number; message: string }[];
  running?: { kind: string; target: string; state: string }[];
  reviews?: Review[];
};
