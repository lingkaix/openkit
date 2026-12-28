import { isDeepStrictEqual } from 'node:util';
import {
  AccessTokenIdSchema,
  type ActorRef,
  AuthenticationSessionIdSchema,
  DeploymentIdSchema,
  type PolicyDelegationV1Schema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { z } from 'zod';
import {
  appendAuditEvent,
  auditEventFromRow,
  type PurgeAuditColumns,
  prepareAuditEvent,
} from '../audit-events.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import {
  type AdminGrantAuthorityOccurrence,
  hasInterveningUserDisableInTx,
  isCredentialUsableInTx,
  resolveGoalAdminAuthorityOccurrenceInTx,
  verifyGoalAdminAuthorityOccurrenceInTx,
} from '../auth/identity-tx.js';

type PolicyDelegationV1 = z.output<typeof PolicyDelegationV1Schema>;

import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import {
  assertAggregateSchemaVersion,
  assertSafeSqlInteger,
  encodePrincipalColumns,
  serializeExtensionsJson,
  validateExtensionsJson,
} from '../storage/retained-format-codec.js';
import type {
  WorkPolicyAnchorKind,
  WorkPolicyAuthorityKind,
  WorkPolicyClosureCause,
  WorkPolicyEffect,
} from '../storage/schema/work-policy.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';

/** Typed closed authority occurrence persisted on `work_policy_statements` (9004/9005). */
export type WorkPolicyAuthorityOccurrence =
  | {
      readonly kind: 'workspace-membership';
      readonly membershipId: string;
      readonly authorityRevision: string;
      readonly credentialId: string | null;
    }
  | AdminGrantAuthorityOccurrence;

/** Typed selector subject member stored in `work_policy_statement_subjects`. */
export interface WorkPolicySubjectSelector {
  readonly kind: string;
  readonly id: string;
}

/** Typed selector resource member stored in `work_policy_statement_resources`. */
export interface WorkPolicyResourceSelector {
  readonly kind: string;
  readonly id: string;
}

/** One trusted work container anchor in the live work chain. */
export interface WorkAnchorRef {
  readonly kind: WorkPolicyAnchorKind;
  readonly id: string;
}

/** Immutable typed work-scoped Policy statement loaded from SQLite. */
export interface WorkPolicyStatementRecord {
  readonly grantId: string;
  readonly schemaVersion: 1;
  readonly statementId: string;
  readonly statementDigest: string;
  readonly anchorKind: WorkPolicyAnchorKind;
  readonly anchorId: string;
  readonly parentGrantId: string | null;
  readonly authorKind: ActorRef['kind'];
  readonly authorId: string;
  readonly responsibleUserId: string;
  readonly effect: WorkPolicyEffect;
  readonly notAfterMs: number | null;
  readonly maxUses: number | null;
  readonly foundingDecisionId: string | null;
  readonly authorityKind: WorkPolicyAuthorityKind;
  readonly authority: WorkPolicyAuthorityOccurrence;
  readonly membershipId: string | null;
  readonly authorityRevision: string | null;
  readonly credentialId: string | null;
  readonly authSessionId: string | null;
  readonly deploymentId: string | null;
  readonly createdAt: string;
  readonly subjects: readonly WorkPolicySubjectSelector[];
  readonly actions: readonly string[];
  readonly resources: readonly WorkPolicyResourceSelector[];
}

/** Retained closing link for an ended work grant. */
export interface WorkPolicyClosureRecord {
  readonly grantId: string;
  readonly auditEventId: string;
  readonly cause: WorkPolicyClosureCause;
  readonly actorKind: ActorRef['kind'] | null;
  readonly actorId: string | null;
  readonly responsibleUserId: string | null;
  readonly effectiveAt: string;
  readonly recordedAt: string;
}

/** Input to create and activate one immutable work-scoped Policy statement. */
export interface CreateWorkPolicyStatementInput {
  readonly grantId: string;
  readonly statementId: string;
  readonly statementDigest: string;
  readonly anchorKind: WorkPolicyAnchorKind;
  readonly anchorId: string;
  readonly parentGrantId?: string | null | undefined;
  readonly author: ActorRef;
  readonly responsibleUserId: string;
  readonly effect: WorkPolicyEffect;
  readonly notAfterMs?: number | null | undefined;
  readonly maxUses?: number | null | undefined;
  readonly foundingDecisionId?: string | null | undefined;
  /** Explicit closed authority occurrence; when omitted, `membershipId` + `authorityRevision` form `workspace-membership`. */
  readonly authority?: WorkPolicyAuthorityOccurrence | undefined;
  readonly membershipId?: string | null | undefined;
  readonly authorityRevision?: string | null | undefined;
  readonly credentialId?: string | null | undefined;
  readonly createdAt: string;
  readonly subjects: readonly WorkPolicySubjectSelector[];
  readonly actions: readonly string[];
  readonly resources: readonly WorkPolicyResourceSelector[];
  readonly extensions?: Record<string, unknown> | null | undefined;
}

/**
 * Continuity oracle supplied by the owning authority view at evaluation and commit time (S3 §4.3).
 *
 * Equality of User ID or role name never establishes continuity: every check must verify the exact
 * issuing occurrence (`membershipId`, `authorityRevision`, `credentialId`) and confirm zero
 * intervening loss/disable/revocation transitions since `createdAt`.
 */
export interface WorkAuthorityContinuityCheck {
  /**
   * Returns true ONLY when the authorizing Workspace membership occurrence is still active AND
   * had zero intervening removal/loss events since `createdAt`.
   */
  readonly hasUninterruptedMembership: (input: {
    readonly responsibleUserId: string;
    readonly membershipId: string;
    readonly since: string;
  }) => boolean;
  /**
   * Returns true ONLY when the responsible human and issuing authority/credential occurrence
   * remained uninterrupted since `createdAt` (disable -> re-enable or revoke -> regrant is false).
   */
  readonly hasUninterruptedAuthority: (input: {
    readonly responsibleUserId: string;
    readonly authorityRevision: string;
    readonly credentialId: string | null;
    readonly since: string;
  }) => boolean;
  /**
   * Verifier for administrator authority occurrences (`administrator-access-token`,
   * `administrator-auth-session`, `local-deployment-administrator`). When omitted, any
   * administrator permit fails closed.
   */
  readonly hasUninterruptedAdminOccurrence?:
    | ((input: {
        readonly responsibleUserId: string;
        readonly occurrence: AdminGrantAuthorityOccurrence;
        readonly since: string;
      }) => boolean)
    | undefined;
  /**
   * Optional explicit live-container verifier. When omitted, presence in `anchorChain` decides.
   */
  readonly isAnchorOpen?: ((anchor: WorkAnchorRef) => boolean) | undefined;
}

/** One finite-use identity consumed by a final allowing decision. */
export interface FiniteConsumptionEdgeInput {
  readonly statementId: string;
  readonly statementDigest: string;
  /** Null for standing Policy statements; exact founding `grantId` for work-scoped statements. */
  readonly grantId: string | null;
  /** Verified positive finite bound (`uses` / `max_uses`). */
  readonly limit: number;
}

/** Committed consumption edge returned after atomic spend. */
export interface CommittedConsumptionEdge {
  readonly decisionId: string;
  readonly ordinal: number;
  readonly statementId: string;
  readonly statementDigest: string;
  readonly grantId: string | null;
  readonly useNo: number;
  readonly exhaustedGrantId: string | null;
}

/** Result of reading applicable work grants for one trusted anchor chain. */
export interface ApplicableWorkGrants {
  /** Active permits (`effect === 'allow'`) whose bounds, containment, and continuity all hold. */
  readonly permits: readonly WorkPolicyStatementRecord[];
  /** Active restrictions (`prohibit` / `require_approval`); survive author/membership loss. */
  readonly restrictions: readonly WorkPolicyStatementRecord[];
  /** Permits blocked by expired bound, exhausted uses, or lost continuity. */
  readonly blockedPermitIds: readonly string[];
}

interface RawWorkStatementRow {
  readonly grantId: string;
  readonly schemaVersion: number;
  readonly statementId: string;
  readonly statementDigest: string;
  readonly anchorKind: WorkPolicyAnchorKind;
  readonly anchorId: string;
  readonly parentGrantId: string | null;
  readonly authorKind: ActorRef['kind'];
  readonly authorId: string;
  readonly responsibleUserId: string;
  readonly effect: WorkPolicyEffect;
  readonly notAfterMs: number | null;
  readonly maxUses: number | null;
  readonly foundingDecisionId: string | null;
  readonly authorityKind: string;
  readonly membershipId: string | null;
  readonly authorityRevision: string | null;
  readonly credentialId: string | null;
  readonly authSessionId: string | null;
  readonly deploymentId: string | null;
  readonly createdAt: string;
  readonly extensionsJson: string | null;
}

function hasWorkPolicyAuthorityColumnsInTx(tx: StorageReadTx): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pragma_table_info('work_policy_statements') WHERE name = 'authority_kind'`
    ) !== undefined
  );
}

function decodeWorkPolicyAuthorityOccurrence(row: {
  readonly authorityKind: string;
  readonly membershipId: string | null;
  readonly authorityRevision: string | null;
  readonly credentialId: string | null;
  readonly authSessionId: string | null;
  readonly deploymentId: string | null;
}): WorkPolicyAuthorityOccurrence {
  switch (row.authorityKind) {
    case 'workspace-membership': {
      if (
        typeof row.membershipId !== 'string' ||
        row.membershipId.length === 0 ||
        typeof row.authorityRevision !== 'string' ||
        row.authorityRevision.length === 0 ||
        (row.credentialId !== null && row.credentialId.length === 0) ||
        row.authSessionId !== null ||
        row.deploymentId !== null
      ) {
        policyIntegrityError('work-grant-authority-membership-invalid');
      }
      return {
        kind: 'workspace-membership',
        membershipId: row.membershipId,
        authorityRevision: row.authorityRevision,
        credentialId: row.credentialId,
      };
    }
    case 'administrator-access-token': {
      if (
        row.membershipId !== null ||
        row.authorityRevision !== null ||
        typeof row.credentialId !== 'string' ||
        !AccessTokenIdSchema.safeParse(row.credentialId).success ||
        row.authSessionId !== null ||
        row.deploymentId !== null
      ) {
        policyIntegrityError('work-grant-authority-token-invalid');
      }
      return {
        kind: 'administrator-access-token',
        credentialId: row.credentialId,
      };
    }
    case 'administrator-auth-session': {
      if (
        row.membershipId !== null ||
        row.authorityRevision !== null ||
        typeof row.credentialId !== 'string' ||
        !AccessTokenIdSchema.safeParse(row.credentialId).success ||
        typeof row.authSessionId !== 'string' ||
        !AuthenticationSessionIdSchema.safeParse(row.authSessionId).success ||
        row.deploymentId !== null
      ) {
        policyIntegrityError('work-grant-authority-session-invalid');
      }
      return {
        kind: 'administrator-auth-session',
        authSessionId: row.authSessionId,
        credentialId: row.credentialId,
      };
    }
    case 'local-deployment-administrator': {
      if (
        row.membershipId !== null ||
        row.authorityRevision !== null ||
        row.credentialId !== null ||
        row.authSessionId !== null ||
        typeof row.deploymentId !== 'string' ||
        !DeploymentIdSchema.safeParse(row.deploymentId).success
      ) {
        policyIntegrityError('work-grant-authority-local-invalid');
      }
      return {
        kind: 'local-deployment-administrator',
        deploymentId: row.deploymentId,
      };
    }
    default:
      policyIntegrityError('work-grant-authority-kind-unknown');
  }
}

function encodeCreateAuthorityOccurrence(input: CreateWorkPolicyStatementInput): {
  readonly authorityKind: WorkPolicyAuthorityKind;
  readonly membershipId: string | null;
  readonly authorityRevision: string | null;
  readonly credentialId: string | null;
  readonly authSessionId: string | null;
  readonly deploymentId: string | null;
} {
  const occurrence: WorkPolicyAuthorityOccurrence =
    input.authority ??
    ({
      kind: 'workspace-membership',
      membershipId: input.membershipId ?? '',
      authorityRevision: input.authorityRevision ?? '',
      credentialId: input.credentialId ?? null,
    } satisfies WorkPolicyAuthorityOccurrence);
  const raw =
    occurrence.kind === 'workspace-membership'
      ? {
          authorityKind: occurrence.kind,
          membershipId: occurrence.membershipId,
          authorityRevision: occurrence.authorityRevision,
          credentialId: occurrence.credentialId ?? null,
          authSessionId: null,
          deploymentId: null,
        }
      : occurrence.kind === 'administrator-access-token'
        ? {
            authorityKind: occurrence.kind,
            membershipId: null,
            authorityRevision: null,
            credentialId: occurrence.credentialId,
            authSessionId: null,
            deploymentId: null,
          }
        : occurrence.kind === 'administrator-auth-session'
          ? {
              authorityKind: occurrence.kind,
              membershipId: null,
              authorityRevision: null,
              credentialId: occurrence.credentialId,
              authSessionId: occurrence.authSessionId,
              deploymentId: null,
            }
          : {
              authorityKind: occurrence.kind,
              membershipId: null,
              authorityRevision: null,
              credentialId: null,
              authSessionId: null,
              deploymentId: occurrence.deploymentId,
            };
  // Validate via the same strict closed decoder before writing to SQLite.
  decodeWorkPolicyAuthorityOccurrence(raw);
  return raw;
}

const VALID_ANCHOR_KINDS: ReadonlySet<string> = new Set([
  'goal',
  'task',
  'thread',
  'light_app_action',
  'turn',
]);

const VALID_EFFECTS: ReadonlySet<string> = new Set(['allow', 'prohibit', 'require_approval']);

function policyIntegrityError(check: string): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Policy',
    check,
    stage: 'validate',
  });
}

function policyConflictError(check: string): never {
  throw new StorageOperationRefusalError('conflict', {
    owner: 'Policy',
    check,
    stage: 'apply',
  });
}

/** Returns true when the migrated `work_policy_statements` tables exist in this database. */
export function hasWorkPolicyTablesInTx(tx: StorageReadTx): boolean {
  return (
    tx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_policy_statements'`
    ) !== undefined
  );
}

