import { checkWorkspacePolicyDocument } from '@openkit/config-schema';
import {
  type ActorRef,
  ApprovalRequestIdSchema,
  ArtifactIdSchema,
  allocateEntityId,
  PolicyDigestV1Schema,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  type PolicyGroupV1,
  PolicyPrincipalV1Schema,
  policySubjectMatchesPerson,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  effectivePolicyStatementDigest,
  policyDigest,
  sha256CanonicalJson,
} from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { DeploymentAdminRequiredError } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  evaluateCoreAuthorizationInTx,
  getOpenKitAccessTokenRecordInTx,
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
  txAuthorityReader,
} from '../auth/identity-tx.js';
import { loadBootConfig } from '../config/boot-config.js';
import { parseStrictConfigJsonc } from '../config/config-spine-contract.js';
import {
  type ConfigurationRevisionKind,
  defineConfigurationRevisionKind,
  type OfflineApplyConfirmation,
  type RevisionScope,
  type StoredRevisionRecord,
} from '../config/configuration-revisions.js';
import { OperationError } from '../operation-error-core.js';
import type {
  EarlierRequest,
  StorageReadContext,
  StorageReadTx,
  StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  readInstallationAuditIdInTx,
  readRevisionGenerationContextInTx,
  writeInstallationAuditIdInTx,
} from '../storage/installation-audit.js';
import {
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  CORE_CALLER,
  readActiveMemberRevision,
} from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { isServerPolicyAuthorEligible } from './authority-evaluator.js';
import {
  delegatedRefreshAllowance,
  isPolicyRestriction,
  isServerUserProhibitionStatement,
  type PolicyStatement,
} from './default-policy.js';
import {
  canonicalPolicyReviewInput,
  computePolicyProposalReviewInTx,
  extractReferencedWorkspaceIds,
  type ReadAcceptedPolicyProposalInTx,
} from './policy-proposal.js';
import {
  findPolicyRevisionByRequestKeyInTx,
  getCachedCompiledPolicyDocument,
  listPolicyRevisionsInTx,
  parsePolicyDocumentForScope,
  readInitialPolicyRevisionInTx,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  validatePolicyRevisionExtensions,
  writeInitialPolicyRevisionInTx,
  writePublishedPolicyRevisionInTx,
} from './policy-revision-sql.js';
import {
  assertConfigurationApplyIdentityInTx,
  hasPolicyPublicationDecisionInTx,
  PolicyWorkspaceRequirementSchema,
  recordProductPermissionDecisionInTx,
  type StoragePolicyActor,
  StoragePolicyActorSchema,
  serverPolicyPublicationKey,
  toRuntimeActor,
} from './policy-storage.js';
import { verifyResourcePolicyGrantInTx } from './resource-policy-edit.js';
import { groupWithoutSwitch } from './statements.js';
import {
  buildEvaluatedRulesOrUndefined,
  canPersonChangePolicy,
  evaluatedRulesOfKernelDecision,
  evaluatePolicyKernel,
  type ProductAccessTarget,
  policyScopeContains,
} from './workspace-access.js';

const EMPTY_POLICY_DOCUMENT: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
const MAX_POLICY_TEXT_BYTES = 512 * 1024;
const SHIPPED_TEMPLATE_VERSION = 'openkit-policy-defaults-v1';

/** Semantic diff between any two Policy revisions of the same scope. */
export interface PolicyRevisionDiff {
  readonly classification: 'unchanged' | 'narrowing' | 'widening' | 'mixed';
  readonly addedStatementIds: readonly string[];
  readonly removedStatementIds: readonly string[];
  readonly changedStatementIds: readonly string[];
  readonly addedGroupIds: readonly string[];
  readonly removedGroupIds: readonly string[];
  readonly changedGroupIds: readonly string[];
  readonly grantsAdded: readonly string[];
  readonly grantsRemoved: readonly string[];
  readonly prohibitionsAdded: readonly string[];
  readonly prohibitionsRemoved: readonly string[];
  readonly conditionsChanged: readonly string[];
  readonly wideningStatementIds: readonly string[];
  readonly affectedPrincipalIds: readonly string[];
  readonly affectedWorkspaceIds: readonly string[];
  readonly preservesAdminAccess: boolean;
  readonly requiresWorkspaceHumanApproval: boolean;
  readonly shippedDefaultsEnded: boolean;
  readonly rollbackSourceRevisionId: string | null;
}

const PolicyCandidateRefSchema = z.strictObject({
  artifactId: ArtifactIdSchema,
  artifactVersion: z.literal(1),
  contentDigest: PolicyDigestV1Schema,
});

const PolicyPreviewInputSchema = z.strictObject({
  expectedHeadRevisionId: PolicyDigestV1Schema,
  proposed: z.union([PolicyDocumentV1Schema, z.string().min(1)]),
  rationale: z.string().min(1),
  proposer: PolicyPrincipalV1Schema,
  serverMode: z.boolean().optional(),
  rollbackSourceRevisionId: PolicyDigestV1Schema.optional(),
  affectedWorkspaces: z.array(PolicyWorkspaceRequirementSchema).optional(),
  historyWorkspaceId: WorkspaceIdSchema.optional(),
});

export type PolicyPreviewInput = z.output<typeof PolicyPreviewInputSchema>;

const PolicyPublishInputSchema = z.strictObject({
  requestId: RequestIdSchema,
  expectedHeadRevisionId: PolicyDigestV1Schema,
  proposed: z.union([PolicyDocumentV1Schema, z.string().min(1)]),
  rationale: z.string().min(1),
  proposer: PolicyPrincipalV1Schema,
  actor: StoragePolicyActorSchema,
  decidingActor: StoragePolicyActorSchema.optional(),
  serverMode: z.boolean(),
  reviewContextDigest: PolicyDigestV1Schema.optional(),
  rollbackSourceRevisionId: PolicyDigestV1Schema.optional(),
  candidate: PolicyCandidateRefSchema.optional(),
  approvalRequestId: ApprovalRequestIdSchema.optional(),
  humanConfirmation: z.string().min(1).optional(),
  threadId: ThreadIdSchema.optional(),
  turnId: TurnIdSchema.optional(),
  affectedWorkspaces: z.array(PolicyWorkspaceRequirementSchema).optional(),
  historyWorkspaceId: WorkspaceIdSchema.optional(),
  offlineReason: z.string().min(1).optional(),
});

export type PolicyPublishInput = z.output<typeof PolicyPublishInputSchema>;

const PolicyInitInputSchema = z.discriminatedUnion('origin', [
  z.strictObject({
    origin: z.literal('shipped-defaults'),
    sourceFormat: z.enum([
      'shipped-template-v1',
      'legacy-server-jsonc-v1',
      'legacy-workspace-jsonc-v1',
    ]),
    sourceDigest: PolicyDigestV1Schema,
    sourceReason: z.string().min(1),
    document: PolicyDocumentV1Schema.optional(),
    auditAction: z.enum(['core.initialize', 'policy.upgrade-convert']).optional(),
  }),
  z.strictObject({
    origin: z.literal('admitted-import'),
    sourceFormat: z.enum(['legacy-server-jsonc-v1', 'legacy-workspace-jsonc-v1']),
    sourceDigest: PolicyDigestV1Schema,
    sourceReason: z.string().min(1).nullable().optional(),
    sourceActor: z
      .strictObject({
        kind: z.enum(['user', 'agent', 'integration', 'system', 'automation']),
        id: z.string().min(1),
      })
      .nullable()
      .optional(),
    sourceDecisionId: z.string().min(1).nullable().optional(),
    document: PolicyDocumentV1Schema,
    auditAction: z.enum(['core.initialize', 'policy.upgrade-convert']).optional(),
  }),
]);

export type PolicyInitInput = z.output<typeof PolicyInitInputSchema>;

interface PolicyPublishAuthResult {
  readonly authorizationRevision: string;
  readonly expiresAtMs: number | null;
  readonly kernelEffect: 'allow';
  readonly kernelReason: string;
  readonly evaluatedRules: ReturnType<typeof buildEvaluatedRulesOrUndefined>;
  readonly actor: StoragePolicyActor;
  readonly proposer: { readonly kind: 'human' | 'agent'; readonly id: string };
  readonly rationale: string;
  readonly decidingActor: ActorRef;
  readonly approvalId: string | null;
  readonly diff: PolicyRevisionDiff;
}

function isActiveRestriction(statement: PolicyStatement): boolean {
  return (
    statement.state === 'active' &&
    (!statement.lifetime.notAfter || Date.parse(statement.lifetime.notAfter) > Date.now()) &&
    isPolicyRestriction(statement)
  );
}

