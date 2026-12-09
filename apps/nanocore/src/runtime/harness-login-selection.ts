import { isDeepStrictEqual } from 'node:util';
import type {
  AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentPackage,
} from '@openkit/config-schema';
import { responsibleUserIdForActor, workspaceIdForOwner } from '@openkit/protocol';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentSchedulerAdmissionWorkspaceAuthority,
} from '../auth/operation-authorizer.js';
import type { HarnessLoginReplacement } from '../operation-contract.js';
import { TurnStartValidationError } from '../operation-error.js';
import { listProducts, readProduct } from '../storage/control-store-product-records.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import { readNanoHostObservation } from '../storage/nanohost-observation-reader.js';
import {
  type NativeThreadLogin,
  NativeThreadLoginSchema,
  nextNativeThreadLogin,
} from '../storage/native-thread-login.js';
import {
  getVaultGrant,
  getVaultInjectionPlan,
  getVaultInjectionReceipt,
  getVaultReference,
  listExportableWorkspaceVaultGrants,
  listVaultInjectionReceipts,
  readCurrentExhaustedLoginAccounts,
  type VaultGrantRecord,
} from '../storage/vault-native-codecs.js';
import {
  AgentSessionRecordSchema,
  isCurrentAgentSessionStatus,
} from '../storage/workspace-file-records.js';
import { isTargetIssuedEffectAuthority } from '../storage/workspace-import-authority.js';
import {
  type HarnessLoginCandidate,
  hasCurrentHarnessLoginExhaustion,
  selectHarnessLogin,
} from '../vault/login-selection.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  readSchedulerRetirementSelectionContext,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { selectThreadNativeResumeSource } from './native-resume-selection.js';
import type { PrepareAgentSessionForTurnInput } from './types.js';
import { getWorkerBackendSession } from './worker-backend-session-records.js';
import {
  assertCredentialGrantShapeMatchesDeclaration,
  assertCurrentWorkerCredentialAuthority,
} from './worker-credential-authority.js';
import type { WorkerGovernanceNativeResume } from './worker-governance-backend.js';

/** Original redacted selection observation; descriptive only, never authority or retained AEP state. */
export interface HarnessLoginPreferenceSkip {
  readonly requirementId: string;
  readonly preferredGrantId: string;
  readonly selectedGrantId: string;
  readonly reason:
    | 'preferred_grant_revoked'
    | 'quarantined'
    | 'refresh-busy'
    | 'account-exhausted'
    | 'cooldown'
    | 'unavailable';
}

/** One transient proposal carried by prepare/commit/start; no selection state is persisted. */
export interface PreparedHarnessLoginSelection {
  /** Exact authored declaration checked again after canonical setup composition. */
  readonly authored: AgentEnvironmentCredentialDeclaration;
  /** One independently authorized grant; constraints are never combined across grants. */
  readonly grantId: string;
  readonly referenceId: string;
  readonly materialGeneration: number;
  /** Original affinity read before any predecessor retirement. */
  readonly threadLogin: NativeThreadLogin | null;
  /** Exact Thread revision in the admitted Workspace database generation. */
  readonly thread: HarnessLoginThreadRead;
  /** Workspace ACK read-back from this preparation's own predecessor close. */
  readonly departure?: HarnessLoginDeparture & { readonly agentSessionId: string };
  readonly predecessorGrantId: string | null;
  /** Captured from this composition only; later configuration and quota cannot reconstruct it. */
  readonly preferenceSkip?: HarnessLoginPreferenceSkip;
}

/** Canonical affinity and compare token in one selected Workspace generation. */
export interface HarnessLoginThreadRead {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly databasePath: string;
  readonly revision: number;
  readonly login: NativeThreadLogin | null;
}

/** Exact acknowledged successor of the prepared Thread read. */
export interface HarnessLoginDeparture {
  readonly preLogin: NativeThreadLogin;
  readonly postLogin: NativeThreadLogin;
  readonly postRevision: number;
}

/** Reads canonical private affinity without allocating or repairing a Workspace. */
export function readHarnessLoginThread(db: WorkspaceDb, threadId: string): HarnessLoginThreadRead {
  const thread = readProduct(
    db.sqlite,
    { kind: 'workspace', workspaceId: db.workspaceId },
    'thread',
    threadId
  );
  if (!thread) throw unavailable();
  return {
    workspaceId: db.workspaceId,
    threadId,
    databasePath: db.sqlite.name,
    revision: thread.revision,
    login:
      thread.record.login === undefined ? null : NativeThreadLoginSchema.parse(thread.record.login),
  };
}

/** Recognizes only the immediate postimage of the acknowledged original close. */
export function readHarnessLoginDeparture(
  before: HarnessLoginThreadRead,
  after: HarnessLoginThreadRead,
  completedAt: string
): HarnessLoginDeparture | undefined {
  const preLogin = before.login;
  if (!preLogin?.referenceId) return undefined;
  const postLogin = nextNativeThreadLogin(preLogin, null, completedAt);
  const postRevision = before.revision + 1;
  if (!isDeepStrictEqual(after, { ...before, revision: postRevision, login: postLogin }))
    return undefined;
  return { preLogin, postLogin, postRevision };
}