/** Verifies every work-policy statement, selector child, live key, and consumption edge in `tx`. */
export function verifyWorkPolicyTablesInTx(tx: StorageReadTx): void {
  verifyPolicyConsumptionIntegrityInTx(tx);
  for (const { grantId } of tx.all<{ readonly grantId: string }>(
    'SELECT grant_id AS grantId FROM work_policy_statements ORDER BY created_at ASC, grant_id ASC'
  )) {
    const loaded = loadStatementWithChildrenInTx(tx, grantId);
    if (!loaded) policyIntegrityError('work-grant-verify-missing');
  }
  const danglingLive = tx.get<{ readonly grantId: string }>(
    `SELECT g.grant_id AS grantId
     FROM scoped_policy_grants g
     LEFT JOIN work_policy_statements s ON s.grant_id = g.grant_id
     WHERE s.grant_id IS NULL
     LIMIT 1`
  );
  if (danglingLive) policyIntegrityError('work-grant-dangling-live-key');
}

/** Proves whether `child` selectors lie strictly inside `parent` selectors (S3 §4.3). */
export function workGrantScopeContains(
  parent: Pick<WorkPolicyStatementRecord, 'subjects' | 'actions' | 'resources'>,
  child: Pick<WorkPolicyStatementRecord, 'subjects' | 'actions' | 'resources'>
): boolean {
  const parentSubjects = new Set(parent.subjects.map((s) => `${s.kind}\0${s.id}`));
  if (!child.subjects.every((s) => parentSubjects.has(`${s.kind}\0${s.id}`))) return false;
  const parentActions = new Set(parent.actions);
  if (!child.actions.every((a) => parentActions.has(a))) return false;
  const parentResources = new Set(parent.resources.map((r) => `${r.kind}\0${r.id}`));
  return child.resources.every((r) => parentResources.has(`${r.kind}\0${r.id}`));
}

function loadStatementWithChildrenInTx(
  tx: StorageReadTx,
  grantId: string
): WorkPolicyStatementRecord | null {
  const hasAuthorityCols = hasWorkPolicyAuthorityColumnsInTx(tx);
  const row = tx.get<RawWorkStatementRow>(
    hasAuthorityCols
      ? `SELECT
           grant_id AS grantId,
           schema_version AS schemaVersion,
           statement_id AS statementId,
           statement_digest AS statementDigest,
           anchor_kind AS anchorKind,
           anchor_id AS anchorId,
           parent_grant_id AS parentGrantId,
           author_kind AS authorKind,
           author_id AS authorId,
           responsible_user_id AS responsibleUserId,
           effect,
           not_after_ms AS notAfterMs,
           max_uses AS maxUses,
           founding_decision_id AS foundingDecisionId,
           authority_kind AS authorityKind,
           membership_id AS membershipId,
           authority_revision AS authorityRevision,
           credential_id AS credentialId,
           auth_session_id AS authSessionId,
           deployment_id AS deploymentId,
           created_at AS createdAt,
           extensions_json AS extensionsJson
         FROM work_policy_statements
         WHERE grant_id = ?`
      : `SELECT
           grant_id AS grantId,
           schema_version AS schemaVersion,
           statement_id AS statementId,
           statement_digest AS statementDigest,
           anchor_kind AS anchorKind,
           anchor_id AS anchorId,
           parent_grant_id AS parentGrantId,
           author_kind AS authorKind,
           author_id AS authorId,
           responsible_user_id AS responsibleUserId,
           effect,
           not_after_ms AS notAfterMs,
           max_uses AS maxUses,
           founding_decision_id AS foundingDecisionId,
           'workspace-membership' AS authorityKind,
           membership_id AS membershipId,
           authority_revision AS authorityRevision,
           credential_id AS credentialId,
           NULL AS authSessionId,
           NULL AS deploymentId,
           created_at AS createdAt,
           extensions_json AS extensionsJson
         FROM work_policy_statements
         WHERE grant_id = ?`,
    grantId
  );
  if (!row) return null;
  assertAggregateSchemaVersion(row.schemaVersion, 1);
  if (!VALID_ANCHOR_KINDS.has(row.anchorKind)) policyIntegrityError('work-grant-anchor-kind');
  if (!VALID_EFFECTS.has(row.effect)) policyIntegrityError('work-grant-effect');
  validateExtensionsJson(row.extensionsJson, { authority: 'authority', owner: 'Policy' });
  if (row.notAfterMs !== null) assertSafeSqlInteger(row.notAfterMs, 'not_after_ms', { min: 1 });
  if (row.maxUses !== null) assertSafeSqlInteger(row.maxUses, 'max_uses', { min: 1 });
  const authority = decodeWorkPolicyAuthorityOccurrence(row);

  const subjects = tx.all<WorkPolicySubjectSelector & { readonly ordinal: number }>(
    `SELECT ordinal, subject_kind AS kind, subject_id AS id
     FROM work_policy_statement_subjects
     WHERE grant_id = ?
     ORDER BY ordinal ASC`,
    grantId
  );
  const actions = tx.all<{ readonly ordinal: number; readonly action: string }>(
    `SELECT ordinal, action
     FROM work_policy_statement_actions
     WHERE grant_id = ?
     ORDER BY ordinal ASC`,
    grantId
  );
  const resources = tx.all<WorkPolicyResourceSelector & { readonly ordinal: number }>(
    `SELECT ordinal, resource_kind AS kind, resource_id AS id
     FROM work_policy_statement_resources
     WHERE grant_id = ?
     ORDER BY ordinal ASC`,
    grantId
  );
  // Enforce contiguous 0..N-1 child ordinals.
  for (let i = 0; i < subjects.length; i += 1) {
    if (subjects[i]?.ordinal !== i) policyIntegrityError('work-grant-subject-ordinal');
  }
  for (let i = 0; i < actions.length; i += 1) {
    if (actions[i]?.ordinal !== i) policyIntegrityError('work-grant-action-ordinal');
  }
  for (let i = 0; i < resources.length; i += 1) {
    if (resources[i]?.ordinal !== i) policyIntegrityError('work-grant-resource-ordinal');
  }
  return {
    grantId: row.grantId,
    schemaVersion: 1,
    statementId: row.statementId,
    statementDigest: row.statementDigest,
    anchorKind: row.anchorKind,
    anchorId: row.anchorId,
    parentGrantId: row.parentGrantId,
    authorKind: row.authorKind,
    authorId: row.authorId,
    responsibleUserId: row.responsibleUserId,
    effect: row.effect,
    notAfterMs: row.notAfterMs,
    maxUses: row.maxUses,
    foundingDecisionId: row.foundingDecisionId,
    authorityKind: authority.kind,
    authority,
    membershipId: row.membershipId,
    authorityRevision: row.authorityRevision,
    credentialId: row.credentialId,
    authSessionId: row.authSessionId,
    deploymentId: row.deploymentId,
    createdAt: row.createdAt,
    subjects: subjects.map(({ kind, id }) => ({ kind, id })),
    actions: actions.map(({ action }) => action),
    resources: resources.map(({ kind, id }) => ({ kind, id })),
  };
}

/**
 * Inserts one immutable work-scoped Policy statement, its typed selector children, and activates it
 * in `scoped_policy_grants` inside the founding decision transaction (S3 §4.3).
 */
export function activateWorkPolicyStatementInTx(
  tx: StorageWriteTx,
  input: CreateWorkPolicyStatementInput
): WorkPolicyStatementRecord {
  if (!VALID_ANCHOR_KINDS.has(input.anchorKind)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Policy',
      check: 'work-grant-anchor-kind',
      stage: 'validate',
    });
  }
  if (!VALID_EFFECTS.has(input.effect)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Policy',
      check: 'work-grant-effect',
      stage: 'validate',
    });
  }
  if (input.subjects.length === 0 || input.actions.length === 0 || input.resources.length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Policy',
      check: 'work-grant-empty-selectors',
      stage: 'validate',
    });
  }
  if (input.notAfterMs !== undefined && input.notAfterMs !== null) {
    assertSafeSqlInteger(input.notAfterMs, 'not_after_ms', { min: 1 });
  }
  if (input.maxUses !== undefined && input.maxUses !== null) {
    assertSafeSqlInteger(input.maxUses, 'max_uses', { min: 1 });
  }
  const extensionsJson = serializeExtensionsJson(input.extensions ?? null, {
    authority: 'authority',
    owner: 'Policy',
  });
  if (input.parentGrantId) {
    const parentLive = tx.get<{ readonly grantId: string }>(
      `SELECT g.grant_id AS grantId
       FROM scoped_policy_grants g
       LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
       WHERE g.grant_id = ? AND c.grant_id IS NULL`,
      input.parentGrantId
    );
    if (!parentLive) {
      policyConflictError('work-grant-parent-inactive');
    }
    const parent = loadStatementWithChildrenInTx(tx, input.parentGrantId);
    if (!parent) policyIntegrityError('work-grant-parent-missing');
    if (input.effect === 'allow') {
      if (parent.effect !== 'allow') policyConflictError('work-grant-parent-not-allow');
      if (!workGrantScopeContains(parent, input)) {
        policyConflictError('work-grant-exceeds-parent');
      }
      if (
        parent.notAfterMs !== null &&
        (input.notAfterMs === undefined ||
          input.notAfterMs === null ||
          input.notAfterMs > parent.notAfterMs)
      ) {
        policyConflictError('work-grant-exceeds-parent-deadline');
      }
    }
  }
  const authorCols = encodePrincipalColumns(input.author);
  const encodedAuthority = encodeCreateAuthorityOccurrence(input);
  const hasAuthorityCols = hasWorkPolicyAuthorityColumnsInTx(tx);
  if (hasAuthorityCols) {
    tx.run(
      `INSERT INTO work_policy_statements (
         grant_id, schema_version, statement_id, statement_digest,
         anchor_kind, anchor_id, parent_grant_id,
         author_kind, author_id, responsible_user_id,
         effect, not_after_ms, max_uses,
         founding_decision_id,
         authority_kind, membership_id, authority_revision, credential_id,
         auth_session_id, deployment_id,
         created_at, extensions_json
       ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.grantId,
      input.statementId,
      input.statementDigest,
      input.anchorKind,
      input.anchorId,
      input.parentGrantId ?? null,
      authorCols.kind,
      authorCols.id,
      input.responsibleUserId,
      input.effect,
      input.notAfterMs ?? null,
      input.maxUses ?? null,
      input.foundingDecisionId ?? null,
      encodedAuthority.authorityKind,
      encodedAuthority.membershipId,
      encodedAuthority.authorityRevision,
      encodedAuthority.credentialId,
      encodedAuthority.authSessionId,
      encodedAuthority.deploymentId,
      input.createdAt,
      extensionsJson
    );
  } else {
    if (encodedAuthority.authorityKind !== 'workspace-membership') {
      policyIntegrityError('work-grant-authority-schema-required');
    }
    tx.run(
      `INSERT INTO work_policy_statements (
         grant_id, schema_version, statement_id, statement_digest,
         anchor_kind, anchor_id, parent_grant_id,
         author_kind, author_id, responsible_user_id,
         effect, not_after_ms, max_uses,
         founding_decision_id,
         membership_id, authority_revision, credential_id,
         created_at, extensions_json
       ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.grantId,
      input.statementId,
      input.statementDigest,
      input.anchorKind,
      input.anchorId,
      input.parentGrantId ?? null,
      authorCols.kind,
      authorCols.id,
      input.responsibleUserId,
      input.effect,
      input.notAfterMs ?? null,
      input.maxUses ?? null,
      input.foundingDecisionId ?? null,
      encodedAuthority.membershipId,
      encodedAuthority.authorityRevision,
      encodedAuthority.credentialId,
      input.createdAt,
      extensionsJson
    );
  }
  for (let i = 0; i < input.subjects.length; i += 1) {
    const s = input.subjects[i]!;
    tx.run(
      `INSERT INTO work_policy_statement_subjects (grant_id, ordinal, subject_kind, subject_id)
       VALUES (?, ?, ?, ?)`,
      input.grantId,
      i,
      s.kind,
      s.id
    );
  }
  for (let i = 0; i < input.actions.length; i += 1) {
    tx.run(
      `INSERT INTO work_policy_statement_actions (grant_id, ordinal, action)
       VALUES (?, ?, ?)`,
      input.grantId,
      i,
      input.actions[i]!
    );
  }
  for (let i = 0; i < input.resources.length; i += 1) {
    const r = input.resources[i]!;
    tx.run(
      `INSERT INTO work_policy_statement_resources (grant_id, ordinal, resource_kind, resource_id)
       VALUES (?, ?, ?, ?)`,
      input.grantId,
      i,
      r.kind,
      r.id
    );
  }
  tx.run(`INSERT INTO scoped_policy_grants (grant_id) VALUES (?)`, input.grantId);
  const loaded = loadStatementWithChildrenInTx(tx, input.grantId);
  if (!loaded) policyIntegrityError('work-grant-readback');
  return loaded;
}