function preservesRestriction(
  before: PolicyStatement,
  after: PolicyStatement | undefined,
  beforeGroups?: readonly PolicyGroupV1[],
  afterGroups?: readonly PolicyGroupV1[]
): boolean {
  if (!after || !isActiveRestriction(after)) return false;
  const fixed = (statement: PolicyStatement) => {
    const {
      author: _author,
      authoredAt: _time,
      scope: _scope,
      lifetime: _lifetime,
      ...rest
    } = statement;
    return rest;
  };
  const bound = (value: string | number | undefined) =>
    value === undefined
      ? Number.POSITIVE_INFINITY
      : typeof value === 'string'
        ? Date.parse(value)
        : value;
  return (
    policyDigest(fixed(before)) === policyDigest(fixed(after)) &&
    policyScopeContains(after.scope, before.scope, afterGroups, beforeGroups) &&
    policyDigest(before.lifetime.anchor) === policyDigest(after.lifetime.anchor) &&
    bound(after.lifetime.notAfter) >= bound(before.lifetime.notAfter) &&
    bound(after.lifetime.uses) >= bound(before.lifetime.uses)
  );
}

function parseSubmittedPolicyDocument(scope: RevisionScope, raw: unknown): PolicyDocumentV1 {
  if (scope.kind === 'workspace') {
    const checked = checkWorkspacePolicyDocument(scope.workspaceId, raw);
    if (!(checked instanceof Error)) return checked;
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'Policy', check: 'policy-submitted-document', stage: 'validate' },
      { cause: checked }
    );
  }
  let parsed: PolicyDocumentV1;
  try {
    parsed = parsePolicyDocumentForScope(scope, raw);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'Policy', check: 'policy-submitted-document', stage: 'validate' },
      { cause: error }
    );
  }
  try {
    for (const statement of parsed.statements) groupWithoutSwitch(statement);
  } catch (error) {
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'Policy', check: 'policy-submitted-document', stage: 'validate' },
      { cause: error }
    );
  }
  return parsed;
}

function parsePolicyTextForScope(scope: RevisionScope, text: string): PolicyDocumentV1 {
  // Only submitted text crosses this validation boundary. A failed retained read is not bad input.
  let raw: Record<string, unknown>;
  try {
    raw = parseStrictConfigJsonc(text, MAX_POLICY_TEXT_BYTES, 'Policy JSONC');
  } catch (error) {
    if (!(error instanceof OperationError && error.code === 'invalid_request')) throw error;
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'Policy', check: 'policy-submitted-document', stage: 'validate' },
      { cause: error }
    );
  }
  return parseSubmittedPolicyDocument(scope, raw);
}

function resolveProposedDocument(
  scope: RevisionScope,
  proposed: PolicyDocumentV1 | string
): PolicyDocumentV1 {
  return typeof proposed === 'string'
    ? parsePolicyTextForScope(scope, proposed)
    : parseSubmittedPolicyDocument(scope, proposed);
}

function collectPrincipals(document: PolicyDocumentV1): readonly string[] {
  const principals = new Set<string>();
  for (const g of document.groups ?? []) {
    for (const m of g.members) principals.add(m);
  }
  for (const s of document.statements) {
    principals.add(s.author.id);
    for (const sub of s.scope.subjects) {
      if (sub.kind === 'human' || sub.kind === 'agent') principals.add(sub.id);
    }
  }
  return [...principals].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function coreTxForScope(ctx: StorageReadContext, scope: RevisionScope): StorageReadTx {
  if (scope.kind === 'server') return ctx.tx;
  if (!ctx.coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'policy-core-view-missing',
      stage: 'validate',
    });
  }
  return ctx.coreTx;
}

function computeAuthorityExpiresAtMs(
  coreTx: StorageReadTx,
  actor: Actor,
  now: Date
): number | null {
  let minExpiry: number | null = null;
  const note = (ms: number | null | undefined) => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return;
    minExpiry = minExpiry === null ? ms : Math.min(minExpiry, ms);
  };
  const walkToken = (startTokenId: string) => {
    const seen = new Set<string>();
    let current: string | null = startTokenId;
    for (let depth = 0; depth < 64 && current !== null; depth += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const token = getOpenKitAccessTokenRecordInTx(coreTx, current);
      if (!token) break;
      note(Date.parse(token.expiresAt));
      if (token.status === 'rotated' && token.rotatedGraceExpiresAt) {
        note(Date.parse(token.rotatedGraceExpiresAt));
      }
      current = token.issuerRef?.kind === 'token' ? token.issuerRef.id : null;
    }
  };
  if (actor.kind === 'session') {
    if (actor.sessionId) {
      const session = coreTx.get<{ readonly expiresAt: number }>(
        'SELECT expires_at AS expiresAt FROM session WHERE id = ?',
        actor.sessionId
      );
      if (session) note(session.expiresAt);
    }
    const adminTokenId = resolveSessionDeploymentAdminTokenIdInTx(coreTx, actor.userId, now);
    if (adminTokenId) walkToken(adminTokenId);
  } else if (actor.kind === 'token' && actor.tokenId) {
    walkToken(actor.tokenId);
  }
  // Policy is evaluated again at commit. An unrelated allowance is not a credential expiry.
  return minExpiry;
}

function listUsableDeploymentAdminsInTx(
  coreTx: StorageReadTx,
  serverMode: boolean,
  now: Date
): readonly { readonly userId: string; readonly personalWorkspaceId: string }[] {
  const rows = coreTx.all<{
    readonly userId: string;
    readonly kind: string;
    readonly personalWorkspaceId: string;
  }>(
    `SELECT u.id AS userId, u.kind, u.personal_workspace_id AS personalWorkspaceId
     FROM users u
     JOIN workspace_registry w ON w.workspace_id = u.personal_workspace_id
     WHERE u.status = 'active'
       AND u.kind IN ('local', 'human')
       AND w.status = 'active'
       AND w.lifecycle_state = 'active'
       AND w.owner_user_id = u.id`
  );
  return rows
    .filter(
      (row) =>
        (!serverMode && row.kind === 'local') ||
        resolveSessionDeploymentAdminTokenIdInTx(coreTx, row.userId, now) !== null
    )
    .map(({ userId, personalWorkspaceId }) => ({ userId, personalWorkspaceId }));
}

function checkPreservesAdminAccessInTx(
  coreTx: StorageReadTx,
  proposed: PolicyDocumentV1,
  serverMode: boolean,
  nowMs: number
): boolean {
  if (!proposed.statements.some(isServerUserProhibitionStatement)) return true;
  const usableAdmins = listUsableDeploymentAdminsInTx(coreTx, serverMode, new Date(nowMs));
  const serverPolicy = { document: proposed, now: nowMs };
  return usableAdmins.some((admin) => canPersonChangePolicy({ ...admin, serverPolicy }));
}