/** Compares the original or acknowledged close revision without accepting arbitrary affinity drift. */
export function assertPreparedHarnessLoginThread(
  current: HarnessLoginThreadRead,
  selection: PreparedHarnessLoginSelection
): void {
  const expected = selection.departure
    ? {
        ...selection.thread,
        revision: selection.departure.postRevision,
        login: selection.departure.postLogin,
      }
    : selection.thread;
  if (!isDeepStrictEqual(current, expected)) throw unavailable();
}

function readLogin(coreDb: CoreDb, input: PrepareAgentSessionForTurnInput): HarnessLoginThreadRead {
  const db = openAdmittedWorkspaceReadDb(coreDb.dataRoot, workspaceIdForOwner(input.turn.owner));
  try {
    return readHarnessLoginThread(db, input.turn.threadId);
  } finally {
    db.sqlite.close();
  }
}

/** A fixed refusal never exposes private inventory or silently retries another candidate. */
function unavailable(): TurnStartValidationError {
  return new TurnStartValidationError(
    'harness_login_unavailable',
    'No current authorized Login selection is available.',
    409
  );
}

/** Candidate reads start with a reviewed grant for this exact execution, never User inventory. */
function candidates(
  coreDb: CoreDb,
  input: PrepareAgentSessionForTurnInput,
  declaration: AgentEnvironmentCredentialDeclaration,
  sessionIds: readonly string[],
  threadLogin: NativeThreadLogin | null,
  refreshBusy: (referenceId: string) => boolean,
  now: string
): { grant: VaultGrantRecord; candidate: HarnessLoginCandidate }[] {
  const workspaceId = workspaceIdForOwner(input.turn.owner);
  const responsibleUserId = responsibleUserIdForActor(input.turn.triggerActor);
  if (
    !responsibleUserId ||
    !currentScheduledTurnWorkspaceAuthority(
      coreDb,
      {
        workspaceId,
        threadId: input.turn.threadId,
        turnId: input.turn.id,
        triggerActor: input.turn.triggerActor,
      },
      'vault.use',
      true
    )
  )
    throw unavailable();
  const rows = listExportableWorkspaceVaultGrants(coreDb, workspaceId).flatMap((grant) => {
    if (
      grant.issuance !== 'target' ||
      grant.status !== 'active' ||
      grant.ownerScope !== 'workspace' ||
      grant.workspaceId !== workspaceId ||
      grant.userId !== null ||
      grant.lifetime !== 'workspace' ||
      grant.approvalId === null ||
      !isTargetIssuedEffectAuthority(grant.approvalId) ||
      grant.policyDecisionId === null ||
      !grant.allowedInjectionPaths.includes('runtime-token') ||
      grant.targetCapabilityId !== null ||
      (grant.targetAgentId !== null && grant.targetAgentId !== input.agentSetup.manifest.id) ||
      (grant.targetAgentSessionId !== null && !sessionIds.includes(grant.targetAgentSessionId)) ||
      (grant.expiresAt !== null && grant.expiresAt <= now)
    )
      return [];
    const reference = getVaultReference(coreDb, grant.vaultReferenceId);
    if (
      !reference ||
      reference.ownerScope !== 'user' ||
      !reference.userId ||
      !reference.login ||
      !isCanonicalUserActive(coreDb, reference.userId) ||
      reference.status !== 'active'
    )
      return [];
    // Shape validation deliberately includes quarantined families in account exhaustion evidence.
    // The live-use predicate continues to reject quarantine independently.
    try {
      assertCredentialGrantShapeMatchesDeclaration(
        {
          agentId: input.agentSetup.manifest.id,
          agentSessionId: grant.targetAgentSessionId ?? sessionIds[0]!,
          workspaceId,
          responsibleUserId,
          now: () => now,
        },
        { ...declaration, vaultGrantId: grant.grantId },
        grant,
        reference
      );
    } catch (error) {
      if (error instanceof TurnStartValidationError) return [];
      throw error;
    }
    const observation = reference.login.observations;
    const left = threadLogin?.lastLeftAt[reference.referenceId];
    const candidate: HarnessLoginCandidate = {
      referenceId: reference.referenceId,
      accountId: reference.login.accountId,
      ownership: reference.userId === responsibleUserId ? 'own' : 'workspace-shared',
      materialGeneration: reference.currentVersion,
      quarantined: reference.login.quarantined,
      refreshBusy: refreshBusy(reference.referenceId),
      ...(left ? { lastLeftAt: Date.parse(left) } : {}),
      ...(observation
        ? {
            quota: {
              state: observation.state,
              materialGeneration: observation.materialGeneration,
              observedAt: Date.parse(observation.observedAt),
            },
          }
        : {}),
    };
    return [{ grant, candidate }];
  });
  let exhaustedAccounts: ReadonlySet<string>;
  try {
    exhaustedAccounts = readCurrentExhaustedLoginAccounts(
      coreDb,
      new Set(rows.map(({ candidate }) => candidate.accountId))
    );
  } catch {
    // A failed canonical check cannot become synthetic availability or disclose private evidence.
    throw unavailable();
  }
  return rows.map((row) =>
    exhaustedAccounts.has(row.candidate.accountId)
      ? { ...row, candidate: { ...row.candidate, accountExhausted: true as const } }
      : row
  );
}

