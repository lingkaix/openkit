import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { OperationError } from '../operation-error-core.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { compiledPolicyDigest, compiledPolicyDocument } from './compiled-policy.js';
import type { AuthorityDataRoot } from './operation-authorizer.js';
import {
  listServerPermissionDecisionsOffMain,
  type PolicyWriteEffect,
  readPolicyWriteEffectOffMain,
} from './policy-storage.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from './statements.js';

/** Server Policy parsed and digested once per loaded configuration snapshot. */
export interface CompiledServerPolicy {
  readonly document: PolicyDocumentV1;
  /** Canonical digest of `document`, computed once on load when active statements exist. */
  readonly revision: string;
  /** Whether any statement has `state !== 'inactive'` and must match an admitted Policy write. */
  readonly hasActiveStatements: boolean;
  /** Whether any active statement is a Server-anchored human ordinary user prohibition. */
  readonly hasUserProhibitions: boolean;
  /** Exact raw `policy.mediation` object reference compiled into this snapshot, for fail-closed invalid-snapshot hits. */
  readonly rawInput?: unknown;
  /** Captured validation/parse failure so serving authorization fails closed instead of ignoring Policy. */
  readonly invalidError?: Error | undefined;
}

const EMPTY_POLICY_REVISION = policyDigest(EMPTY_POLICY_DOCUMENT);

/** Compiled representation of an empty Server Policy (no active statements). */
export const EMPTY_COMPILED_SERVER_POLICY: CompiledServerPolicy = {
  document: EMPTY_POLICY_DOCUMENT,
  revision: EMPTY_POLICY_REVISION,
  hasActiveStatements: false,
  hasUserProhibitions: false,
};

