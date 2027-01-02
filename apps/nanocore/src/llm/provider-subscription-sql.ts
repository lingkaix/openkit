import { randomUUID } from 'node:crypto';
import {
  type ConfigEntityKey,
  formatSubscriptionInstanceId,
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionAccountConfigV1,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import {
  type ConfigReadSet,
  ConfigReadSetSchema,
  ExistingConfigReadSetSchema,
} from '@openkit/config-schema/config-identity';
import {
  type ActorRef,
  ActorRefSchema,
  allocateEntityId,
  KernelAuditEventSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { subscriptionKindDescriptor } from '../config/config-kind-descriptors.js';
import { readConfigRevisionWithGeneration } from '../config/config-revisions.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  hasConfigHeadsTableInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { readTrustedGenerationDigestInTx } from '../storage/installation-audit.js';
import { coreTarget } from '../storage/workspace-target.js';
import { revokeVaultReferenceInTx } from '../vault/vault-storage.js';
import {
  type CodexSubscriptionSettings,
  type ProviderSubscriptionAccountPair,
  ProviderSubscriptionAccountRecordError,
  type ProviderSubscriptionAccountStatus,
} from './provider-subscription-account-record.js';
import {
  deleteSubscriptionAccountObservationInTx,
  hasTable,
  listSubscriptionAccountObservationsInTx,
  readSubscriptionAccountObservationInTx,
  type SubscriptionAccountObservationRow,
  upsertSubscriptionAccountObservationInTx,
} from './provider-subscription-observations.js';

/** Combined runtime projection of one subscription account (operational observation + standing config). */
export interface SubscriptionAccountRuntimeRecord
  extends ProviderSubscriptionAccountPair,
    CodexSubscriptionSettings {
  readonly schemaVersion: 1;
  readonly readSet: ConfigReadSet & { expectedRevision: string };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly displayName?: string;
  readonly accountLabel?: string;
  readonly planLabel?: string;
  readonly status: ProviderSubscriptionAccountStatus;
  readonly message?: string;
}

/** Runtime account view paired with its sole active Vault reference projection from `vault_references`. */
export interface SubscriptionAccountBindingView {
  readonly record: SubscriptionAccountRuntimeRecord;
  readonly activeVaultReferenceId: string | null;
  readonly vaultConflict: boolean;
}

const SYSTEM_PROPOSER: ActorRef = {
  kind: 'system',
  id: 'core',
  responsibleUserId: null,
};

function wrapReadTx(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new ProviderSubscriptionAccountRecordError(
        'Cannot write to a read-only storage transaction.'
      );
    },
  };
}

function wrapWriteTx(tx: StorageWriteTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: (sql: string, ...params: unknown[]) => ({
      changes: tx.run(sql, ...params).changes,
    }),
  };
}

function subscriptionConfigKey(pair: ProviderSubscriptionAccountPair): ConfigEntityKey {
  return {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'subscription',
    instanceId: formatSubscriptionInstanceId(pair.subscriptionProviderId, pair.accountSlotId),
  };
}

function composeRuntimeRecord(
  observation: SubscriptionAccountObservationRow,
  sql: ConfigSqlHandle,
  ctx: StorageReadContext | StorageWriteContext
): SubscriptionAccountRuntimeRecord {
  const head = readConfigHeadInTx(
    sql,
    subscriptionKindDescriptor,
    subscriptionConfigKey(observation)
  );
  if (!head?.document || head.removed)
    throw new ProviderSubscriptionAccountRecordError('Subscription settings are missing.');
  const standing = head.document;
  return {
    readSet: {
      expectedRevision: head.revisionId,
      targetGeneration: readTrustedGenerationDigestInTx(ctx, 'server', 'server'),
      dependencies: [],
    },
    schemaVersion: 1,
    subscriptionProviderId: observation.subscriptionProviderId,
    accountSlotId: observation.accountSlotId,
    createdAt: observation.createdAt,
    updatedAt: observation.updatedAt,
    status: observation.status,
    ...(standing?.displayName !== undefined ? { displayName: standing.displayName } : {}),
    ...(standing?.codexAutoUseWeeklyReset !== undefined
      ? { codexAutoUseWeeklyReset: standing.codexAutoUseWeeklyReset }
      : {}),
    ...(standing?.codexAutoUseExpiringReset !== undefined
      ? { codexAutoUseExpiringReset: standing.codexAutoUseExpiringReset }
      : {}),
    ...(standing?.codexUseCredits !== undefined
      ? { codexUseCredits: standing.codexUseCredits }
      : {}),
    ...(observation.accountLabel !== null ? { accountLabel: observation.accountLabel } : {}),
    ...(observation.planLabel !== null ? { planLabel: observation.planLabel } : {}),
    ...(observation.message !== null ? { message: observation.message } : {}),
  };
}