/** Freezes one target after predecessor terminality and before metadata AEP planning. */
export function prepareHarnessLoginSelection(
  coreDb: CoreDb,
  input: PrepareAgentSessionForTurnInput,
  predecessor: AgentEnvironmentPackage | null,
  refreshBusy: (referenceId: string) => boolean,
  now: string
): PreparedHarnessLoginSelection | undefined {
  const declarations =
    input.agentSetup.manifest.sandbox?.credentialDeclarations.filter(
      (value) => value.visibility === 'runtime-token' && value.consumer === 'codex-login'
    ) ?? [];
  if (declarations.length === 0) return undefined;
  const authored = declarations[0]!;
  if (declarations.length !== 1 || authored.consumer !== 'codex-login' || !authored.requirementId)
    throw unavailable();
  // Admission precedes even the private Thread read.
  const workspaceId = workspaceIdForOwner(input.turn.owner);
  if (
    !currentScheduledTurnWorkspaceAuthority(
      coreDb,
      {
        workspaceId,
        threadId: input.turn.threadId,
        turnId: input.turn.id,
        triggerActor: input.turn.triggerActor,
      },
      'vault.use',
      true
    )
  )
    throw unavailable();
  const thread = readLogin(coreDb, input);
  const threadLogin = thread.login;
  const previous = predecessor?.credentials.declarations.find(
    (value) =>
      value.visibility === 'runtime-token' &&
      value.consumer === 'codex-login' &&
      value.requirementId === authored.requirementId &&
      value.id === authored.id
  );
  const rows = candidates(
    coreDb,
    input,
    authored,
    predecessor
      ? [input.freshAgentSessionId, predecessor.scope.agentSessionId]
      : [input.freshAgentSessionId],
    threadLogin,
    refreshBusy,
    now
  );
  // Only the actual predecessor's exact grant may retain a Session-scoped selection.
  const selectable = rows.filter(
    ({ grant }) =>
      grant.targetAgentSessionId === null ||
      grant.targetAgentSessionId === input.freshAgentSessionId ||
      grant.grantId === previous?.vaultGrantId
  );
  const byReference = new Map<string, (typeof selectable)[number]>();
  for (const row of selectable) {
    const existing = byReference.get(row.candidate.referenceId);
    const currentExact =
      row.grant.grantId === previous?.vaultGrantId &&
      row.candidate.referenceId === threadLogin?.referenceId;
    const existingExact =
      existing?.grant.grantId === previous?.vaultGrantId &&
      existing?.candidate.referenceId === threadLogin?.referenceId;
    if (
      !existing ||
      currentExact ||
      (!existingExact && row.grant.grantId === authored.vaultGrantId)
    )
      byReference.set(row.candidate.referenceId, row);
  }
  const preferred = selectable.find(({ grant }) => grant.grantId === authored.vaultGrantId);
  const current = [...byReference.values()].find(
    ({ grant, candidate }) =>
      grant.grantId === previous?.vaultGrantId && candidate.referenceId === threadLogin?.referenceId
  );
  const selectionInput = {
    eligible: [...byReference.values()].map(({ candidate }) => candidate),
    threadBinding: current ? { referenceId: current.candidate.referenceId } : null,
    now: Date.parse(now),
    ...(preferred ? { preferredReferenceId: preferred.candidate.referenceId } : {}),
  };
  // The installed authored value is a continuing preference, not a historical config event.
  // Evaluate both proposals synchronously over this one read set; freeze only one exact target.
  const preferredReplacement =
    preferred &&
    previous &&
    (preferred.grant.grantId !== previous.vaultGrantId ||
      preferred.candidate.referenceId !== threadLogin?.referenceId)
      ? selectHarnessLogin({ ...selectionInput, trigger: 'explicit-request' })
      : undefined;
  // An unusable preference cannot turn ordinary working affinity into a fallback replacement.
  const selected =
    preferredReplacement?.kind === 'target' &&
    preferredReplacement.referenceId === preferred?.candidate.referenceId
      ? preferredReplacement
      : selectHarnessLogin({ ...selectionInput, trigger: 'use' });
  if (selected.kind === 'unavailable') throw unavailable();
  // A same-family keep may still use the exact installed preferred grant in the new AEP.
  // Both grants passed their own checks; matching reference identities never merge authority.
  const row =
    preferred?.candidate.referenceId === selected.referenceId
      ? preferred
      : byReference.get(selected.referenceId);
  if (!row) throw unavailable();
  let preferenceSkip: HarnessLoginPreferenceSkip | undefined;
  if (row.grant.grantId !== authored.vaultGrantId) {
    const preferredGrant = preferred?.grant ?? getVaultGrant(coreDb, authored.vaultGrantId);
    const candidate = preferred?.candidate;
    // A missing authorized candidate cannot justify disclosing foreign grant or reference facts.
    const reason: HarnessLoginPreferenceSkip['reason'] =
      preferredGrant?.ownerScope === 'workspace' &&
      preferredGrant.workspaceId === workspaceId &&
      preferredGrant.issuance === 'target' &&
      preferredGrant.status === 'revoked'
        ? 'preferred_grant_revoked'
        : candidate?.quarantined
          ? 'quarantined'
          : candidate?.refreshBusy
            ? 'refresh-busy'
            : candidate &&
                (candidate.accountExhausted ||
                  selectionInput.eligible.some(
                    (other) =>
                      other.accountId === candidate.accountId &&
                      hasCurrentHarnessLoginExhaustion(other.quota, other.materialGeneration)
                  ))
              ? 'account-exhausted'
              : candidate?.lastLeftAt !== undefined &&
                  selectionInput.now - candidate.lastLeftAt < 60_000
                ? 'cooldown'
                : 'unavailable';
    preferenceSkip = Object.freeze({
      requirementId: authored.requirementId,
      preferredGrantId: authored.vaultGrantId,
      selectedGrantId: row.grant.grantId,
      reason,
    });
  }
  return {
    authored: structuredClone(authored),
    grantId: row.grant.grantId,
    referenceId: row.candidate.referenceId,
    materialGeneration: row.candidate.materialGeneration,
    threadLogin,
    thread,
    predecessorGrantId: previous?.vaultGrantId ?? null,
    ...(preferenceSkip ? { preferenceSkip } : {}),
  };
}