/** Computes a complete semantic Policy diff between `base` and `proposed`. */
export function computePolicyRevisionDiffInTx(
  ctx: StorageReadContext,
  scope: RevisionScope,
  base: StoredRevisionRecord<PolicyDocumentV1>,
  proposed: PolicyDocumentV1,
  options?: {
    readonly rollbackSourceRevisionId?: string | undefined;
    readonly serverMode?: boolean | undefined;
  }
): PolicyRevisionDiff {
  const baseDoc = base.document;
  const baseStmts = new Map(baseDoc.statements.map((s) => [s.id, s]));
  const nextStmts = new Map(proposed.statements.map((s) => [s.id, s]));

  const addedStatementIds: string[] = [];
  const removedStatementIds: string[] = [];
  const changedStatementIds: string[] = [];
  const grantsAdded: string[] = [];
  const grantsRemoved: string[] = [];
  const prohibitionsAdded: string[] = [];
  const prohibitionsRemoved: string[] = [];
  const conditionsChanged: string[] = [];
  const wideningStatementIds: string[] = [];

  for (const [id, next] of nextStmts) {
    const prev = baseStmts.get(id);
    if (!prev) {
      addedStatementIds.push(id);
      if (next.kind === 'permission' && next.effect === 'allow') grantsAdded.push(id);
      if (next.kind === 'permission' && next.effect === 'prohibit') prohibitionsAdded.push(id);
      if (!isActiveRestriction(next) && next.state !== 'inactive') wideningStatementIds.push(id);
      if (next.kind === 'binding' && (next.mode === 'observe' || next.mode === 'advise')) {
        wideningStatementIds.push(id);
      }
    } else if (
      effectivePolicyStatementDigest(prev, baseDoc) !==
      effectivePolicyStatementDigest(next, proposed)
    ) {
      changedStatementIds.push(id);
      conditionsChanged.push(id);
      if (
        isActiveRestriction(prev) &&
        !preservesRestriction(prev, next, baseDoc.groups, proposed.groups)
      ) {
        wideningStatementIds.push(id);
      } else if (!isActiveRestriction(next) && next.state !== 'inactive') {
        wideningStatementIds.push(id);
      }
    }
  }
  for (const [id, prev] of baseStmts) {
    if (!nextStmts.has(id)) {
      removedStatementIds.push(id);
      if (prev.kind === 'permission' && prev.effect === 'allow') grantsRemoved.push(id);
      if (prev.kind === 'permission' && prev.effect === 'prohibit') prohibitionsRemoved.push(id);
      if (isActiveRestriction(prev)) wideningStatementIds.push(id);
    }
  }

  const baseGroups = new Map((baseDoc.groups ?? []).map((g) => [g.id, g]));
  const nextGroups = new Map((proposed.groups ?? []).map((g) => [g.id, g]));
  const addedGroupIds: string[] = [];
  const removedGroupIds: string[] = [];
  const changedGroupIds: string[] = [];
  for (const [id, g] of nextGroups) {
    const prev = baseGroups.get(id);
    if (!prev) addedGroupIds.push(id);
    else if (policyDigest(prev) !== policyDigest(g)) changedGroupIds.push(id);
  }
  for (const id of baseGroups.keys()) {
    if (!nextGroups.has(id)) removedGroupIds.push(id);
  }

  const hasChanges =
    addedStatementIds.length > 0 ||
    removedStatementIds.length > 0 ||
    changedStatementIds.length > 0 ||
    addedGroupIds.length > 0 ||
    removedGroupIds.length > 0 ||
    changedGroupIds.length > 0 ||
    (baseDoc.groups !== undefined) !== (proposed.groups !== undefined);

  const shippedDefaultsEnded = scope.kind === 'server' && base.origin === 'shipped-defaults';
  const hasWidening = wideningStatementIds.length > 0;
  const hasNarrowing =
    prohibitionsAdded.length > 0 ||
    grantsRemoved.length > 0 ||
    addedStatementIds.some((id) => {
      const s = nextStmts.get(id);
      return s !== undefined && isActiveRestriction(s);
    });
  const classification: PolicyRevisionDiff['classification'] = !hasChanges
    ? 'unchanged'
    : hasWidening && hasNarrowing
      ? 'mixed'
      : hasWidening
        ? 'widening'
        : 'narrowing';

  const requiresWorkspaceHumanApproval =
    scope.kind === 'workspace' &&
    (addedStatementIds.length > 0 ||
      removedStatementIds.length > 0 ||
      changedStatementIds.length > 0 ||
      addedGroupIds.length > 0 ||
      removedGroupIds.length > 0 ||
      changedGroupIds.length > 0);

  const preservesAdminAccess =
    scope.kind === 'server'
      ? checkPreservesAdminAccessInTx(
          coreTxForScope(ctx, scope),
          proposed,
          options?.serverMode ?? true,
          Date.now()
        )
      : true;

  const affectedWorkspaceIds = extractReferencedWorkspaceIds(
    scope,
    proposed,
    extractReferencedWorkspaceIds(scope, baseDoc)
  );
  const affectedPrincipalIds = [
    ...new Set([...collectPrincipals(baseDoc), ...collectPrincipals(proposed)]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    classification,
    addedStatementIds: addedStatementIds.sort(),
    removedStatementIds: removedStatementIds.sort(),
    changedStatementIds: changedStatementIds.sort(),
    addedGroupIds: addedGroupIds.sort(),
    removedGroupIds: removedGroupIds.sort(),
    changedGroupIds: changedGroupIds.sort(),
    grantsAdded: grantsAdded.sort(),
    grantsRemoved: grantsRemoved.sort(),
    prohibitionsAdded: prohibitionsAdded.sort(),
    prohibitionsRemoved: prohibitionsRemoved.sort(),
    conditionsChanged: conditionsChanged.sort(),
    wideningStatementIds: [...new Set(wideningStatementIds)].sort(),
    affectedPrincipalIds,
    affectedWorkspaceIds,
    preservesAdminAccess,
    requiresWorkspaceHumanApproval,
    shippedDefaultsEnded,
    rollbackSourceRevisionId: options?.rollbackSourceRevisionId ?? null,
  };
}

/** Verifies current Workspace configure authority for a human actor in Core + Workspace views. */
function verifyWorkspaceConfigureHumanInTx(
  coreTx: StorageReadTx,
  workspaceTx: StorageReadTx,
  workspaceId: string,
  actor: StoragePolicyActor,
  serverPolicy: PolicyDocumentV1,
  nowMs: number,
  checkLabel: string
): { readonly expiresAtMs: number | null; readonly isAdmin: boolean } {
  const runtimeActor = toRuntimeActor(actor);
  const now = new Date(nowMs);
  const expiresAtMs = computeAuthorityExpiresAtMs(coreTx, runtimeActor, now);
  if (expiresAtMs !== null && nowMs >= expiresAtMs) {
    throw new StorageOperationRefusalError('session_invalid', {
      owner: 'Policy',
      check: `${checkLabel}-expired`,
      stage: 'authorize',
    });
  }

  // First verify whether actor is a current deployment administrator (A-POL-74 Administrator Eligibility).
  let isAdmin = false;
  try {
    const adminKernel = evaluateCoreAuthorizationInTx(
      coreTx,
      runtimeActor,
      { kind: 'server' },
      'workspace.configure',
      true,
      now,
      serverPolicy
    );
    if (adminKernel.effect === 'allow') {
      isAdmin = true;
    }
  } catch (error) {
    if (!(error instanceof DeploymentAdminRequiredError)) throw error;
  }

  if (isAdmin) {
    return { expiresAtMs, isAdmin: true };
  }

  // Otherwise actor must be an active member of this exact Workspace and permitted `workspace.configure`.
  const userRow = coreTx.get<{ readonly status: string }>(
    'SELECT status FROM users WHERE id = ?',
    runtimeActor.userId
  );
  if (!userRow || userRow.status !== 'active') {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: `${checkLabel}-user-inactive`,
      stage: 'authorize',
    });
  }
  const memberRow = workspaceTx.get<{ readonly status: string }>(
    'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
    workspaceId,
    runtimeActor.userId
  );
  if (!memberRow || memberRow.status !== 'active') {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: `${checkLabel}-membership-inactive`,
      stage: 'authorize',
    });
  }
  // Verify presented credential (session or token) is still live and covers this Workspace.
  if (runtimeActor.kind === 'session' && runtimeActor.sessionId) {
    const session = coreTx.get<{ readonly user_id: string; readonly expires_at: number }>(
      'SELECT user_id, expires_at FROM session WHERE id = ?',
      runtimeActor.sessionId
    );
    if (!session || session.user_id !== runtimeActor.userId || session.expires_at <= nowMs) {
      throw new StorageOperationRefusalError('session_invalid', {
        owner: 'Policy',
        check: `${checkLabel}-session-invalid`,
        stage: 'authorize',
      });
    }
  } else if (runtimeActor.kind === 'token') {
    if (!runtimeActor.tokenId) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Policy',
        check: `${checkLabel}-token-missing`,
        stage: 'authorize',
      });
    }
    const token = getOpenKitAccessTokenRecordInTx(coreTx, runtimeActor.tokenId);
    if (
      !token ||
      token.ownerUserId !== runtimeActor.userId ||
      token.status === 'revoked' ||
      token.revokedAt !== null ||
      Date.parse(token.expiresAt) <= nowMs ||
      token.scope === 'workspace-readonly' ||
      (token.workspaceIds !== null && !token.workspaceIds.includes(workspaceId))
    ) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Policy',
        check: `${checkLabel}-token-invalid`,
        stage: 'authorize',
      });
    }
  }

  // Evaluate Server Policy restrictions against this user for `workspace.configure`.
  const wsRegistry = coreTx.get<{ readonly owner_user_id: string }>(
    'SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?',
    workspaceId
  );
  const wsKernel = evaluatePolicyKernel({
    facts: {
      userId: runtimeActor.userId,
      activeUser: true,
      administrator: false,
      credential: {
        current: true,
        ...(runtimeActor.tokenScope ? { scope: runtimeActor.tokenScope } : {}),
        workspaceBound: true,
        readOnly: false,
        kind: runtimeActor.kind,
      },
    },
    target: {
      kind: 'workspace',
      workspaceId,
      active: true,
      membership: wsRegistry?.owner_user_id === runtimeActor.userId ? 'owner' : 'member',
    },
    operation: 'workspace.configure',
    mutating: true,
    serverPolicy: { document: serverPolicy, now: nowMs },
  });
  if (wsKernel.effect !== 'allow') {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: `${checkLabel}-server-policy-denied`,
      stage: 'authorize',
    });
  }

  return { expiresAtMs, isAdmin: false };
}

