/** Local write-intent failure whose decoder cause stays private at publication. */
export class AgentEnvironmentSnapshotPreparationError extends Error {
  /** @param options Private construction or validation failure as the cause. */
  constructor(options?: ErrorOptions) {
    super('The agent environment snapshot could not be prepared.', options);
  }
}

/** Established retained-file decoding failure, separate from snapshot preparation. */
export class AgentEnvironmentSnapshotReadError extends Error {
  /** @param options Private retained-file decoder failure as the cause. */
  constructor(options?: ErrorOptions) {
    super('The retained record could not be read.', options);
  }
}