/** Revalidates the selected identity and current account evidence; never runs the selector again. */
export function assertPreparedHarnessLoginSelection(
  coreDb: CoreDb,
  input: PrepareAgentSessionForTurnInput,
  selection: PreparedHarnessLoginSelection,
  agentSessionId: string,
  refreshBusy: (referenceId: string) => boolean,
  now: string
): void {
  const rows = candidates(
    coreDb,
    input,
    selection.authored,
    [agentSessionId],
    selection.departure?.postLogin ?? selection.threadLogin,
    refreshBusy,
    now
  );
  const current = readLogin(coreDb, input);
  assertPreparedHarnessLoginThread(current, selection);
  const selected = rows.find(({ grant }) => grant.grantId === selection.grantId);
  if (
    !selected ||
    selected.candidate.referenceId !== selection.referenceId ||
    selected.candidate.materialGeneration !== selection.materialGeneration ||
    selected.candidate.quarantined ||
    selected.candidate.refreshBusy ||
    selected.candidate.accountExhausted ||
    rows.some(
      ({ candidate }) =>
        candidate.accountId === selected.candidate.accountId &&
        hasCurrentHarnessLoginExhaustion(candidate.quota, candidate.materialGeneration)
    )
  )
    throw unavailable();
  try {
    nextNativeThreadLogin(
      current.login ?? undefined,
      selection.referenceId,
      now,
      selection.departure?.preLogin.referenceId ?? undefined
    );
  } catch {
    throw unavailable();
  }
}

/** Substitutes only the exact authored requirement in a freshly composed setup. */
export function applyPreparedHarnessLoginSelection(
  setup: ResolvedAgentSetup,
  selection: PreparedHarnessLoginSelection
): ResolvedAgentSetup {
  const sandbox = setup.manifest.sandbox;
  const matches =
    sandbox?.credentialDeclarations.filter((value) => value.id === selection.authored.id) ?? [];
  if (!sandbox || matches.length !== 1 || !isDeepStrictEqual(matches[0], selection.authored))
    throw unavailable();
  return {
    ...setup,
    manifest: {
      ...setup.manifest,
      sandbox: {
        ...sandbox,
        credentialDeclarations: sandbox.credentialDeclarations.map((value) =>
          value.id === selection.authored.id ? { ...value, vaultGrantId: selection.grantId } : value
        ),
      },
    },
  };
}

/** Reads canonical Session selection inputs through the existing bounded product reader. */
export function readHarnessLoginThreadSessions(db: WorkspaceDb, threadId: string) {
  const sessions: ReturnType<typeof AgentSessionRecordSchema.parse>[] = [];
  let after = '';
  for (;;) {
    const page = listProducts(
      db.sqlite,
      { kind: 'workspace', workspaceId: db.workspaceId },
      'agent-session',
      after
    );
    if (page.length === 0) return sessions;
    for (const row of page) {
      const session = AgentSessionRecordSchema.parse(row.record);
      if (session.threadId === threadId) sessions.push(session);
      after = session.id;
    }
  }
}