/** Parses and hashes Server Policy once when a configuration snapshot is loaded or reloaded. */
export function compileServerPolicy(input: unknown): CompiledServerPolicy {
  if (input === undefined || input === null) {
    return EMPTY_COMPILED_SERVER_POLICY;
  }
  try {
    const document = validatePolicyDocument(input);
    const compiled = compiledPolicyDocument(document);
    const hasActiveStatements = compiled.hasActiveStatements;
    const hasUserProhibitions = compiled.serverUserProhibitions.length > 0;
    const revision = hasActiveStatements ? compiledPolicyDigest(document) : EMPTY_POLICY_REVISION;
    return {
      document,
      revision,
      hasActiveStatements,
      hasUserProhibitions,
      rawInput: input,
    };
  } catch (error) {
    return {
      ...EMPTY_COMPILED_SERVER_POLICY,
      rawInput: input,
      invalidError: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/** Off-Main snapshot of admitted server `policy.write` revisions and loaded Server Policy for one `dataRoot`. */
export interface PolicyAdmissionSnapshot {
  readonly dataRoot: string;
  readonly admittedRevisions: ReadonlySet<string>;
  /** How many Policy writes are recorded. It only grows, also when a write brings old content back. */
  readonly writes: number;
  /**
   * Server Policy loaded with this admission snapshot.
   * `undefined` means Server Policy was not loaded and must fail closed with 503.
   */
  readonly serverPolicy?: CompiledServerPolicy | undefined;
  /** Whether a Policy write ever took effect. Read only for an empty Policy, which cannot say it. */
  readonly policyWriteEffect?: PolicyWriteEffect | undefined;
}

/** Runtime configuration surface providing the one pre-compiled Server Policy for this process. */
export interface CompiledServerPolicyRuntimeConfig {
  readonly current: () => { readonly compiledServerPolicy: CompiledServerPolicy };
}

/** Minimal owner shape carrying `dataRoot` and optional live `runtimeConfig` for O(1) Server Policy reads. */
export interface PolicySnapshotOwner {
  readonly dataRoot: string;
  readonly runtimeConfig?: CompiledServerPolicyRuntimeConfig | undefined;
}

const policyAdmissionStorage = new AsyncLocalStorage<PolicyAdmissionSnapshot>();
const loadedServerPolicies = new Map<string, () => CompiledServerPolicy>();

/**
 * Registers the serving process's loaded Server Policy reader for one canonical `dataRoot`.
 * Every serving authorization path for that root reads this one loaded snapshot instead of disk.
 */
export function registerLoadedServerPolicy(
  dataRoot: string,
  read: () => CompiledServerPolicy
): () => void {
  const key = resolve(dataRoot);
  loadedServerPolicies.set(key, read);
  return () => {
    if (loadedServerPolicies.get(key) === read) loadedServerPolicies.delete(key);
  };
}

/** Reads the serving process's loaded Server Policy for `dataRoot`, or `undefined` when unloaded. */
export function resolveLoadedServerPolicy(dataRoot: string): CompiledServerPolicy | undefined {
  return loadedServerPolicies.get(resolve(dataRoot))?.();
}

/** Extracts the pre-compiled Server Policy from a live `RuntimeConfigManager`. */
export function compiledServerPolicyFromRuntimeConfig(
  runtimeConfig: CompiledServerPolicyRuntimeConfig | undefined
): CompiledServerPolicy | undefined {
  return runtimeConfig?.current().compiledServerPolicy;
}

/** Whether a decision failed because admitted Policy revisions or Server Policy were not loaded. */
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

/** Loads all admitted server `policy.write` revisions and Server Policy off Main. */
export async function readAdmittedPolicyRevisionsOffMain(
  dataRoot: string,
  precompiledServerPolicy?: CompiledServerPolicy | undefined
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
  const serverPolicy = precompiledServerPolicy ?? resolveLoadedServerPolicy(dataRoot);
  return {
    dataRoot,
    admittedRevisions,
    writes: decisions.length,
    ...(serverPolicy === undefined || serverPolicy.document.statements.length === 0
      ? {
          policyWriteEffect:
            decisions.length === 0
              ? ('none' as const)
              : await readPolicyWriteEffectOffMain(dataRoot, CORE_CALLER),
        }
      : {}),
    ...(serverPolicy !== undefined ? { serverPolicy } : {}),
  };
}

/** Loads admitted server Policy revisions and Server Policy off Main and runs `fn` with that snapshot bound. */
export async function withAdmittedPolicySnapshot<T>(
  ownerOrDataRoot: string | PolicySnapshotOwner,
  fn: () => T | Promise<T>
): Promise<T> {
  const dataRoot = typeof ownerOrDataRoot === 'string' ? ownerOrDataRoot : ownerOrDataRoot.dataRoot;
  const compiled =
    typeof ownerOrDataRoot === 'string'
      ? undefined
      : compiledServerPolicyFromRuntimeConfig(ownerOrDataRoot.runtimeConfig);
  const snapshot = await readAdmittedPolicyRevisionsOffMain(dataRoot, compiled);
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
 * Whether the shipped defaults decide, because the Policy is empty and no Policy write ever took
 * effect. A person who emptied the Policy has decided, so the defaults do not come back.
 *
 * @throws OperationError when that is not known; not knowing is never a default.
 */
export function shippedPolicyApplies(
  owner: AuthorityDataRoot,
  document: PolicyDocumentV1
): boolean {
  if (document.statements.length > 0) return false;
  const effect = requireSnapshot(owner).policyWriteEffect;
  if (effect === undefined || effect === 'unknown')
    throw new OperationError(
      'policy_admission_unavailable',
      'It is not known whether the last Policy change took effect. An administrator has to apply a Policy.',
      503
    );
  return effect === 'none';
}

const UNREADABLE_POLICY_MESSAGE =
  'Loaded Policy configuration cannot be read as a valid Policy. Repair config/server.jsonc and reload.';

function unadmittedPolicyError(): OperationError {
  return new OperationError(
    'policy_admission_unavailable',
    'Loaded Policy revision has no admitted native Policy change. Repair or reload config/server.jsonc through a native Policy change.',
    503
  );
}

function verifyCompiledPolicy(
  compiled: CompiledServerPolicy,
  snapshot: PolicyAdmissionSnapshot
): PolicyDocumentV1 {
  if (compiled.invalidError) {
    throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
      cause: compiled.invalidError,
    });
  }
  if (!compiled.hasActiveStatements) return compiled.document;
  if (snapshot.admittedRevisions.has(compiled.revision)) {
    return compiled.document;
  }
  throw unadmittedPolicyError();
}

/**
 * Verifies loaded Policy bytes against the bound off-Main Policy admission snapshot.
 *
 * Accepts a single owner shape (`AuthorityDataRoot` = `{ dataRoot }`), never touches synchronous
 * SQLite on Main, reuses pre-compiled Server Policy when the exact loaded object matches, and fails
 * closed with typed 503 when no admission snapshot is bound or Policy is unreadable/unadmitted.
 */
export function readAdmittedPolicyDocument(
  owner: AuthorityDataRoot,
  input: unknown
): PolicyDocumentV1 {
  const snapshot = resolveAdmittedPolicySnapshot(owner.dataRoot);
  if (snapshot?.serverPolicy && input !== undefined && input !== null) {
    // Only deep-frozen compiled documents hit the O(1) cache; mutable caller objects always re-validate.
    if (input === snapshot.serverPolicy.document) {
      return verifyCompiledPolicy(snapshot.serverPolicy, snapshot);
    }
    if (snapshot.serverPolicy.invalidError && input === snapshot.serverPolicy.rawInput) {
      return verifyCompiledPolicy(snapshot.serverPolicy, snapshot);
    }
  }
  let document: PolicyDocumentV1;
  try {
    document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  } catch (error) {
    throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
      cause: error,
    });
  }
  const compiled = compiledPolicyDocument(document);
  if (!compiled.hasActiveStatements) return document;
  const admitted = snapshot ?? requireSnapshot(owner);
  if (admitted.admittedRevisions.has(compiledPolicyDigest(document))) {
    return document;
  }
  throw unadmittedPolicyError();
}

