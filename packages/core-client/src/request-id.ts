/** Creates a UUID request id for mutating Core commands. */
export function createRequestId(): string {
  const { crypto } = globalThis;
  if (crypto.randomUUID) return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Adds a request id to a mutating command if the caller did not provide one. */
export function withRequestId<T extends { requestId?: string | undefined }>(
  input: T
): T & { requestId: string } {
  return { ...input, requestId: input.requestId ?? createRequestId() };
}

/** Mutating command input with optional caller-provided request id. */
export type OptionalRequestId<T extends { requestId: string }> = T extends unknown
  ? Omit<T, 'requestId'> & { requestId?: string }
  : never;