/** Canonical read set only; native publication repeats physical release and current authority. */
export interface HarnessLoginReplacementRead {
  readonly sessions: ReturnType<typeof readHarnessLoginThreadSessions>;
  readonly session: ReturnType<typeof AgentSessionRecordSchema.parse>;
  readonly successor: ReturnType<typeof AgentSessionRecordSchema.parse>;
  readonly packages: readonly ReturnType<typeof requireAgentEnvironmentPackageSnapshot>[];
  readonly predecessor: {
    readonly agentSessionId: string;
    readonly packageSnapshotId: string;
    readonly declarationId: string;
    readonly planId: string;
    readonly receiptId: string;
    readonly referenceId: string;
    readonly attemptId: string;
    readonly nativeResume: WorkerGovernanceNativeResume;
  };
}

/** Correlates the ACTUAL carried resume with one completed delivery, never with old permission. */
export function readHarnessLoginPredecessor(
  coreDb: CoreDb,
  db: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  nativeResume: WorkerGovernanceNativeResume,
  previousReceiptId?: string,
  native?: Parameters<typeof getWorkerBackendSession>[0]
): HarnessLoginReplacementRead {
  const sessions = readHarnessLoginThreadSessions(db, pkg.scope.threadId);
  const source = selectThreadNativeResumeSource(
    sessions.map((session) => ({
      ...session,
      // Preserve the exact optional representation; NEVER infer an old generation.
      retainedStorage:
        session.retainedStorage === null
          ? null
          : {
              storageRef: session.retainedStorage.storageRef,
              workSlotRef: session.retainedStorage.workSlotRef,
              ...(session.retainedStorage.attachmentGeneration === undefined
                ? {}
                : {
                    attachmentGeneration: session.retainedStorage.attachmentGeneration,
                  }),
            },
    })),
    pkg.scope.agentSessionId,
    {
      agentId: pkg.agent.agentId,
      runtimeKind: pkg.agent.runtimeKind,
      adapter: pkg.control.adapter.targetRuntime,
    },
    db
  );
  if (
    !source ||
    source.id !== nativeResume.locator ||
    source.nativeHandleDigest !== nativeResume.digest ||
    !source.environmentPackageSnapshotId
  )
    throw unavailable();
  const oldRecord = requireAgentEnvironmentPackageSnapshot(
    db,
    db.workspaceId,
    source.environmentPackageSnapshotId
  );
  const old = oldRecord.snapshot;
  const selected = pkg.credentials.declarations.filter(
    (value) => value.visibility === 'runtime-token' && value.consumer === 'codex-login'
  );
  const originals = old.credentials.declarations.filter(
    (value) => value.visibility === 'runtime-token' && value.consumer === 'codex-login'
  );
  const declaration = selected[0];
  const original = originals[0];
  if (
    selected.length !== 1 ||
    originals.length !== 1 ||
    !declaration ||
    !original ||
    declaration.consumer !== 'codex-login' ||
    original.consumer !== declaration.consumer ||
    original.id !== declaration.id ||
    original.requirementId !== declaration.requirementId ||
    old.scope.agentSessionId !== source.id ||
    old.scope.workspaceId !== db.workspaceId ||
    old.scope.threadId !== pkg.scope.threadId
  )
    throw unavailable();
  const current = sessions.filter((session) => isCurrentAgentSessionStatus(session.status));
  if (
    isCurrentAgentSessionStatus(source.status) ||
    current.length !== 1 ||
    current[0]!.id !== pkg.scope.agentSessionId
  )
    throw unavailable();
  const planId = `plan_${old.snapshotId}_${original.id}`;
  const plan = getVaultInjectionPlan(coreDb, planId);
  const grant = getVaultGrant(coreDb, original.vaultGrantId);
  const reference = grant ? getVaultReference(coreDb, grant.vaultReferenceId) : null;
  if (
    !plan ||
    plan.packageSnapshotId !== old.snapshotId ||
    plan.grantId !== original.vaultGrantId ||
    plan.injectionVisibility !== 'runtime-token' ||
    !reference?.login
  )
    throw unavailable();
  const receipts =
    previousReceiptId === undefined
      ? listVaultInjectionReceipts(coreDb)
      : [getVaultInjectionReceipt(coreDb, previousReceiptId)].filter((value) => value !== null);
  const completed = receipts.filter(
    (receipt) =>
      (previousReceiptId !== undefined || receipt.revocationStatus === 'active') &&
      receipt.planId === planId &&
      receipt.grantId === original.vaultGrantId &&
      receipt.agentSessionId === source.id &&
      db.sqlite
        .prepare(
          `SELECT 1 FROM vault_use_records u JOIN audit_events a ON a.audit_event_id=u.audit_event_id
       WHERE u.owner_scope='workspace' AND u.workspace_id=? AND u.vault_reference_id=?
       AND u.grant_id=? AND u.plan_id=? AND u.receipt_id=? AND u.agent_session_id=? AND u.outcome='succeeded'
       AND a.workspace_id=? AND a.action='vault.resolve' AND a.outcome='succeeded' LIMIT 1`
        )
        .get(
          db.workspaceId,
          reference.referenceId,
          original.vaultGrantId,
          planId,
          receipt.receiptId,
          source.id,
          db.workspaceId
        )
  );
  if (completed.length !== 1) throw unavailable();
  const packages = new Map<string, ReturnType<typeof requireAgentEnvironmentPackageSnapshot>>();
  let selectedAttempt: string | undefined;
  const attempts = coreDb.sqlite
    .prepare(
      'SELECT attempt_id AS attemptId FROM scheduler_execution_attempts WHERE agent_session_id=? ORDER BY attempt_id'
    )
    .all(source.id);
  for (const row of attempts) {
    if (
      !row ||
      typeof row !== 'object' ||
      !('attemptId' in row) ||
      typeof row.attemptId !== 'string'
    )
      throw unavailable();
    const attempt = requireSchedulerExecutionAttempt(coreDb, row.attemptId);
    if (
      attempt.workspaceId !== db.workspaceId ||
      attempt.threadId !== source.threadId ||
      attempt.phase !== 'closed'
    )
      throw unavailable();
    const observed = native
      ? { state: 'ready' as const, value: getWorkerBackendSession(native, attempt.attemptId) }
      : readNanoHostObservation(coreDb.dataRoot, (sqlite) =>
          getWorkerBackendSession({ sqlite }, attempt.attemptId)
        );
    if (observed.state !== 'ready') throw unavailable();
    const backend = observed.value;
    if (!backend) {
      if (attempt.disposition !== 'not_accepted') throw unavailable();
      continue;
    }
    const record = requireAgentEnvironmentPackageSnapshot(
      db,
      db.workspaceId,
      backend.packageSnapshotId
    );
    if (
      record.snapshot.scope.agentSessionId !== source.id ||
      record.snapshot.scope.threadId !== source.threadId ||
      record.snapshot.scope.turnId !== attempt.turnId ||
      record.snapshotId !== attempt.inputRef ||
      backend.sandboxBindingRef !== attempt.bindingRef
    )
      throw unavailable();
    packages.set(record.snapshotId, record);
    if (record.snapshotId === old.snapshotId) {
      if (selectedAttempt !== undefined) throw unavailable();
      selectedAttempt = attempt.attemptId;
    }
  }
  if (!selectedAttempt || !packages.has(old.snapshotId)) throw unavailable();
  // Retained cross-account continuation is not qualified in v0.1.0. Refuse before
  // audited material resolution; the adapter's later account guard is not a disclosure guard.
  const selectedGrant = getVaultGrant(coreDb, declaration.vaultGrantId);
  const selectedReference = selectedGrant
    ? getVaultReference(coreDb, selectedGrant.vaultReferenceId)
    : null;
  if (!selectedReference?.login || selectedReference.login.accountId !== reference.login.accountId)
    throw unavailable();
  return {
    sessions,
    session: source,
    successor: current[0]!,
    packages: [...packages.values()],
    predecessor: {
      agentSessionId: source.id,
      packageSnapshotId: old.snapshotId,
      declarationId: original.id,
      planId,
      receiptId: completed[0]!.receiptId,
      referenceId: reference.referenceId,
      attemptId: selectedAttempt,
      nativeResume: { ...nativeResume },
    },
  };
}

