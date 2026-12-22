/** Local write-intent failure whose decoder cause stays private at publication. */
export class AgentEnvironmentSnapshotPreparationError extends Error {
  /** @param cause Private construction or validation failure. */
  constructor(cause: unknown) {
    super('The agent environment snapshot could not be prepared.', { cause });
  }
}

/** Established retained-file decoding failure, separate from snapshot preparation. */
export class AgentEnvironmentSnapshotReadError extends Error {
  /** @param cause Private retained-file decoder failure. */
  constructor(cause: unknown) {
    super('The retained record could not be read.', { cause });
  }
}
