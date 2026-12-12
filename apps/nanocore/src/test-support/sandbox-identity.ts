import { nanoHostIncarnationIdFromBackendSessionId } from '../runtime/nanohost-effect-identity.js';

/** Existing fixture slots now carry the full Core-issued identity, even on reuse. */
export function fixtureSandboxIdentity(incarnationId: string, _packageSnapshotId?: string): string {
  return incarnationId;
}

export { nanoHostIncarnationIdFromBackendSessionId };

/** Read the Host's retained command corpus as current Core fixture inputs. */
export function readSandboxCommandFixture(key: string, value: unknown) {
  if (
    typeof value === 'object' &&
    value &&
    'type' in value &&
    value.type === 'Buffer' &&
    'hex' in value &&
    typeof value.hex === 'string'
  )
    return Buffer.from(value.hex, 'hex');
  if (key === 'backendSessionId' && typeof value === 'string')
    return nanoHostIncarnationIdFromBackendSessionId(value);
  if (key === 'sandboxId' && value === 'nh-asjzlhxwhcrey2dr')
    return 'sbxi_00000000-0000-7000-8000-000000000001';
  return value;
}
