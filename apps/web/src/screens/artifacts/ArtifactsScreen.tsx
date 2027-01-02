import type { EvaluationCandidate } from '@openkit/protocol/retained';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FileTrigger } from 'react-aria-components';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  changeKey,
  currentList,
  held,
  useChangeResult,
  useSentChanges,
} from '../../app/sent-change';
import {
  ActionButton,
  ArtifactRow,
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  type StatusTone,
  TextAreaField,
  TextField,
} from '../../primitives';
import { useWorkspaceAcceptsChanges } from '../chat/data';
import { artifactInventoryPath } from '../operations/data';
import { ArtifactCandidateSets } from './ArtifactCandidateSets';
import { ArtifactVersionHistory } from './ArtifactVersionHistory';
import {
  type ArtifactImportMediaType,
  type ArtifactListItem,
  artifactHome,
  artifactImportErrorMessage,
  artifactIntroduceErrorMessage,
  artifactListErrorMessage,
  importArtifact,
  introduceArtifact,
  isArtifactImportMediaType,
  isWorkspaceAccessDenied,
  useArtifact,
  useArtifacts,
  useCurrentWorkspaceId,
  useThreads,
  useWorkspaces,
} from './data';
import { comparisonCreation, sameCandidate } from './evaluation-data';

/** User-facing output kinds, independent of review lifecycle and content format. */
const ARTIFACT_KIND_LABEL: Record<ArtifactListItem['kind'], string> = {
  report: 'Report',
  diff: 'Diff',
  file: 'File',
  summary: 'Summary',
};

const ARTIFACT_STATUS: Record<ArtifactListItem['status'], { label: string; tone: StatusTone }> = {
  archived: { label: 'Archived', tone: 'neutral' },
  draft: { label: 'Draft', tone: 'notice' },
  ready: { label: 'Ready', tone: 'positive' },
};

/**
 * Pasted import has no media-type field. The admitted import still requires one.
 * `{` or `[` is JSON, `#` is Markdown, and every other paste is plain text.
 */
function inferImportMediaType(content: string): ArtifactImportMediaType {
  const trimmed = content.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'application/json';
  if (trimmed.startsWith('#')) return 'text/markdown';
  return 'text/plain';
}

/** Local updated time for a list row. An unreadable timestamp stays an honest unknown. */
function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Updated time unknown';
  return date.toLocaleString();
}

/** Phone preview below the shell's 800px navigation break. Absent matchMedia stays desktop. */
function usePhoneLayout(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 799px)');
    if (!media) return undefined;
    const sync = () => setPhone(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return phone;
}

/**
 * Returns whether the exact Artifact read is an importable introduction target.
 *
 * Eligibility is the detail origin only: `imported` with null Thread and Turn,
 * matching the listed version, and not a loading or failed read.
 *
 * @param listed Current list row for the selected Artifact.
 * @param detail Exact `artifact.read` payload, if loaded.
 * @param detailFailed True when the exact read is in error.
 * @returns True only when introduction may be submitted.
 */
function isImportedDetailEligible(
  listed: ArtifactListItem,
  detail: ReturnType<typeof useArtifact>['data'] | undefined,
  detailFailed: boolean
): boolean {
  return Boolean(
    detail &&
      !detailFailed &&
      detail.version === listed.version &&
      detail.origin.kind === 'imported' &&
      detail.threadId === null &&
      detail.turnId === null
  );
}

