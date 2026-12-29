import type { SuppressionConfirmationDetails } from '@openkit/app-api-schemas';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  TextField as AriaTextField,
  Checkbox,
  CheckboxGroup,
  Label,
  TextArea,
} from 'react-aria-components';
import { useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  Eyebrow,
  InlineAlert,
  Modal,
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

/** Formats one mask timestamp to match other Workspace rows while retaining the ISO timestamp in `dateTime`. */
function MaskTimestamp({ value }: { readonly value: string }) {
  return (
    <time dateTime={value} title={value}>
      {new Date(value).toLocaleString(undefined, { timeZoneName: 'short' })}
    </time>
  );
}

/**
 * Two-step administrator mask dialog: requests Core's `cascade_confirmation_required` impact
 * preview (`affected` links and `A-KNW-30` quoted-text notice) before sending the confirmed mask.
 * Callers key this component by target page so opening another page starts from a clean state.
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
            <AriaTextField
              value={reason}
              onChange={setReason}
              isDisabled={busy}
              maxLength={1000}
              className="flex flex-col gap-1"
            >
              <Label className="ok-field-label text-fg-muted">Reason</Label>
              <TextArea
                rows={3}
                className="min-h-20 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
              />
            </AriaTextField>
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
              Review what masking <span className="font-bold">{page?.id ?? pageTitle}</span> affects
              before confirming.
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

interface RestoreGroup {
  readonly fromRevision: string;
  readonly pageIds: readonly string[];
}

interface PendingRestoreBatch {
  readonly workspaceId: string;
  readonly activeCommand: RestoreKnowledgeNotebookCommand;
  readonly remainingGroups: readonly RestoreGroup[];
  readonly successMessage: string;
  readonly failureMessage: string;
}

interface PendingUnmaskCommand {
  readonly mode: 'only' | 'and-restore';
  readonly command: UnmaskKnowledgePagesCommand;
}

function buildRestoreCommand(
  workspaceId: string,
  baseRevision: string,
  group: RestoreGroup
): RestoreKnowledgeNotebookCommand {
  return {
    workspaceId,
    input: {
      requestId: createRequestId(),
      baseRevision,
      fromRevision: group.fromRevision,
      pageIds: [...group.pageIds],
      summary:
        group.pageIds.length === 1
          ? `Restore unmasked page ${group.pageIds[0]}`
          : `Restore ${group.pageIds.length} unmasked pages`,
    },
  };
}

function groupMasksByLastRevision(masks: readonly WorkspaceNotebookMask[]): RestoreGroup[] {
  const groupsByRevision = new Map<string, string[]>();
  for (const entry of masks) {
    const list = groupsByRevision.get(entry.lastRevision) ?? [];
    list.push(entry.pageId);
    groupsByRevision.set(entry.lastRevision, list);
  }
  return [...groupsByRevision.entries()].map(([fromRevision, pageIds]) => ({
    fromRevision,
    pageIds,
  }));
}

/**
 * Administrator list of active Workspace Knowledge masks with metadata only (no page text or
 * titles), bulk unmasking, one-button unmask-and-restore from each mask's `lastRevision`, and
 * direct restore for recently unmasked pages not yet back in the notebook.
 */
export function KnowledgeMasksPanel({
  workspaceId,
  notebookRevision,
  masks,
  livePageIds,
  blocked,
}: {
  workspaceId: string;
  notebookRevision: string | null;
  masks: readonly WorkspaceNotebookMask[];
  livePageIds: ReadonlySet<string>;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const unmask = useUnmaskKnowledgePages();
  const restore = useRestoreKnowledgeNotebook();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingUnmask, setPendingUnmask] = useState<PendingUnmaskCommand | null>(null);
  const [pendingRestore, setPendingRestore] = useState<PendingRestoreBatch | null>(null);

  const activeMasks = masks.filter((entry) => entry.liftedAt === null);
  const activeIdSet = new Set(activeMasks.map((entry) => entry.pageId));
  const chosenIds = selectedIds.filter((id) => activeIdSet.has(id));
  const chosenMasks = activeMasks.filter((entry) => chosenIds.includes(entry.pageId));

  // Keep the most recent lifted record for each absent page so administrators always have a way back.
  const restorableByPageId = new Map<string, WorkspaceNotebookMask>();
  for (const entry of masks) {
    if (entry.liftedAt === null || activeIdSet.has(entry.pageId) || livePageIds.has(entry.pageId)) {
      continue;
    }
    const existing = restorableByPageId.get(entry.pageId);
    if (!existing || (existing.liftedAt ?? '') < entry.liftedAt) {
      restorableByPageId.set(entry.pageId, entry);
    }
  }
  const restorableLiftedMasks = [...restorableByPageId.values()];

  const busy = blocked || unmask.isPending || restore.isPending;

  function updateSelection(next: string[]) {
    setSelectedIds(next);
    setPendingUnmask(null);
  }

  /**
   * Executes a sequence of restore commands, preserving the exact `activeCommand` (same
   * `requestId` and `baseRevision`) across unknown failures so idempotent replay recovers lost
   * answers, and inspecting live notebook state on `409 conflict` so pages already restored count
   * as done while remaining pages continue from the current revision.
   */
  async function runRestoreBatch(initialBatch: PendingRestoreBatch) {
    let command: RestoreKnowledgeNotebookCommand = initialBatch.activeCommand;
    const remaining = [...initialBatch.remainingGroups];
    let rebasedCurrentGroup = false;

    while (true) {
      try {
        const result = await restore.mutateAsync(command);
        const nextGroup = remaining.shift();
        if (!nextGroup) {
          setPendingRestore(null);
          setSelectedIds([]);
          await refreshWorkspaceKnowledgeAfterSuppression(queryClient, initialBatch.workspaceId);
          setStatusMessage(initialBatch.successMessage);
          return;
        }
        command = buildRestoreCommand(initialBatch.workspaceId, result.notebookRevision, nextGroup);
        rebasedCurrentGroup = false;
      } catch (error) {
        if (error instanceof ApiCallError && error.status === 409 && error.code === 'conflict') {
          try {
            const live = await client.operations['knowledge.notebook.list']({
              workspaceId: initialBatch.workspaceId,
            });
            const presentIds = new Set(live.pages.map((page) => page.id));
            const stillMissing = command.input.pageIds.filter((id) => !presentIds.has(id));
            if (stillMissing.length === 0) {
              const nextGroup = remaining.shift();
              if (!nextGroup) {
                setPendingRestore(null);
                setSelectedIds([]);
                await refreshWorkspaceKnowledgeAfterSuppression(
                  queryClient,
                  initialBatch.workspaceId
                );
                setStatusMessage(initialBatch.successMessage);
                return;
              }
              command = buildRestoreCommand(
                initialBatch.workspaceId,
                live.notebookRevision,
                nextGroup
              );
              rebasedCurrentGroup = false;
              continue;
            }
            if (!rebasedCurrentGroup && live.notebookRevision !== command.input.baseRevision) {
              command = buildRestoreCommand(initialBatch.workspaceId, live.notebookRevision, {
                fromRevision: command.input.fromRevision,
                pageIds: stillMissing,
              });
              rebasedCurrentGroup = true;
              continue;
            }
            command = buildRestoreCommand(initialBatch.workspaceId, live.notebookRevision, {
              fromRevision: command.input.fromRevision,
              pageIds: stillMissing,
            });
          } catch {
            // Live inspection failed; keep the exact command for explicit retry.
          }
        }
        setPendingRestore({
          workspaceId: initialBatch.workspaceId,
          activeCommand: command,
          remainingGroups: remaining,
          successMessage: initialBatch.successMessage,
          failureMessage: initialBatch.failureMessage,
        });
        setErrorMessage(knowledgeActionErrorMessage(error, initialBatch.failureMessage));
        await refreshWorkspaceKnowledgeAfterSuppression(queryClient, initialBatch.workspaceId);
        return;
      }
    }
  }

  async function executeUnmask(pending: PendingUnmaskCommand) {
    if (busy) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setPendingRestore(null);
    let lifted: readonly WorkspaceNotebookMask[];
    try {
      const response = await unmask.mutateAsync(pending.command);
      lifted = response.lifted;
    } catch (error) {
      setPendingUnmask(pending);
      setErrorMessage(knowledgeActionErrorMessage(error, "Couldn't lift the selected masks."));
      return;
    }
    setPendingUnmask(null);
    if (pending.mode === 'only') {
      setSelectedIds([]);
      await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
      setStatusMessage(
        lifted.length === 1
          ? 'Unmasked 1 page. Restore it below or from Notebook history to return it to the notebook.'
          : `Unmasked ${lifted.length} pages. Restore them below or from Notebook history to return them to the notebook.`
      );
      return;
    }
    const groups = groupMasksByLastRevision(lifted);
    if (groups.length === 0 || !notebookRevision) {
      setSelectedIds([]);
      await refreshWorkspaceKnowledgeAfterSuppression(queryClient, workspaceId);
      setStatusMessage(
        lifted.length === 1 ? 'Unmasked 1 page.' : `Unmasked ${lifted.length} pages.`
      );
      return;
    }
    const [firstGroup, ...remainingGroups] = groups;
    await runRestoreBatch({
      workspaceId,
      activeCommand: buildRestoreCommand(workspaceId, notebookRevision, firstGroup!),
      remainingGroups,
      successMessage:
        lifted.length === 1
          ? 'Unmasked and restored 1 page.'
          : `Unmasked and restored ${lifted.length} pages.`,
      failureMessage: 'Masks were lifted, but restoring the pages failed. Try restoring again.',
    });
  }

  async function handleUnmaskOnly() {
    if (busy || chosenMasks.length === 0) return;
    await executeUnmask({
      mode: 'only',
      command: {
        workspaceId,
        input: {
          requestId: createRequestId(),
          pageIds: chosenMasks.map((entry) => entry.pageId),
        },
      },
    });
  }

  async function handleUnmaskAndRestore() {
    if (busy || chosenMasks.length === 0 || !notebookRevision) return;
    await executeUnmask({
      mode: 'and-restore',
      command: {
        workspaceId,
        input: {
          requestId: createRequestId(),
          pageIds: chosenMasks.map((entry) => entry.pageId),
        },
      },
    });
  }

  async function handleRestoreLifted(entry: WorkspaceNotebookMask) {
    if (busy || !notebookRevision) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setPendingUnmask(null);
    await runRestoreBatch({
      workspaceId,
      activeCommand: buildRestoreCommand(workspaceId, notebookRevision, {
        fromRevision: entry.lastRevision,
        pageIds: [entry.pageId],
      }),
      remainingGroups: [],
      successMessage: `Restored ${entry.pageId}.`,
      failureMessage: `Couldn't restore ${entry.pageId}. Try restoring again.`,
    });
  }

  if (
    activeMasks.length === 0 &&
    restorableLiftedMasks.length === 0 &&
    !statusMessage &&
    !errorMessage &&
    !pendingUnmask &&
    !pendingRestore
  ) {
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
                onPress={() => void runRestoreBatch(pendingRestore)}
              >
                Retry restore
              </ActionButton>
            ) : pendingUnmask ? (
              <ActionButton
                size="sm"
                isDisabled={busy}
                onPress={() => void executeUnmask(pendingUnmask)}
              >
                Retry unmask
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
                onPress={() => updateSelection(activeMasks.map((entry) => entry.pageId))}
              >
                Select all
              </ActionButton>
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={busy || chosenIds.length === 0}
                onPress={() => updateSelection([])}
              >
                Clear selection
              </ActionButton>
            </div>
          </div>
          <CheckboxGroup
            aria-label="Masked notebook pages"
            value={chosenIds}
            onChange={updateSelection}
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
                  <span className="text-sm font-bold text-fg-strong">{entry.pageId}</span>
                  {entry.reason ? <span className="text-xs text-fg">{entry.reason}</span> : null}
                  <span className="text-xs text-fg-muted">
                    Masked by {entry.actorId} · <MaskTimestamp value={entry.createdAt} /> · Revision{' '}
                    {entry.lastRevision.slice(0, 12)}
                  </span>
                </div>
              </Checkbox>
            ))}
          </CheckboxGroup>
          <p className="text-xs text-fg-muted">
            Unmask selected lifts the mask without putting the page back in the notebook.
          </p>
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
      {restorableLiftedMasks.length > 0 ? (
        <Card className="flex flex-col gap-2">
          <p className="text-xs font-medium text-fg-muted">
            Unmasked (not in notebook) — Restore brings back the text from before the mask.
          </p>
          <ul className="flex flex-col gap-2">
            {restorableLiftedMasks.map((entry) => (
              <li
                key={entry.suppressionId}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-separator p-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-bold text-fg-strong">{entry.pageId}</span>
                  <span className="text-xs text-fg-muted">
                    Unmasked by {entry.liftedBy ?? entry.actorId} ·{' '}
                    <MaskTimestamp value={entry.liftedAt ?? entry.createdAt} /> · Revision{' '}
                    {entry.lastRevision.slice(0, 12)}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Restore ${entry.pageId}`}
                  isDisabled={busy || !notebookRevision}
                  onPress={() => void handleRestoreLifted(entry)}
                >
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </section>
  );
}