function hasMediationJsonColumn(tx: StorageReadTx): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pragma_table_info('permission_decisions') WHERE name = 'mediation_json'`
    ) !== undefined
  );
}

/**
 * Verifies complete consumption integrity across `permission_decisions` and `policy_statement_uses`
 * inside `tx` before trusting any index tail (S3 §4.3, Verdict R1 finding 3).
 *
 * Detects:
 * - Any decision whose `consumption_count` disagrees with actual `policy_statement_uses` row count
 *   (catches a dropped sole edge!).
 * - Any consumption edge attached to a non-`allow` decision.
 * - Any non-contiguous ordinal sequence on a decision.
 * - Any gap in `1..N` `use_no` for any standing `(statement_id, statement_digest)` or work `grant_id`.
 * - Any work consumption edge whose `(statement_id, statement_digest)` disagrees with its statement.
 */
export function verifyPolicyConsumptionIntegrityInTx(
  tx: StorageReadTx,
  excludePendingDecisionId?: string
): void {
  const expectedExpr = hasMediationJsonColumn(tx)
    ? `CASE
         WHEN d.consumption_count > 0 THEN d.consumption_count
         WHEN d.mediation_json IS NOT NULL AND json_valid(d.mediation_json)
           THEN coalesce(json_array_length(d.mediation_json, '$.consumedStatements'), 0)
         ELSE 0
       END`
    : 'd.consumption_count';
  const badCardinality = excludePendingDecisionId
    ? tx.get<{ readonly decisionId: string }>(
        `SELECT d.decision_id AS decisionId
         FROM permission_decisions d
         LEFT JOIN (
           SELECT decision_id, count(*) AS actual_count, min(ordinal) AS min_ord, max(ordinal) AS max_ord
           FROM policy_statement_uses
           GROUP BY decision_id
         ) u ON u.decision_id = d.decision_id
         WHERE d.decision_id <> ?
           AND (
             (${expectedExpr}) <> coalesce(u.actual_count, 0)
             OR (coalesce(u.actual_count, 0) > 0 AND (d.result <> 'allow' OR u.min_ord <> 0 OR u.max_ord <> u.actual_count - 1))
           )
         LIMIT 1`,
        excludePendingDecisionId
      )
    : tx.get<{ readonly decisionId: string }>(
        `SELECT d.decision_id AS decisionId
         FROM permission_decisions d
         LEFT JOIN (
           SELECT decision_id, count(*) AS actual_count, min(ordinal) AS min_ord, max(ordinal) AS max_ord
           FROM policy_statement_uses
           GROUP BY decision_id
         ) u ON u.decision_id = d.decision_id
         WHERE (${expectedExpr}) <> coalesce(u.actual_count, 0)
            OR (coalesce(u.actual_count, 0) > 0 AND (d.result <> 'allow' OR u.min_ord <> 0 OR u.max_ord <> u.actual_count - 1))
         LIMIT 1`
      );
  if (badCardinality) {
    policyIntegrityError('consumption-cardinality');
  }

  const hasWorkTables = hasWorkPolicyTablesInTx(tx);
  const mismatchedWorkEdge = hasWorkTables
    ? tx.get<{ readonly decisionId: string }>(
        `SELECT u.decision_id AS decisionId
         FROM policy_statement_uses u
         LEFT JOIN work_policy_statements s ON s.grant_id = u.grant_id
         WHERE u.grant_id IS NOT NULL
           AND (s.grant_id IS NULL OR s.statement_id <> u.statement_id OR s.statement_digest <> u.statement_digest)
         LIMIT 1`
      )
    : tx.get<{ readonly decisionId: string }>(
        `SELECT decision_id AS decisionId
         FROM policy_statement_uses
         WHERE grant_id IS NOT NULL
         LIMIT 1`
      );
  if (mismatchedWorkEdge) {
    policyIntegrityError('consumption-work-statement-mismatch');
  }

  const standingGap = tx.get<{ readonly statementId: string }>(
    `SELECT statement_id AS statementId
     FROM policy_statement_uses
     WHERE grant_id IS NULL
     GROUP BY statement_id, statement_digest
     HAVING min(use_no) <> 1 OR max(use_no) <> count(*)
     LIMIT 1`
  );
  if (standingGap) {
    policyIntegrityError('consumption-standing-sequence-gap');
  }

  if (hasWorkTables) {
    const workGap = tx.get<{ readonly grantId: string }>(
      `SELECT grant_id AS grantId
       FROM policy_statement_uses
       WHERE grant_id IS NOT NULL
       GROUP BY grant_id
       HAVING min(use_no) <> 1 OR max(use_no) <> count(*)
       LIMIT 1`
    );
    if (workGap) {
      policyIntegrityError('consumption-work-sequence-gap');
    }
  }
}

/**
 * Reads the exact verified finite-use count from the single indexed `policy_statement_uses`
 * tail after proving owner consumption completeness and contiguity (S3 §4.3).
 */
export function readVerifiedStatementUseCountInTx(
  tx: StorageReadTx,
  identity:
    | { readonly kind: 'standing'; readonly statementId: string; readonly statementDigest: string }
    | { readonly kind: 'work'; readonly grantId: string }
): number {
  verifyPolicyConsumptionIntegrityInTx(tx);
  if (identity.kind === 'standing') {
    const tail = tx.get<{ readonly useNo: number }>(
      `SELECT use_no AS useNo
       FROM policy_statement_uses
       WHERE grant_id IS NULL AND statement_id = ? AND statement_digest = ?
       ORDER BY use_no DESC
       LIMIT 1`,
      identity.statementId,
      identity.statementDigest
    );
    return tail?.useNo ?? 0;
  }
  const tail = tx.get<{ readonly useNo: number }>(
    `SELECT use_no AS useNo
     FROM policy_statement_uses
     WHERE grant_id = ?
     ORDER BY use_no DESC
     LIMIT 1`,
    identity.grantId
  );
  return tail?.useNo ?? 0;
}

/**
 * Reads currently applicable work-scoped Policy grants for one trusted anchor chain (`readApplicable`,
 * S3 §§4.3, 5.1).
 *
 * Returns current candidates, never dispatch rights. Enforces:
 * - Key-only `scoped_policy_grants` lookup excluding indexed `work_policy_grant_closures`.
 * - Time-bound expiry at equality (`nowMs >= notAfterMs` is ineffective immediately).
 * - Finite-use exhaustion via verified `policy_statement_uses` index tail.
 * - Uninterrupted membership and issuing authority continuity (removal + re-admission or
 *   disable + re-enable blocks old permits).
 * - Parent grant liveness, active Plan match, and strict selector containment.
 * - Asymmetric survival: author/membership/parent loss never drops a restriction.
 */
export function readApplicableWorkGrantsInTx(
  tx: StorageReadTx,
  input: {
    readonly anchorChain: readonly WorkAnchorRef[];
    readonly nowMs: number;
    readonly continuity: WorkAuthorityContinuityCheck;
  }
): ApplicableWorkGrants {
  verifyPolicyConsumptionIntegrityInTx(tx);
  if (input.anchorChain.length === 0) {
    return { permits: [], restrictions: [], blockedPermitIds: [] };
  }
  const anchorMap = new Map<string, WorkAnchorRef>();
  for (const anchor of input.anchorChain) {
    if (!VALID_ANCHOR_KINDS.has(anchor.kind)) policyIntegrityError('work-grant-anchor-kind');
    anchorMap.set(`${anchor.kind}\0${anchor.id}`, anchor);
  }

  // Load candidate grant IDs from the live key-only set excluding indexed closures.
  const candidateRows: { readonly grantId: string }[] = [];
  for (const anchor of anchorMap.values()) {
    const rows = tx.all<{ readonly grantId: string }>(
      `SELECT s.grant_id AS grantId
       FROM scoped_policy_grants g
       JOIN work_policy_statements s ON s.grant_id = g.grant_id
       LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
       WHERE c.grant_id IS NULL
         AND s.anchor_kind = ?
         AND s.anchor_id = ?
       ORDER BY s.created_at ASC, s.grant_id ASC`,
      anchor.kind,
      anchor.id
    );
    candidateRows.push(...rows);
  }

  const statements = new Map<string, WorkPolicyStatementRecord>();
  for (const { grantId } of candidateRows) {
    const stmt = loadStatementWithChildrenInTx(tx, grantId);
    if (!stmt) policyIntegrityError('work-grant-dangling-live-key');
    statements.set(grantId, stmt);
  }

  const permits: WorkPolicyStatementRecord[] = [];
  const restrictions: WorkPolicyStatementRecord[] = [];
  const blockedPermitIds: string[] = [];

  const isPermitValid = (stmt: WorkPolicyStatementRecord, visiting: Set<string>): boolean => {
    if (visiting.has(stmt.grantId)) policyIntegrityError('work-grant-parent-cycle');
    visiting.add(stmt.grantId);
    const anchor = anchorMap.get(`${stmt.anchorKind}\0${stmt.anchorId}`);
    if (!anchor) return false;
    if (input.continuity.isAnchorOpen && !input.continuity.isAnchorOpen(anchor)) return false;
    // Elapsed deadline is ineffective at equality.
    if (stmt.notAfterMs !== null && input.nowMs >= stmt.notAfterMs) return false;
    // Check finite-use exhaustion via verified index tail.
    if (stmt.maxUses !== null) {
      const used = readVerifiedStatementUseCountInTx(tx, { kind: 'work', grantId: stmt.grantId });
      if (used >= stmt.maxUses) return false;
    }
    // Check uninterrupted granting authority occurrence (never substitute member <-> admin).
    if (stmt.authority.kind === 'workspace-membership') {
      if (
        !input.continuity.hasUninterruptedMembership({
          responsibleUserId: stmt.responsibleUserId,
          membershipId: stmt.authority.membershipId,
          since: stmt.createdAt,
        })
      ) {
        return false;
      }
      if (
        !input.continuity.hasUninterruptedAuthority({
          responsibleUserId: stmt.responsibleUserId,
          authorityRevision: stmt.authority.authorityRevision,
          credentialId: stmt.authority.credentialId,
          since: stmt.createdAt,
        })
      ) {
        return false;
      }
    } else {
      if (
        !input.continuity.hasUninterruptedAdminOccurrence ||
        !input.continuity.hasUninterruptedAdminOccurrence({
          responsibleUserId: stmt.responsibleUserId,
          occurrence: stmt.authority,
          since: stmt.createdAt,
        })
      ) {
        return false;
      }
    }
    // Sub-grants require a live, valid parent and strict containment.
    if (stmt.parentGrantId !== null) {
      const parentLive = tx.get<{ readonly grantId: string }>(
        `SELECT g.grant_id AS grantId
         FROM scoped_policy_grants g
         LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
         WHERE g.grant_id = ? AND c.grant_id IS NULL`,
        stmt.parentGrantId
      );
      if (!parentLive) return false;
      const parent =
        statements.get(stmt.parentGrantId) ?? loadStatementWithChildrenInTx(tx, stmt.parentGrantId);
      if (!parent || parent.effect !== 'allow') return false;
      if (!workGrantScopeContains(parent, stmt)) return false;
      if (!isPermitValid(parent, visiting)) return false;
    }
    return true;
  };

  for (const stmt of statements.values()) {
    if (stmt.effect !== 'allow') {
      // Restrictions survive author/membership/parent loss; only their own explicit deadline ends them.
      if (stmt.notAfterMs !== null && input.nowMs >= stmt.notAfterMs) {
        continue;
      }
      restrictions.push(stmt);
      continue;
    }
    if (isPermitValid(stmt, new Set())) {
      permits.push(stmt);
    } else {
      blockedPermitIds.push(stmt.grantId);
    }
  }

  return { permits, restrictions, blockedPermitIds };
}

/**
 * Atomically appends finite consumption edges for a final allowing decision (`commitAdmission`,
 * S3 §§4.3, 5.1) inside the serialized deciding transaction.
 *
 * Enforces:
 * - Integrity completeness before trusting any index tail.
 * - Deduplicated exact identity set matching `permission_decisions.consumption_count`.
 * - For work grants: live presence, no closure link, `nowMs < notAfterMs`, matching statement
 *   ID/digest, and `max_uses` bound.
 * - `ORDER BY use_no DESC LIMIT 1`, `N < limit`, insert `N + 1` under UNIQUE index serialization.
 * - Consuming the final use closes that work grant atomically (respecting `legalHold`).
 */
export function commitPolicyConsumptionEdgesInTx(
  tx: StorageWriteTx,
  input: {
    readonly decisionId: string;
    readonly edges: readonly FiniteConsumptionEdgeInput[];
    readonly nowMs: number;
    readonly auditEventId: string;
    readonly actor?: ActorRef | null | undefined;
    readonly legalHold?: boolean | undefined;
  }
): readonly CommittedConsumptionEdge[] {
  if (input.edges.length === 0) return [];
  verifyPolicyConsumptionIntegrityInTx(tx, input.decisionId);

  const expectedExpr = hasMediationJsonColumn(tx)
    ? `CASE
         WHEN consumption_count > 0 THEN consumption_count
         WHEN mediation_json IS NOT NULL AND json_valid(mediation_json)
           THEN coalesce(json_array_length(mediation_json, '$.consumedStatements'), 0)
         ELSE 0
       END`
    : 'consumption_count';
  const decision = tx.get<{ readonly result: string; readonly consumptionCount: number }>(
    `SELECT result, (${expectedExpr}) AS consumptionCount
     FROM permission_decisions
     WHERE decision_id = ?`,
    input.decisionId
  );
  if (!decision || decision.result !== 'allow') {
    policyIntegrityError('consumption-requires-final-allow');
  }
  if (decision.consumptionCount !== input.edges.length) {
    policyIntegrityError('consumption-count-mismatch');
  }

  const seenIdentities = new Set<string>();
  const committed: CommittedConsumptionEdge[] = [];
  const recordedAt = new Date(input.nowMs).toISOString();

  for (let ordinal = 0; ordinal < input.edges.length; ordinal += 1) {
    const edge = input.edges[ordinal]!;
    const limit = assertSafeSqlInteger(edge.limit, 'limit', { min: 1 });
    const identityKey =
      edge.grantId === null
        ? `S\0${edge.statementId}\0${edge.statementDigest}`
        : `W\0${edge.grantId}`;
    if (seenIdentities.has(identityKey)) {
      policyIntegrityError('consumption-duplicate-identity');
    }
    seenIdentities.add(identityKey);

    let currentCount = 0;
    let exhaustedGrantId: string | null = null;

    if (edge.grantId !== null) {
      const live = tx.get<{ readonly grantId: string }>(
        `SELECT g.grant_id AS grantId
         FROM scoped_policy_grants g
         LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
         WHERE g.grant_id = ? AND c.grant_id IS NULL`,
        edge.grantId
      );
      if (!live) {
        policyConflictError('work-grant-not-live');
      }
      const stmt = loadStatementWithChildrenInTx(tx, edge.grantId);
      if (!stmt) policyIntegrityError('work-grant-missing');
      if (stmt.statementId !== edge.statementId || stmt.statementDigest !== edge.statementDigest) {
        policyIntegrityError('work-grant-identity-mismatch');
      }
      if (stmt.effect !== 'allow') {
        policyIntegrityError('work-grant-non-allow-spend');
      }
      if (stmt.notAfterMs !== null && input.nowMs >= stmt.notAfterMs) {
        policyConflictError('work-grant-expired');
      }
      if (stmt.maxUses === null || stmt.maxUses !== limit) {
        policyIntegrityError('work-grant-limit-mismatch');
      }
      const tail = tx.get<{ readonly useNo: number }>(
        `SELECT use_no AS useNo
         FROM policy_statement_uses
         WHERE grant_id = ?
         ORDER BY use_no DESC
         LIMIT 1`,
        edge.grantId
      );
      currentCount = tail?.useNo ?? 0;
      if (currentCount >= limit) {
        policyConflictError('statement-uses');
      }
      const nextUse = currentCount + 1;
      const inserted = tx.run(
        `INSERT INTO policy_statement_uses (
           decision_id, ordinal, statement_id, statement_digest, grant_id, use_no
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        input.decisionId,
        ordinal,
        edge.statementId,
        edge.statementDigest,
        edge.grantId,
        nextUse
      );
      if (inserted.changes !== 1) policyIntegrityError('consumption-insert-failed');

      if (nextUse === limit) {
        exhaustedGrantId = edge.grantId;
        closeSingleWorkGrantInTx(tx, {
          grantId: edge.grantId,
          auditEventId: input.auditEventId,
          cause: 'uses_exhausted',
          actor: input.actor ?? null,
          effectiveAt: recordedAt,
          recordedAt,
          legalHold: input.legalHold === true,
        });
      }
      committed.push({
        decisionId: input.decisionId,
        ordinal,
        statementId: edge.statementId,
        statementDigest: edge.statementDigest,
        grantId: edge.grantId,
        useNo: nextUse,
        exhaustedGrantId,
      });
    } else {
      const tail = tx.get<{ readonly useNo: number }>(
        `SELECT use_no AS useNo
         FROM policy_statement_uses
         WHERE grant_id IS NULL AND statement_id = ? AND statement_digest = ?
         ORDER BY use_no DESC
         LIMIT 1`,
        edge.statementId,
        edge.statementDigest
      );
      currentCount = tail?.useNo ?? 0;
      if (currentCount >= limit) {
        policyConflictError('statement-uses');
      }
      const nextUse = currentCount + 1;
      const inserted = tx.run(
        `INSERT INTO policy_statement_uses (
           decision_id, ordinal, statement_id, statement_digest, grant_id, use_no
         ) VALUES (?, ?, ?, ?, NULL, ?)`,
        input.decisionId,
        ordinal,
        edge.statementId,
        edge.statementDigest,
        nextUse
      );
      if (inserted.changes !== 1) policyIntegrityError('consumption-insert-failed');
      committed.push({
        decisionId: input.decisionId,
        ordinal,
        statementId: edge.statementId,
        statementDigest: edge.statementDigest,
        grantId: null,
        useNo: nextUse,
        exhaustedGrantId: null,
      });
    }
  }

  // Final cardinality and completeness check inside the transaction before returning.
  verifyPolicyConsumptionIntegrityInTx(tx);
  const actualCount = tx.get<{ readonly count: number }>(
    `SELECT count(*) AS count FROM policy_statement_uses WHERE decision_id = ?`,
    input.decisionId
  );
  if (actualCount?.count !== input.edges.length) {
    policyIntegrityError('consumption-final-cardinality');
  }
  return committed;
}

