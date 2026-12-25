import { canonicalIdentifierName } from '@openkit/protocol';
import { uuidv5 } from '../generative-kernel/uuid.js';

/** Server-side owners with a typed handle for the v0.2.0 cutover. */
export type StorageOwner =
  | 'control-kernel'
  | 'server-work'
  | 'server-knowledge'
  | 'communication'
  | 'security-trigger'
  | 'nanohost'
  | 'openai-agents';

/** A2 reports the reason dependent work must refuse on this owner. */
export type StorageUnavailable<Owner extends StorageOwner | 'user'> = {
  readonly state: 'unavailable';
  readonly owner: Owner;
  readonly reason:
    | (Owner extends 'user' ? 'busy' : never)
    | 'disabled'
    | 'missing'
    | 'unsupported'
    | 'corrupt'
    | 'full'
    | 'migration-failed'
    | 'recovery-required';
};

/** Independent store failure travels with the refusal. */
export type StorageResult<Owner extends StorageOwner | 'user', Result> =
  | { readonly state: 'ready'; readonly value: Result }
  | StorageUnavailable<Owner>;

/** Original occurrence identity used to derive an internal request ID. */
export interface StorageOccurrence<Owner extends string, Verb extends string> {
  readonly deploymentId: string;
  readonly sourceOwner: Owner;
  readonly verb: Verb;
  readonly occurrenceKey: string;
}

const storageReceiptVersion = 'openkit:storage-receipt:v1';

/** A8 receipt key. Target, generation and digest are compared separately on replay. */
export function storageRequestId(occurrence: StorageOccurrence<string, string>): string {
  return uuidv5(
    canonicalIdentifierName([
      storageReceiptVersion,
      occurrence.deploymentId,
      occurrence.sourceOwner,
      occurrence.verb,
      occurrence.occurrenceKey,
    ])
  );
}
