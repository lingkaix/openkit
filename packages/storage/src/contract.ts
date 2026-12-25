import type { ContentReference } from '@openkit/protocol';

/** Observed byte facts; the existing Source or Artifact record owns their retention. */
export interface StorageContent {
  reference: ContentReference;
  byteLength: number;
  mediaType: string;
}

/** Explicit failures do not disclose a backend path or substitute different content. */
export type StorageFailure =
  | { status: 'denied' }
  | { status: 'invalid-request' }
  | { status: 'resource-limited' }
  | { status: 'rescan-required' }
  | { status: 'failed' }
  | {
      status: 'unavailable';
      reason: 'missing' | 'changed' | 'inaccessible' | 'unsupported';
      reference?: ContentReference;
    };

/** Per-operation bounds; large files cross the boundary as repeated bounded chunks. */
export const STORAGE_LIMITS = {
  contentBytes: 1_000_000_000,
  chunkBytes: 1_048_576,
  scanEntries: 256,
  openStages: 16,
} as const;