/** Reads the current non-removed standing `subscription/<pair>` document from `config_heads`, or null. */
export function readSubscriptionStandingSettingsInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountConfigV1 | null {
  if (!hasConfigHeadsTableInTx(tx) || !hasTable(tx, 'config_subscription_bodies')) return null;
  const head = readConfigHeadInTx(tx, subscriptionKindDescriptor, subscriptionConfigKey(pair));
  if (!head || head.removed || !head.document) return null;
  return head.document;
}

/**
 * Resolves the sole live Vault credential reference for a subscription pair from active Vault
 * references (S2 §4.7): historical revoked references never select it, and a binding conflict
 * (>1 active reference for the same pair) fails closed with `subscription_binding_conflict`.
 */
export function resolveActiveSubscriptionVaultBinding(args: {
  readonly pair: ProviderSubscriptionAccountPair;
  readonly activeReferences: readonly {
    readonly referenceId: string;
    readonly status: 'active' | 'revoked';
    readonly subscriptionProviderId: SubscriptionProviderId | null;
    readonly accountSlotId: string | null;
  }[];
}):
  | { readonly status: 'bound'; readonly referenceId: string }
  | { readonly status: 'unbound' }
  | { readonly status: 'conflict'; readonly referenceIds: readonly string[] } {
  const matches = args.activeReferences.filter(
    (ref) =>
      ref.status === 'active' &&
      ref.subscriptionProviderId === args.pair.subscriptionProviderId &&
      ref.accountSlotId === args.pair.accountSlotId
  );
  if (matches.length === 0) return { status: 'unbound' };
  if (matches.length === 1) return { status: 'bound', referenceId: matches[0]!.referenceId };
  return { status: 'conflict', referenceIds: matches.map((m) => m.referenceId) };
}

/** Resolves active Vault pair binding directly from C SQLite `vault_references`. */
export function resolveActiveSubscriptionVaultBindingInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
):
  | { readonly status: 'bound'; readonly referenceId: string }
  | { readonly status: 'unbound' }
  | { readonly status: 'conflict'; readonly referenceIds: readonly string[] } {
  if (!hasTable(tx, 'vault_references')) return { status: 'unbound' };
  const rows = tx.all<{
    readonly reference_id: string;
    readonly status: string;
    readonly subscription_provider_id: string | null;
    readonly subscription_account_slot_id: string | null;
  }>(
    `SELECT reference_id, status, subscription_provider_id, subscription_account_slot_id
     FROM vault_references
     WHERE secret_kind = 'provider-subscription-oauth'
       AND subscription_provider_id = ?
       AND subscription_account_slot_id = ?
     ORDER BY reference_id ASC`,
    pair.subscriptionProviderId,
    pair.accountSlotId
  );
  return resolveActiveSubscriptionVaultBinding({
    pair,
    activeReferences: rows.map((row) => ({
      referenceId: row.reference_id,
      status: row.status === 'active' ? 'active' : 'revoked',
      subscriptionProviderId: (row.subscription_provider_id as SubscriptionProviderId) ?? null,
      accountSlotId: row.subscription_account_slot_id,
    })),
  });
}

function listNonRevokedSubscriptionVaultReferencesInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): readonly string[] {
  if (!hasTable(tx, 'vault_references')) return [];
  return tx
    .all<{ readonly reference_id: string }>(
      `SELECT reference_id
       FROM vault_references
       WHERE secret_kind = 'provider-subscription-oauth'
         AND status <> 'revoked'
         AND subscription_provider_id = ?
         AND subscription_account_slot_id = ?
       ORDER BY reference_id ASC`,
      pair.subscriptionProviderId,
      pair.accountSlotId
    )
    .map((row) => row.reference_id);
}

