/** Closed refusal codes shared by the offline Workspace commands. */
export const WORKSPACE_RECOVERY_ERROR_CODES = [
  'not-implemented',
  'invalid-arguments',
  'root-locked',
  'source-unavailable',
  'source-not-stopped',
  'parent-backup-invalid',
  'deployment-mismatch',
  'workspace-unavailable',
  'release-mismatch',
  'unsupported-format',
  'unsafe-path',
  'invalid-bundle',
  'invalid-database',
  'incomplete-closure',
  'capacity-exceeded',
  'candidate-conflict',
  'request-conflict',
  'workspace-moved-out',
  'safety-unproved',
  'mapping-refused',
  'identity-collision',
  'recovery-required',
] as const;

export type WorkspaceRecoveryErrorCode = (typeof WORKSPACE_RECOVERY_ERROR_CODES)[number];

/** Operator-safe refusal; messages must not include secrets or packaged content. */
export class WorkspaceRecoveryError extends Error {
  /** Creates a refusal with a stable code and an English operator message. */
  constructor(
    readonly code: WorkspaceRecoveryErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkspaceRecoveryError';
  }
}
