export class AppError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'INVALID_REQUEST') {
    super(message);
    this.name = 'AppError';
  }
}

export type EventType =
  | 'CONNECTION_STATE_CHANGED' | 'WORKSPACE_UPDATED' | 'FILE_STATUS_CHANGED' | 'CONFLICT_DETECTED'
  | 'CHANGESET_UPDATED' | 'OPERATION_CREATED' | 'OPERATION_STATE_CHANGED' | 'OPERATION_OUTPUT'
  | 'OPERATION_COMPLETED' | 'SCHEMA_INDEX_PROGRESS' | 'LOG_OUTPUT' | 'RECOVERY_REQUIRED' | 'CONFIG_UPDATED';

export type StudioEvent = { type: EventType; [key: string]: unknown };
