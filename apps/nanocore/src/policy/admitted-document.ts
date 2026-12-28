import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { OperationError } from '../operation-error-core.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { compiledPolicyDigest, compiledPolicyDocument } from './compiled-policy.js';
import type { AuthorityDataRoot } from './operation-authorizer.js';
import { readActiveServerPolicyOffMain } from './policy-storage.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from './statements.js';

/** Server Policy parsed and digested once per active revision snapshot. */
export interface CompiledServerPolicy {
  readonly document: PolicyDocumentV1;
  /** Canonical digest of `document`, computed once when active statements exist. */
  readonly revision: string;
  /** Whether any statement has `state !== 'inactive'`. */
  readonly hasActiveStatements: boolean;
  /** Whether any active statement is a Server-anchored human ordinary user prohibition. */
  readonly hasUserProhibitions: boolean;
  /** Exact raw input object reference when compiled from a fallback test fixture. */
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

/** Parses and hashes Server Policy once per loaded revision snapshot. */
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

/** Off-Main snapshot of the authoritative active Server Policy revision for one `dataRoot`. */
export interface PolicyAdmissionSnapshot {
  readonly dataRoot: string;
  /** Active Server Policy revision ID from Core SQLite (`policy_heads`) when initialized. */
  readonly headRevisionId?: string | null | undefined;
  /** Active Server Policy content digest set (sole active revision). */
  readonly admittedRevisions: ReadonlySet<string>;
  /** Number of committed Server Policy publications in `policy_revisions`. */
  readonly writes: number;
  /** Active Server Policy loaded with this snapshot.
   * `undefined` means Server Policy was not loaded and must fail closed with 503.
   */
  readonly serverPolicy?: CompiledServerPolicy | undefined;
  /** Active Workspace Policies read from Workspace SQLite (`policy_heads`) in this request snapshot. */
  readonly workspacePolicies?: ReadonlyMap<string, PolicyDocumentV1> | undefined;
  /** Whether shipped defaults apply (initial `'shipped-defaults'` origin with empty statements). */
  readonly shippedDefaultsApply?: boolean | undefined;
  /** Derived Policy write-effect posture (`'none'` when untouched shipped defaults apply). */
  readonly policyWriteEffect?: 'none' | 'took-effect' | 'unknown' | undefined;
  /** True when loaded directly from Core SQLite `policy_heads` / `policy_revisions`. */
  readonly fromRevisionStore?: boolean | undefined;
}

/** Runtime configuration surface carrying optional fallback Server Policy for test fixtures. */
export interface CompiledServerPolicyRuntimeConfig {
  readonly current: () => { readonly compiledServerPolicy: CompiledServerPolicy };
}

/** Minimal owner shape carrying `dataRoot` and optional `runtimeConfig`. */
export interface PolicySnapshotOwner {
  readonly dataRoot: string;
  readonly runtimeConfig?: CompiledServerPolicyRuntimeConfig | undefined;
}

const policyAdmissionStorage = new AsyncLocalStorage<PolicyAdmissionSnapshot>();
const fallbackTestPolicies = new Map<string, () => CompiledServerPolicy>();

/**
 * Registers a fallback compiled Server Policy reader for test fixtures that do not initialize
 * Core `policy_heads`. Whenever Core SQLite has an initialized Policy head, the database revision
 * always wins over any fallback reader.
 */
export function registerLoadedServerPolicy(
  dataRoot: string,
  read: () => CompiledServerPolicy
): () => void {
  const key = resolve(dataRoot);
  fallbackTestPolicies.set(key, read);
  return () => {
    if (fallbackTestPolicies.get(key) === read) fallbackTestPolicies.delete(key);
  };
}

/** Reads the fallback test-fixture Server Policy for `dataRoot`, or `undefined` when absent. */
export function resolveLoadedServerPolicy(dataRoot: string): CompiledServerPolicy | undefined {
  return fallbackTestPolicies.get(resolve(dataRoot))?.();
}

/** Extracts fallback compiled Server Policy from `RuntimeConfigManager` when present. */
export function compiledServerPolicyFromRuntimeConfig(
  runtimeConfig: CompiledServerPolicyRuntimeConfig | undefined
): CompiledServerPolicy | undefined {
  return runtimeConfig?.current().compiledServerPolicy;
}

/** Builds a `PolicyAdmissionSnapshot` directly from the ordered Core authority read result. */
export function buildPolicySnapshotFromActiveServerPolicy(
  dataRoot: string,
  active: {
    readonly headRevisionId: string;
    readonly contentDigest: string;
    readonly document: PolicyDocumentV1;
    readonly shippedDefaultsApply: boolean;
    readonly writes: number;
  },
  workspacePolicies?: ReadonlyMap<string, PolicyDocumentV1>
): PolicyAdmissionSnapshot {
  const compiled = compileServerPolicy(active.document);
  return {
    dataRoot,
    headRevisionId: active.headRevisionId,
    admittedRevisions: new Set([active.contentDigest, compiled.revision]),
    writes: active.writes,
    serverPolicy: compiled,
    ...(workspacePolicies && workspacePolicies.size > 0 ? { workspacePolicies } : {}),
    shippedDefaultsApply: active.shippedDefaultsApply,
    policyWriteEffect: active.shippedDefaultsApply ? 'none' : 'took-effect',
    fromRevisionStore: true,
  };
}

/**
 * Returns the active Workspace Policy read from Workspace SQLite (`policy_heads`) in the bound
 * request snapshot, or `undefined` when this Workspace has no SQLite head in the snapshot.
 */
export function readAdmittedWorkspacePolicy(
  owner: AuthorityDataRoot,
  workspaceId: string
): PolicyDocumentV1 | undefined {
  return resolveAdmittedPolicySnapshot(owner.dataRoot)?.workspacePolicies?.get(workspaceId);
}

/** Whether a decision failed because active Policy revision state was unavailable. */
export function isPolicyAdmissionUnavailable(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'policy_admission_unavailable';
}

/** Returns the active off-Main Policy snapshot when bound for `dataRoot`. */
export function resolveAdmittedPolicySnapshot(
  dataRoot: string
): PolicyAdmissionSnapshot | undefined {
  const active = policyAdmissionStorage.getStore();
  return active && active.dataRoot === dataRoot ? active : undefined;
}

/** Runs `fn` with a pre-loaded off-Main Policy snapshot bound for `snapshot.dataRoot`. */
export function runWithAdmittedPolicySnapshot<T>(
  snapshot: PolicyAdmissionSnapshot,
  fn: () => T
): T {
  return policyAdmissionStorage.run(snapshot, fn);
}

/**
 * Loads the active Server Policy revision off-Main directly from Core SQLite (`policy_heads`).
 * Never scans `permission_decisions` history to decide live authorization.
 */
export async function readAdmittedPolicyRevisionsOffMain(
  dataRoot: string,
  fallbackPrecompiled?: CompiledServerPolicy | undefined
): Promise<PolicyAdmissionSnapshot> {
  const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
  if (active.initialized && active.headRevisionId && active.contentDigest && active.document) {
    return buildPolicySnapshotFromActiveServerPolicy(dataRoot, {
      headRevisionId: active.headRevisionId,
      contentDigest: active.contentDigest,
      document: active.document,
      shippedDefaultsApply: active.shippedDefaultsApply,
      writes: active.writes,
    });
  }
  const serverPolicy = fallbackPrecompiled ?? resolveLoadedServerPolicy(dataRoot);
  return {
    dataRoot,
    headRevisionId: null,
    admittedRevisions: new Set(),
    writes: 0,
    shippedDefaultsApply:
      serverPolicy === undefined || serverPolicy.document.statements.length === 0,
    fromRevisionStore: false,
    ...(serverPolicy !== undefined ? { serverPolicy } : {}),
  };
}

/** Loads active Server Policy revision off-Main and runs `fn` with that snapshot bound. */
export async function withAdmittedPolicySnapshot<T>(
  ownerOrDataRoot: string | PolicySnapshotOwner,
  fn: () => T | Promise<T>
): Promise<T> {
  const dataRoot = typeof ownerOrDataRoot === 'string' ? ownerOrDataRoot : ownerOrDataRoot.dataRoot;
  const fallback =
    typeof ownerOrDataRoot === 'string'
      ? undefined
      : compiledServerPolicyFromRuntimeConfig(ownerOrDataRoot.runtimeConfig);
  const snapshot = await readAdmittedPolicyRevisionsOffMain(dataRoot, fallback);
  return policyAdmissionStorage.run(snapshot, fn);
}

function requireSnapshot({ dataRoot }: AuthorityDataRoot): PolicyAdmissionSnapshot {
  const snapshot = resolveAdmittedPolicySnapshot(dataRoot);
  if (!snapshot) {
    throw new OperationError(
      'policy_admission_unavailable',
      'Active Policy revision snapshot is unavailable.',
      503
    );
  }
  return snapshot;
}

/** Counts committed Server Policy publications in the bound snapshot. */
export const admittedPolicyWrites = (owner: AuthorityDataRoot): number =>
  requireSnapshot(owner).writes;

/**
 * Whether shipped defaults apply (initial `'shipped-defaults'` revision with empty statements).
 * An explicitly emptied Policy (`admitted-import` or `publication`) returns `false`.
 */
export function shippedPolicyApplies(
  owner: AuthorityDataRoot,
  document: PolicyDocumentV1
): boolean {
  if (document.statements.length > 0) return false;
  const snapshot = requireSnapshot(owner);
  if (snapshot.shippedDefaultsApply === undefined) {
    throw new OperationError(
      'policy_admission_unavailable',
      'It is not known whether shipped Policy defaults apply. Inspect or publish a Policy revision.',
      503
    );
  }
  return snapshot.shippedDefaultsApply;
}

const UNREADABLE_POLICY_MESSAGE =
  'Active Policy revision cannot be read as a valid Policy. Inspect and publish a valid Policy revision.';

function unadmittedPolicyError(): OperationError {
  return new OperationError(
    'policy_admission_unavailable',
    'Policy revision does not match the active committed Policy head.',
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
  if (snapshot.fromRevisionStore || snapshot.admittedRevisions.has(compiled.revision)) {
    return compiled.document;
  }
  throw unadmittedPolicyError();
}

/**
 * Returns the active Server Policy document from the bound off-Main revision snapshot.
 * When Core SQLite has an active revision head, it is the sole source of truth regardless of
 * any legacy file-supplied `input`.
 */
export function readAdmittedPolicyDocument(
  owner: AuthorityDataRoot,
  input: unknown
): PolicyDocumentV1 {
  const snapshot = resolveAdmittedPolicySnapshot(owner.dataRoot);
  if (snapshot?.fromRevisionStore && snapshot.serverPolicy) {
    return verifyCompiledPolicy(snapshot.serverPolicy, snapshot);
  }
  if (snapshot?.serverPolicy && input !== undefined && input !== null) {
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
 * Returns the active Server Policy when it contains active user prohibitions, or null when loaded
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

/** Async off-Main read of the active Server Policy revision from Core SQLite. */
export async function readAdmittedPolicyDocumentOffMain(
  dataRoot: string,
  input?: unknown,
  fallbackPrecompiled?: CompiledServerPolicy | undefined
): Promise<PolicyDocumentV1> {
  const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
  if (active.initialized && active.document) {
    return active.document;
  }
  const compiled = fallbackPrecompiled ?? resolveLoadedServerPolicy(dataRoot);
  if (compiled && input !== undefined && input !== null && input === compiled.document) {
    if (compiled.invalidError) {
      throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
        cause: compiled.invalidError,
      });
    }
    if (!compiled.hasActiveStatements) return compiled.document;
  }
  let document: PolicyDocumentV1;
  try {
    document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  } catch (error) {
    throw new OperationError('policy_admission_unavailable', UNREADABLE_POLICY_MESSAGE, 503, {
      cause: error,
    });
  }
  const parsed = compiledPolicyDocument(document);
  if (!parsed.hasActiveStatements) return document;
  throw unadmittedPolicyError();
}
