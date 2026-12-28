import { readAcceptedPolicyProposalInTx } from '../history/policy-proposal-proof.js';
import { createPolicyRevisionStorageOperations } from '../policy/policy-revision-kind.js';
import { policyStorageOperations } from '../policy/policy-storage.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Policy registers in the storage worker. */
export const policyStorageBundles: readonly SealedStorageOperationBundle[] = [
  policyStorageOperations,
  createPolicyRevisionStorageOperations(readAcceptedPolicyProposalInTx),
];
