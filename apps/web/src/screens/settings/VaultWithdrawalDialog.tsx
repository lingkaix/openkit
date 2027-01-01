import type {
  CredentialHolders,
  OperationOutput,
  VaultValueExposure,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  type ChangeSnapshot,
  changeKey,
  held,
  useChangeResult,
  useSentChanges,
} from '../../app/sent-change';
import { Button, Dialog, DialogFooter, InlineAlert, Modal } from '../../primitives';

const HOLDERS_POLL_INTERVAL_MS = 3_000;

export const BACKUP_COPY_NOTICE =
  'Backups of the whole deployment from before still have it, encrypted. Replace the value at its provider to make every copy worthless.';

export const SHOWN_TO_PERSON_NOTICE =
  'A person saw a value from this item. Withdrawal cannot take back their copy. Replace the value at its provider.';

export const NOT_ERASED_NOTICE =
  'The stored value is not erased yet. Nobody can use it. Repeat the withdrawal later to check whether OpenKit has erased it.';

export function formatHolderList(holders: CredentialHolders): string {
  const parts = holders.turns.map(({ threadId, turnId }) => `Turn ${turnId} of Thread ${threadId}`);
  if (holders.hiddenCount > 0) {
    parts.push(
      `${holders.hiddenCount} ${holders.hiddenCount === 1 ? 'Worker' : 'Workers'} in Threads you cannot read`
    );
  }
  for (const { connectionId, sessionId } of holders.programs ?? []) {
    parts.push(
      sessionId ? `Connection ${connectionId} (session ${sessionId})` : `Connection ${connectionId}`
    );
  }
  return parts.join(', ');
}

export function holdersEmptyAndComplete(holders: CredentialHolders): boolean {
  return (
    holders.turns.length === 0 &&
    holders.hiddenCount === 0 &&
    !holders.programs?.length &&
    holders.complete
  );
}

/** Formats the ordinary withdrawal answer from its returned holder and erasure facts. */
export function formatOrdinaryWithdrawalStatus(
  result:
    | OperationOutput<'vault.grant-revoke'>
    | OperationOutput<'vault.secret-revoke'>
    | OperationOutput<'vault.grant-narrow'>,
  prefix?: string
): string {
  const parts: string[] = [];
  if (prefix) parts.push(prefix);
  else parts.push('From now on OpenKit gives this credential to nobody.');

  const { keptByTurns } = result;
  const listed = formatHolderList(keptByTurns);
  if (keptByTurns.programs?.length) {
    parts.push(
      `These Workers or programs may still have the value — ${listed}. A copy outside OpenKit works until you replace the value at its provider.`
    );
  } else if (listed) {
    parts.push(
      `These Workers already have the value and keep it until their current Turn ends: ${listed}. A copy outside OpenKit works until you replace the value at its provider.`
    );
  }
  if (!keptByTurns.complete) {
    parts.push(
      'OpenKit could not read every record, so this list of Workers that still hold the value is not complete.'
    );
  }
  if ('storedValueErased' in result) {
    if (result.keptByTurns.shownToPerson) parts.push(SHOWN_TO_PERSON_NOTICE);
    if (!result.storedValueErased) parts.push(NOT_ERASED_NOTICE);
    parts.push(BACKUP_COPY_NOTICE);
    if (result.providerRevocationUrl) {
      parts.push(`Provider revocation page: ${result.providerRevocationUrl}`);
    }
  }
  return parts.join(' ');
}

export interface VaultWithdrawalTarget {
  readonly kind: 'secret' | 'grant';
  readonly referenceId?: string;
  readonly id: string;
  readonly label: string;
  readonly secretKind?: string;
  readonly status?: string;
}

export interface WatchedVaultHolders {
  readonly referenceId: string;
  readonly label: string;
  readonly initial: VaultValueExposure;
}

interface EmergencyOutcome {
  readonly referenceId: string;
  readonly label: string;
  readonly result: OperationOutput<'vault.secret-emergency-revoke'>;
}

/** Safe redacted error for query/mutation caches so raw server text never enters caches. */
function safePreviewError(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Vault withdrawal preview failed.'
  );
}