function readSubscriptionAccountViewInTx(
  ctx: StorageReadContext,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountBindingView | null {
  const tx = wrapReadTx(ctx.tx);
  const observation = readSubscriptionAccountObservationInTx(tx, pair);
  if (!observation) return null;
  const binding = resolveActiveSubscriptionVaultBindingInTx(tx, pair);
  return {
    record: composeRuntimeRecord(observation, tx, ctx),
    activeVaultReferenceId: binding.status === 'bound' ? binding.referenceId : null,
    vaultConflict: binding.status === 'conflict',
  };
}

function subscriptionWriteHash(
  pair: ProviderSubscriptionAccountPair,
  actor: ActorRef,
  review: ConfigReadSet,
  document: SubscriptionAccountConfigV1 | null
) {
  return policyDigest([
    'openkit.subscription-standing',
    subscriptionConfigKey(pair).instanceId,
    actor,
    review,
    document,
  ]);
}

function publishStandingDocumentInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly document: SubscriptionAccountConfigV1 | null;
    readonly expectedReadSet: ConfigReadSet;
    readonly ctx: StorageWriteContext;
    readonly auditEventId?: string;
    readonly remove: boolean;
    readonly actor: ActorRef;
    readonly reason: string;
    readonly nowIso: string;
  }
): void {
  const key = subscriptionConfigKey(args.pair);
  const parsedDoc = args.remove
    ? null
    : subscriptionKindDescriptor.parseDocument(args.document, key).document;
  const requestKey = `subscription:${key.instanceId}:${randomUUID()}`;
  const decisionId = allocateEntityId('pd');
  const auditEventId = args.auditEventId ?? allocateEntityId('aud');
  const inputHash = subscriptionWriteHash(args.pair, args.actor, args.expectedReadSet, parsedDoc);
  publishConfigRevisionInTx(tx, subscriptionKindDescriptor, {
    key,
    expectedReadSet: args.expectedReadSet,
    targetGeneration: readTrustedGenerationDigestInTx(args.ctx, 'server', 'server'),
    resolvedDependencies: [],
    document: parsedDoc,
    remove: args.remove,
    proposer: args.actor,
    reason: args.reason,
    recordDecision: () => ({ decisionId, auditEventId }),
    publishedAt: args.nowIso,
    requestKey,
    inputHash,
  });
}

// ---------------------------------------------------------------------------
// Serialized Storage Worker operations (core.sqlite)
// ---------------------------------------------------------------------------

const PairPayloadSchema = z
  .object({
    subscriptionProviderId: SubscriptionProviderIdSchema,
    accountSlotId: ProviderSubscriptionAccountSlotIdSchema,
  })
  .strict();

const ProviderPayloadSchema = z
  .object({
    subscriptionProviderId: SubscriptionProviderIdSchema,
  })
  .strict();

const CreatePayloadSchema = PairPayloadSchema.extend({
  expectedReadSet: ConfigReadSetSchema,
  nowIso: z.string().min(1),
  displayName: z.string().min(1).optional(),
  actor: ActorRefSchema.optional(),
}).strict();

const UpdateStandingPayloadSchema = PairPayloadSchema.extend({
  expectedReadSet: ExistingConfigReadSetSchema,
  nowIso: z.string().min(1),
  displayName: z.string().min(1).optional(),
  codexAutoUseWeeklyReset: z.boolean().optional(),
  codexAutoUseExpiringReset: z.boolean().optional(),
  codexUseCredits: z.boolean().optional(),
  actor: ActorRefSchema.optional(),
  reason: z.string().min(1),
}).strict();

const UpsertObservationPayloadSchema = PairPayloadSchema.extend({
  nowIso: z.string().min(1),
  status: z.enum(['logged_out', 'pending', 'logged_in', 'unavailable', 'error']),
  accountLabel: z.string().min(1).nullable().optional(),
  planLabel: z.string().min(1).nullable().optional(),
  message: z.string().min(1).nullable().optional(),
}).strict();

const RemovePayloadSchema = PairPayloadSchema.extend({
  credential: z
    .strictObject({ referenceId: z.string().min(1), currentVersion: z.int().positive() })
    .nullable(),
  authentication: KernelAuditEventSchema.shape.authentication.optional(),
  requestId: z.string().nullable().optional(),
  expectedReadSet: ExistingConfigReadSetSchema,
  nowIso: z.string().min(1),
  actor: ActorRefSchema.optional(),
}).strict();

const requireCoreScope = (ctx: StorageReadContext) => {
  if (ctx.scope !== 'core') {
    throw new OperationError(
      'invalid_request',
      'Subscription account operations require the Core database.',
      400
    );
  }
  return { allowed: true as const, grant: null };
};