/** Verifies owning Workspace exists and matches `scope.workspaceId` in both Core and Workspace DB. */
function verifyOwningWorkspaceInTx(
  coreTx: StorageReadTx,
  workspaceTx: StorageReadTx,
  workspaceId: string
): void {
  const wsRow = workspaceTx.get<{ readonly id: string }>(
    'SELECT id FROM control_workspaces WHERE id = ?',
    workspaceId
  );
  if (!wsRow || wsRow.id !== workspaceId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'policy-workspace-owner-mismatch',
      stage: 'validate',
    });
  }
  const reg = coreTx.get<{ readonly status: string; readonly lifecycle_state: string }>(
    'SELECT status, lifecycle_state FROM workspace_registry WHERE workspace_id = ?',
    workspaceId
  );
  if (!reg || reg.status !== 'active' || reg.lifecycle_state !== 'active') {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-workspace-registry-inactive',
      stage: 'validate',
    });
  }
}

/** The restrictions in force that a new document removes or weakens. An ended restriction holds nobody (A-POL-93). */
export function weakenedRestrictions(
  base: PolicyDocumentV1,
  proposed: PolicyDocumentV1,
  replacedIds: ReadonlySet<string>
): PolicyStatement[] {
  return base.statements.filter(
    (previous) =>
      replacedIds.has(previous.id) &&
      isActiveRestriction(previous) &&
      !preservesRestriction(
        previous,
        proposed.statements.find((candidate) => candidate.id === previous.id),
        base.groups,
        proposed.groups
      )
  );
}

/**
 * Whether a weakened restriction holds the person who makes the change. Nobody lifts their own. Removing
 * the switch of a route group is the one exception: it is the way back from a closed entry.
 */
export function liftsOwnRestriction(
  weakened: PolicyStatement,
  removedIds: readonly string[],
  actorUserId: string,
  groups: readonly PolicyGroupV1[] | undefined
): boolean {
  const removesExposureControl =
    removedIds.includes(weakened.id) &&
    weakened.kind === 'permission' &&
    weakened.scope.resources.some(
      (resource) =>
        resource.kind === 'container' && resource.container.kind === 'route-group-switch'
    );
  return (
    !removesExposureControl &&
    weakened.scope.subjects.some((subject) =>
      policySubjectMatchesPerson(subject, actorUserId, groups)
    )
  );
}

/** Refuses a change with which a person lifts a restriction on themselves. */
function assertNoSelfWidening(
  baseDoc: PolicyDocumentV1,
  proposedDoc: PolicyDocumentV1,
  diff: PolicyRevisionDiff,
  actorUserId: string
): void {
  const replacedIds = new Set([...diff.changedStatementIds, ...diff.removedStatementIds]);
  if (
    weakenedRestrictions(baseDoc, proposedDoc, replacedIds).some((previous) =>
      liftsOwnRestriction(previous, diff.removedStatementIds, actorUserId, baseDoc.groups)
    )
  )
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: 'policy-self-widening',
      stage: 'authorize',
    });
}

/** Stored retired or unsupported switches can stay unchanged or be removed. */
function assertNoForbiddenRouteGroupSwitches(
  proposedDoc: PolicyDocumentV1,
  diff: PolicyRevisionDiff
): void {
  const touched = new Set([...diff.addedStatementIds, ...diff.changedStatementIds]);
  for (const statement of proposedDoc.statements) {
    if (!touched.has(statement.id)) continue;
    const forbidden = groupWithoutSwitch(statement);
    if (forbidden) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Policy',
        check: 'policy-switch-not-offered',
        stage: 'validate',
      });
    }
  }
}

/** Derives the immutable publication revision ID in Policy's fixed publication domain. */
export function derivePolicyPublicationRevisionId(args: {
  readonly scope: RevisionScope;
  readonly targetGenerationDigest: string;
  readonly predecessorRevisionId: string;
  readonly decisionId: string;
  readonly contentDigest: string;
}): string {
  return policyDigest([
    'openkit.policy-revision.publication.v1',
    args.scope,
    args.targetGenerationDigest,
    args.predecessorRevisionId,
    args.decisionId,
    args.contentDigest,
  ]);
}

/** Derives the immutable initial revision ID in Policy's separate initial-origin domain. */
export function derivePolicyInitialRevisionId(args: {
  readonly origin: 'shipped-defaults' | 'admitted-import';
  readonly scope: RevisionScope;
  readonly sourceIdentity: string;
  readonly documentSchemaVersion: number;
  readonly contentDigest: string;
  readonly auditEventId: string;
}): string {
  return policyDigest([
    'openkit.policy-revision.initial.v1',
    args.origin,
    args.scope,
    args.sourceIdentity,
    args.documentSchemaVersion,
    args.contentDigest,
    args.auditEventId,
  ]);
}

/** Computes the deterministic source identity binding scope, format, and verified source digest. */
export function buildPolicyInitialSourceIdentity(input: {
  readonly scope: RevisionScope;
  readonly sourceFormat: string;
  readonly sourceDigest: string;
}): string {
  return policyDigest([
    'openkit.policy-revision.source-identity.v1',
    input.scope,
    input.sourceFormat,
    input.sourceDigest,
  ]);
}

/**
 * Policy's sole typed registration into the Configuration revision owner (m2-authority-1227).
 * Handles both Server (`core.sqlite`) and Workspace (`ws_<id>.gen_<n>.sqlite`) scopes over
 * normalized `policy_*` tables without any second discriminator or JSON authority bag.
 */
function verifyLocalActor(
  core: StorageReadTx,
  actor: StoragePolicyActor,
  serverMode: boolean
): void {
  if (
    actor.kind === 'local' &&
    (serverMode ||
      !core.get(
        "SELECT 1 FROM users WHERE id = ? AND kind = 'local' AND status = 'active'",
        actor.userId
      ))
  ) {
    throw new StorageOperationRefusalError('deployment_admin_required', {
      owner: 'Policy',
      check: 'policy-local-actor',
      stage: 'authorize',
    });
  }
}

function verifyPublicationProof(
  ctx: StorageReadContext,
  scope: RevisionScope,
  input: PolicyPublishInput,
  base: StoredRevisionRecord<PolicyDocumentV1>,
  proposed: PolicyDocumentV1,
  generationDigest: string,
  readProposal?: ReadAcceptedPolicyProposalInTx,
  writtenRevisionId?: string
): void {
  const core = coreTxForScope(ctx, scope);
  const current = readRevisionGenerationContextInTx(
    core,
    relevantWorkspaces(scope, input),
    extractReferencedWorkspaceIds(scope, base.document)
  );
  if (
    current.generationDigest !== generationDigest ||
    current.workspaces.some(({ workspaceId }) => !ctx.workspaceViews?.has(workspaceId))
  ) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-affected-workspace-view',
      stage: 'authorize',
    });
  }
  verifyLocalActor(core, input.actor, input.serverMode);
  if (input.decidingActor) verifyLocalActor(core, input.decidingActor, input.serverMode);
  if (scope.kind === 'workspace')
    verifyResourcePolicyGrantInTx(
      ctx.tx,
      scope.workspaceId,
      base.document,
      proposed,
      input,
      writtenRevisionId
    );
  if (!input.candidate && !input.historyWorkspaceId) return;
  if (
    !readProposal ||
    !input.candidate ||
    !input.historyWorkspaceId ||
    !input.reviewContextDigest
  ) {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: 'policy-original-proposal-required',
      stage: 'authorize',
    });
  }
  const proof = readProposal(ctx, {
    ...input.candidate,
    historyWorkspaceId: input.historyWorkspaceId,
  });
  if (
    proof.origin.historyWorkspaceId !== input.historyWorkspaceId ||
    proof.origin.threadId !== input.threadId ||
    proof.origin.turnId !== input.turnId ||
    proof.expectedHeadRevisionId !== base.revisionId ||
    policyDigest(proof.scope) !== policyDigest(scope) ||
    policyDigest(proof.origin.proposer) !== policyDigest(input.proposer) ||
    policyDigest(proof.edit.proposed) !== policyDigest(proposed) ||
    proof.edit.rationale !== input.rationale ||
    proof.edit.rollbackSourceRevisionId !== input.rollbackSourceRevisionId ||
    computePolicyProposalReviewInTx(ctx, proof, input.reviewContextDigest, writtenRevisionId) !==
      proof.originalReviewHash
  ) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-original-proposal-mismatch',
      stage: 'authorize',
    });
  }
}

