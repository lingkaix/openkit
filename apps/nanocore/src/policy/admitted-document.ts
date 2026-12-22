import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { CoreDb } from '../storage/db.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  listServerPermissionDecisions,
  listServerPermissionDecisionsOffMain,
} from './permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from './statements.js';

/** Loaded bytes need their original admitted human policy-write decision on the Core owner. */
export function readAdmittedPolicyDocument(coreDb: CoreDb, input: unknown): PolicyDocumentV1 {
  const document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  if (!document.statements.some((statement) => statement.state !== 'inactive')) return document;
  const revision = policyDigest(document);
  if (
    listServerPermissionDecisions(coreDb, { kind: 'policy-write', policyRevision: revision })
      .length > 0
  ) {
    return document;
  }
  throw new Error('Loaded Policy revision has no admitted native Policy change.');
}

/** Async off-Main version of `readAdmittedPolicyDocument` for serving paths without CoreDb handles. */
export async function readAdmittedPolicyDocumentOffMain(
  dataRoot: string,
  input: unknown
): Promise<PolicyDocumentV1> {
  const document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  if (!document.statements.some((statement) => statement.state !== 'inactive')) return document;
  const revision = policyDigest(document);
  const decisions = await listServerPermissionDecisionsOffMain(dataRoot, CORE_CALLER, {
    kind: 'policy-write',
    policyRevision: revision,
  });
  if (decisions.length > 0) {
    return document;
  }
  throw new Error('Loaded Policy revision has no admitted native Policy change.');
}
