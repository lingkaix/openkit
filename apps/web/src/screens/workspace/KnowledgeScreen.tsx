import { ApiCallError } from '@openkit/core-client';
import { KnowledgeBrowser } from '@openkit/knowledge-ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-aria-components';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import { currentList, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  DisclosureButton,
  EmptyState,
  Eyebrow,
  InlineAlert,
  ListRow,
  Modal,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  TextAreaField,
  TextField,
} from '../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import { useWorkspaceAcceptsChanges } from '../chat/data';
import { selectAgentProfile } from '../chat/timeline/profiles';
import {
  type AnswerKnowledgeManagerCommand,
  blankPage,
  type CheckKnowledgeHealthCommand,
  createPage,
  isWorkspaceKnowledgeProposalSource,
  type KnowledgeNotebookPage,
  type KnowledgeProposalDecisionInput,
  type KnowledgeStoreProjection,
  knowledgeActionErrorMessage,
  knowledgePageScopeLabel,
  matchesWorkspaceKnowledgePageReference,
  type PrepareKnowledgeContextCommand,
  pageFields,
  pageHome,
  type ReadKnowledgeSourceCommand,
  type RetrieveKnowledgeCommand,
  readKnowledgeCitationEvidence,
  removePage,
  type SuggestKnowledgeRepairsCommand,
  savePageParts,
  shouldShowKnowledgeCitationEvidence,
  useAnswerKnowledgeManager,
  useCheckKnowledgeHealth,
  useCurrentWorkspaceId,
  useHumanAttention,
  useKnowledge,
  useKnowledgeIndexes,
  useKnowledgeSources,
  usePrepareKnowledgeContext,
  useReadKnowledgeSource,
  useRetrieveKnowledge,
  useSubmitKnowledgeProposalDecision,
  useSuggestKnowledgeRepairs,
  useWorkspaceNotebookMasks,
  withoutDeniedReadData,
  workspaceKeys,
  workspaceKnowledgePageScopeId,
} from './data';
import { KnowledgeMasksPanel, MaskKnowledgePageModal } from './KnowledgeMasksPanel';
import { KnowledgeProposalReview, UnlistedDecisions } from './KnowledgeProposalRow';
import { useOpenKitKnowledgeClient } from './knowledge-client';
import {
  isKnowledgePageState,
  KNOWLEDGE_PAGE_STATES,
  type KnowledgePageState,
  readKnowledgePageDisplay,
} from './knowledge-okf';
import { NotebookHistoryPanel } from './NotebookHistoryPanel';
import { displayedPage, PageStatus } from './NotebookPageEditor';

const SOURCE_KIND_LABEL = {
  upload: 'Upload',
  url: 'Web link',
  document: 'Document',
  transcript: 'Transcript',
  code: 'Code',
} satisfies Record<KnowledgeStoreProjection['sources'][number]['kind'], string>;

const DERIVED_KIND_LABEL = {
  text: 'Text',
} as const;

const EXCLUSION_REASON_LABEL = {
  sensitive_content: 'Sensitive content',
  lower_conformance: 'Lower conformance',
  policy_excluded: 'Policy excluded',
  selector_mismatch: 'Selector mismatch',
  freshness_expired: 'Out of date',
  budget_exceeded: 'Over budget',
  source_unavailable: 'Source unavailable',
} as const;

const SOURCE_KIND_ITEMS = Object.entries(SOURCE_KIND_LABEL).map(([id, label]) => ({ id, label }));

/** Human-facing label for one selectable OKF 0.3 page lifecycle status. */
const PAGE_STATE_LABEL = {
  stable: 'Stable — default retrieval includes it',
  draft: 'Draft — not retrieved by default',
  deprecated: 'Deprecated — kept, not retrieved by default',
} satisfies Record<KnowledgePageState, string>;

const PAGE_STATE_OPTIONS = KNOWLEDGE_PAGE_STATES.map((state) => ({
  id: state,
  label: PAGE_STATE_LABEL[state],
}));

function isSourceKind(value: string): value is keyof typeof SOURCE_KIND_LABEL {
  return Object.hasOwn(SOURCE_KIND_LABEL, value);
}

/** Scope the existing full-content fragment to its Workspace and page identity. */
function knowledgeContentId(workspaceId: string | null, knowledgePageId: string): string {
  return `knowledge-content-${encodeURIComponent(workspaceId ?? '')}-${encodeURIComponent(knowledgePageId)}`;
}

function matchesWorkspace(
  workspaceId: string | null,
  commandWorkspaceId: string | undefined
): boolean {
  return Boolean(workspaceId && commandWorkspaceId === workspaceId);
}

function useWorkspaceScoped<T>(
  workspaceId: string | null,
  empty: T
): [T, (updater: T | ((prev: T) => T)) => void, (targetId: string) => void] {
  const [byWorkspace, setByWorkspace] = useState<Partial<Record<string, T>>>({});
  const value = workspaceId ? (byWorkspace[workspaceId] ?? empty) : empty;

  function setValue(updater: T | ((prev: T) => T)) {
    if (!workspaceId) return;
    setByWorkspace((current) => {
      const prev = current[workspaceId] ?? empty;
      const next = typeof updater === 'function' ? (updater as (prev: T) => T)(prev) : updater;
      return { ...current, [workspaceId]: next };
    });
  }

  function clear(targetId: string) {
    setByWorkspace((current) => ({ ...current, [targetId]: empty }));
  }

  return [value, setValue, clear];
}

type SourceDraft = {
  kind: string | null;
  title: string;
  content: string;
};

const EMPTY_SOURCE_DRAFT: SourceDraft = { kind: null, title: '', content: '' };