function relevantWorkspaces(scope: RevisionScope, input: PolicyPreviewInput): readonly string[] {
  const extras = [
    ...(input.affectedWorkspaces?.map((w) => w.workspaceId) ?? []),
    ...(input.historyWorkspaceId ? [input.historyWorkspaceId] : []),
  ];
  return extractReferencedWorkspaceIds(
    scope,
    resolveProposedDocument(scope, input.proposed),
    extras
  );
}

function workspaceReads(scope: RevisionScope, input: PolicyPreviewInput) {
  const expected = new Map(
    input.affectedWorkspaces?.map((w) => [w.workspaceId, w.expectedGeneration])
  );
  return relevantWorkspaces(scope, input).map((workspaceId) => ({
    workspaceId,
    expectedGeneration: expected.get(workspaceId),
  }));
}

function createPolicyRevisionKindDefinition(
  readProposal?: ReadAcceptedPolicyProposalInTx
): ConfigurationRevisionKind<
  'policy',
  PolicyDocumentV1,
  PolicyRevisionDiff,
  PolicyPreviewInput,
  PolicyPublishInput,
  PolicyInitInput,
  PolicyPublishAuthResult
> {
  return {
    kind: 'policy',
    ownerModule: 'Policy',
    supportedScopes: ['server', 'workspace'],
    schemaVersion: 1,
    requiredFormatVersion: 1,
    maxTextBytes: MAX_POLICY_TEXT_BYTES,

    codec: {
      parseDocument: parsePolicyDocumentForScope,
      parseText: parsePolicyTextForScope,
      formatExportText: (_scope, document) => `${JSON.stringify(document, null, 2)}\n`,
      contentDigest: (document) => policyDigest(document),
      validateExtensions: validatePolicyRevisionExtensions,
    },

    store: {
      readHeadIdInTx: readPolicyHeadIdInTx,
      readRevisionInTx: readPolicyRevisionInTx,
      listRevisionsInTx: listPolicyRevisionsInTx,
      findByRequestKeyInTx: findPolicyRevisionByRequestKeyInTx,
      writeInitialInTx: writeInitialPolicyRevisionInTx,
      writePublicationInTx: writePublishedPolicyRevisionInTx,
    },

    compare: {
      diff: (ctx, scope, base, proposed, options) =>
        computePolicyRevisionDiffInTx(ctx, scope, base, proposed, options),

      canonicalPreviewInput: (scope, input) => {
        const proposed = resolveProposedDocument(scope, input.proposed);
        return {
          proposed,
          expectedHeadRevisionId: input.expectedHeadRevisionId,
          rollbackSourceRevisionId: input.rollbackSourceRevisionId,
          canonicalInput: canonicalPolicyReviewInput(
            scope,
            input.expectedHeadRevisionId,
            { ...input, proposed },
            input.proposer
          ),
        };
      },

      canonicalPublishInput: (scope, input) => {
        const proposed = resolveProposedDocument(scope, input.proposed);
        const requestKey =
          scope.kind === 'server'
            ? serverPolicyPublicationKey(input.requestId)
            : `policy.publish:workspace:${scope.workspaceId}:${input.requestId}`;
        const canonicalInput = canonicalPolicyReviewInput(
          scope,
          input.expectedHeadRevisionId,
          { ...input, proposed },
          input.proposer
        );
        const semanticInput = {
          ...canonicalInput,
          candidate: input.candidate ?? null,
          historyWorkspaceId: input.historyWorkspaceId ?? null,
          actor: input.actor.userId,
          decidingActor: input.decidingActor ?? null,
          approvalRequestId: input.approvalRequestId ?? null,
          humanConfirmation: input.humanConfirmation ?? null,
          reviewContextDigest: input.reviewContextDigest ?? null,
          offlineReason: input.offlineReason ?? null,
        };
        const originalInputHash = `sha256:${sha256CanonicalJson(semanticInput)}`;
        return {
          requestId: input.requestId,
          requestKey,
          expectedHeadRevisionId: input.expectedHeadRevisionId,
          proposed,
          canonicalInput,
          semanticInput,
          originalInputHash,
          rollbackSourceRevisionId: input.rollbackSourceRevisionId,
          reviewContextDigest: input.reviewContextDigest,
          candidate: input.candidate,
          approvalRequestId: input.approvalRequestId,
        };
      },

      derivePublicationRevisionId: derivePolicyPublicationRevisionId,
      deriveInitialRevisionId: derivePolicyInitialRevisionId,
    },

    authority: {
      previewInputSchema: PolicyPreviewInputSchema,
      publishInputSchema: PolicyPublishInputSchema,
      initInputSchema: PolicyInitInputSchema,

      readsWorkspacesForPreview: workspaceReads,
      readsWorkspacesForPublish: workspaceReads,
      predecessorWorkspaceIds: extractReferencedWorkspaceIds,
      relevantWorkspaceIdsForPreview: relevantWorkspaces,
      relevantWorkspaceIdsForPublish: relevantWorkspaces,

      authorizeReadInTx: (ctx, scope, caller, mode, publication) => {
        // The stopped owner holds the lock, but the person retrying must still be eligible.
        if (publication?.offlineReason) {
          const core = coreTxForScope(ctx, scope);
          const actor = toRuntimeActor(publication.actor);
          const now = new Date();
          verifyLocalActor(core, publication.actor, publication.serverMode);
          if (
            !isCredentialUsableInTx(core, actor, now) ||
            !isCurrentDeploymentAdministratorInTx(core, actor, now)
          ) {
            throw new StorageOperationRefusalError('deployment_admin_required', {
              owner: 'Policy',
              check: 'offline-policy-reader',
              stage: 'authorize',
            });
          }
        }
        if (caller.kind === 'core') return;
        if (scope.kind === 'server') {
          const decision = authorizeServerCaller(caller);
          if (!decision.allowed) {
            throw new StorageOperationRefusalError(decision.refusal ?? 'forbidden', {
              owner: 'Policy',
              check: `policy-server-read-${mode}`,
              stage: 'authorize',
            });
          }
          return;
        }
        // Workspace scope: full export requires administrator or active Workspace member with configure access;
        // redacted-only callers (non-member or readonly token) are refused on full export.
        const decision = authorizeWorkspaceCaller(ctx, scope.workspaceId, caller);
        if (!decision.allowed) {
          throw new StorageOperationRefusalError(decision.refusal ?? 'forbidden', {
            owner: 'Policy',
            check: `policy-workspace-read-${mode}`,
            stage: 'authorize',
          });
        }
        if (mode === 'export' && caller.kind === 'user' && !caller.isDeploymentAdministrator) {
          // Active member may inspect/export unless caller carries a restricted scope; verify active membership row.
          const member = ctx.tx.get<{ readonly status: string }>(
            'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
            scope.workspaceId,
            caller.userId
          );
          if (!member || member.status !== 'active') {
            throw new StorageOperationRefusalError('forbidden', {
              owner: 'Policy',
              check: 'policy-workspace-export-redacted-only',
              stage: 'authorize',
            });
          }
        }
      },

      evaluatePublishInTx: (ctx, scope, head, generation, _reviewContextDigest, input, nowMs) => {
        const proposed = resolveProposedDocument(scope, input.proposed);
        verifyPublicationProof(
          ctx,
          scope,
          input,
          head,
          proposed,
          generation.generationDigest,
          readProposal
        );
        if (input.rollbackSourceRevisionId) {
          const source = readPolicyRevisionInTx(ctx.tx, scope, input.rollbackSourceRevisionId);
          if (!source) {
            throw new StorageOperationRefusalError('not_found', {
              owner: 'Policy',
              check: 'policy-rollback-source-missing',
              stage: 'validate',
            });
          }
          if (policyDigest(proposed) !== source.contentDigest) {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Policy',
              check: 'policy-rollback-source-digest-mismatch',
              stage: 'validate',
            });
          }
        }

        const diff = computePolicyRevisionDiffInTx(ctx, scope, head, proposed, {
          rollbackSourceRevisionId: input.rollbackSourceRevisionId,
          serverMode: input.serverMode,
        });
        if (diff.classification === 'unchanged' && !diff.shippedDefaultsEnded) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Policy',
            check: 'policy-changes-required',
            stage: 'validate',
          });
        }
        assertNoForbiddenRouteGroupSwitches(proposed, diff);
        assertNoSelfWidening(head.document, proposed, diff, input.actor.userId);

        const coreTx = coreTxForScope(ctx, scope);

        if (scope.kind === 'server') {
          const runtimeActor = toRuntimeActor(input.actor);
          const now = new Date(nowMs);
          let kernel: ReturnType<typeof evaluateCoreAuthorizationInTx>;
          try {
            kernel = evaluateCoreAuthorizationInTx(
              coreTx,
              runtimeActor,
              { kind: 'server' },
              'workspace.configure',
              true,
              now,
              head.document
            );
          } catch (error) {
            if (error instanceof DeploymentAdminRequiredError) {
              throw new StorageOperationRefusalError(
                'deployment_admin_required',
                { owner: 'Policy', check: 'policy-server-admin-required', stage: 'authorize' },
                { cause: error }
              );
            }
            throw error;
          }
          const expiresAtMs = computeAuthorityExpiresAtMs(coreTx, runtimeActor, now);
          if (expiresAtMs !== null && nowMs >= expiresAtMs) {
            throw new StorageOperationRefusalError('session_invalid', {
              owner: 'Policy',
              check: 'policy-server-authority-expired',
              stage: 'authorize',
            });
          }
          if (kernel.effect !== 'allow') {
            throw new StorageOperationRefusalError('forbidden', {
              owner: 'Policy',
              check: 'policy-server-kernel-denied',
              stage: 'authorize',
            });
          }
          if (!diff.preservesAdminAccess) {
            throw new StorageOperationRefusalError('policy_no_administrator_left', {
              owner: 'Policy',
              check: 'policy-server-non-lockout',
              stage: 'authorize',
            });
          }
          if (input.candidate && input.historyWorkspaceId) {
            assertConfigurationApplyIdentityInTx(
              ctx,
              { actorId: input.actor.userId, workspaceId: input.historyWorkspaceId },
              input.requestId,
              'policy.write'
            );
          }
          const adminTokenId =
            runtimeActor.kind === 'local'
              ? null
              : runtimeActor.kind === 'session'
                ? resolveSessionDeploymentAdminTokenIdInTx(coreTx, runtimeActor.userId, now)
                : (runtimeActor.tokenId ?? null);
          const authorizationRevision = policyDigest({
            administrator: { tokenId: adminTokenId, userId: runtimeActor.userId },
            credentialKind: runtimeActor.kind,
            operation: 'workspace.configure',
            kernel,
          });
          return {
            authorizationRevision,
            expiresAtMs,
            kernelEffect: 'allow',
            kernelReason: kernel.reasons[0]?.code ?? 'granted',
            evaluatedRules: buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel)),
            actor: input.actor,
            proposer: input.proposer,
            rationale: input.rationale,
            decidingActor: { kind: 'user', id: input.actor.userId },
            approvalId: input.approvalRequestId ?? null,
            diff,
          };
        }

        // Workspace scope: verify owning Workspace, Server Policy head, A-POL-33 approval & confirmation,
        // and BOTH deciding human + applying human current `workspace.configure` authority.
        verifyOwningWorkspaceInTx(coreTx, ctx.tx, scope.workspaceId);
        const serverHeadId = readPolicyHeadIdInTx(coreTx, { kind: 'server' });
        const serverHead = serverHeadId
          ? readPolicyRevisionInTx(coreTx, { kind: 'server' }, serverHeadId)
          : null;
        if (!serverHead)
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'policy-server-head-missing',
            stage: 'authorize',
          });
        const activeServerPolicy = serverHead.document;

        const applying = verifyWorkspaceConfigureHumanInTx(
          coreTx,
          ctx.tx,
          scope.workspaceId,
          input.actor,
          activeServerPolicy,
          nowMs,
          'policy-workspace-applier'
        );
        let minExpiry = applying.expiresAtMs;
        const decidingActorInput = input.decidingActor ?? input.actor;
        const deciding = verifyWorkspaceConfigureHumanInTx(
          coreTx,
          ctx.tx,
          scope.workspaceId,
          decidingActorInput,
          activeServerPolicy,
          nowMs,
          'policy-workspace-decider'
        );
        if (deciding.expiresAtMs !== null) {
          minExpiry =
            minExpiry === null ? deciding.expiresAtMs : Math.min(minExpiry, deciding.expiresAtMs);
        }

        const authorizationRevision = policyDigest({
          scope,
          applyingUserId: input.actor.userId,
          decidingUserId: decidingActorInput.userId,
          approvalRequestId: input.approvalRequestId ?? null,
          serverPolicyRevisionId: serverHeadId,
        });

        return {
          authorizationRevision,
          expiresAtMs: minExpiry,
          kernelEffect: 'allow',
          kernelReason: 'granted',
          evaluatedRules: undefined,
          actor: input.actor,
          proposer: input.proposer,
          rationale: input.rationale,
          decidingActor: { kind: 'user', id: decidingActorInput.userId },
          approvalId: input.approvalRequestId ?? null,
          diff,
        };
      },

      recordPublicationEvidenceInTx: (ctx, scope, auth, prepared, nowMs) => {
        const decisionId = allocateEntityId('pd');
        const auditEventId = allocateEntityId('aud');
        const nowDate = new Date(nowMs);
        const nowIso = nowDate.toISOString();
        const ownerScope = scope.kind === 'server' ? 'server' : 'workspace';
        const workspaceId = scope.kind === 'workspace' ? scope.workspaceId : null;
        const subject = {
          principal: { kind: 'human' as const, id: auth.actor.userId },
          onBehalfOf: null,
          actor: { kind: 'user' as const, id: auth.actor.userId },
          process: null,
          credentialKind: auth.actor.kind,
          responsibleHumanId: auth.actor.userId,
        };
        const proposalDigest = prepared.candidate?.contentDigest ?? prepared.contentDigest;

        const auditEvent = prepareAuditEvent({
          auditEventId,
          workspaceId,
          category: 'approval',
          action: 'policy.write',
          actor: subject.actor,
          resource:
            scope.kind === 'server' ? 'policy:server' : `policy:workspace:${scope.workspaceId}`,
          outcome: 'succeeded',
          severity: 'info',
          permissionDecisionId: decisionId,
          summary: `Published ${scope.kind} Policy revision (base ${prepared.predecessorRevisionId}, content ${prepared.contentDigest}).`,
          occurredAt: nowDate,
          now: nowDate,
        });
        appendAuditEvent(ctx.tx, auditEvent);

        recordProductPermissionDecisionInTx(ctx.tx, {
          ownerScope,
          workspaceId,
          decision: {
            decisionId,
            action: 'workspace.configure',
            result: auth.kernelEffect,
            reasonCode: auth.kernelReason,
            policyEngineVersion: 'nanocore-policy:v1',
            policySnapshotId: prepared.predecessorRevisionId,
            subjectSummary: {
              principal: subject.principal,
              responsibleHumanId: subject.responsibleHumanId,
              decidingActor: auth.decidingActor,
            },
            resourceSummary: {
              kind: 'policy',
              scope,
              policyRevision: prepared.contentDigest,
              ...(prepared.candidate ? { candidateArtifactId: prepared.candidate.artifactId } : {}),
            },
            contextSummary: {
              operation: 'policy.write',
              requestKey: prepared.requestKey,
              targetGenerationDigest: prepared.targetGenerationDigest,
              rollbackSourceRevisionId: prepared.rollbackSourceRevisionId,
            },
            enforcementPoint: 'policy.write@decide',
            ...(auth.evaluatedRules !== undefined ? { evaluatedRules: auth.evaluatedRules } : {}),
            ...(auth.approvalId ? { approvalId: auth.approvalId } : {}),
            mediation: {
              operation: 'policy.write',
              stage: 'decide',
              proposalDigest,
              authorizationRevision: auth.authorizationRevision,
              subject,
              role: 'final',
              kernel: { effect: auth.kernelEffect, reason: auth.kernelReason },
              invocations: [],
              consumedStatements: [],
            },
            auditEventId,
            auditActor: subject.actor,
            now: nowIso,
          },
        });

        return {
          decisionId,
          auditEventId,
          decidingActor: auth.decidingActor,
          proposer: auth.proposer,
          rationale: auth.rationale,
        };
      },

      recheckBeforeCommitInTx: (ctx, scope, input, writtenRevisionId, nowMs) => {
        const written = readPolicyRevisionInTx(ctx.tx, scope, writtenRevisionId);
        if (
          !written ||
          written.origin !== 'publication' ||
          !written.publication ||
          written.predecessorRevisionId !== input.expectedHeadRevisionId
        ) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Policy',
            check: 'policy-before-commit-revision-mismatch',
            stage: 'commit',
          });
        }
        const predecessor = readPolicyRevisionInTx(ctx.tx, scope, written.predecessorRevisionId);
        if (!predecessor) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'policy-before-commit-predecessor-missing',
            stage: 'commit',
          });
        }
        const coreTx = coreTxForScope(ctx, scope);
        verifyPublicationProof(
          ctx,
          scope,
          input,
          predecessor,
          written.document,
          written.publication.targetGenerationDigest,
          readProposal,
          writtenRevisionId
        );

        if (scope.kind === 'server') {
          const runtimeActor = toRuntimeActor(input.actor);
          const now = new Date(nowMs);
          let kernel: ReturnType<typeof evaluateCoreAuthorizationInTx>;
          try {
            kernel = evaluateCoreAuthorizationInTx(
              coreTx,
              runtimeActor,
              { kind: 'server' },
              'workspace.configure',
              true,
              now,
              predecessor.document
            );
          } catch (error) {
            if (error instanceof DeploymentAdminRequiredError) {
              throw new StorageOperationRefusalError(
                'deployment_admin_required',
                { owner: 'Policy', check: 'policy-before-commit-admin', stage: 'commit' },
                { cause: error }
              );
            }
            throw error;
          }
          const expiresAtMs = computeAuthorityExpiresAtMs(coreTx, runtimeActor, now);
          if (expiresAtMs !== null && nowMs >= expiresAtMs) {
            throw new StorageOperationRefusalError('session_invalid', {
              owner: 'Policy',
              check: 'policy-before-commit-expired',
              stage: 'commit',
            });
          }
          if (kernel.effect !== 'allow') {
            throw new StorageOperationRefusalError('forbidden', {
              owner: 'Policy',
              check: 'policy-before-commit-kernel',
              stage: 'commit',
            });
          }
          if (!checkPreservesAdminAccessInTx(coreTx, written.document, input.serverMode, nowMs)) {
            throw new StorageOperationRefusalError('policy_no_administrator_left', {
              owner: 'Policy',
              check: 'policy-before-commit-non-lockout',
              stage: 'commit',
            });
          }
          return;
        }

        verifyOwningWorkspaceInTx(coreTx, ctx.tx, scope.workspaceId);
        const serverHeadId = readPolicyHeadIdInTx(coreTx, { kind: 'server' });
        const serverHead = serverHeadId
          ? readPolicyRevisionInTx(coreTx, { kind: 'server' }, serverHeadId)
          : null;
        if (!serverHead)
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'policy-server-head-missing',
            stage: 'commit',
          });
        const activeServerPolicy = serverHead.document;
        verifyWorkspaceConfigureHumanInTx(
          coreTx,
          ctx.tx,
          scope.workspaceId,
          input.actor,
          activeServerPolicy,
          nowMs,
          'policy-before-commit-workspace-applier'
        );
        if (input.decidingActor) {
          verifyWorkspaceConfigureHumanInTx(
            coreTx,
            ctx.tx,
            scope.workspaceId,
            input.decidingActor,
            activeServerPolicy,
            nowMs,
            'policy-before-commit-workspace-decider'
          );
        }
      },

      inspectPriorRequestOnMissInTx: (tx, scope, requestKey, expectedInputHash): EarlierRequest => {
        const existing = findPolicyRevisionByRequestKeyInTx(tx, scope, requestKey);
        if (existing) {
          if (!existing.publication || !existing.auditEventId) return 'unknown';
          const auditExists = tx.get(
            'SELECT 1 FROM audit_events WHERE audit_event_id = ?',
            existing.auditEventId
          );
          const decisionExists = tx.get(
            'SELECT 1 FROM permission_decisions WHERE decision_id = ?',
            existing.publication.decisionId
          );
          if (!auditExists || !decisionExists) return 'unknown';
          return existing.publication.originalInputHash === expectedInputHash
            ? { repeats: requestKey }
            : 'key-used';
        }
        // Check if an orphaned permission_decisions row names this requestKey without a committed revision -> uncertain effect!
        if (hasPolicyPublicationDecisionInTx(tx, scope.kind, requestKey)) return 'unknown';
        return 'never-happened';
      },

      prepareInitialInTx: (ctx, scope, input, nowMs) => {
        if (scope.kind === 'workspace') {
          const wsRow = ctx.tx.get<{ readonly id: string }>(
            'SELECT id FROM control_workspaces WHERE id = ?',
            scope.workspaceId
          );
          if (!wsRow || wsRow.id !== scope.workspaceId) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Policy',
              check: 'policy-init-workspace-owner-mismatch',
              stage: 'validate',
            });
          }
        }
        const document =
          input.origin === 'shipped-defaults'
            ? parsePolicyDocumentForScope(scope, input.document ?? EMPTY_POLICY_DOCUMENT)
            : parsePolicyDocumentForScope(scope, input.document);
        if (scope.kind === 'server') {
          for (const statement of document.statements) groupWithoutSwitch(statement);
        }
        const contentDigest = policyDigest(document);
        const sourceIdentity = buildPolicyInitialSourceIdentity({
          scope,
          sourceFormat: input.sourceFormat,
          sourceDigest: input.sourceDigest,
        });

        const existingHeadId = readPolicyHeadIdInTx(ctx.tx, scope);
        const existingInitial = readInitialPolicyRevisionInTx(ctx.tx, scope);
        if (existingInitial) {
          if (!existingHeadId) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Policy',
              check: 'policy-init-head-missing',
              stage: 'validate',
            });
          }
          const matches =
            existingInitial.origin === input.origin &&
            existingInitial.contentDigest === contentDigest &&
            existingInitial.initial?.sourceIdentity === sourceIdentity &&
            existingInitial.initial.sourceFormat === input.sourceFormat &&
            existingInitial.initial.sourceDigest === input.sourceDigest;
          if (!matches) {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Policy',
              check: 'policy-init-source-mismatch',
              stage: 'apply',
            });
          }
          // Verify referenced initialization Audit exists (and for Core, installation-audit-id is set).
          const auditRow = ctx.tx.get(
            'SELECT 1 FROM audit_events WHERE audit_event_id = ? AND outcome = ?',
            existingInitial.auditEventId,
            'succeeded'
          );
          if (!auditRow) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Policy',
              check: 'policy-init-audit-missing',
              stage: 'validate',
            });
          }
          if (scope.kind === 'server') {
            const installId = readInstallationAuditIdInTx(ctx.readTx);
            if (!installId) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'Policy',
                check: 'policy-init-install-id-missing',
                stage: 'validate',
              });
            }
          }
          return { alreadyCommitted: existingInitial };
        }
        if (existingHeadId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'policy-init-head-without-initial',
            stage: 'validate',
          });
        }

        const nowDate = new Date(nowMs);
        const nowIso = nowDate.toISOString();
        const auditAction = input.auditAction ?? 'core.initialize';
        const workspaceId = scope.kind === 'workspace' ? scope.workspaceId : null;
        const auditEvent = prepareAuditEvent({
          workspaceId,
          category: 'system',
          action: auditAction,
          actor: { kind: 'system', id: 'nanocore-policy-init', responsibleUserId: null },
          resource:
            scope.kind === 'server' ? 'policy:server' : `policy:workspace:${scope.workspaceId}`,
          outcome: 'succeeded',
          severity: 'info',
          summary: `Initialized ${scope.kind} Policy (${input.origin}, ${input.sourceFormat}, ${contentDigest}).`,
          occurredAt: nowDate,
          now: nowDate,
        });
        appendAuditEvent(ctx.tx, auditEvent);

        if (scope.kind === 'server') {
          const existingInstallId = readInstallationAuditIdInTx(ctx.readTx);
          if (existingInstallId === null) {
            writeInstallationAuditIdInTx(ctx.tx, {
              auditEventId: auditEvent.id,
              now: nowIso,
            });
          }
        }

        const revisionId = derivePolicyInitialRevisionId({
          origin: input.origin,
          scope,
          sourceIdentity,
          documentSchemaVersion: 1,
          contentDigest,
          auditEventId: auditEvent.id,
        });

        const record: StoredRevisionRecord<PolicyDocumentV1> = {
          scope,
          revisionId,
          predecessorRevisionId: null,
          origin: input.origin,
          contentDigest,
          documentSchemaVersion: 1,
          requiredFormatVersion: 1,
          document,
          initial: {
            sourceIdentity,
            sourceFormat: input.sourceFormat,
            sourceDigest: input.sourceDigest,
            sourceReason:
              input.origin === 'shipped-defaults'
                ? input.sourceReason
                : (input.sourceReason ?? null),
            sourceActor: input.origin === 'admitted-import' ? (input.sourceActor ?? null) : null,
            sourceDecisionId:
              input.origin === 'admitted-import' ? (input.sourceDecisionId ?? null) : null,
          },
          publication: null,
          auditEventId: auditEvent.id,
          publishedAt: nowIso,
          extensions: null,
        };
        return { record };
      },

      withOfflineWorkspaceApproval: async (dataRoot, workspaceId, input, publish) => {
        if (
          !input.approvalRequestId ||
          !input.decidingActor ||
          input.humanConfirmation !== 'APPLY WORKSPACE RESOURCE POLICY'
        ) {
          throw new OperationError(
            'forbidden',
            'Workspace approval and confirmation are required.',
            403
          );
        }
        // Stopped execution uses the same History claim and outcome as serving execution.
        const { runApprovedCommand } = await import('../history/approved-commands.js');
        const { workspaceHistory } = await import('../history/work-history.js');
        const { published } = await runApprovedCommand(
          workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
          { requestId: input.approvalRequestId, operation: 'workspace.resource-access-change' },
          async (_request, effect) => ({ published: await effect(publish) })
        );
        return published;
      },
      verifyOfflineConfirmation: (
        dataRoot,
        _scope,
        input,
        confirmation: OfflineApplyConfirmation
      ) => {
        if (input.offlineReason !== confirmation.reason) {
          throw new OperationError(
            'invalid_request',
            'Offline apply confirmation reason must match the submitted Policy rationale.',
            400
          );
        }
        const { mode } = loadBootConfig({ dataRoot, isEstablishedRoot: true }).launchView;
        if (
          mode === 'server' &&
          (input.actor.kind === 'local' || input.decidingActor?.kind === 'local')
        ) {
          throw new OperationError(
            'deployment_admin_required',
            'Offline Server publication requires a current administrator credential.',
            403
          );
        }
        return { ...input, serverMode: mode === 'server' };
      },
    },
  };
}

