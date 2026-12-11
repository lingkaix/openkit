import { canonicalJsonText } from './common/canonical-json.js';
import { readRetainedV1 } from './common/retained-format.js';
import {
  executeSingleCommitPath,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from './lifecycle-commit.js';
import {
  CORE_OBJECT_CONTRACTS,
  CORE_OBJECT_OWNER_MODULES,
  getCoreObjectContract,
  getLifecycleEdgeContract,
  LIFECYCLE_CONTRACT_COUNTS,
  LIFECYCLE_CONTRACT_VERSION,
  LIFECYCLE_EDGE_CONTRACTS,
  requireCoreObjectOwnerModule,
  requireLifecycleEdgeContract,
} from './lifecycle-contract.js';

/** P01: protocol identity, retained-record version gate, and frozen v3.1 lifecycle contract table. */
export const contractsPort = Object.freeze({
  canonicalize: canonicalJsonText,
  decodeRetainedV1: readRetainedV1,
  lifecycleVersion: LIFECYCLE_CONTRACT_VERSION,
  lifecycleCounts: LIFECYCLE_CONTRACT_COUNTS,
  objectOwners: CORE_OBJECT_OWNER_MODULES,
  objects: CORE_OBJECT_CONTRACTS,
  edges: LIFECYCLE_EDGE_CONTRACTS,
  getObject: getCoreObjectContract,
  getEdge: getLifecycleEdgeContract,
  requireObjectOwner: requireCoreObjectOwnerModule,
  requireEdge: requireLifecycleEdgeContract,
  verifyLifecycleGate,
  verifyObjectFactGate,
  executeSingleCommitPath,
});
