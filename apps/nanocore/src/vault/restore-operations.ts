import type { OperationOutput } from '@openkit/app-api-schemas';
import { SubscriptionProviderIdSchema } from '@openkit/config-schema';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SubscriptionAccountStore } from '../llm/provider-subscription-account-store.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readVaultReferenceId } from '../providers/vault-credential-resolver.js';
import { emitDelayedHoldersStoppedAuditOffMain } from './vault-stop-wishes.js';
import {
  confirmWholeRestore,
  declareEarlierPlace,
  markVaultHolderEndedOffMain,
  readEarlierPlaces,
  readRestoreStatus,
} from './vault-storage.js';

type Status = OperationOutput<'vault.restore-status'>;

export function restoreReview(root: string | undefined, runtime: RuntimeConfigManager) {
  async function caller(context: AdmittedOperationContext) {
    if (!root) throw new OperationError('recovery_required', 'The Vault is unavailable.', 503);
    if (context.kind !== 'public' || context.modelRole !== null || context.ingress === 'remote-mcp')
      throw new OperationError(
        'deployment_admin_required',
        'A deployment administrator is required.',
        403
      );
    await context.recheckAdmission?.();
    return { dataRoot: root, actor: context.actor };
  }
  return {
    'vault.restore-status': async (
      _input: unknown,
      context: AdmittedOperationContext
    ): Promise<Status> => {
      const { dataRoot, actor } = await caller(context);
      const restore = await readRestoreStatus(dataRoot, actor);
      if (!restore) return { restore: null, profiles: [], accounts: [], places: [] };
      const providers = runtime.current().providerRegistry;
      const profiles = providers.summarize().map((profile) => {
        const ref = providers.get(profile.id)?.secretRef;
        return {
          id: profile.id,
          address: profile.baseUrl ?? null,
          referenceId: ref ? readVaultReferenceId(ref) : null,
          environmentVariable: ref?.startsWith('env:') ? ref.slice(4) : null,
          subscription: profile.subscriptionAccount ?? null,
        };
      });
      const accounts: Status['accounts'] = [];
      const store = new SubscriptionAccountStore(dataRoot);
      for (const id of SubscriptionProviderIdSchema.options) {
        for (const view of await store.readAllWithBindings(id))
          accounts.push({
            subscriptionProviderId: id,
            accountSlotId: view.record.accountSlotId,
            referenceId: view.activeVaultReferenceId,
          });
      }
      const places = new Map<string, Status['places'][number]>();
      for (const { placeId, place, useIds } of await readEarlierPlaces(
        dataRoot,
        actor,
        restore.restoreId
      )) {
        const holders = (places.get(placeId)?.holders ?? 0) + useIds.length;
        places.set(placeId, { placeId, place, holders });
      }
      return { restore, profiles, accounts, places: [...places.values()] };
    },
    'vault.restore-confirm': async (
      { restoreId }: { restoreId: string },
      context: AdmittedOperationContext
    ) => {
      const { dataRoot, actor } = await caller(context);
      return confirmWholeRestore(dataRoot, actor, restoreId);
    },
    'vault.restore-declare-place': async (
      { restoreId, placeId }: { restoreId: string; placeId: string },
      context: AdmittedOperationContext
    ) => {
      const { dataRoot, actor } = await caller(context);
      if (actor.kind === 'token')
        throw new OperationError(
          'human_session_required',
          'Sign in to declare an earlier place.',
          403
        );
      const matches = (await readEarlierPlaces(dataRoot, actor, restoreId)).filter(
        (entry) => entry.placeId === placeId
      );
      const { by, at } = await declareEarlierPlace(
        dataRoot,
        actor,
        restoreId,
        placeId,
        matches[0]?.owner ?? null
      );
      const endedStopWishUses = [];
      for (const { owner, useIds } of matches) {
        const result = await markVaultHolderEndedOffMain(
          dataRoot,
          !owner
            ? { ownerScope: 'server' }
            : owner.scope === 'user'
              ? { ownerScope: 'user', userId: owner.userId }
              : { ownerScope: 'workspace', workspaceId: owner.workspaceId },
          { mode: 'use-ids', useIds, proof: { kind: 'declared', by }, endedAt: at }
        );
        endedStopWishUses.push(...result.endedStopWishUses);
      }
      await emitDelayedHoldersStoppedAuditOffMain(dataRoot, { endedStopWishUses });
      return { restoreId, placeId };
    },
  };
}
