import type { SuppressionConfirmationDetails } from '@openkit/app-api-schemas';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { Checkbox, CheckboxGroup } from 'react-aria-components';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { type ChangeSnapshot, held, useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  Eyebrow,
  InlineAlert,
  Modal,
  TextAreaField,
} from '../../primitives';
import {
  type KnowledgeNotebookPage,
  type LiftedPages,
  notebookPage,
  pageHome,
  parseSuppressionConfirmation,
  type RestoreGroup,
  refreshPublishedNotebook,
  restoreNotebook,
  type WorkspaceNotebookMask,
  workspaceKeys,
} from './data';

// Unmask returns the complete lifted records. Publish only the exact
// suppression IDs, so a newer mask of the same page remains untouched.
function installLifted(
  cache: QueryClient,
  { workspaceId }: { workspaceId: string },
  { lifted }: { lifted: WorkspaceNotebookMask[] }
) {
  cache.setQueryData<{ masks: WorkspaceNotebookMask[] }>(
    workspaceKeys.knowledgeMasks(workspaceId),
    (current) =>
      current && {
        ...current,
        masks: current.masks.map(
          (mask) => lifted.find((row) => row.suppressionId === mask.suppressionId) ?? mask
        ),
      }
  );
}

function useLifetime() {
  const ref = useRef(new AbortController());
  useLayoutEffect(() => {
    const controller = new AbortController();
    ref.current = controller;
    return () => controller.abort();
  }, []);
  return ref;
}

const maskPage = defineForm<{ workspaceId: string; pageId: string }, { reason: string }, string>()({
  id: 'mask-page',
  operation: 'knowledge.notebook.mask',
  identity: (t) => [t.workspaceId, t.pageId],
  things: (t) => [['mask-page', t.workspaceId, t.pageId]],
  alsoBlocks: (t) => [notebookPage(t.workspaceId, t.pageId + '.md')],
  words: (t) => 'the mask was applied to ' + t.pageId,
  home: (t) => pageHome(t.workspaceId),
  labels: { reason: 'Reason' },
  refusal: "Couldn't mask that page.",
  input: (t, v, b) => ({
    workspaceId: t.workspaceId,
    pageId: t.pageId,
    baseRevision: b.revision,
    reason: v.reason.trim(),
  }),
  refresh: (cache, t) => refreshPublishedNotebook(cache, t.workspaceId),
});

const confirmMask = defineForm<
  { workspaceId: string; pageId: string; digest: string; reason: string },
  Record<never, never>,
  string