/** Reads immutable provenance before SQL and freezes the complete, genuinely cleared departure value. */
export function assertHarnessLoginReplacement(
  coreDb: CoreDb,
  db: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  replacement: HarnessLoginReplacement,
  native?: Parameters<typeof getWorkerBackendSession>[0]
): HarnessLoginReplacementRead {
  const result = readHarnessLoginPredecessor(
    coreDb,
    db,
    pkg,
    replacement.nativeResume,
    replacement.previousReceiptId,
    native
  );
  assertPreparedHarnessLoginReplacement(coreDb, db, pkg, replacement, result);
  return result;
}

/** Repeats canonical SQL facts only; package/selector I/O has already finished at preparation. */
export function assertPreparedHarnessLoginReplacement(
  coreDb: CoreDb,
  db: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  replacement: HarnessLoginReplacement,
  prepared: HarnessLoginReplacementRead
): void {
  const thread = readProduct(
    db.sqlite,
    { kind: 'workspace', workspaceId: db.workspaceId },
    'thread',
    pkg.scope.threadId
  );
  const login = thread ? NativeThreadLoginSchema.safeParse(thread.record.login).data : undefined;
  const plan = getVaultInjectionPlan(coreDb, prepared.predecessor.planId);
  const receipt = getVaultInjectionReceipt(coreDb, replacement.previousReceiptId);
  const grant = plan ? getVaultGrant(coreDb, plan.grantId) : null;
  const record = prepared.packages.find(
    (value) => value.snapshotId === prepared.predecessor.packageSnapshotId
  );
  const declaration = record?.retainedSnapshot.credentials.declarations.find(
    (value) => value.id === prepared.predecessor.declarationId
  );
  const successorDeclaration = pkg.credentials.declarations.find(
    (value) => value.id === prepared.predecessor.declarationId
  );
  const successorReceipt = successorDeclaration
    ? getVaultInjectionReceipt(coreDb, `receipt_${pkg.snapshotId}_${successorDeclaration.id}`)
    : null;
  const originalGeneration = prepared.session.retainedStorage?.attachmentGeneration;
  const warm =
    originalGeneration !== undefined &&
    originalGeneration === prepared.successor.retainedStorage?.attachmentGeneration;
  if (
    !login ||
    login.referenceId !== null ||
    !grant ||
    !receipt ||
    !plan ||
    !declaration ||
    !successorDeclaration ||
    plan.packageSnapshotId !== prepared.predecessor.packageSnapshotId ||
    plan.injectionVisibility !== 'runtime-token' ||
    receipt.planId !== plan.planId ||
    receipt.grantId !== grant.grantId ||
    receipt.agentSessionId !== prepared.session.id ||
    receipt.receiptId !== prepared.predecessor.receiptId ||
    (warm &&
      (receipt.attemptId !== prepared.predecessor.attemptId ||
        receipt.exposureClass !== 'guest-direct-bytes' ||
        !receipt.exposureEndedAt ||
        receipt.exposureEndedAt !==
          replacement.clearedLogin.lastLeftAt[prepared.predecessor.referenceId])) ||
    grant.vaultReferenceId !== prepared.predecessor.referenceId ||
    (successorReceipt
      ? receipt.revocationStatus !== 'revoked' ||
        successorReceipt.planId !== `plan_${pkg.snapshotId}_${successorDeclaration.id}` ||
        successorReceipt.grantId !== successorDeclaration.vaultGrantId ||
        successorReceipt.agentSessionId !== pkg.scope.agentSessionId ||
        successorReceipt.revocationStatus !== 'active'
      : receipt.revocationStatus !== 'active') ||
    declaration.vaultGrantId !== grant.grantId ||
    !login.lastLeftAt[grant.vaultReferenceId] ||
    !isDeepStrictEqual(login, replacement.clearedLogin) ||
    !isDeepStrictEqual(readHarnessLoginThreadSessions(db, pkg.scope.threadId), prepared.sessions) ||
    !db.sqlite
      .prepare(`SELECT 1 FROM vault_use_records u JOIN audit_events a ON a.audit_event_id=u.audit_event_id
      WHERE u.owner_scope='workspace' AND u.workspace_id=? AND u.vault_reference_id=? AND u.grant_id=?
      AND u.plan_id=? AND u.receipt_id=? AND u.agent_session_id=? AND u.outcome='succeeded'
      AND a.workspace_id=? AND a.action='vault.resolve' AND a.outcome='succeeded' LIMIT 1`)
      .get(
        db.workspaceId,
        grant.vaultReferenceId,
        grant.grantId,
        plan.planId,
        receipt.receiptId,
        prepared.session.id,
        db.workspaceId
      )
  )
    throw unavailable();
}