const policyRevisionKindDefinition = createPolicyRevisionKindDefinition();
export const policyRevisionKind = defineConfigurationRevisionKind(policyRevisionKindDefinition);

/** Only the Worker composition root can supply the synchronous History reader. */
export function createPolicyRevisionStorageOperations(
  readProposal?: ReadAcceptedPolicyProposalInTx
) {
  return readProposal
    ? defineConfigurationRevisionKind(createPolicyRevisionKindDefinition(readProposal)).storage
    : policyRevisionKind.storage;
}

/**
 * Helper for fresh initialization of Server or Workspace Policy directly inside an exclusive SQLite
 * transaction (e.g., `boot-preparation.ts` or Workspace creation before Storage Worker starts).
 */
export function ensureInitialPolicyRevisionInTx(
  tx: StorageWriteTx,
  scope: RevisionScope,
  input?: PolicyInitInput
): StoredRevisionRecord<PolicyDocumentV1> {
  const existingHead = readPolicyHeadIdInTx(tx, scope);
  if (existingHead) {
    const rev = readPolicyRevisionInTx(tx, scope, existingHead);
    if (!rev) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Policy',
        check: 'policy-head-dangling',
        stage: 'validate',
      });
    }
    if (scope.kind === 'server') {
      const installId = readInstallationAuditIdInTx(tx);
      if (!installId) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Policy',
          check: 'policy-installation-audit-id-missing',
          stage: 'validate',
        });
      }
    }
    return rev;
  }
  const initInput: PolicyInitInput = input ?? {
    origin: 'shipped-defaults',
    sourceFormat: 'shipped-template-v1',
    sourceDigest: policyDigest([SHIPPED_TEMPLATE_VERSION, scope.kind, EMPTY_POLICY_DOCUMENT]),
    sourceReason: `Fresh ${scope.kind} initialization with shipped defaults.`,
    document: EMPTY_POLICY_DOCUMENT,
    auditAction: 'core.initialize',
  };
  const nowMs = Date.now();
  const prepared = policyRevisionKindDefinition.authority.prepareInitialInTx(
    {
      tx,
      readTx: tx,
      dbKey: scope.kind === 'server' ? 'core' : `workspace:${scope.workspaceId}`,
      scope: scope.kind === 'server' ? 'core' : 'workspace',
      generation: undefined,
      now: new Date(nowMs).toISOString(),
    },
    scope,
    initInput,
    nowMs
  );
  if (prepared.alreadyCommitted) return prepared.alreadyCommitted;
  const record = prepared.record!;
  writeInitialPolicyRevisionInTx(tx, scope, record);
  return record;
}