>()({
  id: 'confirm-mask',
  operation: 'knowledge.notebook.mask',
  identity: (t) => [t.workspaceId, t.pageId, t.digest],
  things: (t) => [['mask-page', t.workspaceId, t.pageId]],
  alsoBlocks: (t) => [notebookPage(t.workspaceId, t.pageId + '.md')],
  home: (t) => pageHome(t.workspaceId),
  words: (t) => 'the mask was applied to ' + t.pageId,
  labels: {},
  refusal: "Couldn't mask that page.",
  input: (t, _, base) => ({
    workspaceId: t.workspaceId,
    pageId: t.pageId,
    baseRevision: base.revision,
    reason: t.reason.trim(),
    confirmationDigest: t.digest,
  }),
  refresh: (cache, t) => refreshPublishedNotebook(cache, t.workspaceId),
});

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
 * The preview belongs to one reason, page and revision. Only the reason survives closing.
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
  const owner = useSentChanges(useCoreClient());
  const lifetime = useLifetime();
  const [review, setReview] = useState<{
    details: SuppressionConfirmationDetails;
    reason: string;
    revision: string;
    changed: boolean;
  }>();
  const target = { workspaceId: workspaceId ?? '', pageId: page?.id ?? '' };
  const current =
    workspaceId && page && baseRevision
      ? { values: { reason: '' }, revision: baseRevision }
      : undefined;
  const form = owner.forms.bind(maskPage, target, current, queryClient);
  const reason = form.values.reason ?? '';
  const confirmation =
    review?.reason === reason && review.revision === baseRevision ? review.details : undefined;
  const confirmedMask = confirmation
    ? owner.forms.bind(
        confirmMask,
        { ...target, digest: confirmation.confirmationDigest, reason },
        baseRevision ? { revision: baseRevision, values: {} } : undefined,
        queryClient
      )
    : undefined;
  const action = confirmedMask ?? form;
  const busy = blocked || !action.send;
  const waiting = held(form.by) ? form.by : action.state;
  function submit() {
    if (!page || !workspaceId || !baseRevision || !reason.trim() || busy) return;
    void action.send?.(undefined, {
      signal: lifetime.current.signal,
      confirmed: () => {
        form.discard();
        onMasked(page.id);
        onOpenChange(false);
      },
      refused(error) {
        const details = parseSuppressionConfirmation(error);
        setReview(
          details ? { details, revision: baseRevision, reason, changed: !!confirmation } : undefined
        );
      },
    });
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
            <TextAreaField
              label="Reason"
              value={reason}
              onChange={(reason) => {
                setReview(undefined);
                form.edit({ reason });
              }}
              isDisabled={blocked || !form.editable}
              maxLength={1000}
            />

            <DialogFooter>
              <Button
                variant="secondary"
                isDisabled={held(waiting)}
                onPress={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                variant="negative"
                isDisabled={busy || !reason.trim() || !baseRevision}
                onPress={submit}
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
            <p>Reason: {reason}</p>
            {review?.changed && (
              <InlineAlert message="The page impact changed. Review the updated impact before confirming." />
            )}
            <DialogFooter>
              <Button
                variant="secondary"
                isDisabled={held(waiting)}
                onPress={() => {
                  setReview(undefined);
                  owner.dismiss(form.key);
                }}
              >
                Back
              </Button>
              <Button variant="negative" isDisabled={busy} onPress={submit}>
                Confirm mask
              </Button>
            </DialogFooter>
          </div>
        )}
        <ChangeStatus
          changes={owner}
          state={waiting}
          refresh={action.refresh}
          refused={
            confirmation && waiting?.code === 'cascade_confirmation_required' ? false : undefined
          }
          afterLeave={() => {
            owner.dismiss(form.key);
            setReview(undefined);
          }}
        />
      </Dialog>
    </Modal>
  );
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

const liftMask = defineForm<{ workspaceId: string }, { pageIds: string[] }, string>()({
  id: 'lift-mask',
  operation: 'knowledge.notebook.unmask',
  answerIsRead: true,
  install: installLifted,
  identity: (t) => [t.workspaceId],
  things: (t, v) => v.pageIds.map((id) => notebookPage(t.workspaceId, id + '.md')),
  editableTarget: true,
  home: (t) => pageHome(t.workspaceId),
  words: 'the selected masks were lifted',
  verb: () => 'Unmask selected',
  labels: { pageIds: 'Masked pages' },
  context: (_, v) => v,
  input: (t, v) => ({ workspaceId: t.workspaceId, pageIds: v.pageIds }),
  refusal: "Couldn't lift the selected masks.",
  refresh: (cache, t) => refreshPublishedNotebook(cache, t.workspaceId),
});

// The follow-on restore is a different action on the same selected pages.
// Its button reads the selection from the editable form only at the press.
const liftAndRestore = defineForm<
  { workspaceId: string; pageIds: string[] },
  Record<never, never>,
  string
>()({
  id: 'lift-and-restore',
  operation: 'knowledge.notebook.unmask',
  answerIsRead: true,
  install: installLifted,
  identity: (t) => [t.workspaceId],
  home: (t) => pageHome(t.workspaceId),
  things: (t) => t.pageIds.map((id) => notebookPage(t.workspaceId, id + '.md')),
  words: 'the selected masks were lifted',
  verb: () => 'Unmask and restore',
  labels: {},
  context: (t) => ({ pageIds: t.pageIds }),
  input: (t) => ({ workspaceId: t.workspaceId, pageIds: t.pageIds }),
  refusal: "Couldn't lift the selected masks.",
  refresh: (cache, t) => refreshPublishedNotebook(cache, t.workspaceId),
});