export const providerSubscriptionStorageOperations = defineOwnerStorageOperations('Gateway', {
  slots: {
    kind: 'read',
    op: 'gateway.subscription-account.slots',
    families: ['core'],
    validateInput: (payload: unknown) => ProviderPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as readonly string[],
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof ProviderPayloadSchema>
    ): readonly string[] => {
      // Startup and reset validate each observation separately so one damaged row cannot hide its siblings.
      const tx = wrapReadTx(ctx.tx);
      if (!hasTable(tx, 'provider_subscription_accounts')) return [];
      const slots = tx.all<{ slot_id: unknown }>(
        'SELECT slot_id FROM provider_subscription_accounts WHERE provider_id = ? ORDER BY slot_id ASC',
        payload.subscriptionProviderId
      );
      return slots.map(({ slot_id }) => {
        const slot = ProviderSubscriptionAccountSlotIdSchema.safeParse(slot_id);
        if (!slot.success) throw new ProviderSubscriptionAccountRecordError();
        return slot.data;
      });
    },
  },

  read: {
    kind: 'read',
    op: 'gateway.subscription-account.read',
    families: ['core'],
    validateInput: (payload: unknown) => PairPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as SubscriptionAccountBindingView | null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof PairPayloadSchema>
    ): SubscriptionAccountBindingView | null => readSubscriptionAccountViewInTx(ctx, payload),
  },

  readAll: {
    kind: 'read',
    op: 'gateway.subscription-account.read-all',
    families: ['core'],
    validateInput: (payload: unknown) => ProviderPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as readonly SubscriptionAccountBindingView[],
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof ProviderPayloadSchema>
    ): readonly SubscriptionAccountBindingView[] => {
      const sql = wrapReadTx(ctx.tx);
      return listSubscriptionAccountObservationsInTx(sql, payload.subscriptionProviderId).map(
        (observation) => {
          const pair: ProviderSubscriptionAccountPair = {
            subscriptionProviderId: observation.subscriptionProviderId,
            accountSlotId: observation.accountSlotId,
          };
          const binding = resolveActiveSubscriptionVaultBindingInTx(sql, pair);
          return {
            record: composeRuntimeRecord(observation, sql, ctx),
            activeVaultReferenceId: binding.status === 'bound' ? binding.referenceId : null,
            vaultConflict: binding.status === 'conflict',
          };
        }
      );
    },
  },

  create: {
    kind: 'write',
    op: 'gateway.subscription-account.create',
    families: ['core'],
    validateInput: (payload: unknown) => CreatePayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as SubscriptionAccountRuntimeRecord,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof CreatePayloadSchema>
    ): SubscriptionAccountRuntimeRecord => {
      const sql = wrapWriteTx(ctx.tx);
      const pair: ProviderSubscriptionAccountPair = {
        subscriptionProviderId: payload.subscriptionProviderId,
        accountSlotId: payload.accountSlotId,
      };
      if (
        readSubscriptionAccountObservationInTx(sql, pair) !== null ||
        listNonRevokedSubscriptionVaultReferencesInTx(sql, pair).length > 0
      ) {
        throw new ProviderSubscriptionAccountRecordError('Subscription account already exists.');
      }
      const previous = readConfigHeadInTx(
        sql,
        subscriptionKindDescriptor,
        subscriptionConfigKey(pair)
      );
      if (previous && !previous.removed)
        throw new ProviderSubscriptionAccountRecordError('Subscription settings already exist.');
      const standingDoc: SubscriptionAccountConfigV1 = {
        schemaVersion: 1,
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
      };
      publishStandingDocumentInTx(sql, {
        pair,
        ctx,
        expectedReadSet: payload.expectedReadSet,
        document: standingDoc,
        remove: false,
        actor: payload.actor ?? SYSTEM_PROPOSER,
        reason: 'Create subscription account standing configuration',
        nowIso: payload.nowIso,
      });
      const observation = upsertSubscriptionAccountObservationInTx(sql, {
        pair,
        nowIso: payload.nowIso,
        createdAt: payload.nowIso,
        status: 'logged_out',
      });
      return composeRuntimeRecord(observation, sql, ctx);
    },
  },

  updateStanding: {
    kind: 'write',
    op: 'gateway.subscription-account.update-standing',
    families: ['core'],
    validateInput: (payload: unknown) => UpdateStandingPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as SubscriptionAccountRuntimeRecord,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UpdateStandingPayloadSchema>
    ): SubscriptionAccountRuntimeRecord => {
      const sql = wrapWriteTx(ctx.tx);
      const pair: ProviderSubscriptionAccountPair = {
        subscriptionProviderId: payload.subscriptionProviderId,
        accountSlotId: payload.accountSlotId,
      };
      const existingObs = readSubscriptionAccountObservationInTx(sql, pair);
      if (!existingObs) {
        throw new ProviderSubscriptionAccountRecordError('Subscription account does not exist.');
      }
      const currentStanding = readSubscriptionStandingSettingsInTx(sql, pair);
      const nextStanding: SubscriptionAccountConfigV1 = {
        schemaVersion: 1,
        ...(currentStanding?.requiredFeatures !== undefined
          ? { requiredFeatures: currentStanding.requiredFeatures }
          : {}),
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        ...(payload.displayName !== undefined
          ? { displayName: payload.displayName }
          : currentStanding?.displayName !== undefined
            ? { displayName: currentStanding.displayName }
            : {}),
        ...(payload.codexAutoUseWeeklyReset !== undefined
          ? { codexAutoUseWeeklyReset: payload.codexAutoUseWeeklyReset }
          : currentStanding?.codexAutoUseWeeklyReset !== undefined
            ? { codexAutoUseWeeklyReset: currentStanding.codexAutoUseWeeklyReset }
            : {}),
        ...(payload.codexAutoUseExpiringReset !== undefined
          ? { codexAutoUseExpiringReset: payload.codexAutoUseExpiringReset }
          : currentStanding?.codexAutoUseExpiringReset !== undefined
            ? { codexAutoUseExpiringReset: currentStanding.codexAutoUseExpiringReset }
            : {}),
        ...(payload.codexUseCredits !== undefined
          ? { codexUseCredits: payload.codexUseCredits }
          : currentStanding?.codexUseCredits !== undefined
            ? { codexUseCredits: currentStanding.codexUseCredits }
            : {}),
        ...(currentStanding?.extensions !== undefined
          ? { extensions: currentStanding.extensions }
          : {}),
      };
      publishStandingDocumentInTx(sql, {
        pair,
        ctx,
        expectedReadSet: payload.expectedReadSet,
        document: nextStanding,
        remove: false,
        actor: payload.actor ?? SYSTEM_PROPOSER,
        reason: payload.reason,
        nowIso: payload.nowIso,
      });
      const updatedObs = upsertSubscriptionAccountObservationInTx(sql, {
        pair,
        nowIso: payload.nowIso,
        status: existingObs.status,
        accountLabel: existingObs.accountLabel,
        planLabel: existingObs.planLabel,
        message: existingObs.message,
      });
      return composeRuntimeRecord(updatedObs, sql, ctx);
    },
  },

  upsertObservation: {
    kind: 'write',
    op: 'gateway.subscription-account.upsert-observation',
    families: ['core'],
    validateInput: (payload: unknown) => UpsertObservationPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as SubscriptionAccountRuntimeRecord,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UpsertObservationPayloadSchema>
    ): SubscriptionAccountRuntimeRecord => {
      const sql = wrapWriteTx(ctx.tx);
      const pair: ProviderSubscriptionAccountPair = {
        subscriptionProviderId: payload.subscriptionProviderId,
        accountSlotId: payload.accountSlotId,
      };
      const existingObs = readSubscriptionAccountObservationInTx(sql, pair);
      if (!existingObs) {
        throw new ProviderSubscriptionAccountRecordError('Subscription account does not exist.');
      }
      const updatedObs = upsertSubscriptionAccountObservationInTx(sql, {
        pair,
        nowIso: payload.nowIso,
        status: payload.status,
        accountLabel: payload.accountLabel ?? null,
        planLabel: payload.planLabel ?? null,
        message: payload.message ?? null,
      });
      return composeRuntimeRecord(updatedObs, sql, ctx);
    },
  },

  remove: {
    kind: 'write',
    op: 'gateway.subscription-account.remove',
    families: ['core'],
    validateInput: (payload: unknown) => RemovePayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: requireCoreScope,
    validateOutput: (value: unknown) => value as { readonly deleted: boolean },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof RemovePayloadSchema>
    ): { readonly deleted: boolean } => {
      const sql = wrapWriteTx(ctx.tx);
      const pair: ProviderSubscriptionAccountPair = {
        subscriptionProviderId: payload.subscriptionProviderId,
        accountSlotId: payload.accountSlotId,
      };
      const refs = listNonRevokedSubscriptionVaultReferencesInTx(sql, pair);
      const { credential } = payload;
      if (
        credential ? refs.length !== 1 || refs[0] !== credential.referenceId : refs.length !== 0
      ) {
        throw new ProviderSubscriptionAccountRecordError('Subscription credential changed.');
      }
      const actor = payload.actor ?? SYSTEM_PROPOSER;
      const now = new Date(payload.nowIso);
      const attribution = {
        actor,
        authentication: payload.authentication,
        requestId: payload.requestId ?? null,
        now,
        resource: `provider-subscription:${pair.subscriptionProviderId}:${pair.accountSlotId}`,
        category: 'system' as const,
        outcome: 'succeeded' as const,
        severity: 'info' as const,
      };
      const audit = prepareAuditEvent({
        ...attribution,
        action: 'provider_subscription.account.delete',
        summary: 'Provider subscription account deleted.',
      });
      publishStandingDocumentInTx(sql, {
        pair,
        ctx,
        expectedReadSet: payload.expectedReadSet,
        auditEventId: audit.id,
        document: null,
        remove: true,
        actor,
        reason: 'Remove subscription account standing configuration',
        nowIso: payload.nowIso,
      });
      if (credential) {
        const { reference } = revokeVaultReferenceInTx(ctx, {
          ownerScope: 'server',
          providerSubscriptionAccount: pair,
          actor,
          referenceId: credential.referenceId,
          now: payload.nowIso,
          audit: prepareAuditEvent({
            ...attribution,
            action: 'provider_subscription.credential.revoke',
            summary: 'Provider subscription credential revoked.',
          }),
        });
        if (
          reference.currentVersion !== credential.currentVersion ||
          reference.status !== 'revoked'
        )
          throw new ProviderSubscriptionAccountRecordError('Subscription credential changed.');
      }
      if (!deleteSubscriptionAccountObservationInTx(sql, pair))
        throw new ProviderSubscriptionAccountRecordError('Subscription account does not exist.');
      appendAuditEvent(ctx.tx, audit);
      return { deleted: true };
    },
  },
});