/**
 * Reads the active Policy revision and its cached compiled representation inside a Storage Worker
 * read view without scanning `permission_decisions` or reading disk files.
 */
export function readActiveCompiledPolicyInTx(
  tx: StorageReadTx,
  scope: RevisionScope
): {
  readonly headRevisionId: string;
  readonly revision: StoredRevisionRecord<PolicyDocumentV1>;
  readonly compiled: ReturnType<typeof getCachedCompiledPolicyDocument>;
  readonly shippedDefaultsApply: boolean;
} {
  const headRevisionId = readPolicyHeadIdInTx(tx, scope);
  if (!headRevisionId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'policy-active-head-missing',
      stage: 'load',
    });
  }
  const revision = readPolicyRevisionInTx(tx, scope, headRevisionId);
  if (!revision) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'policy-active-revision-missing',
      stage: 'load',
    });
  }
  const compiled = getCachedCompiledPolicyDocument(
    scope.kind,
    revision.documentSchemaVersion,
    revision.contentDigest,
    revision.document
  );
  const shippedDefaultsApply =
    scope.kind === 'server' &&
    revision.origin === 'shipped-defaults' &&
    revision.document.statements.length === 0;
  return {
    headRevisionId,
    revision,
    compiled,
    shippedDefaultsApply,
  };
}

