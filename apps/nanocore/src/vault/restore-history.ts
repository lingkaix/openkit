import { UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { restoredPlaces } from './restore-places.js';

export const UnreadableOwner = z.object({ owner: z.string().min(1), reason: z.string().min(1) });
export type UnreadableOwner = z.infer<typeof UnreadableOwner>;

interface RestoreRow {
  restore_id: string;
  kind: 'whole' | 'workspace';
  workspace_id: string | null;
  backup_id: string;
  backup_started_at: string;
  restored_at: string;
  unreadable_owners_json: string;
  confirmed_by_json: string | null;
  confirmed_at: string | null;
}

export function latestWholeRestore(tx: StorageReadTx) {
  const row = tx.get<RestoreRow>(`SELECT * FROM vault_restores WHERE kind='whole'
    ORDER BY restored_at DESC, rowid DESC LIMIT 1`);
  if (!row) return null;
  if ((row.confirmed_at === null) !== (row.confirmed_by_json === null))
    throw new Error('Incomplete Vault restore confirmation.');
  const owners = z.array(UnreadableOwner).parse(JSON.parse(row.unreadable_owners_json));
  return {
    restoreId: row.restore_id,
    backupId: row.backup_id,
    backupStartedAt: row.backup_started_at,
    restoredAt: row.restored_at,
    confirmedAt: row.confirmed_at,
    unreadableOwners: owners.filter((entry) => !entry.owner.startsWith('access:')),
    accessNotCompared: owners
      .filter((entry) => entry.owner.startsWith('access:'))
      .map((entry) => entry.owner.slice(7)),
  };
}

export function recordRestore(tx: StorageWriteTx, row: RestoreRow) {
  tx.run(
    `INSERT INTO vault_restores
    (restore_id,kind,workspace_id,backup_id,backup_started_at,restored_at,unreadable_owners_json,confirmed_by_json,confirmed_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(restore_id) DO UPDATE SET
    confirmed_at=excluded.confirmed_at,confirmed_by_json=excluded.confirmed_by_json
    WHERE vault_restores.confirmed_at IS NULL AND excluded.confirmed_at IS NOT NULL`,
    row.restore_id,
    row.kind,
    row.workspace_id,
    row.backup_id,
    row.backup_started_at,
    row.restored_at,
    row.unreadable_owners_json,
    row.confirmed_by_json,
    row.confirmed_at
  );
}

export function recordConfirmation(tx: StorageWriteTx, id: string, by: string, now: string) {
  tx.run(
    'UPDATE vault_restores SET confirmed_by_json=?,confirmed_at=? WHERE restore_id=? AND confirmed_at IS NULL',
    by,
    now,
    id
  );
}

export function keepRestoreHistory(copy: StorageWriteTx, replaced: StorageReadTx) {
  for (const row of replaced.all<RestoreRow>('SELECT * FROM vault_restores ORDER BY rowid'))
    recordRestore(copy, row);
  for (const row of replaced.all<{
    host_id: string;
    physical_epoch: string;
    restore_id: string;
    created_at: string;
  }>('SELECT * FROM vault_unreturnable_epochs'))
    excludeEpoch(copy, row.host_id, row.physical_epoch, row.restore_id, row.created_at);
}

export function excludeEpoch(
  tx: StorageWriteTx,
  hostId: string,
  epoch: string,
  id: string,
  now: string
) {
  tx.run(
    `INSERT INTO vault_unreturnable_epochs(host_id,physical_epoch,restore_id,created_at)
    VALUES (?,?,?,?) ON CONFLICT(host_id,physical_epoch) DO NOTHING`,
    hostId,
    epoch,
    id,
    now
  );
}

import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import {
  currentAccessTokenActorInTx,
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
  permitsNativeEntryInTx,
  presentControlFacts,
} from '../auth/identity-tx.js';
import {
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';

const Review = z.strictObject({ actor: ControlCoreSharingActorSchema });
const Confirm = Review.extend({ restoreId: z.uuid() });
const InOwner = Confirm.extend({
  owner: z
    .discriminatedUnion('scope', [
      z.strictObject({ scope: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
      z.strictObject({ scope: z.literal('user'), userId: UserIdSchema }),
    ])
    .nullable(),
});
type InOwner = z.infer<typeof InOwner>;
const Declare = InOwner.extend({ placeId: z.string().regex(/^[a-f0-9]{64}$/) });
type Review = z.infer<typeof Review>;
type Confirm = z.infer<typeof Confirm>;
type Declare = z.infer<typeof Declare>;

export function canReview(
  tx: StorageReadTx,
  input: Review,
  op: 'vault.restore-status' | 'vault.restore-confirm' | 'vault.restore-declare-place'
) {
  const actor = presentControlFacts(input.actor);
  if (
    (actor.kind === 'local' &&
      !tx.get("SELECT 1 FROM users WHERE kind='local' AND id=?", actor.userId)) ||
    (actor.kind === 'session' && !actor.sessionId) ||
    (op === 'vault.restore-declare-place' && actor.kind === 'token') ||
    !isCredentialUsableInTx(tx, actor) ||
    !isCurrentDeploymentAdministratorInTx(tx, actor) ||
    !permitsNativeEntryInTx(tx, actor, op)
  )
    return { allowed: false as const, refusal: 'deployment_admin_required' as const };
  return { allowed: true as const, grant: null };
}

export function requireRestore(tx: StorageReadTx, id: string) {
  const latest = latestWholeRestore(tx);
  if (!latest || latest.restoreId !== id) throw new StorageOperationRefusalError('conflict');
  return latest;
}

function auditReview(
  ctx: StorageWriteContext,
  actor: Actor,
  action: 'vault.restore-confirm' | 'vault.restore-declare-place',
  resource: string
) {
  const principal =
    actor.kind === 'token'
      ? currentAccessTokenActorInTx(ctx.tx, actor)
      : { kind: 'user' as const, id: actor.userId };
  appendAuditEvent(
    ctx.tx,
    prepareAuditEvent({
      workspaceId: null,
      actor: principal,
      authentication: auditAuthenticationFromActor(actor),
      category: 'command',
      action,
      resource,
      severity: 'info',
      outcome: 'succeeded',
      now: new Date(ctx.now),
      summary:
        action === 'vault.restore-confirm'
          ? 'Confirmed the restored deployment settings.'
          : 'Declared that the earlier place no longer runs.',
    })
  );
  return principal;
}

export const restoreOperations = {
  restorePending: {
    kind: 'read',
    op: 'vault.restore.pending',
    families: ['core'],
    bindSubject: () => 'core',
    validateInput: (input: unknown) => z.strictObject({}).parse(input),
    authorize: () => ({ allowed: true as const, grant: null }),
    handler: (ctx: StorageReadContext) => latestWholeRestore(ctx.tx)?.confirmedAt === null,
    validateOutput: (value: unknown) => z.boolean().parse(value),
  },
  restoreStatus: {
    kind: 'read',
    op: 'vault.restore.status',
    families: ['core'],
    bindSubject: () => 'core',
    validateInput: (input: unknown) => Review.parse(input),
    authorize: (ctx: StorageReadContext, input: Review) =>
      canReview(ctx.tx, input, 'vault.restore-status'),
    handler: (ctx: StorageReadContext) => latestWholeRestore(ctx.tx),
    validateOutput: (value: unknown) => value as ReturnType<typeof latestWholeRestore>,
  },
  restoreConfirm: {
    kind: 'write',
    op: 'vault.restore.confirm',
    families: ['core'],
    bindSubject: () => 'core',
    validateInput: (input: unknown) => Confirm.parse(input),
    authorize: (ctx: StorageReadContext, input: Confirm) =>
      canReview(ctx.tx, input, 'vault.restore-confirm'),
    answer: {
      requested: (_ctx: StorageReadContext, input: Confirm) => input.restoreId,
      key: (result: { restoreId: string }) => result.restoreId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: Confirm) => {
      const { restoreId, confirmedAt } = requireRestore(ctx.tx, input.restoreId);
      if (confirmedAt !== null) return { restoreId, confirmedAt };
      const actor = presentControlFacts(input.actor);
      const principal = auditReview(ctx, actor, 'vault.restore-confirm', `restore:${restoreId}`);
      recordConfirmation(
        ctx.tx,
        restoreId,
        JSON.stringify({ principal, credentialKind: actor.kind }),
        ctx.now
      );
      return { restoreId, confirmedAt: ctx.now };
    },
    validateOutput: (value: unknown) =>
      z.strictObject({ restoreId: z.uuid(), confirmedAt: z.iso.datetime() }).parse(value),
  },
  places: {
    kind: 'read',
    op: 'vault.restore.places',
    families: ['core'],
    bindSubject: () => 'core',
    validateInput: (input: unknown) => InOwner.parse(input),
    readsOwnerOf: (input: InOwner) => input.owner,
    authorize: (ctx: StorageReadContext, input: InOwner) =>
      canReview(ctx.tx, input, 'vault.restore-status'),
    handler: (ctx: StorageReadContext, input: InOwner) => {
      requireRestore(ctx.tx, input.restoreId);
      if (input.owner && !ctx.ownerTx) throw new StorageOperationRefusalError('recovery_required');
      return restoredPlaces(ctx.ownerTx ?? ctx.tx, ctx.tx, input.restoreId);
    },
    validateOutput: (value: unknown) => value as ReturnType<typeof restoredPlaces>,
  },
  declarePlace: {
    kind: 'write',
    op: 'vault.restore.declare-place',
    families: ['core'],
    bindSubject: () => 'core',
    validateInput: (input: unknown) => Declare.parse(input),
    readsOwnerOf: (input: Declare) => input.owner,
    authorize: (ctx: StorageReadContext, input: Declare) =>
      canReview(ctx.tx, input, 'vault.restore-declare-place'),
    answer: {
      requested: (_ctx: StorageReadContext, input: Declare) => input.placeId,
      key: (result: { placeId: string }) => result.placeId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: Declare) => {
      const { restoreId, placeId } = input;
      requireRestore(ctx.tx, restoreId);
      const resource = `restore:${restoreId}:${placeId}`;
      const earlier = ctx.tx.get<{ actor_json: string; occurred_at: string }>(
        "SELECT actor_json,occurred_at FROM audit_events WHERE action='vault.restore-declare-place' AND resource=? AND outcome='succeeded'",
        resource
      );
      if (earlier) return { placeId, by: JSON.parse(earlier.actor_json), at: earlier.occurred_at };
      if (
        (input.owner && !ctx.ownerTx) ||
        !restoredPlaces(ctx.ownerTx ?? ctx.tx, ctx.tx, restoreId).some(
          (entry) => entry.placeId === placeId
        )
      )
        throw new StorageOperationRefusalError('conflict');
      const by = auditReview(
        ctx,
        presentControlFacts(input.actor),
        'vault.restore-declare-place',
        resource
      );
      return { placeId, by, at: ctx.now };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          placeId: z.string(),
          by: z.object({ kind: z.literal('user'), id: z.string() }),
          at: z.iso.datetime(),
        })
        .parse(value),
  },
} as const;