function closeSingleWorkGrantInTx(
  tx: StorageWriteTx,
  input: {
    readonly grantId: string;
    readonly auditEventId: string;
    readonly cause: WorkPolicyClosureCause;
    readonly actor: ActorRef | null;
    readonly effectiveAt: string;
    readonly recordedAt: string;
    readonly legalHold: boolean;
  }
): void {
  const actorCols = input.actor ? encodePrincipalColumns(input.actor) : null;
  tx.run(
    `INSERT OR IGNORE INTO work_policy_grant_closures (
       grant_id, audit_event_id, cause, actor_kind, actor_id, responsible_user_id,
       effective_at, recorded_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.grantId,
    input.auditEventId,
    input.cause,
    actorCols?.kind ?? null,
    actorCols?.id ?? null,
    actorCols?.responsibleUserId ?? null,
    input.effectiveAt,
    input.recordedAt
  );
  if (!input.legalHold) {
    tx.run(`DELETE FROM scoped_policy_grants WHERE grant_id = ?`, input.grantId);
  }
}

/**
 * Ends affected work grants and all dependent sub-grants in the same owner transaction
 * (`endForOwner`, S3 §§4.3, 5.1).
 *
 * When `preserveRestrictions` is true (default for author/parent/plan loss), only `allow` grants
 * and their descendant permits are closed; prohibitions and approval requirements survive until
 * explicitly released by an authorized human.
 */
export function endWorkGrantsForOwnerInTx(
  tx: StorageWriteTx,
  input: {
    readonly anchorKind: WorkPolicyAnchorKind;
    readonly anchorId: string;
    readonly cause: WorkPolicyClosureCause;
    readonly effectiveAt: string;
    readonly recordedAt?: string | undefined;
    readonly auditEventId: string;
    readonly actor?: ActorRef | null | undefined;
    /** Defaults to true so author/parent loss never drops a restriction. */
    readonly preserveRestrictions?: boolean | undefined;
    /** Explicit single grant withdrawal or quarantine release overrides anchor scan. */
    readonly grantId?: string | undefined;
    readonly legalHold?: boolean | undefined;
  }
): readonly string[] {
  const preserveRestrictions = input.preserveRestrictions ?? true;
  const recordedAt = input.recordedAt ?? input.effectiveAt;
  const rows = input.grantId
    ? tx.all<{ readonly grantId: string; readonly effect: WorkPolicyEffect }>(
        `WITH RECURSIVE tree(grant_id) AS (
           SELECT grant_id FROM work_policy_statements WHERE grant_id = ?
           UNION ALL
           SELECT s.grant_id
           FROM work_policy_statements s
           JOIN tree t ON s.parent_grant_id = t.grant_id
         )
         SELECT s.grant_id AS grantId, s.effect AS effect
         FROM tree t
         JOIN work_policy_statements s ON s.grant_id = t.grant_id
         LEFT JOIN work_policy_grant_closures c ON c.grant_id = s.grant_id
         WHERE c.grant_id IS NULL`,
        input.grantId
      )
    : tx.all<{ readonly grantId: string; readonly effect: WorkPolicyEffect }>(
        `WITH RECURSIVE tree(grant_id) AS (
           SELECT grant_id FROM work_policy_statements
           WHERE anchor_kind = ? AND anchor_id = ?
           UNION ALL
           SELECT s.grant_id
           FROM work_policy_statements s
           JOIN tree t ON s.parent_grant_id = t.grant_id
         )
         SELECT s.grant_id AS grantId, s.effect AS effect
         FROM tree t
         JOIN work_policy_statements s ON s.grant_id = t.grant_id
         LEFT JOIN work_policy_grant_closures c ON c.grant_id = s.grant_id
         WHERE c.grant_id IS NULL`,
        input.anchorKind,
        input.anchorId
      );

  const closed: string[] = [];
  for (const row of rows) {
    if (preserveRestrictions && row.effect !== 'allow') {
      continue;
    }
    closeSingleWorkGrantInTx(tx, {
      grantId: row.grantId,
      auditEventId: input.auditEventId,
      cause: input.cause,
      actor: input.actor ?? null,
      effectiveAt: input.effectiveAt,
      recordedAt,
      legalHold: input.legalHold === true,
    });
    closed.push(row.grantId);
  }
  return closed;
}

/**
 * Historical inspection of one work-scoped Policy statement, its closing evidence, and its
 * consumption history. Reads only retained tables, never `scoped_policy_grants`, and never
 * restores live authority (S3 §4.3).
 */
export function inspectWorkPolicyStatementHistoryInTx(
  tx: StorageReadTx,
  grantId: string
): {
  readonly statement: WorkPolicyStatementRecord;
  readonly closure: WorkPolicyClosureRecord | null;
  readonly useCount: number;
} | null {
  const statement = loadStatementWithChildrenInTx(tx, grantId);
  if (!statement) return null;
  const closure =
    tx.get<WorkPolicyClosureRecord>(
      `SELECT
         grant_id AS grantId,
         audit_event_id AS auditEventId,
         cause,
         actor_kind AS actorKind,
         actor_id AS actorId,
         responsible_user_id AS responsibleUserId,
         effective_at AS effectiveAt,
         recorded_at AS recordedAt
       FROM work_policy_grant_closures
       WHERE grant_id = ?`,
      grantId
    ) ?? null;
  const useCount = readVerifiedStatementUseCountInTx(tx, { kind: 'work', grantId });
  return { statement, closure, useCount };
}

const AUDIT_IMMUTABLE_SCALAR_COLUMNS = [
  'schema_version',
  'workspace_id',
  'protocol_version',
  'thread_id',
  'turn_id',
  'item_id',
  'capability_call_id',
  'permission_decision_id',
  'vault_grant_id',
  'request_id',
  'agent_id',
  'launch_id',
  'category',
  'action',
  'resource',
  'resource_revision',
  'outcome',
  'severity',
  'error_code',
  'created_at',
  'occurred_at',
  'purge_input_hash',
  'purge_outcome',
  'purge_state',
  'purge_revision',
  'purge_decided_at',
] as const;

const AUDIT_IMMUTABLE_JSON_COLUMNS = [
  'actor_json',
  'delegated_by_json',
  'subject_json',
  'authentication_json',
  'policy_invocation_json',
  'policy_write_outcome_json',
  'notebook_admission_json',
  'kernel_evidence_json',
  'supply_publication_json',
] as const;

const DECISION_IMMUTABLE_SCALAR_COLUMNS = [
  'schema_version',
  'owner_scope',
  'workspace_id',
  'policy_engine_version',
  'policy_snapshot_id',
  'action',
  'result',
  'reason_code',
  'enforcement_point',
  'required_approval_kind',
  'approval_id',
  'audit_event_id',
  'created_at',
  'consumption_count',
] as const;

const DECISION_IMMUTABLE_JSON_COLUMNS = [
  'subject_summary_json',
  'resource_summary_json',
  'context_summary_json',
  'mediation_json',
] as const;

const WORK_STATEMENT_IMMUTABLE_SCALAR_COLUMNS = [
  'schema_version',
  'statement_id',
  'statement_digest',
  'anchor_kind',
  'anchor_id',
  'parent_grant_id',
  'author_kind',
  'author_id',
  'responsible_user_id',
  'effect',
  'not_after_ms',
  'max_uses',
  'founding_decision_id',
  'authority_kind',
  'membership_id',
  'authority_revision',
  'credential_id',
  'auth_session_id',
  'deployment_id',
  'created_at',
] as const;

function normalizeWorkStatementAuthorityRow(row: Record<string, unknown>): Record<string, unknown> {
  if (row.authority_kind !== undefined) return row;
  return {
    ...row,
    authority_kind: 'workspace-membership',
    auth_session_id: null,
    deployment_id: null,
  };
}

const WORK_STATEMENT_IMMUTABLE_JSON_COLUMNS = ['extensions_json'] as const;

const WORK_CLOSURE_IMMUTABLE_SCALAR_COLUMNS = [
  'audit_event_id',
  'cause',
  'actor_kind',
  'actor_id',
  'responsible_user_id',
  'effective_at',
  'recorded_at',
] as const;

function immutableColumnMatches(left: unknown, right: unknown, isJson: boolean): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (Object.is(a, b)) return true;
  if (isJson && typeof a === 'string' && typeof b === 'string') {
    try {
      return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
    } catch {
      return false;
    }
  }
  return false;
}

function overlappingRowsMatch(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  scalarColumns: readonly string[],
  jsonColumns: readonly string[] = []
): boolean {
  for (const col of scalarColumns) {
    if (
      Object.hasOwn(left, col) &&
      Object.hasOwn(right, col) &&
      !immutableColumnMatches(left[col], right[col], false)
    ) {
      return false;
    }
  }
  for (const col of jsonColumns) {
    if (
      Object.hasOwn(left, col) &&
      Object.hasOwn(right, col) &&
      !immutableColumnMatches(left[col], right[col], true)
    ) {
      return false;
    }
  }
  return true;
}

function extractPurgeAuditColumns(row: Record<string, unknown>): PurgeAuditColumns | undefined {
  const inputHash = row.purge_input_hash;
  const outcome = row.purge_outcome;
  const state = row.purge_state;
  const revision = row.purge_revision;
  const decidedAt = row.purge_decided_at;
  const hasAny =
    (inputHash !== undefined && inputHash !== null) ||
    (outcome !== undefined && outcome !== null) ||
    (state !== undefined && state !== null) ||
    (revision !== undefined && revision !== null) ||
    (decidedAt !== undefined && decidedAt !== null);
  if (!hasAny) return undefined;
  if (
    typeof inputHash !== 'string' ||
    inputHash.length === 0 ||
    (outcome !== 'purged' && outcome !== 'retained' && outcome !== 'unknown') ||
    (state !== 'purge-pending' && state !== 'purged' && state !== 'unknown') ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof decidedAt !== 'string' ||
    decidedAt.length === 0
  ) {
    policyIntegrityError('restore-invalid-purge-audit');
  }
  return { inputHash, outcome, state, revision, decidedAt };
}

/**
 * Lists unclosed live work-scoped `allow` grant IDs in a captured Workspace or User database
 * in deterministic `grant_id ASC` order without mutating state.
 *
 * Used by restore preview and staging so both observe the exact same live allow closure set when
 * replaced Policy history is unreadable (S3 §4.5, SUP-DAMAGE-RESTORE-NARROW-1228 / 9000).
 */
export function listCapturedLiveWorkAllowGrantIdsInTx(tx: StorageReadTx): readonly string[] {
  if (!hasWorkPolicyTablesInTx(tx)) return [];
  const rows = tx.all<{ readonly grantId: string }>(
    `SELECT g.grant_id AS grantId
     FROM scoped_policy_grants g
     JOIN work_policy_statements s ON s.grant_id = g.grant_id
     LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
     WHERE s.effect = 'allow' AND c.grant_id IS NULL
     ORDER BY g.grant_id ASC`
  );
  return rows.map((row) => row.grantId);
}

/**
 * Explicit narrow-on-unknown-continuity contract required when `restorePolicyHistoryInTx` runs
 * with `mode: 'restore'` and `replacedTx === null` (replaced Policy history unreadable or absent).
 *
 * Omitting this argument or passing an unverified/blocked narrowing plan fails closed before swap
 * so unknown continuity can never turn into permission to use the copy (S3 §4.5,
 * SUP-DAMAGE-RESTORE-NARROW-1228 / 9000, SUP-RESTORE-DECISION-VIA-AUDIT-1228 / 9003).
 */
export interface UnknownPolicyContinuityRestoreInput {
  /** Original closure cause recorded on every closed live work allow (`authority_lost`). */
  readonly cause: 'authority_lost';
  /** Verified system actor performing the restore, preserving initiator attribution when known. */
  readonly actor: {
    readonly kind: 'system';
    readonly id: string;
    readonly responsibleUserId: string | null;
  };
  /** Verified restore request identity bound to the same-transaction closure Audit. */
  readonly requestId: string | null;
  /** Authoritative ISO-8601 restore timestamp for closures and Audit. */
  readonly now: string;
  /** Owning Workspace ID for Workspace DBs, or `null` for Core/User DBs. */
  readonly workspaceId: string | null;
  /**
   * Caller attestation that the matching standing finite-allow narrowing plan was evaluated for
   * this unreadable owner with zero cross-scope blockers.
   */
  readonly standingFiniteNarrowing: {
    readonly planned: true;
    readonly blockedCount: 0;
  };
  /** Optional deterministic Audit event ID for repeatable tests. */
  readonly auditEventId?: string | undefined;
}

/** Typed summary returned by `restorePolicyHistoryInTx` for preview/staging parity and Audit linkage. */
export interface RestorePolicyHistoryResult {
  readonly unknownContinuity: boolean;
  readonly closedAllowGrantIds: readonly string[];
  readonly closureAuditEventId: string | null;
}

/**
 * Restores Policy consumption, work grant closure, and positively linked deciding Audit/Policy
 * history across Core/Workspace/User replacement or MOVE (S3 §4.5, Verdict R1 findings 1 & 3).
 *
 * - Verifies complete `policy_statement_uses` integrity on both backup (`copyTx`) and live
 *   (`replacedTx`) before trusting any sequence.
 * - Checks exact equality on ALL overlapping `audit_events`, `permission_decisions`,
 *   `work_policy_statements`, `policy_statement_uses` (`1..K` prefix), and
 *   `work_policy_grant_closures`, refusing on any contradiction or fork.
 * - Carries forward ONLY later rows from `replacedTx` required by positive dependency links
 *   (later `policy_statement_uses` edges, `work_policy_grant_closures`, live restrictions,
 *   carried `capability_calls`, surviving `vault_grants`/`vault_use_records`, typed purge
 *   decisions, and their transitive decision/audit links) so unrelated post-backup records never
 *   displace captured state, and refuses when a required linked decision, work statement, or
 *   audit event is missing.
 * - Removes any closed `grant_id` from `scoped_policy_grants` so a backup can never reactivate a
 *   spent, expired, or revoked permit.
 * - When `mode === 'restore'` and `replacedTx === null`, refuses unless `unknownContinuity`
 *   proves a complete, unblocked narrowing plan; closes every captured live work `allow` grant
 *   via `work_policy_grant_closures` (`cause: 'authority_lost'`) with a same-transaction system
 *   Audit and zero invented `PermissionDecision` rows, while preserving restrictions, prior
 *   closures, and spent `policy_statement_uses`.
 * - On `mode === 'move'`, excludes ALL live permit rows (`effect = 'allow'`) from
 *   `scoped_policy_grants` while preserving restrictions, closures, and spent consumption edges.
 */
export function restorePolicyHistoryInTx(
  copyTx: StorageWriteTx,
  replacedTx: StorageReadTx | null,
  options: {
    readonly mode: 'restore' | 'move';
    readonly copyAuditRow?:
      | ((tx: StorageWriteTx, row: Record<string, unknown>) => void)
      | undefined;
    readonly copyDecisionRow?:
      | ((tx: StorageWriteTx, row: Record<string, unknown>) => void)
      | undefined;
    readonly unknownContinuity?: UnknownPolicyContinuityRestoreInput | undefined;
  }
): RestorePolicyHistoryResult {
  const hasTable = (tx: StorageReadTx, name: string): boolean =>
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, name) !== undefined;
  const hasColumn = (tx: StorageReadTx, table: string, column: string): boolean =>
    tx.get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, column) !== undefined;

  const copyHasUses = hasTable(copyTx, 'policy_statement_uses');
  const copyHasWork = hasWorkPolicyTablesInTx(copyTx);
  if (copyHasUses) {
    verifyPolicyConsumptionIntegrityInTx(copyTx);
  }
  if (copyHasWork) {
    verifyWorkPolicyTablesInTx(copyTx);
  }

  let closedAllowGrantIds: readonly string[] = [];
  let closureAuditEventId: string | null = null;
  let unknownContinuityApplied = false;

  if (replacedTx) {
    const replacedHasUses = hasTable(replacedTx, 'policy_statement_uses');
    const replacedHasWork = hasWorkPolicyTablesInTx(replacedTx);
    if (replacedHasUses) {
      verifyPolicyConsumptionIntegrityInTx(replacedTx);
    }
    if (!copyHasWork && replacedHasWork) {
      const anyReplacedWork =
        replacedTx.get('SELECT 1 FROM work_policy_statements LIMIT 1') ??
        replacedTx.get('SELECT 1 FROM scoped_policy_grants LIMIT 1') ??
        replacedTx.get('SELECT 1 FROM work_policy_grant_closures LIMIT 1');
      if (anyReplacedWork) {
        policyIntegrityError('restore-work-tables-missing');
      }
    }

    // 1. Index captured rows and check exact immutable-column equality on ALL overlapping
    //    `audit_events` (excluding non-authority display `summary`) and `permission_decisions`
    //    before inserting any later rows.
    const copyAuditIds = new Map<string, Record<string, unknown>>();
    for (const row of copyTx.all<Record<string, unknown>>('SELECT * FROM audit_events')) {
      copyAuditIds.set(String(row.audit_event_id), row);
    }
    const replacedAuditRows = replacedTx.all<Record<string, unknown>>('SELECT * FROM audit_events');
    const replacedAuditById = new Map<string, Record<string, unknown>>();
    for (const row of replacedAuditRows) {
      const id = String(row.audit_event_id);
      replacedAuditById.set(id, row);
      const existing = copyAuditIds.get(id);
      if (
        existing &&
        !overlappingRowsMatch(
          existing,
          row,
          AUDIT_IMMUTABLE_SCALAR_COLUMNS,
          AUDIT_IMMUTABLE_JSON_COLUMNS
        )
      ) {
        policyIntegrityError('restore-audit-contradiction');
      }
    }

    const copyDecisions = new Map<string, Record<string, unknown>>();
    for (const row of copyTx.all<Record<string, unknown>>('SELECT * FROM permission_decisions')) {
      copyDecisions.set(String(row.decision_id), row);
    }
    const replacedDecisionRows = replacedTx.all<Record<string, unknown>>(
      'SELECT * FROM permission_decisions'
    );
    const replacedDecisionById = new Map<string, Record<string, unknown>>();
    for (const row of replacedDecisionRows) {
      const id = String(row.decision_id);
      replacedDecisionById.set(id, row);
      const existing = copyDecisions.get(id);
      if (
        existing &&
        !overlappingRowsMatch(
          existing,
          row,
          DECISION_IMMUTABLE_SCALAR_COLUMNS,
          DECISION_IMMUTABLE_JSON_COLUMNS
        )
      ) {
        policyIntegrityError('restore-decision-contradiction');
      }
    }

    // 2. Verify `policy_statement_uses` prefix equality (1..K), overlapping work statements, and
    //    overlapping closures, collecting later edges and required work grants.
    type UseEdgeRow = {
      readonly decision_id: string;
      readonly ordinal: number;
      readonly statement_id: string;
      readonly statement_digest: string;
      readonly grant_id: string | null;
      readonly use_no: number;
    };
    const laterUseEdges: UseEdgeRow[] = [];
    const copyStatementIds = new Set<string>();
    const replacedStatementRows: Record<string, unknown>[] = [];
    const replacedStatementById = new Map<string, Record<string, unknown>>();
    const replacedClosureRows: Record<string, unknown>[] = [];
    const liveRestrictionGrantIds: string[] = [];
    const requiredWorkGrantIds = new Set<string>();
    const strictRequiredDecisionIds = new Set<string>();
    const strictRequiredAuditIds = new Set<string>();

    if (copyHasUses && replacedHasUses) {
      const edgeKey = (row: UseEdgeRow): string =>
        row.grant_id === null
          ? `standing\0${row.statement_id}\0${row.statement_digest}`
          : `work\0${row.grant_id}`;

      const copyByIdentity = new Map<string, UseEdgeRow[]>();
      for (const row of copyTx.all<UseEdgeRow>(
        'SELECT decision_id, ordinal, statement_id, statement_digest, grant_id, use_no FROM policy_statement_uses ORDER BY use_no ASC'
      )) {
        const k = edgeKey(row);
        const list = copyByIdentity.get(k) ?? [];
        list.push(row);
        copyByIdentity.set(k, list);
      }

      const replacedByIdentity = new Map<string, UseEdgeRow[]>();
      for (const row of replacedTx.all<UseEdgeRow>(
        'SELECT decision_id, ordinal, statement_id, statement_digest, grant_id, use_no FROM policy_statement_uses ORDER BY use_no ASC'
      )) {
        const k = edgeKey(row);
        const list = replacedByIdentity.get(k) ?? [];
        list.push(row);
        replacedByIdentity.set(k, list);
      }

      for (const [identity, copyEdges] of copyByIdentity) {
        const replacedEdges = replacedByIdentity.get(identity);
        if (!replacedEdges || replacedEdges.length < copyEdges.length) {
          policyIntegrityError('restore-consumption-prefix-missing');
        }
        for (let i = 0; i < copyEdges.length; i += 1) {
          const c = copyEdges[i]!;
          const r = replacedEdges[i]!;
          if (
            c.use_no !== r.use_no ||
            c.decision_id !== r.decision_id ||
            c.ordinal !== r.ordinal ||
            c.statement_id !== r.statement_id ||
            c.statement_digest !== r.statement_digest ||
            c.grant_id !== r.grant_id
          ) {
            policyIntegrityError('restore-consumption-prefix-fork');
          }
        }
      }

      for (const [identity, replacedEdges] of replacedByIdentity) {
        const prefixLen = copyByIdentity.get(identity)?.length ?? 0;
        for (let i = prefixLen; i < replacedEdges.length; i += 1) {
          const edge = replacedEdges[i]!;
          laterUseEdges.push(edge);
          strictRequiredDecisionIds.add(edge.decision_id);
          if (edge.grant_id !== null) {
            requiredWorkGrantIds.add(edge.grant_id);
          }
        }
      }

      if (copyHasWork && replacedHasWork) {
        for (const row of copyTx.all<{ readonly grant_id: string }>(
          'SELECT grant_id FROM work_policy_statements'
        )) {
          copyStatementIds.add(row.grant_id);
        }
        for (const stmtRow of replacedTx.all<Record<string, unknown>>(
          'SELECT * FROM work_policy_statements'
        )) {
          const grantId = String(stmtRow.grant_id);
          replacedStatementRows.push(stmtRow);
          replacedStatementById.set(grantId, stmtRow);
          if (copyStatementIds.has(grantId)) {
            const existing = copyTx.get<Record<string, unknown>>(
              'SELECT * FROM work_policy_statements WHERE grant_id = ?',
              grantId
            );
            if (
              !existing ||
              !overlappingRowsMatch(
                normalizeWorkStatementAuthorityRow(existing),
                normalizeWorkStatementAuthorityRow(stmtRow),
                WORK_STATEMENT_IMMUTABLE_SCALAR_COLUMNS,
                WORK_STATEMENT_IMMUTABLE_JSON_COLUMNS
              )
            ) {
              policyIntegrityError('restore-work-statement-contradiction');
            }
          }
        }

        for (const closureRow of replacedTx.all<Record<string, unknown>>(
          'SELECT * FROM work_policy_grant_closures'
        )) {
          const grantId = String(closureRow.grant_id);
          replacedClosureRows.push(closureRow);
          requiredWorkGrantIds.add(grantId);
          const existing = copyTx.get<Record<string, unknown>>(
            'SELECT * FROM work_policy_grant_closures WHERE grant_id = ?',
            grantId
          );
          if (existing) {
            if (
              !overlappingRowsMatch(existing, closureRow, WORK_CLOSURE_IMMUTABLE_SCALAR_COLUMNS)
            ) {
              policyIntegrityError('restore-closure-contradiction');
            }
          } else {
            strictRequiredAuditIds.add(String(closureRow.audit_event_id));
          }
        }

        for (const liveRestriction of replacedTx.all<{ readonly grant_id: string }>(
          `SELECT g.grant_id
           FROM scoped_policy_grants g
           JOIN work_policy_statements s ON s.grant_id = g.grant_id
           WHERE s.effect <> 'allow'`
        )) {
          liveRestrictionGrantIds.push(liveRestriction.grant_id);
          requiredWorkGrantIds.add(liveRestriction.grant_id);
        }

        // Expand parent_grant_id ancestry for any carried work statement.
        let workChanged = true;
        while (workChanged) {
          workChanged = false;
          for (const grantId of [...requiredWorkGrantIds]) {
            if (copyStatementIds.has(grantId)) continue;
            const stmt = replacedStatementById.get(grantId);
            if (!stmt) {
              policyIntegrityError('restore-missing-required-work-statement');
            }
            if (
              typeof stmt.parent_grant_id === 'string' &&
              stmt.parent_grant_id.length > 0 &&
              !requiredWorkGrantIds.has(stmt.parent_grant_id)
            ) {
              requiredWorkGrantIds.add(stmt.parent_grant_id);
              workChanged = true;
            }
          }
        }
      }
    }

    // 3. Collect ALL positive dependency links from carried work statements, carried capability
    //    calls (`restoreGatewayHistoryInTx`), surviving Vault grants/uses (`vault-restore-merge`),
    //    and typed Workspace purge decision Audit records (S3 §4.5). Never exclude by action name.
    const requiredDecisionIds = new Set<string>(strictRequiredDecisionIds);
    const requiredAuditIds = new Set<string>(strictRequiredAuditIds);

    for (const grantId of requiredWorkGrantIds) {
      if (copyStatementIds.has(grantId)) continue;
      const stmt = replacedStatementById.get(grantId);
      if (!stmt) {
        policyIntegrityError('restore-missing-required-work-statement');
      }
      const hasFoundingDecision =
        typeof stmt.founding_decision_id === 'string' && stmt.founding_decision_id.length > 0;
      if (hasFoundingDecision) {
        strictRequiredDecisionIds.add(stmt.founding_decision_id as string);
        requiredDecisionIds.add(stmt.founding_decision_id as string);
      } else if (stmt.anchor_kind === 'goal') {
        // Goal command-anchored grants use the founding command Audit ID as `grant_id` (S3 §4.3).
        strictRequiredAuditIds.add(grantId);
        requiredAuditIds.add(grantId);
      }
      if (replacedAuditById.has(grantId)) {
        requiredAuditIds.add(grantId);
      }
    }

    const survivingCallIds = new Set<string>();
    if (hasTable(copyTx, 'capability_calls')) {
      for (const row of copyTx.all<{ readonly call_id: string }>(
        'SELECT call_id FROM capability_calls'
      )) {
        survivingCallIds.add(row.call_id);
      }
    }
    if (hasTable(replacedTx, 'capability_calls')) {
      const hasAdmissionDecisionCol = hasColumn(
        replacedTx,
        'capability_calls',
        'admission_decision_id'
      );
      for (const row of replacedTx.all<{
        readonly call_id: string;
        readonly admission_decision_id?: string | null;
      }>(
        hasAdmissionDecisionCol
          ? 'SELECT call_id, admission_decision_id FROM capability_calls'
          : 'SELECT call_id FROM capability_calls'
      )) {
        survivingCallIds.add(row.call_id);
        if (typeof row.admission_decision_id === 'string' && row.admission_decision_id.length > 0) {
          strictRequiredDecisionIds.add(row.admission_decision_id);
          requiredDecisionIds.add(row.admission_decision_id);
        }
      }
    }

    const survivingVaultGrantIds = new Set<string>();
    for (const vaultTx of [copyTx, replacedTx] as const) {
      if (hasTable(vaultTx, 'vault_grants')) {
        for (const row of vaultTx.all<{
          readonly grant_id: string;
          readonly policy_decision_id: string | null;
        }>('SELECT grant_id, policy_decision_id FROM vault_grants')) {
          survivingVaultGrantIds.add(row.grant_id);
          if (
            typeof row.policy_decision_id === 'string' &&
            row.policy_decision_id.length > 0 &&
            replacedDecisionById.has(row.policy_decision_id)
          ) {
            requiredDecisionIds.add(row.policy_decision_id);
          }
        }
      }
      if (hasTable(vaultTx, 'vault_use_records')) {
        for (const row of vaultTx.all<{ readonly audit_event_id: string | null }>(
          'SELECT audit_event_id FROM vault_use_records WHERE audit_event_id IS NOT NULL'
        )) {
          if (
            typeof row.audit_event_id === 'string' &&
            row.audit_event_id.length > 0 &&
            replacedAuditById.has(row.audit_event_id)
          ) {
            requiredAuditIds.add(row.audit_event_id);
          }
        }
      }
    }

    const auditHasCapabilityCallCol = hasColumn(replacedTx, 'audit_events', 'capability_call_id');
    const auditHasVaultGrantCol = hasColumn(replacedTx, 'audit_events', 'vault_grant_id');
    const auditHasDecisionCol = hasColumn(replacedTx, 'audit_events', 'permission_decision_id');
    const auditHasPurgeCol = hasColumn(replacedTx, 'audit_events', 'purge_outcome');

    for (const row of replacedAuditRows) {
      const id = String(row.audit_event_id);
      if (
        auditHasCapabilityCallCol &&
        typeof row.capability_call_id === 'string' &&
        survivingCallIds.has(row.capability_call_id)
      ) {
        requiredAuditIds.add(id);
      }
      if (
        auditHasVaultGrantCol &&
        typeof row.vault_grant_id === 'string' &&
        survivingVaultGrantIds.has(row.vault_grant_id)
      ) {
        requiredAuditIds.add(id);
      }
      if (
        auditHasPurgeCol &&
        ((row.purge_input_hash !== undefined && row.purge_input_hash !== null) ||
          (row.purge_outcome !== undefined && row.purge_outcome !== null) ||
          (row.purge_state !== undefined && row.purge_state !== null))
      ) {
        requiredAuditIds.add(id);
      }
    }

    // Fixed-point closure between required decisions and required audit events.
    let linksExpanded = true;
    while (linksExpanded) {
      linksExpanded = false;
      for (const decisionId of [...requiredDecisionIds]) {
        if (copyDecisions.has(decisionId)) continue;
        const decRow = replacedDecisionById.get(decisionId);
        if (!decRow) {
          if (strictRequiredDecisionIds.has(decisionId)) {
            policyIntegrityError('restore-missing-required-decision');
          }
          continue;
        }
        if (typeof decRow.audit_event_id === 'string' && decRow.audit_event_id.length > 0) {
          strictRequiredAuditIds.add(decRow.audit_event_id);
          if (!requiredAuditIds.has(decRow.audit_event_id)) {
            requiredAuditIds.add(decRow.audit_event_id);
            linksExpanded = true;
          }
        }
      }
      if (auditHasDecisionCol) {
        for (const row of replacedAuditRows) {
          const id = String(row.audit_event_id);
          const linkedDecision =
            typeof row.permission_decision_id === 'string' && row.permission_decision_id.length > 0
              ? row.permission_decision_id
              : null;
          if (!linkedDecision) continue;
          if (requiredDecisionIds.has(linkedDecision) && !requiredAuditIds.has(id)) {
            requiredAuditIds.add(id);
            linksExpanded = true;
          } else if (
            requiredAuditIds.has(id) &&
            !requiredDecisionIds.has(linkedDecision) &&
            replacedDecisionById.has(linkedDecision)
          ) {
            requiredDecisionIds.add(linkedDecision);
            linksExpanded = true;
          }
        }
      }
    }

    for (const decisionId of strictRequiredDecisionIds) {
      if (!copyDecisions.has(decisionId) && !replacedDecisionById.has(decisionId)) {
        policyIntegrityError('restore-missing-required-decision');
      }
    }
    for (const auditId of strictRequiredAuditIds) {
      if (!copyAuditIds.has(auditId) && !replacedAuditById.has(auditId)) {
        policyIntegrityError('restore-missing-required-audit');
      }
    }

    // 4. Carry forward ONLY positively linked later `audit_events` through the single Audit owner
    //    (`appendAuditEvent`), preserving typed purge decision columns when present.
    for (const row of replacedAuditRows) {
      const id = String(row.audit_event_id);
      if (copyAuditIds.has(id) || !requiredAuditIds.has(id)) continue;
      if (options.copyAuditRow) {
        options.copyAuditRow(copyTx, row);
      } else {
        const purgeDecision = extractPurgeAuditColumns(row);
        appendAuditEvent(
          copyTx,
          auditEventFromRow(row),
          purgeDecision ? { purgeDecision } : undefined
        );
      }
      copyAuditIds.set(id, row);
    }

    // 5. Carry forward ONLY positively linked later `permission_decisions` through the single
    //    decision writer callback when supplied.
    for (const row of replacedDecisionRows) {
      const id = String(row.decision_id);
      if (copyDecisions.has(id) || !requiredDecisionIds.has(id)) continue;
      if (options.copyDecisionRow) {
        options.copyDecisionRow(copyTx, row);
      }
      copyDecisions.set(id, row);
    }

    // 6. Carry forward linked `work_policy_statements` (+ selector children), later
    //    `policy_statement_uses` (`K+1..M`), closures, and live restrictions.
    if (copyHasUses && replacedHasUses) {
      if (copyHasWork && replacedHasWork) {
        const pendingWorkStatements = replacedStatementRows.filter((stmtRow) => {
          const grantId = String(stmtRow.grant_id);
          return !copyStatementIds.has(grantId) && requiredWorkGrantIds.has(grantId);
        });
        while (pendingWorkStatements.length > 0) {
          let progressed = false;
          for (let i = 0; i < pendingWorkStatements.length; ) {
            const stmtRow = pendingWorkStatements[i]!;
            const grantId = String(stmtRow.grant_id);
            const parentGrantId =
              typeof stmtRow.parent_grant_id === 'string' && stmtRow.parent_grant_id.length > 0
                ? stmtRow.parent_grant_id
                : null;
            if (parentGrantId && !copyStatementIds.has(parentGrantId)) {
              i += 1;
              continue;
            }
            const copyHasAuthorityCols = hasWorkPolicyAuthorityColumnsInTx(copyTx);
            const normalized = normalizeWorkStatementAuthorityRow(stmtRow);
            if (!copyHasAuthorityCols && normalized.authority_kind !== 'workspace-membership') {
              policyIntegrityError('restore-work-statement-authority-unsupported');
            }
            const rowToInsert: Record<string, unknown> = copyHasAuthorityCols
              ? normalized
              : Object.fromEntries(
                  Object.entries(normalized).filter(
                    ([col]) =>
                      col !== 'authority_kind' &&
                      col !== 'auth_session_id' &&
                      col !== 'deployment_id'
                  )
                );
            const columns = Object.keys(rowToInsert);
            const placeholders = columns.map(() => '?').join(', ');
            copyTx.run(
              `INSERT INTO work_policy_statements (${columns.join(', ')}) VALUES (${placeholders})`,
              ...columns.map((col) => rowToInsert[col])
            );
            for (const childTable of [
              'work_policy_statement_subjects',
              'work_policy_statement_actions',
              'work_policy_statement_resources',
            ] as const) {
              for (const childRow of replacedTx.all<Record<string, unknown>>(
                `SELECT * FROM ${childTable} WHERE grant_id = ? ORDER BY ordinal ASC`,
                grantId
              )) {
                const cCols = Object.keys(childRow);
                const cPh = cCols.map(() => '?').join(', ');
                copyTx.run(
                  `INSERT INTO ${childTable} (${cCols.join(', ')}) VALUES (${cPh})`,
                  ...cCols.map((col) => childRow[col])
                );
              }
            }
            copyStatementIds.add(grantId);
            pendingWorkStatements.splice(i, 1);
            progressed = true;
          }
          if (!progressed) {
            policyIntegrityError('restore-work-statement-parent-cycle');
          }
        }
      }

      for (const edge of laterUseEdges) {
        copyTx.run(
          `INSERT INTO policy_statement_uses (
             decision_id, ordinal, statement_id, statement_digest, grant_id, use_no
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          edge.decision_id,
          edge.ordinal,
          edge.statement_id,
          edge.statement_digest,
          edge.grant_id,
          edge.use_no
        );
      }

      if (copyHasWork && replacedHasWork) {
        for (const closureRow of replacedClosureRows) {
          const grantId = String(closureRow.grant_id);
          const existing = copyTx.get<{ readonly audit_event_id: string }>(
            `SELECT audit_event_id FROM work_policy_grant_closures WHERE grant_id = ?`,
            grantId
          );
          if (!existing) {
            const columns = Object.keys(closureRow);
            const placeholders = columns.map(() => '?').join(', ');
            copyTx.run(
              `INSERT INTO work_policy_grant_closures (${columns.join(', ')}) VALUES (${placeholders})`,
              ...columns.map((col) => closureRow[col])
            );
          }
          copyTx.run('DELETE FROM scoped_policy_grants WHERE grant_id = ?', grantId);
        }

        for (const grantId of liveRestrictionGrantIds) {
          copyTx.run('INSERT OR IGNORE INTO scoped_policy_grants (grant_id) VALUES (?)', grantId);
        }
      }
    }
  } else if (options.mode === 'restore') {
    // Unknown replaced Policy continuity MUST fail closed unless the caller supplies an explicit,
    // unblocked narrowing contract (SUP-DAMAGE-RESTORE-NARROW-1228 / 9000, 9003).
    const unknown = options.unknownContinuity;
    if (!unknown) {
      policyIntegrityError('restore-unknown-continuity-unhandled');
    }
    if (unknown.cause !== 'authority_lost') {
      policyIntegrityError('restore-unknown-continuity-invalid-cause');
    }
    if (
      !unknown.standingFiniteNarrowing ||
      unknown.standingFiniteNarrowing.planned !== true ||
      unknown.standingFiniteNarrowing.blockedCount !== 0
    ) {
      policyIntegrityError('restore-unknown-continuity-narrowing-blocked');
    }
    if (
      !unknown.actor ||
      unknown.actor.kind !== 'system' ||
      typeof unknown.actor.id !== 'string' ||
      unknown.actor.id.trim().length === 0
    ) {
      policyIntegrityError('restore-unknown-continuity-invalid-actor');
    }
    // Fail closed on malformed responsibleUserId before mutating staged records.
    encodePrincipalColumns(unknown.actor);
    if (
      typeof unknown.now !== 'string' ||
      unknown.now.length === 0 ||
      Number.isNaN(Date.parse(unknown.now))
    ) {
      policyIntegrityError('restore-unknown-continuity-invalid-timestamp');
    }
    if (
      unknown.workspaceId !== null &&
      (typeof unknown.workspaceId !== 'string' || unknown.workspaceId.length === 0)
    ) {
      policyIntegrityError('restore-unknown-continuity-invalid-workspace');
    }

    unknownContinuityApplied = true;
    if (copyHasWork) {
      closedAllowGrantIds = listCapturedLiveWorkAllowGrantIdsInTx(copyTx);
      if (closedAllowGrantIds.length > 0) {
        const nowDate = new Date(unknown.now);
        const auditEvent = prepareAuditEvent({
          ...(unknown.auditEventId ? { auditEventId: unknown.auditEventId } : {}),
          workspaceId: unknown.workspaceId,
          requestId: unknown.requestId,
          actor: unknown.actor,
          category: 'system',
          action: 'policy.work-grant.restore-close',
          resource: unknown.workspaceId ? `workspace:${unknown.workspaceId}` : 'policy:work-grants',
          outcome: 'succeeded',
          severity: 'warning',
          summary: `Closed ${closedAllowGrantIds.length} captured live work allow grant(s) during restore because replaced Policy history was unreadable.`,
          occurredAt: nowDate,
          now: nowDate,
          permissionDecisionId: null,
        });
        appendAuditEvent(copyTx, auditEvent);
        for (const grantId of closedAllowGrantIds) {
          closeSingleWorkGrantInTx(copyTx, {
            grantId,
            auditEventId: auditEvent.id,
            cause: unknown.cause,
            actor: unknown.actor,
            effectiveAt: unknown.now,
            recordedAt: unknown.now,
            legalHold: false,
          });
        }
        closureAuditEventId = auditEvent.id;
      }
      copyTx.run(
        `DELETE FROM scoped_policy_grants
         WHERE grant_id IN (
           SELECT grant_id FROM work_policy_statements WHERE effect = 'allow'
         )`
      );
    }
  }

  // 7. On MOVE: exclude ALL live permits (`effect = 'allow'`), preserving restrictions, closures,
  //    and spent consumption edges (S3 §4.5 #4, Verdict R1 finding 1).
  if (options.mode === 'move' && copyHasUses && copyHasWork) {
    copyTx.run(
      `DELETE FROM scoped_policy_grants
       WHERE grant_id IN (
         SELECT grant_id FROM work_policy_statements WHERE effect = 'allow'
       )`
    );
  }

  if (copyHasUses) {
    verifyPolicyConsumptionIntegrityInTx(copyTx);
  }
  if (copyHasWork) {
    verifyWorkPolicyTablesInTx(copyTx);
  }
  return {
    unknownContinuity: unknownContinuityApplied,
    closedAllowGrantIds,
    closureAuditEventId,
  };
}