/** Live selected-Workspace Artifact inventory, exact read, import, and introduction. */
export function ArtifactsScreen() {
  const workspaces = useWorkspaces();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const requestedWorkspaceId = searchParams.get('workspaceId')?.trim() || null;
  const requestedArtifactId = searchParams.get('artifact')?.trim() || null;
  const requestedVersionRaw = searchParams.get('version')?.trim() ?? '';
  const requestedVersion = /^[1-9]\d*$/.test(requestedVersionRaw)
    ? Number(requestedVersionRaw)
    : null;
  const workspaceId = useCurrentWorkspaceId(requestedWorkspaceId);
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const requestedWorkspaceUnknown = Boolean(
    requestedWorkspaceId &&
      workspaces.isSuccess &&
      !workspaces.data.some((workspace) => workspace.id === requestedWorkspaceId)
  );
  const artifacts = useArtifacts(workspaceId);
  const threads = useThreads(workspaceId);
  const client = useCoreClient();
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const importForm = changes.forms.bind(
    importArtifact,
    { workspaceId: workspaceId ?? '' },
    { revision: null, values: { title: '', mediaType: '', content: '', file: null } },
    cache
  );
  const importKey = importForm.key;
  const imported = importForm.state;
  const { connected } = useConnection();
  const disconnected = !connected;
  const phone = usePhoneLayout();
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const restoreImportFocus = useRef(false);
  const artifactButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const restoreArtifactId = useRef<string | null>(null);
  const [importing, setImporting] = useState(false);
  const { title, mediaType, content, file } = importForm.values;
  const [filter, setFilter] = useState('');
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const comparisonForm = changes.forms.bind(
    comparisonCreation,
    { workspaceId: workspaceId ?? '' },
    { revision: null, values: { candidates: [] } },
    cache
  );
  const comparisonCandidates = comparisonForm.values.candidates;
  const comparisonLocked =
    comparisonForm.locked || changes.get(comparisonForm.key)?.phase === 'refused';
  function addComparisonCandidate(candidate: EvaluationCandidate) {
    if (!workspaceId || comparisonLocked) return;
    if (!comparisonCandidates.some((entry) => sameCandidate(entry, candidate)))
      comparisonForm.edit({ candidates: [...comparisonCandidates, candidate] });
    setComparisonOpen(true);
  }
  const [inspectedVersion, setInspectedVersion] = useState<{
    workspaceId: string;
    artifactId: string;
    version: number;
    readable: boolean;
  } | null>(null);
  const onInspectedVersionChange = useCallback(
    (version: number, readable: boolean) => {
      if (workspaceId && requestedArtifactId) {
        setInspectedVersion({ workspaceId, artifactId: requestedArtifactId, version, readable });
      }
    },
    [workspaceId, requestedArtifactId]
  );
  const [listDeniedUntilSettled, setListDeniedUntilSettled] = useState(false);
  const listDenied = isWorkspaceAccessDenied(artifacts.error);
  const hideCachedArtifacts = !artifacts.isSuccess && (listDenied || listDeniedUntilSettled);
  const visibleItems = hideCachedArtifacts || artifacts.data === undefined ? [] : artifacts.data;
  const catalogAuthorized = artifacts.isSuccess && !hideCachedArtifacts;
  const selectedId =
    catalogAuthorized &&
    requestedArtifactId &&
    visibleItems.some((item) => item.id === requestedArtifactId)
      ? requestedArtifactId
      : null;
  const destination = changes.forms.bind(
    introduceArtifact,
    {
      workspaceId: workspaceId ?? '',
      artifactId: selectedId ?? '',
      version: visibleItems.find((item) => item.id === selectedId)?.version ?? 0,
    },
    { revision: null, values: { threadId: '' } },
    cache
  );
  const introduction = destination.state;
  const { threadId } = destination.values;
  useChangeResult(changes, importKey, 'artifact.import', () => {
    resetImportForm();
  });
  const selected = useArtifact(workspaceId, selectedId ?? '');
  const unavailableArtifact = Boolean(catalogAuthorized && requestedArtifactId && !selectedId);

  // Workspace identity is the reset trigger even though its bytes are not rendered here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear workspace-bound form and command state on selection change
  useEffect(() => {
    setComparisonOpen(false);
    setImporting(false);
    setFilter('');
    setListDeniedUntilSettled(false);
  }, [workspaceId]);

  // Access-denied list refetch keeps TanStack cache; fail closed until a later list success.
  // biome-ignore lint/correctness/useExhaustiveDependencies: drop cached selection and mutation projections only on typed denial
  useEffect(() => {
    if (!listDenied) {
      if (artifacts.isSuccess) setListDeniedUntilSettled(false);
      return;
    }
    setListDeniedUntilSettled(true);
    importForm.discard();
    setImporting(false);

    if (requestedArtifactId || requestedWorkspaceId) {
      navigate('/artifacts', { replace: true });
    }
  }, [listDenied, artifacts.isSuccess]);

  useEffect(() => {
    if (importing || !restoreImportFocus.current) return;
    restoreImportFocus.current = false;
    importButtonRef.current?.focus();
  }, [importing]);

  useEffect(() => {
    const id = restoreArtifactId.current;
    if (!id || selectedId || !phone) return;
    const button = artifactButtonRefs.current.get(id);
    restoreArtifactId.current = null;
    button?.focus();
  }, [phone, selectedId]);

  function resetImportForm() {
    restoreImportFocus.current = true;
    setImporting(false);
  }

  function tryImport() {
    if (!workspaceId || !isArtifactImportMediaType(mediaType) || !title || (!file && !content))
      return;
    void importForm.send?.();
  }
  function tryIntroduce(listed: ArtifactListItem) {
    if (
      !workspaceId ||
      !selectedId ||
      !threadId ||
      !isImportedDetailEligible(listed, selected.data, selected.isError)
    )
      return;
    void destination.send?.();
  }
  /**
   * Retries the Artifact list. Typed access denial re-establishes Workspace
   * discovery first; generic failures refetch the list only.
   */
  function retryArtifactList() {
    if (isWorkspaceAccessDenied(artifacts.error) || listDeniedUntilSettled) {
      void workspaces.refetch().finally(() => {
        void artifacts.refetch();
      });
      return;
    }
    void artifacts.refetch();
  }

  function openArtifact(id: string) {
    if (!workspaceId) return;
    navigate(artifactInventoryPath(workspaceId, id));
  }

  function closePreview() {
    if (!workspaceId) return;
    if (phone && selectedId) restoreArtifactId.current = selectedId;
    navigate(`/artifacts?${new URLSearchParams({ workspaceId }).toString()}`);
  }

  if (!workspaces.isSuccess) {
    return (
      <Page>
        {workspaces.isError ? (
          <>
            <PageHeader title="Artifacts" />
            <InlineAlert
              message="Couldn't load workspaces."
              onRetry={() => void workspaces.refetch()}
            />
          </>
        ) : (
          <Skeleton lines={8} />
        )}
      </Page>
    );
  }

  if (requestedWorkspaceUnknown) {
    return (
      <Page>
        <PageHeader title="Artifacts" />
        <EmptyState icon="file" title="That workspace isn't available" />
      </Page>
    );
  }

  if (!workspaceId) {
    return (
      <Page>
        <PageHeader title="Artifacts" />
        <EmptyState icon="file" title="Choose a Workspace first" />
      </Page>
    );
  }

  if (artifacts.isLoading && artifacts.data === undefined) {
    return (
      <Page>
        <Skeleton lines={8} />
      </Page>
    );
  }

  if (artifacts.data === undefined || hideCachedArtifacts) {
    return (
      <Page>
        <PageHeader title="Artifacts" />
        <InlineAlert
          message={artifactListErrorMessage(artifacts.error)}
          onRetry={retryArtifactList}
        />
      </Page>
    );
  }

  const home = artifactHome({ workspaceId });
  const listFailures = changes
    .read()
    .filter(
      (s) =>
        s.home === home &&
        s.awaitingRead &&
        s.checkFailed &&
        (s.operation === 'artifact.import' ||
          s.operation === 'artifact.version-commit' ||
          s.operation === 'artifact.version-file-commit')
    );
  const items = artifacts.data;
  const filterQuery = filter.trim().toLowerCase();
  const shownItems = filterQuery
    ? items.filter((item) => {
        const kindLabel = ARTIFACT_KIND_LABEL[item.kind].toLowerCase();
        return (
          item.title.toLowerCase().includes(filterQuery) ||
          item.kind.toLowerCase().includes(filterQuery) ||
          kindLabel.includes(filterQuery)
        );
      })
    : items;
  const previewOpen = Boolean(selectedId || unavailableArtifact);
  const showList = !phone || !previewOpen || held(imported);
  const listedItem = selectedId ? (items.find((item) => item.id === selectedId) ?? null) : null;
  const introducedThreadName =
    introduction?.phase === 'confirmed' &&
    !introduction.awaitingRead &&
    inspectedVersion &&
    threads.isSuccess
      ? threads.data.find(
          (t) => changeKey(t.id, String(inspectedVersion.version)) === introduction.reference
        )?.name
      : null;
  const writeBlocked = !acceptsChanges || disconnected || artifacts.isError || artifacts.isFetching;
  const canImport = isArtifactImportMediaType(mediaType) && Boolean(title && (file || content));
  const detail =
    listedItem && !selected.isError && selected.data?.version === listedItem.version
      ? selected.data
      : null;
  // Keep the inspection's local selection and pending draft mounted while head projections settle.
  // Failed or mismatched current reads hide protected content through the unavailable state.
  const historyArtifact =
    selected.data?.id === selectedId && selected.data.workspaceId === workspaceId
      ? selected.data
      : null;
  const historicalSelection =
    inspectedVersion?.workspaceId === workspaceId &&
    inspectedVersion.artifactId === selectedId &&
    inspectedVersion.version !== listedItem?.version;
  const canIntroduce = Boolean(
    !historicalSelection &&
      inspectedVersion?.workspaceId === workspaceId &&
      inspectedVersion.artifactId === selectedId &&
      inspectedVersion.readable &&
      listedItem &&
      threadId &&
      threads.isSuccess &&
      threads.data.some((t) => t.id === threadId) &&
      isImportedDetailEligible(listedItem, selected.data, selected.isError)
  );
  const importActionBlocked =
    writeBlocked || held(imported) || imported?.code === 'workspace_access_denied';
  const introduceActionBlocked =
    writeBlocked ||
    held(introduction) ||
    !!introduction?.awaitingRead ||
    (introduction?.phase === 'refused' &&
      introduction.code !== 'thread_busy' &&
      !introduction.notSent);
  const importSubmitBlocked =
    importActionBlocked ||
    !canImport ||
    (imported?.phase === 'refused' &&
      !imported.notSent &&
      !['invalid_request', 'source_digest_mismatch'].includes(imported.code ?? ''));
  return (
    <Page>
      <EarlierChanges changes={changes} home={home} />
      <PageHeader
        title="Artifacts"
        subtitle="Documents, reports and files explicitly submitted as outputs or imported into this Workspace."
        actions={
          <>
            {disconnected ? <StatusLight tone="notice">Status may be stale</StatusLight> : null}
            {acceptsChanges ? (
              <>
                <Button size="sm" variant="secondary" onPress={() => setComparisonOpen(true)}>
                  Compare candidates
                </Button>
                {importing || held(imported) ? null : (
                  <Button
                    ref={importButtonRef}
                    size="sm"
                    isDisabled={importActionBlocked}
                    onPress={() => setImporting(true)}
                  >
                    Import
                  </Button>
                )}
              </>
            ) : null}
          </>
        }
      />

      <p className="text-sm text-fg-muted">
        File-change reviews are available in{' '}
        <Link className="text-accent underline" to="/workspace-changes">
          Workspace changes
        </Link>
        .
      </p>

      {artifacts.isError && listFailures.length ? (
        listFailures.map((state) => (
          <ChangeStatus
            key={state.id}
            changes={changes}
            state={state}
            readError="Saved. Couldn't load artifacts."
          />
        ))
      ) : artifacts.isError ? (
        <InlineAlert
          message={artifactListErrorMessage(artifacts.error)}
          onRetry={retryArtifactList}
        />
      ) : null}

      {acceptsChanges && (importing || held(imported)) ? (
        <div data-held={held(imported)} className="contents">
          <Card className="flex flex-col gap-3">
            <FileTrigger
              onSelect={(files) => {
                const selectedFile = files?.item(0);
                if (!selectedFile) return;
                importForm.edit({
                  ...importForm.values,
                  file: selectedFile,
                  title: selectedFile.name,
                  mediaType: isArtifactImportMediaType(selectedFile.type)
                    ? selectedFile.type
                    : 'application/octet-stream',
                });
              }}
            >
              <Button variant="secondary" isDisabled={importActionBlocked}>
                Choose file
              </Button>
            </FileTrigger>
            {file ? (
              <p className="text-sm text-fg-muted">
                {file.name} · {file.size.toLocaleString()} bytes
              </p>
            ) : null}
            <TextField
              label="Title"
              value={title}
              onChange={(title) => importForm.edit({ ...importForm.values, title })}
              isDisabled={importActionBlocked}
            />
            {file || content.trim() ? <p className="text-sm text-fg-muted">{mediaType}</p> : null}
            {!file ? (
              <TextAreaField
                label="Content"
                rows={5}
                value={content}
                onChange={(value) => {
                  importForm.edit({
                    ...importForm.values,
                    content: value,
                    mediaType: value.trim() ? inferImportMediaType(value) : '',
                  });
                }}
                isDisabled={importActionBlocked}
              />
            ) : (
              <ActionButton
                isQuiet
                isDisabled={importActionBlocked}
                onPress={() => {
                  importForm.edit({
                    ...importForm.values,
                    file: null,
                    mediaType: content.trim() ? inferImportMediaType(content) : '',
                  });
                }}
              >
                Remove selected file
              </ActionButton>
            )}
            <fieldset disabled={disconnected} className="contents">
              <ChangeStatus
                state={imported}
                changes={changes}
                current={
                  imported?.looked &&
                  catalogAuthorized &&
                  (items.length ? currentList : 'There are no Artifacts in the list now.')
                }
                refused={
                  imported && (
                    <InlineAlert
                      message={artifactImportErrorMessage(imported)}
                      onRetry={
                        imported.code === 'workspace_access_denied' ||
                        imported.code === 'idempotency_key_conflict'
                          ? () =>
                              void (
                                imported.code === 'workspace_access_denied' ? workspaces : artifacts
                              )
                                .refetch()
                                .finally(() => imported && changes.dismiss(imported))
                          : undefined
                      }
                    />
                  )
                }
              />
            </fieldset>
            <div className="flex gap-2">
              <Button size="sm" isDisabled={importSubmitBlocked} onPress={tryImport}>
                Import
              </Button>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={held(imported)}
                onPress={() => {
                  importForm.discard();
                  imported && changes.dismiss(imported);
                  resetImportForm();
                }}
              >
                Cancel
              </Button>
            </div>
          </Card>
        </div>
      ) : null}

      {acceptsChanges && comparisonOpen ? (
        <Card>
          <ArtifactCandidateSets workspaceId={workspaceId} disabled={writeBlocked} />
        </Card>
      ) : null}

      <div
        className={
          !phone && previewOpen ? 'grid grid-cols-2 items-start gap-4' : 'flex flex-col gap-4'
        }
      >
        {showList ? (
          items.length === 0 && !(acceptsChanges && importing) ? (
            <EmptyState
              icon="file"
              title={acceptsChanges ? 'No artifacts yet' : 'No artifacts'}
              hint={
                acceptsChanges
                  ? 'Import a file or ask an agent to submit a document or report as an artifact.'
                  : 'This Workspace is archived, read only.'
              }
            />
          ) : (
            <div className="flex min-w-0 flex-col gap-3">
              {items.length > 0 ? (
                <TextField label="Filter" value={filter} onChange={setFilter} />
              ) : null}
              <ul className="flex flex-col gap-1">
                {shownItems.map((item) => {
                  const status = ARTIFACT_STATUS[item.status];
                  return (
                    <li key={item.id}>
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <ArtifactRow
                            name={item.title}
                            time={formatUpdatedAt(item.updatedAt)}
                            buttonRef={(node) => {
                              if (node) artifactButtonRefs.current.set(item.id, node);
                              else artifactButtonRefs.current.delete(item.id);
                            }}
                            onOpen={() => openArtifact(item.id)}
                          />
                        </div>
                        <StatusLight tone={status.tone}>{status.label}</StatusLight>
                      </div>
                      <p className="px-2 text-sm text-fg-muted">
                        {ARTIFACT_KIND_LABEL[item.kind]} · v{item.version}
                      </p>
                      {item.summary ? (
                        <p className="px-2 pb-2 text-sm text-fg-muted">{item.summary}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )
        ) : null}

        {previewOpen ? (
          <div className="flex min-w-0 flex-col gap-3">
            {phone ? (
              <Button variant="secondary" onPress={closePreview}>
                Back
              </Button>
            ) : null}
            <Card className="flex flex-col gap-3">
              {listedItem ? (
                <p className="text-xs text-fg-muted">Version {listedItem.version}</p>
              ) : null}
              {unavailableArtifact ? (
                <EmptyState icon="file" title="That artifact isn't available" />
              ) : listedItem && selected.isError ? (
                <InlineAlert
                  message="Couldn't load that artifact."
                  onRetry={() => void selected.refetch()}
                />
              ) : listedItem && selected.isLoading && selected.data === undefined ? (
                <Skeleton lines={4} />
              ) : null}
              {historyArtifact ? (
                <ArtifactVersionHistory
                  key={`${workspaceId}:${selectedId}:${requestedVersion ?? 'head'}`}
                  currentArtifact={historyArtifact}
                  initialVersion={requestedVersion}
                  disabled={writeBlocked}
                  unavailable={!detail || selected.isFetching}
                  onVersionChange={onInspectedVersionChange}
                  onAddCandidate={addComparisonCandidate}
                  comparisonDisabled={comparisonLocked}
                />
              ) : null}
              {historicalSelection ? (
                <p className="text-sm text-fg-muted">
                  Historical versions are available for inspection and download. Select the current
                  head to add it to a conversation.
                </p>
              ) : null}
              {acceptsChanges ? (
                <div data-held={held(introduction)} className="contents">
                  {detail ? (
                    <p className="text-sm text-fg-muted">
                      {detail.origin.kind === 'turn-output'
                        ? 'This output is already linked to its producing conversation. To ask an agent to use it, attach it in the conversation composer.'
                        : 'Add a reference to this imported file in the selected conversation. This does not send a message to an agent or start work.'}
                    </p>
                  ) : null}
                  {threads.isError ? (
                    <InlineAlert
                      message="Couldn't load conversations."
                      onRetry={() => void threads.refetch()}
                    />
                  ) : threads.isLoading && threads.data === undefined ? (
                    <Skeleton lines={2} />
                  ) : !threads.data?.length ? (
                    <p className="text-sm text-fg-muted">No conversations in this Workspace.</p>
                  ) : (
                    <Picker
                      label="Conversation"
                      placeholder=""
                      items={threads.data.map((thread) => ({
                        id: thread.id,
                        label: thread.name ?? 'Untitled thread',
                      }))}
                      selectedKey={threadId || null}
                      isDisabled={introduceActionBlocked}
                      onSelectionChange={(key) =>
                        destination.edit({ threadId: key == null ? '' : String(key) })
                      }
                    />
                  )}
                  <fieldset disabled={disconnected} className="contents">
                    <ChangeStatus
                      state={introduction}
                      allowRepeat={
                        canIntroduce &&
                        !writeBlocked &&
                        introduction?.reference === changeKey(threadId, String(listedItem?.version))
                      }
                      changes={changes}
                      readError="Couldn't confirm the addition to the conversation."
                      refused={
                        introduction && (
                          <InlineAlert
                            message={artifactIntroduceErrorMessage(introduction)}
                            onRetry={
                              introduction.code === 'workspace_access_denied'
                                ? () =>
                                    void workspaces
                                      .refetch()
                                      .finally(() => introduction && changes.dismiss(introduction))
                                : ['stale', 'conflict', 'idempotency_key_conflict'].includes(
                                      introduction.code ?? ''
                                    )
                                  ? () =>
                                      void Promise.all([
                                        artifacts.refetch(),
                                        selected.refetch(),
                                      ]).finally(
                                        () => introduction && changes.dismiss(introduction)
                                      )
                                  : undefined
                            }
                          />
                        )
                      }
                    />
                  </fieldset>
                  {introducedThreadName ? (
                    <p className="text-sm text-fg">Added to {introducedThreadName}.</p>
                  ) : null}
                  <Button
                    size="sm"
                    isDisabled={introduceActionBlocked || !canIntroduce}
                    onPress={() => {
                      if (listedItem) tryIntroduce(listedItem);
                    }}
                  >
                    Add to conversation
                  </Button>
                </div>
              ) : null}
            </Card>
          </div>
        ) : null}
      </div>
    </Page>
  );
}
