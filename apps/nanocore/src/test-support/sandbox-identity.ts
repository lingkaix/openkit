import { nanoHostIncarnationIdFromBackendSessionId } from '../runtime/nanohost-effect-identity.js';

/** Existing fixture slots now carry the full Core-issued identity, even on reuse. */
export function fixtureSandboxIdentity(incarnationId: string, _packageSnapshotId?: string): string {
  return incarnationId;
}

export { nanoHostIncarnationIdFromBackendSessionId };

/** Read the shared command corpus without translating any identity. */
export function readSandboxCommandFixture(_key: string, value: unknown) {
  if (
    typeof value === 'object' &&
    value &&
    'type' in value &&
    value.type === 'Buffer' &&
    'hex' in value &&
    typeof value.hex === 'string'
  )
    return Buffer.from(value.hex, 'hex');
  return value;
}