/** Result of one bounded expired-work-grant settlement pass inside a serialized owner transaction. */
export interface ExpiredWorkGrantCleanupResult {
  readonly settledGrantIds: readonly string[];
  readonly deletedLiveRows: number;
  readonly hasMoreEligible: boolean;
}

const WORK_GRANT_PRUNE_BATCH_LIMIT = 256;

/**
 * Settles up to `limit` (default 256) deferred expired work grants in W or U: records the closing
 * link with `effective_at` equal to the actual elapsed `not_after_ms` bound (not discovery time)
 * and removes the operational `scoped_policy_grants` row when not under legal hold (S3 §§4.3, 4.5).
 *
 * Lives in `work-policy-grants.ts` as the single writer of `scoped_policy_grants` and
 * `work_policy_grant_closures`.
 */
export function pruneExpiredWorkGrantsInTx(
  tx: StorageWriteTx,
  input: {
    readonly nowMs: number;
    readonly auditEventId: string;
    readonly limit?: number | undefined;
    readonly legalHold?: boolean | undefined;
  }
): ExpiredWorkGrantCleanupResult {
  const limit = input.limit ?? WORK_GRANT_PRUNE_BATCH_LIMIT;
  if (limit <= 0) return { settledGrantIds: [], deletedLiveRows: 0, hasMoreEligible: false };
  const legalHold = input.legalHold === true;
  const recordedAt = new Date(input.nowMs).toISOString();

  let deletedLiveRows = 0;
  if (!legalHold) {
    const alreadyClosed = tx.all<{ readonly grantId: string }>(
      `SELECT g.grant_id AS grantId
       FROM scoped_policy_grants g
       JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
       ORDER BY g.grant_id ASC
       LIMIT ?`,
      limit
    );
    for (const row of alreadyClosed) {
      const res = tx.run(`DELETE FROM scoped_policy_grants WHERE grant_id = ?`, row.grantId);
      deletedLiveRows += res.changes;
    }
  }

  const due = tx.all<{ readonly grantId: string; readonly notAfterMs: number }>(
    `SELECT s.grant_id AS grantId, s.not_after_ms AS notAfterMs
     FROM scoped_policy_grants g
     JOIN work_policy_statements s ON s.grant_id = g.grant_id
     LEFT JOIN work_policy_grant_closures c ON c.grant_id = g.grant_id
     WHERE c.grant_id IS NULL
       AND s.not_after_ms IS NOT NULL
       AND s.not_after_ms <= ?
     ORDER BY s.not_after_ms ASC, s.grant_id ASC
     LIMIT ?`,
    input.nowMs,
    limit + 1
  );

  const hasMoreEligible = due.length > limit;
  const batch = hasMoreEligible ? due.slice(0, limit) : due;
  const settledGrantIds: string[] = [];

  for (const row of batch) {
    const effectiveAt = new Date(row.notAfterMs).toISOString();
    tx.run(
      `INSERT OR IGNORE INTO work_policy_grant_closures (
         grant_id, audit_event_id, cause, actor_kind, actor_id, responsible_user_id,
         effective_at, recorded_at
       ) VALUES (?, ?, 'expired', NULL, NULL, NULL, ?, ?)`,
      row.grantId,
      input.auditEventId,
      effectiveAt,
      recordedAt
    );
    if (!legalHold) {
      const res = tx.run(`DELETE FROM scoped_policy_grants WHERE grant_id = ?`, row.grantId);
      deletedLiveRows += res.changes;
    }
    settledGrantIds.push(row.grantId);
  }

  return { settledGrantIds, deletedLiveRows, hasMoreEligible };
}

