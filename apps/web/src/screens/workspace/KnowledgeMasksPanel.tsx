import type { SuppressionConfirmationDetails } from '@openkit/app-api-schemas';
import { createRequestId } from '@openkit/core-client';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Checkbox, CheckboxGroup } from 'react-aria-components';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  Eyebrow,
  InlineAlert,
  Modal,
  TextField,
} from '../../primitives';
import {
  type KnowledgeNotebookPage,
  knowledgeActionErrorMessage,
  type MaskKnowledgePageCommand,
  parseSuppressionConfirmation,
  type RestoreKnowledgeNotebookCommand,
  type UnmaskKnowledgePagesCommand,
  useMaskKnowledgePage,
  useRestoreKnowledgeNotebook,
  useUnmaskKnowledgePages,
  type WorkspaceNotebookMask,
  workspaceKeys,
} from './data';

async function refreshWorkspaceKnowledgeAfterSuppression(
  queryClient: QueryClient,
  workspaceId: string
): Promise<boolean> {
  const keys = [
    workspaceKeys.knowledge(workspaceId),
    workspaceKeys.knowledgeMasks(workspaceId),
    workspaceKeys.knowledgeIndexes(workspaceId),
    workspaceKeys.attention(workspaceId),
  ] as const;
  await Promise.allSettled(keys.map((queryKey) => queryClient.refetchQueries({ queryKey })));
  return (
    queryClient.getQueryState(workspaceKeys.knowledge(workspaceId))?.status === 'success' &&
    queryClient.getQueryState(workspaceKeys.knowledgeMasks(workspaceId))?.status === 'success'
  );
}

/**
 * Two-step administrator mask dialog: requests Core's `cascade_confirmation_required` impact
 * preview (`affected` links and `A-KNW-30` quoted-text notice) before sending the confirmed mask.
 */