type Batch = LiftedPages & { first: string };
type RestoreContext = { batch: Batch; paths: string[]; fromRevision: string };

// A repeat can finish after navigating back here. Only the mounted panel
// continues that same batch, using the revision in the reply.
function LiftedStatus({
  state,
  refresh,
  advance,
  blocked,
}: {
  state: ChangeSnapshot;
  refresh: () => ReturnType<typeof refreshPublishedNotebook>;
  blocked: boolean;
  advance: (batch: Batch, revision: string, count: number) => void;
}) {
  const owner = useSentChanges(useCoreClient());
  const sent = state.context as RestoreContext;
  useChangeResult(
    owner,
    state.phase === 'sending' ? undefined : state.key,
    'knowledge.notebook.restore',
    (_, answer) => {
      if (answer) advance(sent.batch, answer.notebookRevision, sent.paths.length);
    }
  );
  return (
    <ChangeStatus
      state={state}
      changes={owner}
      refresh={refresh}
      allowRepeat={!blocked}
      current={
        <p>
          Restore {sent.paths.join(', ')} from {sent.fromRevision.slice(0, 12)}
        </p>
      }
    />
  );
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
  const activeMasks = masks.filter((entry) => entry.liftedAt === null);
  const activeIdSet = new Set(activeMasks.map((entry) => entry.pageId));
  const lifetime = useLifetime();
  const owner = useSentChanges(client);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const current = notebookRevision
    ? { revision: notebookRevision, values: { pageIds: [] as string[] } }
    : undefined;
  const lifting = owner.forms.bind(liftMask, { workspaceId }, current, queryClient);
  const selectedIds = lifting.values.pageIds ?? [];
  const combinedAction = owner.forms.bind(
    liftAndRestore,
    { workspaceId, pageIds: selectedIds },
    notebookRevision ? { revision: notebookRevision, values: {} } : undefined,
    queryClient
  );
  const liftState =
    held(combinedAction.state) || combinedAction.state?.phase === 'refused'
      ? combinedAction.state
      : lifting.state;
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

  const pending = owner
    .read()
    .filter(
      (s) => s.home === pageHome(workspaceId) && s.verb === 'Restore lifted pages' && held(s)
    );
  const busy = blocked || !lifting.editable || held(combinedAction.state);
  function updateSelection(pageIds: string[]) {
    setStatusMessage('');
    setErrorMessage('');
    owner.dismiss(combinedAction.key);
    lifting.edit({ pageIds });
  }
  function lift(combined: boolean) {
    if (!notebookRevision || busy || !chosenIds.length || chosenIds.length !== selectedIds.length)
      return;
    setErrorMessage('');
    setStatusMessage('');
    const press = combined ? combinedAction : lifting;
    const other = combined ? lifting : combinedAction;
    if (other.state?.phase === 'refused') owner.dismiss(other.key);
    void press.send?.(undefined, {
      signal: lifetime.current.signal,
      confirmed({ lifted }) {
        if (combined) lifting.discard();
        if (!combined || !lifted.length) {
          setStatusMessage(
            lifted.length === 1
              ? 'Unmasked 1 page. Restore it below or from Notebook history to return it to the notebook.'
              : `Unmasked ${lifted.length} pages. Restore them below or from Notebook history to return them to the notebook.`
          );
          return;
        }
        advance(
          { remaining: groupMasksByLastRevision(lifted), present: [], restored: 0, combined },
          notebookRevision,
          0
        );
      },
    });
  }

  function restoreForm(group: RestoreGroup, revision: string, rest: LiftedPages) {
    const first = group.pageIds[0]!;
    return owner.forms.bind(
      restoreNotebook,
      { workspaceId, fromRevision: group.fromRevision, batch: { ...rest, first } },
      {
        revision,
        values: {
          paths: group.pageIds.map((id) => id + '.md'),
          confirmRemoval: false,
          summary:
            group.pageIds.length === 1
              ? 'Restore unmasked page ' + first
              : `Restore ${group.pageIds.length} unmasked pages`,
        },
      },
      queryClient
    );
  }

  function advance(batch: LiftedPages & { first?: string }, revision: string, count: number) {
    const [group, ...remaining] = batch.remaining;
    const restored = batch.restored + count;
    if (!group) {
      const present = batch.present.map((id) => id + ': This page is already there.').join(' ');
      const saved =
        restored === 0
          ? ''
          : batch.combined
            ? `Unmasked and restored ${restored} ${restored === 1 ? 'page' : 'pages'}.`
            : `Restored ${batch.first}.`;
      setStatusMessage([present, saved].filter(Boolean).join(' '));
      return;
    }
    const next = { ...batch, remaining, restored, first: group.pageIds[0]! };
    const form = restoreForm(group, revision, next);
    if (!form.send) {
      setErrorMessage(
        'Another change is waiting for an answer on this page. Check it before restoring.'
      );
      return;
    }
    const { signal } = lifetime.current;
    void form
      .send(undefined, {
        signal,
        confirmed: (answer) => advance(next, answer.notebookRevision, group.pageIds.length),
      })
      .then(async (answer) => {
        if (signal.aborted || answer?.phase !== 'refused') return;
        if (answer.status === 409 && answer.code === 'conflict') {
          try {
            const live = await client.operations['knowledge.notebook.list'](
              { workspaceId },
              { signal }
            );
            // A refused group did not restore anything. Only skip it if every page is present.
            if (signal.aborted) return;
            if (group.pageIds.every((id) => live.pages.some((page) => page.id === id))) {
              advance(
                { ...next, present: [...next.present, ...group.pageIds] },
                live.notebookRevision,
                0
              );
              return;
            }
          } catch {
            if (signal.aborted) return;
          }
        }
        setErrorMessage(answer.reason ?? "Couldn't restore those pages.");
      });
  }

  function liftedRow(entry: WorkspaceNotebookMask) {
    const group = { fromRevision: entry.lastRevision, pageIds: [entry.pageId] };
    const initial = { remaining: [], present: [], restored: 0, combined: false };
    const form = notebookRevision ? restoreForm(group, notebookRevision, initial) : undefined;
    return (
      <>
        <BlockedBy change={form?.by} />
        <Button
          size="sm"
          variant="secondary"
          aria-label={'Restore ' + entry.pageId}
          isDisabled={blocked || !form?.send}
          onPress={() => {
            if (notebookRevision) {
              setErrorMessage('');
              setStatusMessage('');
              advance({ ...initial, remaining: [group] }, notebookRevision, 0);
            }
          }}
        >
          Restore
        </Button>
      </>
    );
  }

  if (
    !activeMasks.length &&
    !restorableLiftedMasks.length &&
    !pending.length &&
    !held(liftState) &&
    !statusMessage &&
    !errorMessage
  )
    return null;
  return (
    <section aria-label="Masked pages" className="flex flex-col gap-2">
      <Eyebrow>Masked pages</Eyebrow>
      {statusMessage ? (
        <p role="status" className="text-sm text-fg">
          {statusMessage}
        </p>
      ) : null}
      {errorMessage && <InlineAlert message={errorMessage} />}
      {pending.map((state) => (
        <LiftedStatus
          key={state.requestId}
          state={state}
          refresh={() => refreshPublishedNotebook(queryClient, workspaceId)}
          blocked={blocked}
          advance={advance}
        />
      ))}
      <ChangeStatus
        state={liftState}
        changes={owner}
        refresh={lifting.refresh}
        current={
          <p>
            You sent: {liftState?.verb} · {selectedIds.join(', ')}
          </p>
        }
      />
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
          <BlockedBy change={lifting.by?.key === combinedAction.key ? undefined : lifting.by} />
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
              isDisabled={
                busy ||
                !lifting.send ||
                chosenIds.length !== selectedIds.length ||
                chosenMasks.length === 0
              }
              onPress={() => lift(false)}
            >
              Unmask selected
            </Button>
            <Button
              size="sm"
              variant="primary"
              isDisabled={
                busy ||
                !combinedAction.send ||
                chosenIds.length !== selectedIds.length ||
                chosenMasks.length === 0 ||
                !notebookRevision
              }
              onPress={() => lift(true)}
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
                {liftedRow(entry)}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </section>
  );
}
