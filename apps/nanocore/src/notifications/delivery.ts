import type { OperationInput } from '@openkit/app-api-schemas';
import { pendingFor, pendingIn } from '../channels/discord-pending.js';
import type { createDiscordRestTransport } from '../channels/discord-rest.js';
import { discordStorage } from '../channels/discord-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import { type GateRecord, watchPendingRequests } from '../runtime/gate.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, coreTarget } from '../storage/workspace-target.js';
import { type AttentionDelivery, attentionStorage } from './attention.js';

const ops = attentionStorage.ops;
const missing = () => new OperationError('not_found', 'Notification not found.', 404);
function project(delivery: AttentionDelivery) {
  const { workspaceId, threadId, requestId } = delivery.source;
  return {
    ...delivery,
    appPath: `/tasks/${encodeURIComponent(workspaceId)}/${encodeURIComponent(threadId)}?${new URLSearchParams({ requestId })}`,
  };
}

/** A notification is only a reference. Visibility and eligibility come from the current request. */
export function createDelivery(
  services: CoreServices,
  currentTransport: () => ReturnType<typeof createDiscordRestTransport> | null
) {
  const target = coreTarget(services.dataRoot);
  const db = () => getCoreStorageClient(services.dataRoot);
  async function request(row: AttentionDelivery) {
    if (row.source.kind === 'security-notice') return null;
    try {
      const current = await pendingFor(services, row.recipientUserId, row.source);
      return current && `${current.kind}-request` === row.source.kind ? current : null;
    } catch (error) {
      if (error instanceof OperationError && [403, 404].includes(error.status)) return null;
      throw error;
    }
  }
  async function send(
    row: AttentionDelivery,
    caller: StorageCaller,
    expectedAttemptId: number | null
  ) {
    const gate = await request(row);
    if (!gate) throw missing();
    const binding = () => db().read(target, discordStorage.ops.mine, { caller });
    const selected = await binding();
    const transport = currentTransport();
    if (!transport || !selected)
      throw new OperationError('channel_unavailable', 'Discord sending is unavailable.', 409);
    const deliveryId = row.id;
    const { value: claimed } = await db().write(target, ops.claim, {
      caller,
      deliveryId,
      expectedAttemptId,
      revision: selected.revision,
    });
    const attemptId = claimed.attempt!.id;
    const result = await transport.sendAttention({
      discordUserId: selected.externalAccountId,
      appPath: project(claimed).appPath,
      automation: gate.requesterKind === 'automation',
      beforeSend: async () => {
        const fresh = await request(claimed);
        if (
          !fresh ||
          fresh.updatedAt !== gate.updatedAt ||
          fresh.raisingTurnId !== gate.raisingTurnId
        )
          return false;
        const current = await binding();
        return (
          !services.shutdown.aborted &&
          currentTransport() === transport &&
          current?.revision === selected.revision &&
          current.externalAccountId === selected.externalAccountId
        );
      },
    });
    const outcome =
      result.status === 'sent'
        ? 'sent'
        : result.status === 'delivery-unknown'
          ? 'transport-unknown'
          : result.code === 'discord_recipient_unavailable'
            ? 'authority-unavailable'
            : 'transport-refused';
    const { value } = await db().write(target, ops.complete, { deliveryId, attemptId, outcome });
    if (!(await request(value))) throw missing();
    return project(value);
  }
  async function publish(record: GateRecord, automatic: boolean) {
    if (record.state !== 'pending') return;
    const { workspaceId, threadId, requestId, responsibleUserId: userId } = record;
    const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: false };
    const source = {
      workspaceId,
      threadId,
      requestId,
      kind:
        record.kind === 'approval'
          ? ('approval-request' as const)
          : ('user-input-request' as const),
    };
    if (!(await pendingFor(services, userId, source))) return;
    const { value } = await db().write(target, ops.enqueue, { caller, source });
    if (
      automatic &&
      value.status === 'queued' &&
      currentTransport() &&
      (await db().read(target, discordStorage.ops.mine, { caller }))
    )
      await send(value, caller, null);
  }

  async function scan(person?: string) {
    const recipients = person ? [person] : await db().read(target, discordStorage.ops.paired, null);
    if (!recipients.length) return;
    const workspaces = await activeWorkspaceTargets(services.dataRoot);
    for (const userId of recipients) {
      for (const workspace of workspaces) {
        if (services.shutdown.aborted) return;
        try {
          for (const gate of await pendingIn(services, userId, workspace)) {
            if (gate.responsibleUserId === userId) await publish(gate, !person);
          }
        } catch (error) {
          if (error instanceof OperationError && [403, 404].includes(error.status)) continue;
          if (person) throw error;
          console.warn('Pending notification scan could not finish a Workspace.');
        }
      }
    }
  }

  let unwatch = () => {};
  let pending = false;
  let running: Promise<void> | undefined;
  function wake(): Promise<void> {
    pending = true;
    running ??= (async () => {
      while (pending && !services.shutdown.aborted) {
        pending = false;
        try {
          await scan();
        } catch {
          console.warn('Pending notification scan was unavailable.');
        }
      }
      running = undefined;
    })();
    return running;
  }
  return {
    async start() {
      await db().write(target, ops.reconcile, null);
      unwatch = watchPendingRequests(services.dataRoot, wake);
      void wake();
    },
    wake,
    async stop() {
      unwatch();
      await running;
    },
    async list({ cursor, limit = 50 }: OperationInput<'notification.list'>, caller: StorageCaller) {
      if (
        caller.kind === 'user' &&
        !cursor &&
        (await db().read(target, discordStorage.ops.mine, { caller }))
      )
        await scan(caller.userId);
      const page = await db().read(target, ops.list, { caller, cursor: cursor ?? null, limit });
      const items = [];
      for (const row of page) if (await request(row)) items.push(project(row));
      return { items, nextCursor: page.length === limit ? page.at(-1)!.id : null };
    },
    async send(
      { deliveryId, expectedAttemptId }: OperationInput<'notification.send'>,
      caller: StorageCaller
    ) {
      return send(
        await db().read(target, ops.get, { caller, deliveryId }),
        caller,
        expectedAttemptId
      );
    },
  };
}
