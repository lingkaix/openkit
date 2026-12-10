import type { PortOutcome } from '@openkit/protocol';
import type { StorageContent, StorageStage } from './contract.js';

/** P02: create-only publication bound at composition to an admitted scope mount. */
export interface FilesPort {
  /** Verifies the sealed stage and publishes durable bytes before the owner commits a reference. */
  publishImmutable(stage: StorageStage): Promise<PortOutcome<StorageContent>>;
}