/**
 * Knowledge Store slice (WP-6, board 14).
 *
 * Lists and directly mutates user-authored knowledge through Core. Mutation
 * responses remain hidden until the authoritative list refetch settles.
 */
export function KnowledgeScreen() {
  const workspaceId = useCurrentWorkspaceId();
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const knowledge = useKnowledge(workspaceId);
  const [maintainOpen, setMaintainOpen] = useState(false);
  const [detailsPageId, setDetailsPageId] = useState<string | null>(null);
  const sourcesCatalog = useKnowledgeSources(workspaceId);
  const indexesCatalog = useKnowledgeIndexes(workspaceId);
  const attention = withoutDeniedReadData(useHumanAttention(workspaceId));
  const masks = withoutDeniedReadData(useWorkspaceNotebookMasks(workspaceId));
  const proposalDecision = useSubmitKnowledgeProposalDecision();
  const [maskingPageId, setMaskingPageId] = useWorkspaceScoped<string | null>(workspaceId, null);
  const [maskedNotice, setMaskedNotice] = useWorkspaceScoped<string | null>(workspaceId, null);
  const { checking, failed } = useConnection();
  const queryClient = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const id = workspaceId ?? '';
  const revision = knowledge.data?.notebookRevision;
  const [reviewedRemoval, setReviewedRemoval] = useState<string>();
  useLayoutEffect(() => {
    if (
      reviewedRemoval &&
      !knowledge.data?.pages.some(
        (page) => JSON.stringify([id, page.path, page.contentDigest, revision]) === reviewedRemoval
      )
    )
      setReviewedRemoval(undefined);
  }, [id, revision, reviewedRemoval, knowledge.data]);
  const adding = changes.forms.bind(
    createPage,
    id,
    revision ? { revision, values: blankPage } : undefined,
    queryClient
  );
  const addDraft = adding.values;
  const [opened, openEditor] = useWorkspaceScoped<{ id: string; previous?: string } | null>(
    workspaceId,
    null
  );
  const editing = knowledge.data?.pages?.find((page) => page.id === opened?.id);
  const changing = changes.forms.bind(
    savePageParts,
    { workspaceId: id, path: editing?.path ?? '', original: editing?.content ?? '' },
    editing && revision
      ? { revision, values: pageFields(editing.path, editing.content) }
      : undefined,
    queryClient
  );
  const editDraft = displayedPage(changing);
  const editState = changing.state;
  useEffect(() => {
    if (
      opened &&
      editing &&
      editState?.phase === 'confirmed' &&
      editState.requestId !== opened.previous &&
      !changing.behind &&
      !changing.dirty &&
      knowledge.isSuccess &&
      !knowledge.isFetching
    )
      openEditor(null);
  }, [
    opened,
    editing,
    editState,
    changing.behind,
    changing.dirty,
    knowledge.isSuccess,
    knowledge.isFetching,
    openEditor,
  ]);
  function startEditing(page: KnowledgeNotebookPage) {
    if (!revision) return;
    const form = changes.forms.bind(
      savePageParts,
      { workspaceId: id, path: page.path, original: page.content },
      { revision, values: pageFields(page.path, page.content) },
      queryClient
    );
    openEditor({
      id: page.id,
      previous: form.state?.phase === 'confirmed' ? form.state.requestId : undefined,
    });
  }
  function stopEditing() {
    if (!editing || changing.locked) return;
    changing.discard();
    returnFocus.current = editButtonRefs.current.get(editing.id) ?? null;
    openEditor(null);
  }
  const removalReadFailed = changes
    .read()
    .some(
      (state) =>
        state.home === pageHome(id) &&
        state.operation === removePage.operation &&
        changes.forms.retryRead(state)
    );
  function retryKnowledgeRead() {
    return knowledge.refetch();
  }
  const entryWriteBlocked =
    !acceptsChanges ||
    checking ||
    failed ||
    knowledge.isError ||
    knowledge.isFetching ||
    !workspaceId ||
    !knowledge.data?.notebookRevision;
  const knowledgeClient = useOpenKitKnowledgeClient(workspaceId, entryWriteBlocked);
  const proposalWriteBlocked = entryWriteBlocked || attention.isFetching || attention.isError;
  const connectionBlocked = checking || failed;
  const pagePending =
    !workspaceId || knowledge.isPending || sourcesCatalog.isPending || indexesCatalog.isPending;

  const sourceOptions = (sourcesCatalog.isSuccess ? sourcesCatalog.data : []).flatMap((source) =>
    source.workspaceId === workspaceId && source.contentDigest
      ? [{ id: `source:${source.id}@${source.contentDigest}`, label: source.title }]
      : []
  );
  const selectedSourceAvailable =
    !addDraft.sourceReference ||
    sourceOptions.some((source) => source.id === addDraft.sourceReference);
  const selectedSourceReady =
    selectedSourceAvailable && (!addDraft.sourceReference || !sourcesCatalog.isFetching);

  const addKnowledgeRef = useRef<HTMLButtonElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  // Cancel re-enables the opener in the next render.
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    returnFocus.current?.focus();
    returnFocus.current = null;
  });

  const editingBaseline = editing ? readKnowledgePageDisplay(editing.path, editing.content) : null;
  const editStateChanged = Boolean(
    editingBaseline && editDraft.state !== null && editDraft.state !== editingBaseline.state
  );
  const editCanSave = Boolean(
    editingBaseline &&
      (editDraft.title !== editingBaseline.title ||
        editDraft.content !== editingBaseline.body ||
        editStateChanged) &&
      (editDraft.title === editingBaseline.title || editDraft.title.trim()) &&
      (editDraft.content === editingBaseline.body || editDraft.content.trim())
  );

  const pages = knowledge.data?.pages ?? [];
  const livePageIds = new Set(pages.map((page) => page.id));
  const masksForbidden =
    masks.isError && masks.error instanceof ApiCallError && masks.error.status === 403;
  const knowledgeProposals = workspaceId
    ? (attention.data?.filter(
        (row) =>
          row.source.type === 'knowledge' &&
          isWorkspaceKnowledgeProposalSource(row.source, workspaceId)
      ) ?? [])
    : [];

  const [recorded, setRecorded] = useState<KnowledgeProposalDecisionInput | null>(null);
  const receipt = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (recorded) receipt.current?.focus();
  }, [recorded]);

  return (
    <Page>
      {pagePending ? (
        <Skeleton lines={4} />
      ) : (
        <PageHeader
          title="Knowledge"
          subtitle="What OpenKit saves and supplies to agents. Everything here is explicit — you can edit or remove any of it."
          actions={
            acceptsChanges ? (
              <Button
                ref={addKnowledgeRef}
                className="shrink-0 whitespace-nowrap"
                size="sm"
                isDisabled={entryWriteBlocked || !!addDraft.path}
                onPress={() => {
                  if (revision) {
                    changes.dismiss(adding.key);
                    adding.edit({ path: changes.newNotebookPath() });
                  }
                }}
              >
                Add knowledge
              </Button>
            ) : undefined
          }
        />
      )}
      <div className={pagePending ? 'hidden' : undefined}>
        <NotebookHistoryPanel workspaceId={workspaceId} />
        <EarlierChanges home={pageHome(id)} changes={changes} refresh={retryKnowledgeRead} />
        {acceptsChanges && addDraft.path ? (
          <Card className="flex flex-col gap-3">
            <Eyebrow>New notebook page</Eyebrow>
            <TextField
              label="Title"
              value={addDraft.title}
              onChange={(title) => adding.edit({ title })}
              isDisabled={!adding.editable || entryWriteBlocked}
              placeholder="Short name for this knowledge"
            />
            <TextAreaField
              label="Content"
              value={addDraft.content}
              onChange={(content) => adding.edit({ content })}
              isDisabled={!adding.editable || entryWriteBlocked}
              rows={6}
              monospace
              placeholder="What should agents remember?"
            />
            <Picker
              label="Registered source"
              items={[
                { id: 'none', label: 'No registered source' },
                ...sourceOptions,
                ...(!selectedSourceAvailable && addDraft.sourceReference
                  ? [{ id: addDraft.sourceReference, label: addDraft.sourceReference }]
                  : []),
              ]}
              selectedKey={addDraft.sourceReference ?? 'none'}
              isDisabled={
                !adding.editable ||
                entryWriteBlocked ||
                sourcesCatalog.isFetching ||
                sourcesCatalog.isError
              }
              onSelectionChange={(key) =>
                adding.edit({
                  sourceReference: key === null || key === 'none' ? null : String(key),
                })
              }
            />
            <Picker
              label="Page state"
              items={PAGE_STATE_OPTIONS}
              selectedKey={addDraft.state}
              isDisabled={!adding.editable || entryWriteBlocked}
              onSelectionChange={(key) => {
                if (isKnowledgePageState(key)) {
                  adding.edit({ state: key });
                }
              }}
            />
            <p className="text-xs text-fg-muted">
              Register a source below, then select it here to keep its reference with this entry.
            </p>
            {!selectedSourceAvailable ? (
              <p className="text-xs text-fg-muted">
                The selected source is unavailable. Select a current source before saving.
              </p>
            ) : null}
            <BlockedBy change={adding.by} />
            <PageStatus
              changes={changes}
              state={adding.state}
              refresh={retryKnowledgeRead}
              blocked={entryWriteBlocked}
            />
            {adding.state?.phase === 'confirmed' && adding.dirty ? (
              <p>
                The earlier version was saved. Copy your later changes before closing this draft.
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                size="sm"
                isDisabled={
                  entryWriteBlocked ||
                  !adding.send ||
                  adding.state?.phase === 'confirmed' ||
                  !selectedSourceReady ||
                  !addDraft.title.trim() ||
                  !addDraft.content.trim()
                }
                onPress={() => void adding.send?.()}
              >
                Save
              </Button>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={adding.locked}
                onPress={() => {
                  if (!workspaceId) return;
                  if (adding.locked) return;
                  returnFocus.current = addKnowledgeRef.current;
                  adding.discard();
                  changes.dismiss(adding.key);
                }}
              >
                Cancel
              </Button>
            </div>
          </Card>
        ) : null}

        {knowledge.isError && !removalReadFailed ? (
          <fieldset disabled={knowledge.isFetching} className="contents">
            <InlineAlert
              message="Couldn't load knowledge."
              onRetry={() => void retryKnowledgeRead()}
            />
          </fieldset>
        ) : null}

        {!workspaceId || (knowledge.isLoading && knowledge.data === undefined) ? (
          <Skeleton lines={4} />
        ) : knowledge.data === undefined ? null : pages.length === 0 &&
          !(acceptsChanges && !!addDraft.path) ? (
          <EmptyState
            icon="book"
            title={acceptsChanges ? 'No notebook pages yet' : 'No notebook pages'}
            hint={
              acceptsChanges
                ? 'Add a notebook page so agents start with what you already know.'
                : 'This Workspace is archived, read only.'
            }
          />
        ) : (
          <section className="flex flex-col gap-2">
            <Eyebrow>Notebook pages</Eyebrow>
            <KnowledgeBrowser
              key={workspaceId}
              client={knowledgeClient}
              parentId={null}
              extensions={{
                rowId: (node) => knowledgeContentId(workspaceId, node.id),
                node: (node) => {
                  const page = pages.find((candidate) => candidate.id === node.id);
                  if (!page) return null;
                  const display = readKnowledgePageDisplay(page.path, page.content);
                  const removal = changes.forms.bind(
                    removePage,
                    { workspaceId: id, path: page.path, digest: page.contentDigest },
                    revision ? { revision, values: {} } : undefined,
                    queryClient
                  );
                  const version = JSON.stringify([id, page.path, page.contentDigest, revision]);
                  const changed = reviewedRemoval !== version;
                  const detailsOpen = detailsPageId === page.id;
                  return (
                    <div>
                      <p className="mt-1 text-sm text-fg">
                        {capInlineOutput(utf8ByteLength(display.body), display.body)}
                      </p>
                      <p className="mt-1 text-xs text-fg-muted">
                        State: {display.state ?? 'unstated'}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {acceptsChanges ? (
                          <>
                            <ActionButton
                              ref={(node) => {
                                if (node) editButtonRefs.current.set(page.id, node);
                                else editButtonRefs.current.delete(page.id);
                              }}
                              size="sm"
                              isQuiet
                              aria-label={`Edit ${display.title}`}
                              isDisabled={entryWriteBlocked}
                              onPress={() => startEditing(page)}
                            >
                              {'Edit '}
                            </ActionButton>
                            <Modal
                              onOpenChange={(open) =>
                                setReviewedRemoval(open ? version : undefined)
                              }
                              trigger={
                                <Button
                                  size="sm"
                                  variant="negative"
                                  fillStyle="outline"
                                  aria-label={`Remove ${display.title}`}
                                  isDisabled={entryWriteBlocked || !removal.send}
                                >
                                  {'Remove '}
                                </Button>
                              }
                            >
                              <Dialog title="Remove knowledge">
                                <p className="text-sm text-fg-muted">
                                  {changed
                                    ? 'The notebook changed. Cancel and review the current page before removing it.'
                                    : 'This removes the page from the workspace knowledge notebook.'}
                                </p>
                                <DialogFooter>
                                  <Button slot="close" variant="secondary">
                                    Cancel
                                  </Button>
                                  <Button
                                    slot="close"
                                    variant="negative"
                                    isDisabled={changed || entryWriteBlocked || !removal.send}
                                    onPress={() => {
                                      if (!changed) void removal.send?.();
                                    }}
                                  >
                                    Remove
                                  </Button>
                                </DialogFooter>
                              </Dialog>
                            </Modal>
                          </>
                        ) : null}
                        <ActionButton
                          size="sm"
                          isQuiet
                          aria-expanded={detailsOpen}
                          aria-label={`Details for ${display.title}`}
                          onPress={() =>
                            setDetailsPageId((current) => (current === page.id ? null : page.id))
                          }
                        >
                          Details
                        </ActionButton>
                        {acceptsChanges && masks.isSuccess ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={`Mask ${display.title}`}
                            isDisabled={entryWriteBlocked}
                            onPress={() => {
                              setMaskedNotice(null);
                              setMaskingPageId(page.id);
                            }}
                          >
                            Mask
                          </Button>
                        ) : null}
                      </div>
                      {detailsOpen ? (
                        <div>
                          <p className="mt-1 text-xs text-fg-muted">{page.path}</p>
                          {display.type ? (
                            <p className="mt-1 text-xs text-fg-muted">Type: {display.type}</p>
                          ) : null}
                          <p className="mt-1 text-xs text-fg-muted">
                            Content digest: {page.contentDigest}
                          </p>
                        </div>
                      ) : null}
                      <ChangeStatus
                        changes={changes}
                        state={removal.state}
                        readError="Couldn't load knowledge."
                        refresh={retryKnowledgeRead}
                        current={
                          removal.state?.looked ? 'The page is still in the notebook.' : undefined
                        }
                      />
                      {editing?.id === page.id ? (
                        <div
                          data-held={changing.locked || undefined}
                          className="mt-3 flex flex-col gap-3 border-t border-separator pt-3"
                        >
                          <TextField
                            label="Title"
                            value={editDraft.title}
                            onChange={(title) => changing.edit({ title })}
                            isDisabled={entryWriteBlocked || !changing.editable}
                          />
                          <TextAreaField
                            label="Content"
                            value={editDraft.content}
                            onChange={(content) => changing.edit({ content })}
                            isDisabled={entryWriteBlocked || !changing.editable}
                            rows={8}
                            monospace
                          />
                          <Picker
                            label="Page state"
                            items={PAGE_STATE_OPTIONS}
                            selectedKey={editDraft.state}
                            isDisabled={entryWriteBlocked || !changing.editable}
                            placeholder="Unsupported state in current bytes"
                            onSelectionChange={(key) => {
                              if (isKnowledgePageState(key)) {
                                changing.edit({ state: key });
                              }
                            }}
                          />{' '}
                          <BlockedBy change={changing.by} />
                          <PageStatus
                            changes={changes}
                            state={changing.state}
                            refresh={retryKnowledgeRead}
                            blocked={entryWriteBlocked}
                          />
                          <DraftConflictNotice
                            form={changing}
                            label="Page changed"
                            currentText={display.body}
                            currentDetail={display.title}
                            draftText={editDraft.content}
                            draftDetail={editDraft.title}
                          />
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              isDisabled={entryWriteBlocked || !changing.send || !editCanSave}
                              onPress={() => void changing.send?.()}
                            >
                              Save changes
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              isDisabled={changing.locked}
                              onPress={stopEditing}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                },
              }}
            />
          </section>
        )}

        {maskedNotice ? (
          <p role="status" className="text-sm text-fg">
            {maskedNotice}
          </p>
        ) : null}

        {masks.isError && !masksForbidden ? (
          <fieldset disabled={connectionBlocked || masks.isFetching} className="contents">
            <InlineAlert
              message="Couldn't load masked pages."
              onRetry={() => void masks.refetch()}
            />
          </fieldset>
        ) : null}

        {masks.isSuccess && workspaceId ? (
          <KnowledgeMasksPanel
            key={workspaceId}
            workspaceId={workspaceId}
            notebookRevision={knowledge.data?.notebookRevision ?? null}
            masks={masks.data.masks}
            livePageIds={livePageIds}
            blocked={entryWriteBlocked}
          />
        ) : null}

        <MaskKnowledgePageModal
          key={`${workspaceId ?? ''}:${maskingPageId ?? ''}`}
          workspaceId={workspaceId}
          page={pages.find((candidate) => candidate.id === maskingPageId) ?? null}
          pageTitle={(() => {
            const target = pages.find((candidate) => candidate.id === maskingPageId);
            return target ? readKnowledgePageDisplay(target.path, target.content).title : '';
          })()}
          baseRevision={knowledge.data?.notebookRevision ?? null}
          blocked={entryWriteBlocked}
          isOpen={Boolean(maskingPageId)}
          onOpenChange={(open) => {
            if (!open) setMaskingPageId(null);
          }}
          onMasked={(pageId) => {
            setMaskingPageId(null);
            setMaskedNotice(`Masked ${pageId}.`);
          }}
        />

        <div className="flex flex-col gap-2">
          <DisclosureButton
            isExpanded={maintainOpen}
            onPress={() => setMaintainOpen((open) => !open)}
          >
            Maintain
          </DisclosureButton>
          {/* Stay mounted while collapsed. These catalogs use refetchOnMount always, so unmounting would read them again on open. */}
          <section aria-label="Maintain" hidden={!maintainOpen}>
            <KnowledgeSourcesPanel
              connectionBlocked={connectionBlocked}
              writeBlocked={!acceptsChanges}
              workspaceId={workspaceId}
            />
            <KnowledgeRetrievalPanel
              connectionBlocked={connectionBlocked}
              writeBlocked={!acceptsChanges}
              workspaceId={workspaceId}
              knowledgeBaseId={knowledge.data?.knowledgeBaseId}
              currentEntries={knowledge.isSuccess ? pages : []}
            />
            <KnowledgeManagerPanel
              connectionBlocked={connectionBlocked || !acceptsChanges}
              workspaceId={workspaceId}
              knowledgeBaseId={knowledge.data?.knowledgeBaseId}
              currentEntries={knowledge.isSuccess ? pages : []}
            />
          </section>
        </div>

        {attention.isLoading ? (
          <Skeleton lines={2} />
        ) : attention.isError && !proposalDecision.hasReadRetry(id) ? (
          <fieldset
            disabled={
              (acceptsChanges && entryWriteBlocked) || connectionBlocked || attention.isFetching
            }
            className="contents"
          >
            <InlineAlert
              message="Couldn't refresh knowledge proposals."
              onRetry={() => void attention.refetch()}
            />
          </fieldset>
        ) : null}

        {workspaceId ? (
          <UnlistedDecisions decision={proposalDecision} workspaceId={workspaceId} />
        ) : null}
        {recorded && recorded.source.workspaceId === workspaceId ? (
          <p
            ref={receipt}
            role="status"
            tabIndex={-1}
            className="text-sm text-fg focus-visible:outline-2 focus-visible:outline-focus"
          >
            Knowledge proposal {recorded.decision}.
          </p>
        ) : null}
        {knowledgeProposals.length > 0 ? (
          <section className="flex flex-col gap-2">
            <Eyebrow>Knowledge proposals</Eyebrow>
            <Card className="divide-y divide-separator p-0 px-4">
              {knowledgeProposals.map((row) => (
                <KnowledgeProposalReview
                  key={row.id}
                  row={row}
                  blocked={proposalWriteBlocked}
                  decision={proposalDecision}
                  onRecorded={setRecorded}
                />
              ))}
            </Card>
          </section>
        ) : null}
      </div>
    </Page>
  );
}

const registerSource = defineForm<string, SourceDraft, null>()({
  id: 'register-source',
  operation: 'knowledge.source.register',
  creates: true,
  identity: (id) => [id],
  things: (id) => [['new-source', id]],
  words: 'the source was registered',
  refusal: "Couldn't register that source.",
  labels: { kind: 'Source kind', title: 'Source title', content: 'Source content' },
  input(workspaceId, { kind, title, content }) {
    if (!kind || !isSourceKind(kind)) throw new Error('Choose a source kind.');
    return { workspaceId, kind, title: title.trim(), content };
  },
  refresh: (cache, id) =>
    cache.refetchQueries(
      { queryKey: workspaceKeys.knowledgeSources(id), type: 'all' },
      { throwOnError: true }
    ),
});

function KnowledgeSourcesPanel({
  workspaceId,
  connectionBlocked,
  writeBlocked = false,
}: {
  workspaceId: string | null;
  connectionBlocked: boolean;
  writeBlocked?: boolean;
}) {
  const queryClient = useQueryClient();
  const sources = useKnowledgeSources(workspaceId);
  const changes = useSentChanges(useCoreClient());
  const register = changes.forms.bind(
    registerSource,
    workspaceId ?? '',
    { revision: null, values: EMPTY_SOURCE_DRAFT },
    queryClient
  );
  const draft = register.values;
  const read = useReadKnowledgeSource();
  const catalogRetryBlocked = connectionBlocked || sources.isFetching;
  const fieldBlocked = connectionBlocked || writeBlocked || !workspaceId || sources.isFetching;
  const submitBlocked =
    fieldBlocked ||
    !register.send ||
    sources.isError ||
    changes
      .read()
      .some(
        (change) => change.operation === 'knowledge.source.register' && change.phase === 'sending'
      );
  const registerReady = Boolean(
    draft.kind && isSourceKind(draft.kind) && draft.title.trim() && draft.content.trim()
  );

  /** Read one listed source through the current Workspace identity. */
  function viewSource(command: ReadKnowledgeSourceCommand) {
    if (
      connectionBlocked ||
      !workspaceId ||
      read.isPending ||
      command.workspaceId !== workspaceId
    ) {
      return;
    }
    read.mutate(command);
  }

  const failedRead =
    read.isError && matchesWorkspace(workspaceId, read.variables?.workspaceId)
      ? read.variables
      : undefined;
  const readResult =
    read.isSuccess && matchesWorkspace(workspaceId, read.variables?.workspaceId) ? read.data : null;

  return (
    <section aria-label="Sources" className="flex flex-col gap-2">
      <Eyebrow>Sources</Eyebrow>
      {sources.isError ? (
        <fieldset disabled={catalogRetryBlocked} className="contents">
          <InlineAlert
            message={knowledgeActionErrorMessage(
              sources.error,
              "Couldn't load Knowledge Store details."
            )}
            onRetry={() => void sources.refetch()}
          />
        </fieldset>
      ) : null}
      <Card className="flex flex-col gap-3">
        <div className="contents" data-held={register.locked || undefined}>
          <Picker
            label="Source kind"
            placeholder={
              draft.kind && isSourceKind(draft.kind) ? SOURCE_KIND_LABEL[draft.kind] : 'Select…'
            }
            items={SOURCE_KIND_ITEMS}
            selectedKey={draft.kind ?? null}
            isDisabled={fieldBlocked || register.locked}
            onSelectionChange={(key) => register.edit({ kind: key == null ? null : String(key) })}
          />
          <TextField
            label="Source title"
            value={draft.title}
            onChange={(title) => register.edit({ title })}
            isDisabled={fieldBlocked}
            isReadOnly={register.locked}
          />
          <TextAreaField
            label="Source content"
            value={draft.content}
            onChange={(content) => register.edit({ content })}
            isDisabled={fieldBlocked}
            isReadOnly={register.locked}
            rows={6}
            monospace
          />
        </div>
        <ChangeStatus
          changes={changes}
          state={register.state}
          refresh={register.refresh}
          current={
            register.state?.looked
              ? sources.data?.length
                ? currentList
                : 'There are no sources in the list now.'
              : undefined
          }
        />
        <Button
          size="sm"
          isDisabled={submitBlocked || !registerReady}
          onPress={() => void register.send?.()}
        >
          Register source
        </Button>
      </Card>
      {sources.data && sources.data.length > 0 ? (
        <Card className="p-0 px-4">
          {sources.data.map((source) => (
            <ListRow key={source.id}>
              <div className="min-w-0 flex-1 py-1">
                <p className="text-sm font-bold text-fg-strong">{source.title}</p>
                <p className="mt-0.5 text-xs text-fg-muted">{SOURCE_KIND_LABEL[source.kind]}</p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={connectionBlocked || !workspaceId || read.isPending}
                onPress={() => {
                  if (!workspaceId) return;
                  viewSource({ workspaceId, sourceId: source.id });
                }}
              >
                {`View ${source.title}`}
              </Button>
            </ListRow>
          ))}
        </Card>
      ) : null}
      {failedRead ? (
        <fieldset disabled={connectionBlocked || read.isPending} className="contents">
          <InlineAlert
            message={knowledgeActionErrorMessage(read.error, "Couldn't load that source.")}
            onRetry={() => viewSource(failedRead)}
          />
        </fieldset>
      ) : null}
      {readResult
        ? readResult.derivedRepresentations.map((representation) => (
            <p key={representation.id} className="text-sm text-fg">
              {DERIVED_KIND_LABEL[representation.kind]}
            </p>
          ))
        : null}
    </section>
  );
}

/** Compose selected search hits with authorized current Workspace content, never snapshot bytes. */
function KnowledgeRetrievalPanel({
  workspaceId,
  connectionBlocked,
  writeBlocked = false,
  knowledgeBaseId,
  currentEntries,
}: {
  workspaceId: string | null;
  connectionBlocked: boolean;
  writeBlocked?: boolean;
  knowledgeBaseId: string | undefined;
  currentEntries: KnowledgeNotebookPage[];
}) {
  const indexes = useKnowledgeIndexes(workspaceId);
  const retrieve = useRetrieveKnowledge();
  const prepare = usePrepareKnowledgeContext();
  const [query, setQuery] = useWorkspaceScoped(workspaceId, '');
  const currentPageScopeId =
    workspaceId && knowledgeBaseId
      ? workspaceKnowledgePageScopeId(workspaceId, knowledgeBaseId)
      : null;
  const retrieveBlocked = connectionBlocked || !workspaceId || retrieve.isPending;
  const prepareBlocked = connectionBlocked || writeBlocked || !workspaceId || prepare.isPending;

  /** Retrieve ranked candidates for the current Workspace query. */
  function submitRetrieve(command?: RetrieveKnowledgeCommand) {
    const next =
      command ??
      (workspaceId && query.trim() ? { workspaceId, input: { query: query.trim() } } : undefined);
    if (!next || retrieveBlocked) return;
    retrieve.mutate(next);
  }

  /** Prepare context material from the current Workspace query. */
  function submitPrepare(command?: PrepareKnowledgeContextCommand) {
    const next =
      command ??
      (workspaceId && query.trim() ? { workspaceId, input: { query: query.trim() } } : undefined);
    if (!next || prepareBlocked) return;
    prepare.mutate(next);
  }

  const failedRetrieve =
    retrieve.isError && matchesWorkspace(workspaceId, retrieve.variables?.workspaceId)
      ? retrieve.variables
      : undefined;
  const failedPrepare =
    prepare.isError && matchesWorkspace(workspaceId, prepare.variables?.workspaceId)
      ? prepare.variables
      : undefined;
  const retrieveResult =
    retrieve.isSuccess && matchesWorkspace(workspaceId, retrieve.variables?.workspaceId)
      ? retrieve.data
      : null;
  const prepareResult =
    prepare.isSuccess && matchesWorkspace(workspaceId, prepare.variables?.workspaceId)
      ? prepare.data
      : null;
  return (
    <section aria-label="Retrieval" className="flex flex-col gap-2">
      <Eyebrow>Retrieval</Eyebrow>
      {indexes.isError ? (
        <fieldset disabled={connectionBlocked || indexes.isFetching} className="contents">
          <InlineAlert
            message={knowledgeActionErrorMessage(indexes.error, "Couldn't load indexes.")}
            onRetry={() => void indexes.refetch()}
          />
        </fieldset>
      ) : null}
      <Card className="flex flex-col gap-3">
        <TextField
          label="Query"
          value={query}
          onChange={setQuery}
          isDisabled={retrieveBlocked && prepareBlocked}
        />
        {failedRetrieve ? (
          <fieldset disabled={retrieveBlocked} className="contents">
            <InlineAlert
              message={knowledgeActionErrorMessage(retrieve.error, "Couldn't retrieve knowledge.")}
              onRetry={() => submitRetrieve(failedRetrieve)}
            />
          </fieldset>
        ) : null}
        {failedPrepare ? (
          <fieldset disabled={prepareBlocked} className="contents">
            <InlineAlert
              message={knowledgeActionErrorMessage(prepare.error, "Couldn't prepare context.")}
              onRetry={() => submitPrepare(failedPrepare)}
            />
          </fieldset>
        ) : null}
        <div className="flex gap-2">
          <Button
            size="sm"
            isDisabled={retrieveBlocked || indexes.isError || !query.trim()}
            onPress={() => submitRetrieve()}
          >
            Retrieve
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={prepareBlocked || indexes.isError || !query.trim()}
            onPress={() => submitPrepare()}
          >
            Prepare context
          </Button>
        </div>
      </Card>
      {retrieveResult ? (
        <Card className="flex flex-col gap-2">
          <p className="text-xs text-fg-muted">
            Current content; may differ from the search result.
          </p>
          <ol className="flex flex-col gap-3">
            {retrieveResult.selected.map((row) => {
              const entry =
                row.reference.scopeId === currentPageScopeId
                  ? currentEntries.find((candidate) => candidate.id === row.reference.objectId)
                  : undefined;
              const entryDisplay = entry
                ? readKnowledgePageDisplay(entry.path, entry.content)
                : null;
              return (
                <li
                  key={`${row.reference.scopeId}:${row.reference.objectId}`}
                  className="flex flex-col gap-1"
                >
                  <p className="text-xs text-fg-muted">{row.reference.objectId}</p>
                  {entry && entryDisplay ? (
                    <>
                      <p className="text-sm font-bold text-fg-strong">{entryDisplay.title}</p>
                      <p className="text-sm text-fg">
                        {entryDisplay.body.length > 240
                          ? `${entryDisplay.body.slice(0, 240)}…`
                          : entryDisplay.body}
                      </p>
                      <Link
                        aria-label={`View current content: ${entryDisplay.title}`}
                        href={`#${encodeURIComponent(knowledgeContentId(workspaceId, entry.id))}`}
                        className="text-sm text-accent underline outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                      >
                        View current content
                      </Link>
                    </>
                  ) : (
                    <p className="text-sm text-fg-muted">Current content unavailable.</p>
                  )}
                </li>
              );
            })}
          </ol>
          {retrieveResult.excluded.map((row) => (
            <p
              key={`${row.reference.scopeId}:${row.reference.objectId}:${row.reason}`}
              className="text-xs text-fg-muted"
            >
              {EXCLUSION_REASON_LABEL[row.reason]}
            </p>
          ))}
        </Card>
      ) : null}
      {prepareResult ? <p className="text-sm text-fg">{prepareResult.outcome}</p> : null}
    </section>
  );
}

function KnowledgeManagerPanel({
  workspaceId,
  connectionBlocked,
  knowledgeBaseId,
  currentEntries,
}: {
  workspaceId: string | null;
  connectionBlocked: boolean;
  knowledgeBaseId: string | undefined;
  currentEntries: KnowledgeNotebookPage[];
}) {
  const answer = useAnswerKnowledgeManager();
  const suggest = useSuggestKnowledgeRepairs();
  const health = useCheckKnowledgeHealth();
  const [question, setQuestion] = useWorkspaceScoped(workspaceId, '');
  const answerBlocked = connectionBlocked || !workspaceId || answer.isPending;
  const suggestBlocked = connectionBlocked || !workspaceId || suggest.isPending;
  const healthBlocked = connectionBlocked || !workspaceId || health.isPending;

  /** Answer one Knowledge Manager question for the current Workspace. */
  function submitAnswer(command?: AnswerKnowledgeManagerCommand) {
    const next =
      command ??
      (workspaceId && question.trim()
        ? { workspaceId, input: { query: question.trim() } }
        : undefined);
    if (!next || answerBlocked) return;
    answer.mutate(next);
  }

  /** Request review-required repair suggestions for the current Workspace. */
  function submitSuggest(command?: SuggestKnowledgeRepairsCommand) {
    const next = command ?? (workspaceId ? { workspaceId, input: { limit: 10 } } : undefined);
    if (!next || suggestBlocked) return;
    suggest.mutate(next);
  }

  /** Inspect Knowledge Store health for the current Workspace. */
  function submitHealth(command?: CheckKnowledgeHealthCommand) {
    const next = command ?? (workspaceId ? { workspaceId, input: { limit: 10 } } : undefined);
    if (!next || healthBlocked) return;
    health.mutate(next);
  }

  const failedAnswer =
    answer.isError && matchesWorkspace(workspaceId, answer.variables?.workspaceId)
      ? answer.variables
      : undefined;
  const failedSuggest =
    suggest.isError && matchesWorkspace(workspaceId, suggest.variables?.workspaceId)
      ? suggest.variables
      : undefined;
  const failedHealth =
    health.isError && matchesWorkspace(workspaceId, health.variables?.workspaceId)
      ? health.variables
      : undefined;
  const answerResult =
    answer.isSuccess && matchesWorkspace(workspaceId, answer.variables?.workspaceId)
      ? answer.data
      : null;
  const suggestResult =
    suggest.isSuccess && matchesWorkspace(workspaceId, suggest.variables?.workspaceId)
      ? suggest.data
      : null;
  const healthResult =
    health.isSuccess && matchesWorkspace(workspaceId, health.variables?.workspaceId)
      ? health.data
      : null;

  const profile = selectAgentProfile({
    entryPath: 'knowledge-manager',
    loadFailed: false,
  });
  return (
    <section
      aria-label="Manager"
      className="flex flex-col gap-2"
      data-agent-profile={profile.state === 'ready' ? profile.profile.id : 'error'}
    >
      <Eyebrow>Manager</Eyebrow>
      <Card className="flex flex-col gap-3">
        <TextAreaField
          label="Question"
          value={question}
          onChange={setQuestion}
          isDisabled={connectionBlocked}
        />
        {failedAnswer ? (
          <fieldset disabled={answerBlocked} className="contents">
            <InlineAlert
              message={knowledgeActionErrorMessage(answer.error, "Couldn't answer.")}
              onRetry={() => submitAnswer(failedAnswer)}
            />
          </fieldset>
        ) : null}
        {failedSuggest ? (
          <fieldset disabled={suggestBlocked} className="contents">
            <InlineAlert
              message={knowledgeActionErrorMessage(suggest.error, "Couldn't suggest repairs.")}
              onRetry={() => submitSuggest(failedSuggest)}
            />
          </fieldset>
        ) : null}
        {failedHealth ? (
          <fieldset disabled={healthBlocked} className="contents">
            <InlineAlert
              message={knowledgeActionErrorMessage(health.error, "Couldn't check health.")}
              onRetry={() => submitHealth(failedHealth)}
            />
          </fieldset>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            isDisabled={answerBlocked || !question.trim()}
            onPress={() => submitAnswer()}
          >
            Answer
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={suggestBlocked}
            onPress={() => submitSuggest()}
          >
            Suggest repairs
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={healthBlocked}
            onPress={() => submitHealth()}
          >
            Check health
          </Button>
        </div>
      </Card>
      {answerResult ? (
        <Card className="flex flex-col gap-2">
          <p className="text-sm text-fg">{answerResult.answer}</p>
          {answerResult.uncertainty !== null ? (
            <p className="text-sm text-fg">{answerResult.uncertainty}</p>
          ) : null}
          {answerResult.citations.length ? (
            <ol aria-label="Citations" className="flex flex-col gap-2">
              {answerResult.citations.map((citation) => {
                const evidence = readKnowledgeCitationEvidence(citation);
                const showEvidence = shouldShowKnowledgeCitationEvidence(
                  citation.reference.scopeId,
                  evidence
                );
                const entry =
                  workspaceId &&
                  knowledgeBaseId &&
                  matchesWorkspaceKnowledgePageReference(
                    citation.reference.scopeId,
                    workspaceId,
                    knowledgeBaseId
                  )
                    ? currentEntries.find(
                        (candidate) => candidate.id === citation.reference.objectId
                      )
                    : undefined;
                const entryDisplay = entry
                  ? readKnowledgePageDisplay(entry.path, entry.content)
                  : null;
                return (
                  <li key={`${citation.reference.scopeId}:${citation.reference.objectId}`}>
                    <p className="text-sm font-bold text-fg-strong">{citation.title}</p>
                    <p className="text-xs text-fg-muted">
                      {knowledgePageScopeLabel(citation.reference.scopeId)}
                    </p>
                    {showEvidence && evidence.revision ? (
                      <p className="text-xs text-fg-muted">
                        Notebook revision: {evidence.revision}
                      </p>
                    ) : null}
                    {showEvidence && evidence.contentDigest ? (
                      <p className="text-xs text-fg-muted">
                        Content digest: {evidence.contentDigest}
                      </p>
                    ) : null}
                    {evidence.referenceUri ? (
                      <p className="text-xs text-fg-muted">{evidence.referenceUri}</p>
                    ) : null}
                    <p className="text-sm text-fg">{citation.excerpt}</p>
                    {entry && entryDisplay ? (
                      <Link
                        aria-label={`View current content: ${entryDisplay.title}`}
                        href={`#${encodeURIComponent(knowledgeContentId(workspaceId, entry.id))}`}
                        className="text-sm text-accent underline outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                      >
                        View current content
                      </Link>
                    ) : (
                      <p className="text-xs text-fg-muted">Current content unavailable.</p>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : null}
        </Card>
      ) : null}
      {suggestResult
        ? suggestResult.suggestions.map((row) => (
            <p key={row.id} className="text-sm text-fg">
              {row.title}
            </p>
          ))
        : null}
      {healthResult ? <p className="text-sm text-fg">{healthResult.summary}</p> : null}
    </section>
  );
}