/** Formats the emergency remaining-holders copy without promising unstored stops when incomplete. */
function formatEmergencyRemainingCopy(
  holders: CredentialHolders,
  subject: string,
  stopSaved: boolean
): string {
  if (holdersEmptyAndComplete(holders)) {
    return `OpenKit gives ${subject} to nobody, and no Worker has it any more.`;
  }
  const listed = formatHolderList(holders);
  const parts = [`OpenKit gives ${subject} to nobody.`];
  if (holders.programs?.length)
    parts.push(`These Workers or programs may still have it — ${listed}.`);
  else if (listed) parts.push(`These Workers may still have it: ${listed}.`);
  if (!holders.complete || !stopSaved) {
    parts.push(
      'OpenKit could not confirm or save every stop request, so this list of remaining Workers is incomplete. Send the emergency withdrawal request again to make sure every stop is stored.'
    );
  } else {
    parts.push('OpenKit goes on stopping them.');
  }
  return parts.join(' ');
}

/** Live remaining-holders watcher shown after an emergency withdrawal leaves unproved holders. */
export function VaultRemainingHoldersBanner({
  workspaceId,
  watched,
}: {
  readonly workspaceId: string;
  readonly watched: WatchedVaultHolders | null;
}) {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();

  const liveHolders = useQuery({
    staleTime: 0,
    retry: false,
    enabled: Boolean(watched && !disconnected),
    queryKey: ['settings', 'vault-withdrawal-holders', workspaceId, watched?.referenceId ?? null],
    queryFn: async () => {
      if (!watched) throw new Error('No watched secret.');
      try {
        return await client.operations['vault.withdrawal-preview']({
          workspaceId,
          referenceId: watched.referenceId,
        });
      } catch (error) {
        throw safePreviewError(error);
      }
    },
    refetchInterval: (query) => {
      if (!watched || disconnected) return false;
      const latest = query.state.data?.workersWithValue;
      if (latest && !query.state.error && holdersEmptyAndComplete(latest)) return false;
      return HOLDERS_POLL_INTERVAL_MS;
    },
  });

  if (!watched) return null;
  const liveHoldersValue = liveHolders.isError
    ? null
    : (liveHolders.data?.workersWithValue ?? watched.initial);

  return (
    <section aria-label="Remaining credential holders" className="flex flex-col gap-1">
      {watched.initial.shownToPerson || liveHoldersValue?.shownToPerson ? (
        <p>{SHOWN_TO_PERSON_NOTICE}</p>
      ) : null}
      {liveHolders.isError ? (
        <InlineAlert
          message={
            watched.initial.complete
              ? 'Could not refresh which Workers may still have this secret. OpenKit goes on stopping them.'
              : 'Could not refresh which Workers may still have this secret. Send the emergency withdrawal request again to make sure every stop is stored.'
          }
        />
      ) : liveHoldersValue && holdersEmptyAndComplete(liveHoldersValue) ? (
        <p role="status">OpenKit gives {watched.label} to nobody, and no Worker has it any more.</p>
      ) : liveHoldersValue ? (
        <p role="status">
          {formatEmergencyRemainingCopy(liveHoldersValue, watched.label, watched.initial.complete)}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Shared two-mode credential withdrawal dialog used on both the Administrator Vault backend
 * screen and the Workspace Vault screen (so Workspace owners without server-admin rights have
 * the same preview, ordinary withdrawal, and emergency withdrawal controls).
 */
export function VaultWithdrawalDialog({
  workspaceId,
  target,
  inventory,
  canRotate = false,
  onClose,
  onRotate,
  onOrdinaryComplete,
  onWatchedHoldersChange,
  inventoryName = 'vault',
  onInventoryChanged,
}: {
  readonly workspaceId: string;
  readonly target: VaultWithdrawalTarget | null;
  readonly inventory?:
    | { references: readonly { referenceId: string }[]; grants: readonly { grantId: string }[] }
    | undefined;
  readonly canRotate?: boolean;
  readonly onClose: () => void;
  readonly onRotate?: (referenceId: string) => void;
  readonly onOrdinaryComplete: (message: string) => void;
  readonly onWatchedHoldersChange: (watched: WatchedVaultHolders | null) => void;
  readonly inventoryName?: 'vault' | 'vault-secrets';
  readonly onInventoryChanged: () => Promise<void> | void;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const [leakedMode, setLeakedMode] = useState(false);
  const [emergencyOutcome, setEmergencyOutcome] = useState<EmergencyOutcome | null>(null);

  useEffect(() => {
    if (!target?.id) {
      setLeakedMode(false);
      setEmergencyOutcome(null);
      return;
    }
    setLeakedMode(target.kind === 'secret' && target.status === 'revoked');
    setEmergencyOutcome(null);
  }, [target?.id, target?.kind, target?.status]);

  const preview = useQuery({
    staleTime: 0,
    retry: false,
    enabled: Boolean(target && !emergencyOutcome),
    queryKey: [
      'settings',
      'vault-withdrawal-preview',
      workspaceId,
      target?.kind ?? null,
      target?.id ?? null,
    ],
    queryFn: async () => {
      if (!target) throw new Error('No withdrawal target selected.');
      try {
        return await client.operations['vault.withdrawal-preview'](
          target.kind === 'secret'
            ? { workspaceId, referenceId: target.id }
            : { workspaceId, grantId: target.id }
        );
      } catch (error) {
        throw safePreviewError(error);
      }
    },
  });

  const changes = useSentChanges(client);
  const home = changeKey('withdrawal', workspaceId);
  // A preview has no server digest. Use the identity of the successful query read, never its contents.
  const selection = target && {
    workspaceId,
    inventoryName,
    item: target,
    preview: String(preview.dataUpdatedAt),
  };
  const current = { values: {}, revision: target?.status };
  const ordinary =
    selection &&
    changes.forms.bind(
      selection.item.kind === 'grant' ? withdrawGrant : withdrawSecret,
      selection,
      current,
      queryClient
    );
  const emergency =
    selection?.item.kind === 'secret'
      ? changes.forms.bind(emergencyWithdrawal, selection, current, queryClient)
      : undefined;
  const state = target ? withdrawalState(changes, home, target.kind, target.id) : undefined;
  const key = state?.key;
  const busy = held(state);
  const reviewed = held(state) ? (state?.context as VaultWithdrawalTarget) : target;
  function withdrawalStatus(
    item: VaultWithdrawalTarget,
    snapshot?: ChangeSnapshot,
    inside = false
  ) {
    return (
      <WithdrawalStatus
        key={changeKey(home, item.kind, item.id)}
        changes={changes}
        target={item}
        ordinaryKey={inside ? ordinary?.key : undefined}
        emergencyKey={inside ? emergency?.key : undefined}
        state={snapshot}
        refresh={
          inside ? () => Promise.all([preview.refetch({ throwOnError: true }), refresh()]) : refresh
        }
        ordinary={(message) => {
          onOrdinaryComplete(message);
          if (inside) closeModal();
        }}
        emergency={(outcome) => {
          setEmergencyOutcome(outcome);
          const initial = outcome.result.stillMayHave;
          onWatchedHoldersChange(
            holdersEmptyAndComplete(initial)
              ? null
              : { referenceId: item.id, label: item.label, initial }
          );
        }}
      />
    );
  }
  async function refresh() {
    await Promise.all([
      onInventoryChanged(),
      queryClient.invalidateQueries({ queryKey: ['settings', 'vault', workspaceId] }),
      queryClient.invalidateQueries({ queryKey: ['settings', 'vault-secrets', workspaceId] }),
    ]);
  }
  function closeModal() {
    setLeakedMode(false);
    setEmergencyOutcome(null);
    onClose();
  }

  const isAlreadyRevoked = target?.kind === 'secret' && target.status === 'revoked';
  const previewData = preview.isSuccess ? preview.data : null;
  const previewValueCount = previewData
    ? previewData.workersWithValue.turns.length + previewData.workersWithValue.hiddenCount
    : null;
  const previewMediatedCount = previewData
    ? previewData.workersUsingThroughOpenKit.turns.length +
      previewData.workersUsingThroughOpenKit.hiddenCount
    : null;
  const emergencyButtonLabel =
    previewData && previewData.workersWithValue.complete && previewValueCount !== null
      ? `Emergency withdrawal (Stops ${previewValueCount} ${previewValueCount === 1 ? 'Worker' : 'Workers'} now)`
      : 'Emergency withdrawal (Stops every Worker that holds the value now)';

  const dialog = (
    <Modal
      isOpen={Boolean(target || emergencyOutcome)}
      onOpenChange={(open) => {
        if (!open) closeModal();
      }}
    >
      {emergencyOutcome ? (
        <Dialog title="Emergency withdrawal result">
          <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">
            <p>{emergencyOutcome.label}</p>
            <p>The credential is withdrawn.</p>
            {emergencyOutcome.result.stillMayHave.shownToPerson ? (
              <p>{SHOWN_TO_PERSON_NOTICE}</p>
            ) : null}
            {holdersEmptyAndComplete(emergencyOutcome.result.stillMayHave) ? (
              <p>
                OpenKit gives this secret to nobody, and no Worker has it any more. A copy outside
                OpenKit works until you replace the value at its provider.
              </p>
            ) : (
              <p>
                {formatEmergencyRemainingCopy(
                  emergencyOutcome.result.stillMayHave,
                  'this secret',
                  emergencyOutcome.result.stillMayHave.complete
                )}
              </p>
            )}
            {emergencyOutcome.result.stoppedTurns.turns.length > 0 ||
            emergencyOutcome.result.stoppedTurns.hiddenCount > 0 ? (
              <p>Stopped: {formatHolderList(emergencyOutcome.result.stoppedTurns)}.</p>
            ) : null}
            {!emergencyOutcome.result.storedValueErased ? <p>{NOT_ERASED_NOTICE}</p> : null}
            <p>{BACKUP_COPY_NOTICE}</p>
            {emergencyOutcome.result.providerRevocationUrl ? (
              <p>Provider revocation page: {emergencyOutcome.result.providerRevocationUrl}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="accent" onPress={closeModal}>
              Done
            </Button>
          </DialogFooter>
        </Dialog>
      ) : target ? (
        <Dialog
          title={
            target.kind === 'grant'
              ? 'Withdraw grant?'
              : isAlreadyRevoked
                ? 'Withdrawn credential'
                : 'Withdraw credential?'
          }
        >
          <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">
            <p>{target.label}</p>
            <p>
              {isAlreadyRevoked
                ? `OpenKit already gives ${target.secretKind ?? 'this credential'} to nobody. You can inspect remaining holders or run emergency withdrawal to stop Workers that still hold the value.`
                : `OpenKit will give ${target.secretKind ?? 'this credential'} to nobody.`}
            </p>
            {reviewed ? withdrawalStatus(reviewed, state, true) : null}
            {preview.isPending ? (
              <p>Checking which Workers currently use this credential…</p>
            ) : preview.isError ? (
              <InlineAlert
                message={
                  preview.error instanceof ApiCallError &&
                  (preview.error.status === 401 || preview.error.status === 403)
                    ? 'Access denied. You do not have permission to inspect holders or withdraw this credential.'
                    : 'Could not load which Workers hold this credential. You can still withdraw or use emergency withdrawal.'
                }
              />
            ) : previewData ? (
              <>
                {previewData.workersWithValue.shownToPerson ? (
                  <p>{SHOWN_TO_PERSON_NOTICE}</p>
                ) : null}
                {previewData.workersUsingThroughOpenKit.complete ? (
                  <p>
                    {previewMediatedCount}{' '}
                    {previewMediatedCount === 1 ? 'Worker goes' : 'Workers go'} on without it.
                  </p>
                ) : (
                  <InlineAlert message="Could not read every record for Workers using this credential through OpenKit." />
                )}
                {previewData.workersWithValue.programs?.length ? (
                  <p>
                    Workers and programs with the value —{' '}
                    {formatHolderList(previewData.workersWithValue)}.
                    {previewData.workersWithValue.complete ? null : ' The list is incomplete.'}
                  </p>
                ) : previewData.workersWithValue.complete ? (
                  <p>
                    {previewValueCount}{' '}
                    {previewValueCount === 1
                      ? 'Worker already has the value and keeps it until its current Turn ends.'
                      : 'Workers already have the value and keep it until their current Turn ends.'}
                    {formatHolderList(previewData.workersWithValue)
                      ? ` (${formatHolderList(previewData.workersWithValue)})`
                      : ''}
                  </p>
                ) : (
                  <InlineAlert
                    message={`This list of Workers holding the value is incomplete because OpenKit could not read every record.${formatHolderList(previewData.workersWithValue) ? ` Known holders: ${formatHolderList(previewData.workersWithValue)}.` : ''}`}
                  />
                )}
                {previewData.affectedAgentsAndTools.length > 0 ? (
                  <p>
                    Cannot start or cannot be called until they get another grant:{' '}
                    {previewData.affectedAgentsAndTools.map((item) => item.name).join(', ')}.
                  </p>
                ) : null}
                {previewData.filesImpact.hasUncollectedOrActiveValueHolders ? (
                  <p>
                    {previewData.filesImpact.summary} To save this work, wait until these Workers
                    have ended and their files are here.
                  </p>
                ) : null}
                {target.kind === 'secret' ? <p>{BACKUP_COPY_NOTICE}</p> : null}
                {previewData.providerRevocationUrl ? (
                  <p>Provider revocation page: {previewData.providerRevocationUrl}</p>
                ) : null}
              </>
            ) : null}
            {target.kind === 'secret' && (leakedMode || isAlreadyRevoked) ? (
              <div className="flex flex-col gap-2 border-t border-separator pt-2">
                {!isAlreadyRevoked ? (
                  <p>
                    If you can get a new value from the provider, replacing the value keeps grants
                    and Agents working while you invalidate the old value at the provider.
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {!isAlreadyRevoked && canRotate && onRotate && target.status === 'active' ? (
                    <Button
                      variant="secondary"
                      isDisabled={busy}
                      onPress={() => {
                        const id = target.id;
                        closeModal();
                        onRotate(id);
                      }}
                    >
                      Replace the value instead
                    </Button>
                  ) : null}
                  <Button
                    variant="negative"
                    isDisabled={busy || !emergency?.send}
                    onPress={() => void emergency?.send?.()}
                  >
                    {emergencyButtonLabel}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="secondary" onPress={closeModal}>
              {busy || isAlreadyRevoked ? 'Close' : 'Cancel'}
            </Button>
            {target.kind === 'secret' && !leakedMode && !isAlreadyRevoked ? (
              <Button variant="secondary" isDisabled={busy} onPress={() => setLeakedMode(true)}>
                It may have leaked
              </Button>
            ) : null}
            {!isAlreadyRevoked ? (
              <Button
                variant="accent"
                isDisabled={busy || !ordinary?.send}
                onPress={() => void ordinary?.send?.()}
              >
                {target.kind === 'secret' ? 'Withdraw' : 'Withdraw grant'}
              </Button>
            ) : null}
          </DialogFooter>
        </Dialog>
      ) : null}
    </Modal>
  );
  return (
    <>
      {changes
        .read()
        .filter((s) => s.home === home && s.key !== key && (held(s) || changes.forms.retryRead(s)))
        .map((s) => {
          if (s.phase === 'confirmed')
            return <ChangeStatus key={s.requestId} changes={changes} state={s} />;
          const item = s.context as VaultWithdrawalTarget;
          const listed =
            item.kind === 'grant'
              ? inventory?.grants.some((g) => g.grantId === item.id)
              : inventory?.references.some((r) => r.referenceId === item.id);
          return listed ? null : withdrawalStatus(item, s);
        })}
      {dialog}
    </>
  );
}

// Keep the reviewed target visible even when the inventory no longer offers a withdrawal.
function WithdrawalStatus({
  changes,
  ordinaryKey,
  emergencyKey,
  target,
  state,
  refresh,
  ordinary,
  emergency,
}: {
  changes: ReturnType<typeof useSentChanges>;
  ordinaryKey: string | undefined;
  emergencyKey: string | undefined;
  target: VaultWithdrawalTarget;
  state: ChangeSnapshot | undefined;
  refresh: () => unknown;
  ordinary: (message: string) => void;
  emergency: (outcome: EmergencyOutcome) => void;
}) {
  const completed = (
    _: ChangeSnapshot,
    result?: OperationOutput<'vault.grant-revoke'> | OperationOutput<'vault.secret-revoke'>
  ) => {
    if (result) ordinary(formatOrdinaryWithdrawalStatus(result));
  };
  const key = held(state) ? state?.key : undefined;
  useChangeResult(changes, key ?? ordinaryKey, 'vault.secret-revoke', completed);
  useChangeResult(changes, key ?? ordinaryKey, 'vault.grant-revoke', completed);
  useChangeResult(changes, key ?? emergencyKey, 'vault.secret-emergency-revoke', (_, result) => {
    if (result) emergency({ referenceId: target.id, label: target.label, result });
  });
  return (
    <ChangeStatus
      changes={changes}
      state={state}
      refresh={refresh}
      refused={
        <InlineAlert
          message={
            state?.code === 'human_session_required'
              ? 'Emergency withdrawal requires a signed-in human session.'
              : state?.status === 401 || state?.status === 403
                ? 'Access denied. You do not have permission to withdraw this credential.'
                : 'The withdrawal request was refused. Refresh inventory and check the credential status before trying again.'
          }
        />
      }
      current={
        <>
          <p>{target.label}</p>
          {state?.code === 'recovery_required' ? (
            <p>
              The {target.kind === 'grant' ? 'grant' : 'credential'} is withdrawn. A later step is
              not finished. Send the same again to finish it.
            </p>
          ) : null}
        </>
      }
    />
  );
}

function withdrawalState(
  changes: ReturnType<typeof useSentChanges>,
  home: string,
  kind: VaultWithdrawalTarget['kind'],
  id: string
) {
  return changes.read().findLast((s) => {
    const item = s.context as VaultWithdrawalTarget | undefined;
    return s.home === home && item?.kind === kind && item.id === id;
  });
}
type Withdrawal = {
  workspaceId: string;
  inventoryName: 'vault' | 'vault-secrets';
  item: VaultWithdrawalTarget;
  preview: string;
};
const withdrawal = {
  identity: ({ workspaceId, item, preview }: Withdrawal) => [
    changeKey('withdrawal', workspaceId),
    item.kind,
    item.id,
    preview,
  ],
  home: ({ workspaceId }: Withdrawal) => changeKey('withdrawal', workspaceId),
  things: ({ workspaceId, item }: Withdrawal) => [['withdrawal', workspaceId, item.kind, item.id]],
  context: ({ item }: Withdrawal) => item,
  labels: {},
  refresh: (cache: QueryClient, { workspaceId, inventoryName }: Withdrawal) =>
    Promise.all([
      readProjection(cache, ['settings', inventoryName, workspaceId]),
      cache.invalidateQueries({
        queryKey: ['settings', inventoryName === 'vault' ? 'vault-secrets' : 'vault', workspaceId],
      }),
    ]),
};
const defineWithdrawal = defineForm<Withdrawal, Record<never, never>, string | undefined>();
const withdrawSecret = defineWithdrawal({
  ...withdrawal,
  id: 'vault.secret-revoke',
  operation: 'vault.secret-revoke',
  words: 'the credential was withdrawn',
  input: ({ workspaceId, item }) => ({ workspaceId, referenceId: item.id }),
});
const emergencyWithdrawal = defineWithdrawal({
  ...withdrawal,
  id: 'vault.secret-emergency-revoke',
  operation: 'vault.secret-emergency-revoke',
  words: 'the emergency withdrawal was completed',
  input: ({ workspaceId, item }) => ({ workspaceId, referenceId: item.id }),
});
const withdrawGrant = defineWithdrawal({
  ...withdrawal,
  id: 'vault.grant-revoke',
  operation: 'vault.grant-revoke',
  words: 'the grant was withdrawn',
  input: ({ workspaceId, item }) => ({ workspaceId, grantId: item.id }),
});

export function useWithdrawalNotice(
  workspaceId: string | null | undefined,
  open: (item: VaultWithdrawalTarget) => void
) {
  const changes = useSentChanges(useCoreClient());
  return (kind: VaultWithdrawalTarget['kind'], id: string) => {
    const state = withdrawalState(changes, changeKey('withdrawal', workspaceId), kind, id);
    if (!state?.context || !held(state)) return null;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p>
          {state.code === 'recovery_required'
            ? kind === 'grant'
              ? 'The grant is withdrawn. A later step is not finished.'
              : 'The credential is withdrawn. A later step is not finished.'
            : 'Withdrawal not confirmed'}
        </p>
        <Button
          size="sm"
          variant="secondary"
          onPress={() => open(state.context as VaultWithdrawalTarget)}
        >
          View withdrawal
        </Button>
      </div>
    );
  };
}
