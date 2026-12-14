/** Current finite metadata/page defaults; exact work bodies use inline bytes or immutable Storage objects. */
export const CONTROL_PRODUCT_LIMITS = {
  metadataBytes: 64 * 1024,
  entries: 32,
  pageRows: 128,
  payloadBytes: 1024 * 1024,
  inlineBytes: 65_536,
  // File-backed canonical bodies are separate from bounded control envelopes.
  immutableBodyBytes: 32 * 1024 * 1024,
  bodyPreparationBytes: 64 * 1024 * 1024,
} as const;