/** Canonical digest of a committed Goal delegation statement including its source revision and root card. */
export function goalDelegationStatementDigest(delegation: PolicyDelegationV1): string {
  return `sha256:${sha256CanonicalJson(delegation)}`;
}

function encodeGoalDelegationSubject(
  subject: PolicyDelegationV1['scope']['subjects'][number]
): WorkPolicySubjectSelector {
  if (subject.kind === 'process') {
    const id = [subject.workspaceId ?? '*', subject.threadId ?? '*', subject.turnId ?? '*'].join(
      ':'
    );
    return { kind: 'process', id };
  }
  return { kind: subject.kind, id: subject.id };
}

function encodeGoalDelegationResource(
  workspaceId: string,
  resource: PolicyDelegationV1['scope']['resources'][number]
): WorkPolicyResourceSelector {
  if (resource.kind === 'external-action') {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Policy',
      check: 'goal-delegation-external-action-forbidden',
      stage: 'validate',
    });
  }
  if (resource.kind === 'mcp-tool') {
    if (resource.workspaceId !== workspaceId) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Policy',
        check: 'goal-delegation-cross-workspace-mcp',
        stage: 'validate',
      });
    }
    return {
      kind: 'mcp-tool',
      id: `${resource.workspaceId}:${resource.serverId}:${resource.toolName}`,
    };
  }
  const container = resource.container;
  const ownerKey =
    container.owner.kind === 'workspace'
      ? `workspace:${container.owner.workspaceId}`
      : container.owner.kind === 'user'
        ? `user:${container.owner.userId}`
        : 'server';
  return { kind: 'container', id: `${ownerKey}:${container.kind}:${container.id}` };
}

