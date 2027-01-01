import type { ConfigReadSet } from '@openkit/config-schema/config-identity';

/** A reviewed catalog head and its Server Policy in the schema fixtures. */
export function supplyReadSet(revision: number | null): ConfigReadSet {
  return {
    expectedRevision:
      revision === null ? null : `sha256:${revision.toString(16).padStart(64, '0')}`,
    targetGeneration: `sha256:${'f'.repeat(64)}`,
    dependencies: [
      {
        kind: 'policy',
        target: 'server',
        status: 'resolved',
        revisionId: `sha256:${'a'.repeat(64)}`,
      },
    ],
  };
}
