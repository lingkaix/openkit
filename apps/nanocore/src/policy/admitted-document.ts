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
  /** How many Policy writes are recorded. It only grows, also when a write brings old content back. */
  readonly writes: number;
}

const policyAdmissionStorage = new AsyncLocalStorage<PolicyAdmissionSnapshot>();
const runtimeServerPolicyReaders = new Map<string, () => unknown>();

/** Registers the active in-memory Server Policy reader for `dataRoot`. */
export function registerRuntimeServerPolicyReader(
  dataRoot: string,
  readPolicy: () => unknown
): void {
  runtimeServerPolicyReaders.set(dataRoot, readPolicy);
}

/** Whether a decision failed because admitted Policy revisions were not loaded, not because Policy denied it. */
export function isPolicyAdmissionUnavailable(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'policy_admission_unavailable';
}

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
    writes: decisions.length,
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

/** @throws OperationError when the caller runs outside an admission, where nothing was loaded. */
function requireSnapshot({ dataRoot }: AuthorityDataRoot): PolicyAdmissionSnapshot {
  const snapshot = resolveAdmittedPolicySnapshot(dataRoot);
  if (!snapshot)
    throw new OperationError(
      'policy_admission_unavailable',
      'Admitted Policy revision snapshot is unavailable.',
      503
    );
  return snapshot;
}

/** Counts the recorded Policy writes, as the current admission loaded them. */
export const admittedPolicyWrites = (owner: AuthorityDataRoot): number =>
  requireSnapshot(owner).writes;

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
  const { admittedRevisions } = requireSnapshot(owner);
  if (admittedRevisions.has(policyDigest(document))) {
    return document;
  }
  throw new Error('Loaded Policy revision has no admitted native Policy change.');
}

/** Reads and verifies the current runtime Server Policy for `owner.dataRoot`, or null when no runtime config is registered. */
export function readAdmittedServerPolicy(owner: AuthorityDataRoot): PolicyDocumentV1 | null {
  const readPolicy = runtimeServerPolicyReaders.get(owner.dataRoot);
  if (!readPolicy) return null;
  const raw = readPolicy();
  if (!raw) return null;
  return readAdmittedPolicyDocument(owner, raw);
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
