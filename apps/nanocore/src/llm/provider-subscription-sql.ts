import { randomUUID } from 'node:crypto';
import {
  type ConfigEntityKey,
  formatSubscriptionInstanceId,
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionAccountConfigV1,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import { type ActorRef, ActorRefSchema, allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { subscriptionKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  publishConfigRevisionInTx,
  readConfigHeadIdInTx,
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
import { coreTarget } from '../storage/workspace-target.js';
import {
  type CodexSubscriptionSettings,
  type ProviderSubscriptionAccountPair,
  ProviderSubscriptionAccountRecordError,
  type ProviderSubscriptionAccountStatus,
} from './provider-subscription-account-record.js';

/** Operational subscription account observation stored in C SQLite (S2 §4.7; no vault_reference_id copy). */
export interface SubscriptionAccountObservationRow {
  readonly subscriptionProviderId: SubscriptionProviderId;
  readonly accountSlotId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: ProviderSubscriptionAccountStatus;
  readonly accountLabel: string | null;
  readonly planLabel: string | null;
  readonly message: string | null;
}

/** Combined runtime projection of one subscription account (operational observation + standing config). */
export interface SubscriptionAccountRuntimeRecord
  extends ProviderSubscriptionAccountPair,
    CodexSubscriptionSettings {
  readonly schemaVersion: 1;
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

/** DDL for `provider_subscription_accounts` operational observation table in C (`core.sqlite`). */
export const PROVIDER_SUBSCRIPTION_ACCOUNTS_DDL = `CREATE TABLE IF NOT EXISTS provider_subscription_accounts (
  provider_id TEXT NOT NULL CHECK (provider_id IN ('openai-codex', 'xai')),
  slot_id TEXT NOT NULL CHECK (length(slot_id) > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('logged_out', 'pending', 'logged_in', 'unavailable', 'error')),
  account_label TEXT,
  plan_label TEXT,
  message TEXT,
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  extensions_json TEXT,
  PRIMARY KEY (provider_id, slot_id),
  CHECK ((status IN ('unavailable', 'error') AND message IS NOT NULL AND length(message) > 0)
      OR (status NOT IN ('unavailable', 'error') AND message IS NULL))
)`;

const OBSERVATION_STATUSES = new Set<ProviderSubscriptionAccountStatus>([
  'logged_out',
  'pending',
  'logged_in',
  'unavailable',
  'error',
]);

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

function hasTable(tx: ConfigSqlHandle, name: string): boolean {
  return (
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
      name
    )?.ok === 1
  );
}

function isCanonicalTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value && value.endsWith('Z');
  } catch {
    return false;
  }
}

function parseObservationRow(row: Record<string, unknown>): SubscriptionAccountObservationRow {
  const providerParsed = SubscriptionProviderIdSchema.safeParse(row.provider_id);
  const slotParsed = ProviderSubscriptionAccountSlotIdSchema.safeParse(row.slot_id);
  const status = row.status as ProviderSubscriptionAccountStatus;
  if (
    !providerParsed.success ||
    !slotParsed.success ||
    !OBSERVATION_STATUSES.has(status) ||
    typeof row.created_at !== 'string' ||
    typeof row.updated_at !== 'string' ||
    !isCanonicalTimestamp(row.created_at) ||
    !isCanonicalTimestamp(row.updated_at) ||
    row.updated_at < row.created_at
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const needsMessage = status === 'unavailable' || status === 'error';
  const message = row.message === null || row.message === undefined ? null : String(row.message);
  if (needsMessage && (!message || message.length === 0)) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  if (!needsMessage && message !== null) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const accountLabel =
    row.account_label === null || row.account_label === undefined
      ? null
      : String(row.account_label);
  const planLabel =
    row.plan_label === null || row.plan_label === undefined ? null : String(row.plan_label);
  return {
    subscriptionProviderId: providerParsed.data,
    accountSlotId: slotParsed.data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status,
    accountLabel,
    planLabel,
    message,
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

function readServerTargetGenerationInTx(tx: ConfigSqlHandle): string {
  if (!hasTable(tx, 'server_settings')) return 'server';
  const row = tx.get<{ readonly value: string }>(
    `SELECT value FROM server_settings WHERE key = 'deployment_id'`
  );
  return row?.value && row.value.length > 0 ? row.value : 'server';
}

function composeRuntimeRecord(
  observation: SubscriptionAccountObservationRow,
  standing: SubscriptionAccountConfigV1 | null
): SubscriptionAccountRuntimeRecord {
  return {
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

export function ensureProviderSubscriptionAccountsSchema(tx: ConfigSqlHandle): void {
  tx.run(PROVIDER_SUBSCRIPTION_ACCOUNTS_DDL);
}

/**
 * Upserts an operational observation (refresh, login status, error) in C SQLite.
 * Never mints a standing `config_revisions` entry (S2 §4.7).
 */
export function upsertSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly nowIso: string;
    readonly createdAt?: string | undefined;
    readonly status: ProviderSubscriptionAccountStatus;
    readonly accountLabel?: string | null | undefined;
    readonly planLabel?: string | null | undefined;
    readonly message?: string | null | undefined;
  }
): SubscriptionAccountObservationRow {
  const providerId = SubscriptionProviderIdSchema.parse(input.pair.subscriptionProviderId);
  const slotId = ProviderSubscriptionAccountSlotIdSchema.parse(input.pair.accountSlotId);
  const needsMessage = input.status === 'unavailable' || input.status === 'error';
  if (needsMessage && (!input.message || input.message.length === 0)) {
    throw new OperationError(
      'invalid_request',
      `Subscription account status "${input.status}" requires a safe non-empty message.`,
      400
    );
  }
  if (!needsMessage && input.message !== undefined && input.message !== null) {
    throw new OperationError(
      'invalid_request',
      `Subscription account status "${input.status}" must not carry a message.`,
      400
    );
  }
  const existing = readSubscriptionAccountObservationInTx(tx, {
    subscriptionProviderId: providerId,
    accountSlotId: slotId,
  });
  const createdAt = existing?.createdAt ?? input.createdAt ?? input.nowIso;
  let updatedAt = input.nowIso;
  if (existing && updatedAt < existing.updatedAt) updatedAt = existing.updatedAt;
  if (updatedAt < createdAt) updatedAt = createdAt;
  tx.run(
    `INSERT INTO provider_subscription_accounts (
       provider_id, slot_id, created_at, updated_at, status, account_label, plan_label, message, schema_version, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)
     ON CONFLICT (provider_id, slot_id) DO UPDATE SET
       updated_at = excluded.updated_at,
       status = excluded.status,
       account_label = excluded.account_label,
       plan_label = excluded.plan_label,
       message = excluded.message`,
    providerId,
    slotId,
    createdAt,
    updatedAt,
    input.status,
    input.accountLabel ?? null,
    input.planLabel ?? null,
    needsMessage ? input.message! : null
  );
  return {
    subscriptionProviderId: providerId,
    accountSlotId: slotId,
    createdAt,
    updatedAt,
    status: input.status,
    accountLabel: input.accountLabel ?? null,
    planLabel: input.planLabel ?? null,
    message: needsMessage ? input.message! : null,
  };
}

/** Reads one operational subscription account observation from C SQLite. */
export function readSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountObservationRow | null {
  if (!hasTable(tx, 'provider_subscription_accounts')) return null;
  const row = tx.get<Record<string, unknown>>(
    `SELECT * FROM provider_subscription_accounts WHERE provider_id = ? AND slot_id = ?`,
    pair.subscriptionProviderId,
    pair.accountSlotId
  );
  if (!row) return null;
  return parseObservationRow(row);
}

/** Lists operational subscription account observations from C SQLite, ordered by provider and slot. */
export function listSubscriptionAccountObservationsInTx(
  tx: ConfigSqlHandle,
  providerId?: SubscriptionProviderId
): readonly SubscriptionAccountObservationRow[] {
  if (!hasTable(tx, 'provider_subscription_accounts')) return [];
  const rows = providerId
    ? tx.all<Record<string, unknown>>(
        `SELECT * FROM provider_subscription_accounts WHERE provider_id = ? ORDER BY slot_id ASC`,
        providerId
      )
    : tx.all<Record<string, unknown>>(
        `SELECT * FROM provider_subscription_accounts ORDER BY provider_id ASC, slot_id ASC`
      );
  return rows.map(parseObservationRow);
}

/** Deletes one operational subscription account observation row from C SQLite. */
export function deleteSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): boolean {
  if (!hasTable(tx, 'provider_subscription_accounts')) return false;
  return (
    tx.run(
      `DELETE FROM provider_subscription_accounts WHERE provider_id = ? AND slot_id = ?`,
      pair.subscriptionProviderId,
      pair.accountSlotId
    ).changes === 1
  );
}

/**
 * Reconciles staged `provider_subscription_accounts` observations after whole-deployment Vault
 * restore so no `logged_in` row survives when its Vault credential was ended or revoked.
 */
export function reconcileRestoredSubscriptionObservationsInTx(
  tx: ConfigSqlHandle,
  nowIso: string
): void {
  if (!hasTable(tx, 'provider_subscription_accounts')) return;
  tx.run(
    `UPDATE provider_subscription_accounts
     SET status = 'logged_out',
         message = NULL,
         updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
     WHERE status = 'logged_in'
       AND NOT EXISTS (
         SELECT 1 FROM vault_references
         WHERE secret_kind = 'provider-subscription-oauth'
           AND status = 'active'
           AND subscription_provider_id = provider_subscription_accounts.provider_id
           AND subscription_account_slot_id = provider_subscription_accounts.slot_id
       )`,
    nowIso,
    nowIso
  );
}

/** Reads the current non-removed standing `subscription/<pair>` document from `config_heads`, or null. */
export function readSubscriptionStandingSettingsInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountConfigV1 | null {
  if (!hasTable(tx, 'config_heads') || !hasTable(tx, 'config_subscription_bodies')) return null;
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
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountBindingView | null {
  const observation = readSubscriptionAccountObservationInTx(tx, pair);
  if (!observation) return null;
  const standing = readSubscriptionStandingSettingsInTx(tx, pair);
  const binding = resolveActiveSubscriptionVaultBindingInTx(tx, pair);
  return {
    record: composeRuntimeRecord(observation, standing),
    activeVaultReferenceId: binding.status === 'bound' ? binding.referenceId : null,
    vaultConflict: binding.status === 'conflict',
  };
}

function publishStandingDocumentInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly document: SubscriptionAccountConfigV1 | null;
    readonly remove: boolean;
    readonly actor: ActorRef;
    readonly reason: string;
    readonly nowIso: string;
  }
): void {
  if (!hasTable(tx, 'config_heads') || !hasTable(tx, 'config_revisions')) {
    return;
  }
  const key = subscriptionConfigKey(args.pair);
  const currentHeadId = readConfigHeadIdInTx(tx, key);
  if (args.remove) {
    if (currentHeadId === null) return;
    const head = readConfigHeadInTx(tx, subscriptionKindDescriptor, key);
    if (!head || head.removed) return;
  }
  const parsedDoc = args.remove
    ? null
    : subscriptionKindDescriptor.parseDocument(args.document, key).document;
  const requestKey = `subscription:${key.instanceId}:${randomUUID()}`;
  const decisionId = allocateEntityId('pd');
  const auditEventId = allocateEntityId('aud');
  const inputHash = policyDigest([
    'openkit.subscription-standing',
    key.instanceId,
    args.remove ? 'remove' : 'publish',
    parsedDoc,
  ]);
  publishConfigRevisionInTx(tx, subscriptionKindDescriptor, {
    key,
    expectedRevisionId: currentHeadId,
    document: parsedDoc,
    remove: args.remove,
    proposer: args.actor,
    reason: args.reason,
    decisionId,
    auditEventId,
    publishedAt: args.nowIso,
    targetGeneration: readServerTargetGenerationInTx(tx),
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
  nowIso: z.string().min(1),
  displayName: z.string().min(1).optional(),
  actor: ActorRefSchema.optional(),
}).strict();

const UpdateStandingPayloadSchema = PairPayloadSchema.extend({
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
    ): SubscriptionAccountBindingView | null =>
      readSubscriptionAccountViewInTx(wrapReadTx(ctx.tx), payload),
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
          const standing = readSubscriptionStandingSettingsInTx(sql, pair);
          const binding = resolveActiveSubscriptionVaultBindingInTx(sql, pair);
          return {
            record: composeRuntimeRecord(observation, standing),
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
      const observation = upsertSubscriptionAccountObservationInTx(sql, {
        pair,
        nowIso: payload.nowIso,
        createdAt: payload.nowIso,
        status: 'logged_out',
      });
      const standingDoc: SubscriptionAccountConfigV1 = {
        schemaVersion: 1,
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
      };
      publishStandingDocumentInTx(sql, {
        pair,
        document: standingDoc,
        remove: false,
        actor: payload.actor ?? SYSTEM_PROPOSER,
        reason: 'Create subscription account standing configuration',
        nowIso: payload.nowIso,
      });
      return composeRuntimeRecord(observation, standingDoc);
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
      };
      publishStandingDocumentInTx(sql, {
        pair,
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
      return composeRuntimeRecord(updatedObs, nextStanding);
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
      const standing = readSubscriptionStandingSettingsInTx(sql, pair);
      return composeRuntimeRecord(updatedObs, standing);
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
      if (listNonRevokedSubscriptionVaultReferencesInTx(sql, pair).length > 0) {
        throw new ProviderSubscriptionAccountRecordError(
          'Cannot delete subscription account while an active Vault credential remains.'
        );
      }
      const deleted = deleteSubscriptionAccountObservationInTx(sql, pair);
      if (!deleted) {
        throw new ProviderSubscriptionAccountRecordError('Subscription account does not exist.');
      }
      publishStandingDocumentInTx(sql, {
        pair,
        document: null,
        remove: true,
        actor: payload.actor ?? SYSTEM_PROPOSER,
        reason: 'Remove subscription account standing configuration',
        nowIso: payload.nowIso,
      });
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