export function MaskKnowledgePageModal({
  workspaceId,
  page,
  pageTitle,
  baseRevision,
  blocked,
  isOpen,
  onOpenChange,
  onMasked,
}: {
  workspaceId: string | null;
  page: KnowledgeNotebookPage | null;
  pageTitle: string;
  baseRevision: string | null;
  blocked: boolean;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onMasked: (pageId: string) => void;
}) {
  const queryClient = useQueryClient();
  const mask = useMaskKnowledgePage();
  const [reason, setReason] = useState('');
  const [confirmation, setConfirmation] = useState<SuppressionConfirmationDetails | null>(null);
  const [confirmCommand, setConfirmCommand] = useState<MaskKnowledgePageCommand | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refetchFailed, setRefetchFailed] = useState(false);

  const scopeKey = `${workspaceId ?? ''}:${page?.id ?? ''}:${isOpen ? '1' : '0'}`;
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);
  useEffect(() => {
    if (lastScopeKey === scopeKey) return;
    setLastScopeKey(scopeKey);
    setReason('');
    setConfirmation(null);
    setConfirmCommand(null);
    setErrorMessage(null);
    setRefetchFailed(false);
    mask.reset();
  }, [lastScopeKey, mask, scopeKey]);

  const trimmedReason = reason.trim();
  const busy = blocked || mask.isPending;

  async function requestImpactPreview() {
    if (!workspaceId || !page || !baseRevision || !trimmedReason || busy) return;
    setErrorMessage(null);
    setRefetchFailed(false);
    const command: MaskKnowledgePageCommand = {
      workspaceId,
      input: {
        requestId: createRequestId(),
        pageId: page.id,
        baseRevision,
        reason: trimmedReason,
      },
    };
    try {
      await mask.mutateAsync(command);
      const refreshed = await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
      if (refreshed) {
        onMasked(page.id);
        onOpenChange(false);
      } else {
        setRefetchFailed(true);
      }
    } catch (error) {
      const details = parseSuppressionConfirmation(error);
      if (details) {
        setConfirmation(details);
        setConfirmCommand({
          workspaceId,
          input: {
            requestId: createRequestId(),
            pageId: page.id,
            baseRevision,
            reason: trimmedReason,
            confirmationDigest: details.confirmationDigest,
          },
        });
        return;
      }
      setErrorMessage(knowledgeActionErrorMessage(error, "Couldn't preview mask impact."));
    }
  }

  async function submitConfirmedMask(command = confirmCommand) {
    if (!workspaceId || !page || !command || busy) return;
    setErrorMessage(null);
    setRefetchFailed(false);
    try {
      await mask.mutateAsync(command);
      const refreshed = await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
      if (refreshed) {
        onMasked(page.id);
        onOpenChange(false);
      } else {
        setRefetchFailed(true);
      }
    } catch (error) {
      const updated = parseSuppressionConfirmation(error);
      if (updated) {
        setConfirmation(updated);
        setConfirmCommand({
          workspaceId,
          input: {
            requestId: createRequestId(),
            pageId: page.id,
            baseRevision: command.input.baseRevision,
            reason: command.input.reason,
            confirmationDigest: updated.confirmationDigest,
          },
        });
        setErrorMessage('The page impact changed. Review the updated impact before confirming.');
        return;
      }
      setErrorMessage(knowledgeActionErrorMessage(error, "Couldn't mask that page."));
    }
  }

  async function retryRefresh() {
    if (!workspaceId || !page) return;
    const refreshed = await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
    if (refreshed) {
      setRefetchFailed(false);
      onMasked(page.id);
      onOpenChange(false);
    }
  }

  return (
    <Modal isOpen={isOpen && Boolean(page)} onOpenChange={onOpenChange}>
      <Dialog title={page ? `Mask ${pageTitle}` : 'Mask page'}>
        {!confirmation ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-fg-muted">
              Masking hides this page from reads, search, and agents across this Workspace until an
              administrator lifts the mask.
            </p>
            <TextField
              label="Reason"
              value={reason}
              onChange={setReason}
              isDisabled={busy}
              maxLength={1000}
            />
            {errorMessage ? <InlineAlert message={errorMessage} /> : null}
            <DialogFooter>
              <Button
                variant="secondary"
                isDisabled={mask.isPending}
                onPress={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                variant="negative"
                isDisabled={busy || !trimmedReason || !baseRevision}
                onPress={() => void requestImpactPreview()}
              >
                Review mask impact
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-fg">
              Review what masking <span className="font-semibold">{page?.id ?? pageTitle}</span>{' '}
              affects before confirming.
            </p>
            <div className="flex flex-col gap-1 rounded border border-separator p-3 text-sm text-fg">
              {confirmation.affected.citingPageIds.length > 0 ? (
                <p>Pages citing this page: {confirmation.affected.citingPageIds.join(', ')}</p>
              ) : (
                <p>No other pages cite this page.</p>
              )}
              <p>
                Overview entries removed: {confirmation.affected.overviewEntriesRemoved}. Log
                entries removed: {confirmation.affected.logEntriesRemoved}.
              </p>
              <p className="font-medium text-fg-strong">{confirmation.notice}</p>
            </div>
            {errorMessage ? (
              <InlineAlert
                message={errorMessage}
                onRetry={
                  confirmCommand ? () => void submitConfirmedMask(confirmCommand) : undefined
                }
              />
            ) : null}
            {refetchFailed ? (
              <InlineAlert
                message="The page was masked, but refreshing the notebook failed."
                onRetry={() => void retryRefresh()}
              />
            ) : null}
            <DialogFooter>
              <Button
                variant="secondary"
                isDisabled={mask.isPending}
                onPress={() => {
                  setConfirmation(null);
                  setConfirmCommand(null);
                  setErrorMessage(null);
                }}
              >
                Back
              </Button>
              <Button
                variant="negative"
                isDisabled={busy || !confirmCommand}
                onPress={() => void submitConfirmedMask()}
              >
                Confirm mask
              </Button>
            </DialogFooter>
          </div>
        )}
      </Dialog>
    </Modal>
  );
}