function readActiveGoalMemberInTx(
  tx: StorageReadTx,
  workspaceId: string,
  userId: string
): { readonly membershipId: string; readonly revision: number } | null {
  return (
    tx.get<{ readonly membershipId: string; readonly revision: number }>(
      `SELECT membership_id AS membershipId, revision
       FROM workspace_members
       WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
      workspaceId,
      userId
    ) ?? null
  );
}

/** Result of synchronizing one Goal command's work grant inside the Goal Workspace transaction. */
export type SyncGoalDelegationWorkGrantResult =
  | { readonly kind: 'skipped-unmigrated'; readonly closedGrantIds: readonly string[] }
  | { readonly kind: 'none'; readonly closedGrantIds: readonly string[] }
  | { readonly kind: 'unchanged'; readonly closedGrantIds: readonly string[] }
  | { readonly kind: 'withdrawn'; readonly closedGrantIds: readonly string[] }
  | {
      readonly kind: 'activated';
      readonly grantId: string;
      readonly closedGrantIds: readonly string[];
    };

/**
 * Single S3 transaction function called by Goal `goal.create` and `goal.intent.revise` on Goal's
 * existing Workspace transaction (S3 §4.3, SUP-S3-GOAL-COMMAND-ANCHOR-1228).
 *
 * Reuses the command's existing Audit event ID as `grant_id` (and closing Audit link on revision):
 * - On create: only an explicit delegation establishes a grant.
 * - On revise: `undefined` leaves the existing delegation untouched; `null` closes live permits;
 *   a new delegation ends any prior permit and activates a distinct occurrence keyed by the new
 *   command Audit event ID (so identical statement text never shares an allowance or closure).
 * - Preserves restrictions on replacement/withdrawal and refuses external Actions or finite counts
 *   on standing Goal delegations (Goal R2).
 */
export function syncGoalDelegationWorkGrantInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly responsibleUserId: string;
    readonly actor: ActorRef;
    /** Exact authenticated human actor from the admitted command (carries `sessionId`/`tokenId`/`adminTokenId`/`kind`). */
    readonly authActor?: Actor | undefined;
    /** Ordered Core read transaction for verifying deployment-administrator and active-user occurrences. */
    readonly coreTx?: StorageReadTx | undefined;
    /** Current data-root deployment ID (`dep_*`) for `local-deployment-administrator` grants. */
    readonly deploymentId?: string | null | undefined;
    /** Authoritative running Core mode (`local` | `server`) from boot/storage context. */
    readonly coreMode?: 'local' | 'server' | undefined;
    readonly commandAuditEventId: string;
    readonly commandRequestId: string;
    readonly now: string;
    readonly mode: 'create' | 'revise';
    readonly delegation: PolicyDelegationV1 | null | undefined;
    readonly credentialId?: string | null | undefined;
  }
): SyncGoalDelegationWorkGrantResult {
  if (!hasWorkPolicyTablesInTx(tx)) {
    return { kind: 'skipped-unmigrated', closedGrantIds: [] };
  }
  if (input.mode === 'create' && !input.delegation) {
    return { kind: 'none', closedGrantIds: [] };
  }
  if (input.mode === 'revise' && input.delegation === undefined) {
    return { kind: 'unchanged', closedGrantIds: [] };
  }

  const expectedAction = input.mode === 'create' ? 'goal.create' : 'goal.intent.revise';
  const foundingAudit = tx.get<{
    readonly workspaceId: string | null;
    readonly resource: string;
    readonly requestId: string | null;
    readonly action: string;
    readonly outcome: string;
  }>(
    `SELECT workspace_id AS workspaceId, resource, request_id AS requestId, action, outcome
     FROM audit_events
     WHERE audit_event_id = ?`,
    input.commandAuditEventId
  );
  if (
    !foundingAudit ||
    foundingAudit.workspaceId !== input.workspaceId ||
    foundingAudit.resource !== input.goalId ||
    foundingAudit.requestId !== input.commandRequestId ||
    foundingAudit.action !== expectedAction ||
    foundingAudit.outcome !== 'succeeded'
  ) {
    policyIntegrityError('goal-delegation-founding-audit');
  }

  const closedGrantIds =
    input.mode === 'revise'
      ? endWorkGrantsForOwnerInTx(tx, {
          anchorKind: 'goal',
          anchorId: input.goalId,
          cause: 'withdrawn',
          effectiveAt: input.now,
          auditEventId: input.commandAuditEventId,
          actor: input.actor,
          preserveRestrictions: true,
        })
      : [];

  if (input.delegation === null || input.delegation === undefined) {
    return { kind: 'withdrawn', closedGrantIds };
  }

  const delegation = input.delegation;
  if (
    delegation.purpose !== 'goal-domain' ||
    delegation.state !== 'active' ||
    delegation.lifetime.uses !== undefined ||
    delegation.author.id !== input.responsibleUserId ||
    delegation.authority.kind !== 'human' ||
    delegation.authority.userId !== input.responsibleUserId ||
    delegation.source.workspaceId !== input.workspaceId ||
    delegation.source.goalId !== input.goalId ||
    delegation.source.commandRequestId !== input.commandRequestId ||
    delegation.lifetime.anchor.owner.kind !== 'workspace' ||
    delegation.lifetime.anchor.owner.workspaceId !== input.workspaceId ||
    delegation.lifetime.anchor.kind !== 'goal' ||
    delegation.lifetime.anchor.id !== input.goalId
  ) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Policy',
      check: 'goal-delegation-binding',
      stage: 'validate',
    });
  }

  const nowDate = new Date(input.now);
  let authority: WorkPolicyAuthorityOccurrence | null = null;
  // Match `policy/operation-authorizer.ts`: select deployment administrator before member when both exist.
  if (input.coreTx && input.authActor) {
    if (input.authActor.userId !== input.responsibleUserId) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Policy',
        check: 'goal-delegation-actor-mismatch',
        stage: 'authorize',
      });
    }
    const adminOccurrence = resolveGoalAdminAuthorityOccurrenceInTx(input.coreTx, {
      actor: input.authActor,
      deploymentId: input.deploymentId ?? null,
      coreMode: input.coreMode,
      now: nowDate,
    });
    if (adminOccurrence) {
      authority = adminOccurrence;
    }
  }

  if (!authority) {
    if (input.coreTx) {
      if (!isCanonicalUserActiveInTx(input.coreTx, input.responsibleUserId)) {
        throw new StorageOperationRefusalError('forbidden', {
          owner: 'Policy',
          check: 'goal-delegation-user-active',
          stage: 'authorize',
        });
      }
      if (input.authActor && !isCredentialUsableInTx(input.coreTx, input.authActor, nowDate)) {
        throw new StorageOperationRefusalError('forbidden', {
          owner: 'Policy',
          check: 'goal-delegation-credential-usable',
          stage: 'authorize',
        });
      }
    }
    const member = readActiveGoalMemberInTx(tx, input.workspaceId, input.responsibleUserId);
    if (!member) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Policy',
        check: 'goal-delegation-member-active',
        stage: 'authorize',
      });
    }
    authority = {
      kind: 'workspace-membership',
      membershipId: member.membershipId,
      authorityRevision: String(member.revision),
      credentialId: input.credentialId ?? null,
    };
  }

  const resources = delegation.scope.resources.map((resource) =>
    encodeGoalDelegationResource(input.workspaceId, resource)
  );
  const subjects = delegation.scope.subjects.map(encodeGoalDelegationSubject);
  const notAfterMs =
    delegation.lifetime.notAfter !== undefined ? Date.parse(delegation.lifetime.notAfter) : null;

  activateWorkPolicyStatementInTx(tx, {
    grantId: input.commandAuditEventId,
    statementId: delegation.id,
    statementDigest: goalDelegationStatementDigest(delegation),
    anchorKind: 'goal',
    anchorId: input.goalId,
    author: input.actor,
    responsibleUserId: input.responsibleUserId,
    effect: 'allow',
    notAfterMs,
    maxUses: null,
    foundingDecisionId: null,
    authority,
    createdAt: input.now,
    subjects,
    actions: [...delegation.scope.actions],
    resources,
  });

  return {
    kind: 'activated',
    grantId: input.commandAuditEventId,
    closedGrantIds,
  };
}

/**
 * Verifies that a Goal's current committed delegation agrees unambiguously with an active S3 work
 * grant and its founding command Audit event (Workspace, Goal, delegation revision, command
 * request, root card via statement digest, founding Audit ID, and uninterrupted granting authority
 * occurrence; S3 §4.3, SUP-ADMIN-GRANT-OCCURRENCE-1228 / 9004, 9005).
 */
export function verifyGoalDelegationWorkGrantInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly responsibleUserId: string;
    readonly delegation: PolicyDelegationV1;
    readonly nowMs: number;
    readonly coreTx?: StorageReadTx | undefined;
    readonly deploymentId?: string | null | undefined;
    readonly coreMode?: 'local' | 'server' | undefined;
  }
): boolean {
  if (!hasWorkPolicyTablesInTx(tx)) return true;
  if (input.delegation.lifetime.uses !== undefined) return false;
  if (input.delegation.scope.resources.some((resource) => resource.kind === 'external-action')) {
    return false;
  }
  const nowDate = new Date(input.nowMs);
  const continuity: WorkAuthorityContinuityCheck = {
    hasUninterruptedMembership: ({ responsibleUserId, membershipId }) => {
      const active = readActiveGoalMemberInTx(tx, input.workspaceId, responsibleUserId);
      return active !== null && active.membershipId === membershipId;
    },
    hasUninterruptedAuthority: ({ responsibleUserId, since }) => {
      if (readActiveGoalMemberInTx(tx, input.workspaceId, responsibleUserId) === null) return false;
      if (!input.coreTx) return true;
      return (
        isCanonicalUserActiveInTx(input.coreTx, responsibleUserId) &&
        !hasInterveningUserDisableInTx(input.coreTx, responsibleUserId, since)
      );
    },
    hasUninterruptedAdminOccurrence: ({ responsibleUserId, occurrence, since }) => {
      if (!input.coreTx) return false;
      return verifyGoalAdminAuthorityOccurrenceInTx(input.coreTx, {
        responsibleUserId,
        occurrence,
        since,
        deploymentId: input.deploymentId ?? null,
        coreMode: input.coreMode,
        now: nowDate,
      });
    },
  };
  const applicable = readApplicableWorkGrantsInTx(tx, {
    anchorChain: [{ kind: 'goal', id: input.goalId }],
    nowMs: input.nowMs,
    continuity,
  });
  const expectedDigest = goalDelegationStatementDigest(input.delegation);
  const matches = applicable.permits.filter((permit) => {
    if (
      permit.statementId !== input.delegation.id ||
      permit.statementDigest !== expectedDigest ||
      permit.responsibleUserId !== input.responsibleUserId
    ) {
      return false;
    }
    const audit = tx.get<{
      readonly workspaceId: string | null;
      readonly resource: string;
      readonly requestId: string | null;
      readonly action: string;
      readonly outcome: string;
    }>(
      `SELECT workspace_id AS workspaceId, resource, request_id AS requestId, action, outcome
       FROM audit_events
       WHERE audit_event_id = ?`,
      permit.grantId
    );
    return (
      audit !== undefined &&
      audit.workspaceId === input.workspaceId &&
      audit.resource === input.goalId &&
      audit.requestId === input.delegation.source.commandRequestId &&
      (audit.action === 'goal.create' || audit.action === 'goal.intent.revise') &&
      audit.outcome === 'succeeded'
    );
  });
  return matches.length === 1;
}