/** A private grant requires a current human. Later program uses recheck that human without retaining a credential. */
export function requireVaultReplacementAuthorityInTx(
  ctx: StorageReadContext,
  owner: {
    ownerScope: 'server' | 'workspace' | 'user';
    workspaceId?: string | null | undefined;
    userId?: string | null | undefined;
  },
  humanId: string,
  evidence: { kind: 'grant'; actor: StoragePolicyActor } | { kind: 'use' }
) {
  function denied(): never {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: 'vault-replacement-authority',
      stage: 'authorize',
    });
  }
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  if (!core) denied();
  const reader = txAuthorityReader(core);
  if (!reader.isUserActive(humanId)) denied();
  const now = new Date();
  const authorCurrent = (id: string) => isServerPolicyAuthorEligible(reader, id, now);
  const actor = evidence.kind === 'grant' ? evidence.actor : null;
  if (actor) {
    if (
      actor.kind === 'token' ||
      actor.userId !== humanId ||
      (actor.kind === 'session' && !actor.sessionId)
    )
      denied();
    verifyLocalActor(core, actor, ctx.coreMode !== 'local');
    if (!isCredentialUsableInTx(core, toRuntimeActor(actor), now)) denied();
  }
  const administrator = actor
    ? isCurrentDeploymentAdministratorInTx(core, toRuntimeActor(actor), now)
    : authorCurrent(humanId);
  const document = readActiveCompiledPolicyInTx(core, { kind: 'server' }).revision.document;
  const serverPolicy = { document, now: now.getTime() };
  const facts = {
    userId: humanId,
    activeUser: true,
    administrator,
    credential: {
      kind: actor?.kind ?? 'retained-author',
      current: true,
      workspaceBound: true,
      readOnly: false,
    },
  } as const;
  let target: ProductAccessTarget;
  if (owner.ownerScope === 'workspace') {
    const id = owner.workspaceId;
    if (!id || ctx.scope !== 'workspace' || ctx.dbKey !== `workspace:${id}`) denied();
    verifyOwningWorkspaceInTx(core, ctx.tx, id);
    const [workspace] = readRevisionGenerationContextInTx(core, [id]).workspaces;
    if (
      !workspace ||
      workspace.activeDbGeneration !== ctx.generation ||
      readActiveMemberRevision(ctx.tx, id, humanId) === null ||
      readActiveMemberRevision(ctx.tx, id, workspace.ownerUserId) === null
    )
      denied();
    target = {
      kind: 'workspace',
      workspaceId: id,
      active: true,
      membership: workspace.ownerUserId === humanId ? 'owner' : 'member',
    };
    const delegatedRefresh = delegatedRefreshAllowance(
      document,
      id,
      serverPolicy.now,
      authorCurrent
    );
    if (
      evaluatePolicyKernel({
        facts,
        target,
        operation: 'vault.delegate-refresh',
        mutating: true,
        serverPolicy,
        delegatedRefresh,
      }).effect !== 'allow'
    )
      denied();
  } else if (owner.ownerScope === 'user') {
    if (ctx.scope !== 'user' || owner.userId !== humanId) denied();
    target = { kind: 'user', active: true };
  } else {
    if (ctx.scope !== 'core' || !administrator) denied();
    target = { kind: 'server', family: 'mcp' };
  }
  const operation =
    owner.ownerScope === 'user'
      ? 'vault.write'
      : owner.ownerScope === 'server'
        ? 'api.call'
        : 'vault.admin';
  if (
    evaluatePolicyKernel({ facts, target, operation, mutating: true, serverPolicy }).effect !==
    'allow'
  )
    denied();
}
