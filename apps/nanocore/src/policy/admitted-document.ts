import { AsyncLocalStorage } from 'node:async_hooks';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { AuthorityDataRoot } from '../auth/operation-authorizer.js';
import { OperationError } from '../operation-error-core.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { listServerPermissionDecisionsOffMain } from './policy-storage.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from './statements.js';

/** Off-Main snapshot of admitted server `policy.write` revisions for one `dataRoot`. */
export interface PolicyAdmissionSnapshot {
  readonly dataRoot: string;
  readonly admittedRevisions: ReadonlySet<string>;
  readonly hasPriorPolicyWrite: boolean;
}

const policyAdmissionStorage = new AsyncLocalStorage<PolicyAdmissionSnapshot>();

/** Returns the active off-Main Policy admission snapshot when bound for `dataRoot`. */
export function resolveAdmittedPolicySnapshot(
  dataRoot: string
): PolicyAdmissionSnapshot | undefined {
  const active = policyAdmissionStorage.getStore();
  return active && active.dataRoot === dataRoot ? active : undefined;
}

/** Runs `fn` with a pre-loaded off-Main Policy admission snapshot bound for `snapshot.dataRoot`. */
export function runWithAdmittedPolicySnapshot<T>(
  snapshot: PolicyAdmissionSnapshot,
  fn: () => T
): T {
  return policyAdmissionStorage.run(snapshot, fn);
}

/** Loads all admitted server `policy.write` revisions off Main via Policy's registered worker read. */
export async function readAdmittedPolicyRevisionsOffMain(
  dataRoot: string
): Promise<PolicyAdmissionSnapshot> {
  const decisions = await listServerPermissionDecisionsOffMain(dataRoot, CORE_CALLER, {
    kind: 'policy-write',
  });
  const admittedRevisions = new Set<string>();
  for (const decision of decisions) {
    const summary = decision.resourceSummary;
    const revision =
      summary && typeof summary === 'object' && 'policyRevision' in summary
        ? (summary as { policyRevision?: unknown }).policyRevision
        : undefined;
    if (typeof revision === 'string' && revision.length > 0) {
      admittedRevisions.add(revision);
    }
  }
  return {
    dataRoot,
    admittedRevisions,
    hasPriorPolicyWrite: decisions.length > 0,
  };
}

/** Loads admitted server Policy revisions off Main and runs `fn` with that snapshot bound. */
export async function withAdmittedPolicySnapshot<T>(
  dataRoot: string,
  fn: () => T | Promise<T>
): Promise<T> {
  const snapshot = await readAdmittedPolicyRevisionsOffMain(dataRoot);
  return policyAdmissionStorage.run(snapshot, fn);
}

/**
 * Verifies loaded Policy bytes against the bound off-Main Policy admission snapshot.
 *
 * Accepts a single owner shape (`AuthorityDataRoot` = `{ dataRoot }`), never touches synchronous
 * SQLite on Main, and fails closed with typed 503 when no admission snapshot is bound.
 */
export function readAdmittedPolicyDocument(
  owner: AuthorityDataRoot,
  input: unknown
): PolicyDocumentV1 {
  const document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  if (!document.statements.some((statement) => statement.state !== 'inactive')) return document;
  const snapshot = resolveAdmittedPolicySnapshot(owner.dataRoot);
  if (!snapshot) {
    throw new OperationError(
      'policy_admission_unavailable',
      'Admitted Policy revision snapshot is unavailable.',
      503
    );
  }
  const revision = policyDigest(document);
  if (snapshot.admittedRevisions.has(revision)) {
    return document;
  }
  throw new Error('Loaded Policy revision has no admitted native Policy change.');
}

/** Async off-Main version of `readAdmittedPolicyDocument` for serving paths without a bound snapshot. */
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
