export const serverIds = ['d1be', 'd2be', 'd1fe', 'd2fe'] as const;
export type ServerId = typeof serverIds[number];
export const modes = ['simulation', 'read-only', 'development', 'operations'] as const;
export const capabilities = [
  'remote.list', 'remote.read', 'remote.search', 'remote.download', 'workspace.checkout', 'workspace.edit',
  'remote.push', 'remote.create', 'remote.rollback', 'compiler.execute', 'sql.read', 'sql.mutate',
  'sql.persistentSession', 'batch.execute', 'backend.restart', 'frontend.start', 'frontend.status', 'logs.read',
] as const;
export type Capability = typeof capabilities[number];
export const shortcutNames = ['home', 'src', 'sql', 'mis', 'pco', 'card', 'cat', 'spool', 'out', 'data', 'file'] as const;
export const simulationFailures = [
  'authentication-failure', 'connection-timeout', 'missing-file', 'permission-denied',
  'remote-conflict', 'encoding-mismatch', 'transfer-interruption', 'temporary-checksum-mismatch',
  'metadata-preservation-failure', 'remote-change-during-push', 'connection-loss-after-replace',
  'compiler-failure', 'db2-syntax-error', 'db2-zero-rows', 'db2-large-result', 'batch-failure', 'log-rotation',
] as const;