/** Shared B09 eligibility check used by both Native seals and first-carriage gates at owner clock. */
export function assertCurrentSchedulerRetirementSelection(
  coreDb: CoreDb,
  input: {
    readonly attemptId: string;
    readonly stage: 'seal' | 'carriage';
    readonly expectedBackendId?: string;
    readonly expectedPackageSnapshotId?: string;
    readonly expectedWorkspaceId?: string;
    readonly expectedScope?: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly agentSessionId?: string;
    };
    readonly warmHandoff?: boolean;
    /** Native whole-Sandbox seal: reads the current revision of B's selected storage, which need not be the retired Sandbox's storage. */
    readonly selectedStorageRevision?: (storageRef: string) => number | undefined;
    readonly residentStorage?: { readonly workspaceId: string; readonly storageRef: string };
    /** Native seal: derives the actual work slot from the seal owner's storage bindings. */
    readonly actualWorkSlotRef?: (slot: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly responsibleUserId: string;
      readonly storageRef?: string;
      readonly reuseWorkSlotRef?: string;
    }) => string;
    /** Capabilities that the resident Sandbox admitted; a warm member may use only these. */
    readonly residentCapabilityIds?: readonly string[];
    /** First carriage reads the selection once: an absent selection then returns null. */
    readonly whenPresent?: true;
  }
): ReturnType<typeof readSchedulerRetirementSelectionContext>['selection'] {
  function refuse(message: string): never {
    throw new TurnStartValidationError('recovery_required', message, 409);
  }
  const { attempt, entry, selection } = readSchedulerRetirementSelectionContext(
    coreDb,
    input.attemptId
  );
  if (!selection)
    return input.whenPresent ? null : refuse('Successor retirement selection is unavailable.');
  const nowIso = new Date().toISOString();
  const now = () => nowIso;
  if (
    attempt.phase !== 'open' ||
    (input.stage === 'seal'
      ? attempt.disposition !== 'not_accepted' ||
        attempt.operationId !== null ||
        attempt.deadline !== null
      : attempt.deadline !== null && !(Date.parse(attempt.deadline) > Date.parse(nowIso))) ||
    selection.queueEntryId !== attempt.queueEntryId ||
    selection.admissionHash !== entry.inputHash ||
    selection.workspaceId !== attempt.workspaceId ||
    selection.threadId !== attempt.threadId ||
    selection.turnId !== attempt.turnId ||
    selection.agentSessionId !== attempt.agentSessionId ||
    selection.packageSnapshotId !== attempt.inputRef ||
    selection.agentId !== entry.requestedAgentId ||
    (input.expectedBackendId !== undefined && attempt.backendId !== input.expectedBackendId) ||
    (input.expectedPackageSnapshotId !== undefined &&
      selection.packageSnapshotId !== input.expectedPackageSnapshotId) ||
    (input.expectedWorkspaceId !== undefined &&
      selection.workspaceId !== input.expectedWorkspaceId) ||
    (input.expectedScope !== undefined &&
      (selection.workspaceId !== input.expectedScope.workspaceId ||
        selection.threadId !== input.expectedScope.threadId ||
        selection.turnId !== input.expectedScope.turnId ||
        (input.expectedScope.agentSessionId !== undefined &&
          selection.agentSessionId !== input.expectedScope.agentSessionId)))
  )
    refuse('Successor retirement selection changed before admission.');

  if (
    readWorkspaceLifecycle(coreDb.sqlite, entry.workspaceId)?.state !== 'active' ||
    !currentSchedulerAdmissionWorkspaceAuthority(coreDb, entry, 'runtime.launch', true)
  )
    refuse('Successor Workspace authority is unavailable.');

  const responsibleUserId = responsibleUserIdForActor(entry.triggerActor);
  if (
    !responsibleUserId ||
    (entry.triggerActor.kind === 'user' && !isCanonicalUserActive(coreDb, responsibleUserId))
  )
    refuse('Successor requester authority is unavailable.');

  if (input.actualWorkSlotRef) {
    const choice = selection.storageChoice;
    const storageRef =
      choice?.kind === 'selected' ? choice.storageRef : input.residentStorage?.storageRef;
    const actualWorkSlotRef = input.actualWorkSlotRef({
      workspaceId: selection.workspaceId,
      threadId: selection.threadId,
      responsibleUserId,
      ...(storageRef ? { storageRef } : {}),
      ...(choice?.kind === 'selected' && choice.reuseWorkSlotRef
        ? { reuseWorkSlotRef: choice.reuseWorkSlotRef }
        : {}),
    });
    const capabilityIds = selection.capabilityIds;
    if (
      selection.workSlotRef !== actualWorkSlotRef ||
      !capabilityIds ||
      (input.residentCapabilityIds &&
        !capabilityIds.every((id) => input.residentCapabilityIds!.includes(id)))
    )
      refuse('Successor retirement selection conflicts with its actual work slot or capabilities.');
  }
  if (input.warmHandoff && selection.storageChoice?.kind === 'fresh')
    refuse('Warm handoff conflicts with fresh storage selection.');
  if (
    input.residentStorage &&
    (input.residentStorage.workspaceId !== selection.workspaceId ||
      (selection.storageChoice?.kind === 'selected' &&
        selection.storageChoice.storageRef !== input.residentStorage.storageRef))
  )
    refuse('Successor storage selection conflicts with resident attachment.');
  if (
    input.selectedStorageRevision &&
    selection.storageChoice?.kind === 'selected' &&
    input.selectedStorageRevision(selection.storageChoice.storageRef) !==
      selection.storageChoice.expectedRevision
  )
    refuse('Successor storage selection conflicts with its current storage revision.');

  assertCurrentWorkerCredentialAuthority(
    coreDb,
    {
      scope: {
        workspaceId: selection.workspaceId,
        threadId: selection.threadId,
        turnId: selection.turnId,
        agentSessionId: selection.agentSessionId,
        triggerActor: entry.triggerActor,
      },
      snapshotId: selection.packageSnapshotId,
      agent: { agentId: selection.agentId },
      credentials: { declarations: selection.credentialDeclarations },
    },
    now
  );

  if (input.warmHandoff) {
    for (const declaration of selection.credentialDeclarations) {
      if (declaration.visibility !== 'runtime-file' && declaration.visibility !== 'runtime-env')
        continue;
      const grant = getVaultGrant(coreDb, declaration.vaultGrantId);
      if (
        !grant ||
        grant.ownerScope !== 'workspace' ||
        grant.workspaceId !== selection.workspaceId ||
        grant.lifetime !== 'workspace' ||
        (grant.targetAgentId !== null && grant.targetAgentId !== selection.agentId) ||
        grant.targetAgentSessionId !== null ||
        grant.targetCapabilityId !== null
      )
        refuse('Warm handoff direct credential audience requires physical retirement.');
    }
  }

  if (selection.harnessLoginReferenceId) {
    const loginRef = getVaultReference(coreDb, selection.harnessLoginReferenceId);
    if (!loginRef || loginRef.status !== 'active' || loginRef.login?.quarantined)
      refuse('Successor Login reference is inactive or quarantined.');
  }

  return selection;
}