interface PendingRestoreBatch {
  readonly workspaceId: string;
  readonly baseRevision: string;
  readonly groups: readonly {
    readonly fromRevision: string;
    readonly pageIds: readonly string[];
  }[];
  readonly totalPages: number;
}

/**
 * Administrator list of active Workspace Knowledge masks with metadata only (no page text or
 * titles), bulk unmasking, and one-button unmask-and-restore from each mask's `lastRevision`.
 */
export function KnowledgeMasksPanel({
  workspaceId,
  notebookRevision,
  masks,
  blocked,
}: {
  workspaceId: string;
  notebookRevision: string | null;
  masks: readonly WorkspaceNotebookMask[];
  blocked: boolean;
}) {
  const queryClient = useQueryClient();
  const unmask = useUnmaskKnowledgePages();
  const restore = useRestoreKnowledgeNotebook();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<PendingRestoreBatch | null>(null);

  const activeMasks = masks.filter((entry) => entry.liftedAt === null);
  const activeIdSet = new Set(activeMasks.map((entry) => entry.pageId));
  const chosenIds = selectedIds.filter((id) => activeIdSet.has(id));
  const chosenMasks = activeMasks.filter((entry) => chosenIds.includes(entry.pageId));

  const busy = blocked || unmask.isPending || restore.isPending;

  async function runRestoreGroups(batch: PendingRestoreBatch) {
    let currentRevision = batch.baseRevision;
    for (let index = 0; index < batch.groups.length; index++) {
      const group = batch.groups[index]!;
      const command: RestoreKnowledgeNotebookCommand = {
        workspaceId: batch.workspaceId,
        input: {
          requestId: createRequestId(),
          baseRevision: currentRevision,
          fromRevision: group.fromRevision,
          pageIds: [...group.pageIds],
          summary:
            group.pageIds.length === 1
              ? `Restore unmasked page ${group.pageIds[0]}`
              : `Restore ${group.pageIds.length} unmasked pages`,
        },
      };
      try {
        const result = await restore.mutateAsync(command);
        currentRevision = result.notebookRevision;
      } catch (error) {
        setPendingRestore({
          workspaceId: batch.workspaceId,
          baseRevision: currentRevision,
          groups: batch.groups.slice(index),
          totalPages: batch.totalPages,
        });
        setErrorMessage(
          knowledgeActionErrorMessage(
            error,
            'Masks were lifted, but restoring the pages failed. Try restoring again.'
          )
        );
        await refreshWorkspaceKnowledgeAfterSuppression(queryClient, batch.workspaceId);
        return;
      }
    }
    setPendingRestore(null);
    setSelectedIds([]);
    await refreshWorkspaceKnowledgeAfterSuppression(queryClient, batch.workspaceId);
    setStatusMessage(
      batch.totalPages === 1
        ? 'Unmasked and restored 1 page.'
        : `Unmasked and restored ${batch.totalPages} pages.`
    );
  }

  async function handleUnmaskOnly() {
    if (busy || chosenMasks.length === 0) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setPendingRestore(null);
    const command: UnmaskKnowledgePagesCommand = {
      workspaceId,
      input: {
        requestId: createRequestId(),
        pageIds: chosenMasks.map((entry) => entry.pageId),
      },
    };
    try {
      const result = await unmask.mutateAsync(command);
      setSelectedIds([]);
      await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
      setStatusMessage(
        result.lifted.length === 1 ? 'Unmasked 1 page.' : `Unmasked ${result.lifted.length} pages.`
      );
    } catch (error) {
      setErrorMessage(knowledgeActionErrorMessage(error, "Couldn't lift the selected masks."));
    }
  }

  async function handleUnmaskAndRestore() {
    if (busy || chosenMasks.length === 0 || !notebookRevision) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setPendingRestore(null);
    const orderedMasks = [...chosenMasks];
    const groupsByRevision = new Map<string, string[]>();
    for (const entry of orderedMasks) {
      const list = groupsByRevision.get(entry.lastRevision) ?? [];
      list.push(entry.pageId);
      groupsByRevision.set(entry.lastRevision, list);
    }
    const groups = [...groupsByRevision.entries()].map(([fromRevision, pageIds]) => ({
      fromRevision,
      pageIds,
    }));
    const command: UnmaskKnowledgePagesCommand = {
      workspaceId,
      input: {
        requestId: createRequestId(),
        pageIds: orderedMasks.map((entry) => entry.pageId),
      },
    };
    let lifted: readonly WorkspaceNotebookMask[];
    try {
      const response = await unmask.mutateAsync(command);
      lifted = response.lifted;
    } catch (error) {
      setErrorMessage(knowledgeActionErrorMessage(error, "Couldn't lift the selected masks."));
      return;
    }
    const liftedGroupsByRevision = new Map<string, string[]>();
    for (const entry of lifted.length > 0 ? lifted : orderedMasks) {
      const list = liftedGroupsByRevision.get(entry.lastRevision) ?? [];
      list.push(entry.pageId);
      liftedGroupsByRevision.set(entry.lastRevision, list);
    }
    const groupsToRestore = [...liftedGroupsByRevision.entries()].map(
      ([fromRevision, pageIds]) => ({
        fromRevision,
        pageIds,
      })
    );
    await runRestoreGroups({
      workspaceId,
      baseRevision: notebookRevision,
      groups: groupsToRestore.length > 0 ? groupsToRestore : groups,
      totalPages: lifted.length > 0 ? lifted.length : orderedMasks.length,
    });
  }

  if (activeMasks.length === 0 && !statusMessage && !errorMessage && !pendingRestore) {
    return null;
  }

  return (
    <section aria-label="Masked pages" className="flex flex-col gap-2">
      <Eyebrow>Masked pages</Eyebrow>
      {statusMessage ? (
        <p role="status" className="text-sm text-fg">
          {statusMessage}
        </p>
      ) : null}
      {errorMessage ? (
        <InlineAlert
          message={errorMessage}
          action={
            pendingRestore ? (
              <ActionButton
                size="sm"
                isDisabled={busy}
                onPress={() => void runRestoreGroups(pendingRestore)}
              >
                Retry restore
              </ActionButton>
            ) : undefined
          }
        />
      ) : null}
      {activeMasks.length > 0 ? (
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-fg-muted">
              {activeMasks.length} active {activeMasks.length === 1 ? 'mask' : 'masks'}
            </p>
            <div className="flex gap-2">
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={busy || chosenIds.length === activeMasks.length}
                onPress={() => setSelectedIds(activeMasks.map((entry) => entry.pageId))}
              >
                Select all
              </ActionButton>
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={busy || chosenIds.length === 0}
                onPress={() => setSelectedIds([])}
              >
                Clear selection
              </ActionButton>
            </div>
          </div>
          <CheckboxGroup
            aria-label="Masked notebook pages"
            value={chosenIds}
            onChange={setSelectedIds}
            isDisabled={busy}
            className="flex flex-col gap-2"
          >
            {activeMasks.map((entry) => (
              <Checkbox
                key={entry.suppressionId}
                value={entry.pageId}
                className="flex items-start gap-2 rounded border border-separator p-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-semibold text-fg-strong">{entry.pageId}</span>
                  {entry.reason ? <span className="text-xs text-fg">{entry.reason}</span> : null}
                  <span className="text-xs text-fg-muted">
                    Masked {entry.createdAt} · Revision {entry.lastRevision.slice(0, 12)}
                  </span>
                </div>
              </Checkbox>
            ))}
          </CheckboxGroup>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              isDisabled={busy || chosenMasks.length === 0}
              onPress={() => void handleUnmaskOnly()}
            >
              Unmask selected
            </Button>
            <Button
              size="sm"
              variant="primary"
              isDisabled={busy || chosenMasks.length === 0 || !notebookRevision}
              onPress={() => void handleUnmaskAndRestore()}
            >
              Unmask and restore
            </Button>
          </div>
        </Card>
      ) : null}
    </section>
  );
}