const subOps = providerSubscriptionStorageOperations.ops;

export function subscriptionAccountSlotsOffMain(
  dataRoot: string,
  subscriptionProviderId: SubscriptionProviderId
): Promise<readonly string[]> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), subOps.slots, {
    subscriptionProviderId,
  });
}

export function readSubscriptionAccountOffMain(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair
): Promise<SubscriptionAccountBindingView | null> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), subOps.read, pair);
}

export function readAllSubscriptionAccountsOffMain(
  dataRoot: string,
  subscriptionProviderId: SubscriptionProviderId
): Promise<readonly SubscriptionAccountBindingView[]> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), subOps.readAll, {
    subscriptionProviderId,
  });
}

export async function createSubscriptionAccountOffMain(
  dataRoot: string,
  input: z.infer<typeof CreatePayloadSchema>
): Promise<SubscriptionAccountRuntimeRecord> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    subOps.create,
    input
  );
  return value;
}

export async function updateSubscriptionStandingOffMain(
  dataRoot: string,
  input: z.infer<typeof UpdateStandingPayloadSchema>
): Promise<SubscriptionAccountRuntimeRecord> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    subOps.updateStanding,
    input
  );
  return value;
}

export async function upsertSubscriptionObservationOffMain(
  dataRoot: string,
  input: z.infer<typeof UpsertObservationPayloadSchema>
): Promise<SubscriptionAccountRuntimeRecord> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    subOps.upsertObservation,
    input
  );
  return value;
}

export async function deleteSubscriptionAccountOffMain(
  dataRoot: string,
  input: z.infer<typeof RemovePayloadSchema>
): Promise<{ readonly deleted: boolean }> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    subOps.remove,
    input
  );
  return value;
}

/** A repeat can acknowledge only the immediately preceding, exact deletion in this installation. */
export async function isSubscriptionRemovalCommitted(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair,
  actor: ActorRef,
  review: ConfigReadSet
): Promise<boolean> {
  const { selected, targetGeneration } = await readConfigRevisionWithGeneration(
    dataRoot,
    coreTarget(dataRoot),
    { key: subscriptionConfigKey(pair) }
  );
  return (
    selected?.removed === true &&
    selected.predecessorId === review.expectedRevision &&
    selected.targetGeneration === targetGeneration &&
    targetGeneration === review.targetGeneration &&
    selected.inputHash === subscriptionWriteHash(pair, actor, review, null)
  );
}