/**
 * Returns the admitted Server Policy when it contains active user prohibitions, or null when loaded
 * with no active user prohibitions. Throws typed 503 when Server Policy was not loaded.
 */
export function readAdmittedServerPolicy(owner: AuthorityDataRoot): PolicyDocumentV1 | null {
  const snapshot = requireSnapshot(owner);
  const compiled = snapshot.serverPolicy;
  if (!compiled) {
    throw new OperationError(
      'policy_admission_unavailable',
      'Server Policy snapshot is unavailable.',
      503
    );
  }
  const document = verifyCompiledPolicy(compiled, snapshot);
  return compiled.hasUserProhibitions ? document : null;
}

/** Async off-Main version of `readAdmittedPolicyDocument` for serving paths without a bound snapshot. */
export async function readAdmittedPolicyDocumentOffMain(
  dataRoot: string,
  input: unknown,
  precompiledServerPolicy?: CompiledServerPolicy | undefined
): Promise<PolicyDocumentV1> {
  const compiled = precompiledServerPolicy ?? resolveLoadedServerPolicy(dataRoot);
  let document: PolicyDocumentV1;
  let revision: string;
  if (compiled && input !== undefined && input !== null && input === compiled.document) {
    // Only deep-frozen compiled documents hit the O(1) cache; mutable caller objects always re-validate.
    if (compiled.invalidError) {
      throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
        cause: compiled.invalidError,
      });
    }
    if (!compiled.hasActiveStatements) return compiled.document;
    document = compiled.document;
    revision = compiled.revision;
  } else if (
    compiled &&
    compiled.invalidError &&
    input !== undefined &&
    input !== null &&
    input === compiled.rawInput
  ) {
    throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
      cause: compiled.invalidError,
    });
  } else {
    try {
      document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
    } catch (error) {
      throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
        cause: error,
      });
    }
    const parsed = compiledPolicyDocument(document);
    if (!parsed.hasActiveStatements) return document;
    revision = compiledPolicyDigest(document);
  }
  const decisions = await listServerPermissionDecisionsOffMain(dataRoot, CORE_CALLER, {
    kind: 'policy-write',
    policyRevision: revision,
  });
  if (decisions.length > 0) {
    return document;
  }
  throw unadmittedPolicyError();
}
