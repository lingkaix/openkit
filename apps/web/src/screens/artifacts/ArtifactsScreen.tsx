import type { EvaluationCandidate } from '@openkit/protocol/retained';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TextField as AriaTextField, FileTrigger, Label, TextArea } from 'react-aria-components';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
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
  TextField,
} from '../../primitives';
import { useWorkspaceAcceptsChanges } from '../chat/data';
import { artifactInventoryPath } from '../operations/data';
import { ArtifactCandidateSets } from './ArtifactCandidateSets';
import { ArtifactVersionHistory } from './ArtifactVersionHistory';
import {
  type ArtifactImportInput,
  type ArtifactIntroduceInput,
  type ArtifactListItem,
  artifactImportErrorMessage,
  artifactIntroduceErrorMessage,
  artifactListErrorMessage,
  createRequestId,
  isArtifactImportMediaType,
  isAuthoritativeIntroduceItem,
  isCorrectableImportError,
  isImportRefreshError,
  isIntroduceRefreshError,
  isRetryableImportError,
  isRetryableIntroduceError,
  isWorkspaceAccessDenied,
  useArtifact,
  useArtifacts,
  useCurrentWorkspaceId,
  useImportWorkspaceArtifact,
  useIntroduceWorkspaceArtifact,
  useThreads,
  useWorkspaces,
} from './data';
import { sameCandidate } from './evaluation-data';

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
function inferImportMediaType(content: string): ArtifactImportInput['mediaType'] {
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

/**
 * Accessible multiline Import Content field.
 *
 * @param props Controlled value, change handler, and disabled state.
 * @returns React Aria textarea labeled Content.
 */
function ImportContentField(props: {
  value: string;
  onChange: (value: string) => void;
  isDisabled: boolean;
}) {
  return (
    <AriaTextField
      className="flex flex-col gap-1"
      value={props.value}
      onChange={props.onChange}
      isDisabled={props.isDisabled}
    >
      <Label className="ok-field-label text-fg-muted">Content</Label>
      <TextArea className="min-h-32 resize-y rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg" />
    </AriaTextField>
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
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const requestedWorkspaceUnknown = Boolean(
    requestedWorkspaceId &&
      workspaces.isSuccess &&
      !workspaces.data.some((workspace) => workspace.id === requestedWorkspaceId)
  );
  const artifacts = useArtifacts(workspaceId);
  const threads = useThreads(workspaceId);
  const importArtifact = useImportWorkspaceArtifact();
  const introduceArtifact = useIntroduceWorkspaceArtifact();
  const { connected } = useConnection();
  const disconnected = !connected;
  const phone = usePhoneLayout();
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const restoreImportFocus = useRef(false);
  const artifactButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const restoreArtifactId = useRef<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [title, setTitle] = useState('');
  const [mediaType, setMediaType] = useState('');
  const [content, setContent] = useState('');
  const [filter, setFilter] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [threadId, setThreadId] = useState('');
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [comparisonDraft, setComparisonDraft] = useState<{
    workspaceId: string;
    candidates: EvaluationCandidate[];
  } | null>(null);
  const [comparisonLock, setComparisonLock] = useState<{
    workspaceId: string;
    locked: boolean;
  } | null>(null);
  const comparisonLocked = comparisonLock?.workspaceId === workspaceId && comparisonLock.locked;
  const comparisonCandidates =
    comparisonDraft?.workspaceId === workspaceId ? comparisonDraft.candidates : [];
  const comparisonLockChanged = useCallback(
    (locked: boolean) => {
      if (workspaceId && workspaceIdRef.current === workspaceId)
        setComparisonLock({ workspaceId, locked });
    },
    [workspaceId]
  );
  const clearComparisonDraft = useCallback(() => {
    if (workspaceId && workspaceIdRef.current === workspaceId)
      setComparisonDraft({ workspaceId, candidates: [] });
  }, [workspaceId]);
  const addComparisonCandidate = useCallback(
    (candidate: EvaluationCandidate) => {
      if (!workspaceId || comparisonLocked) return;
      setComparisonDraft((previous) => {
        const candidates = previous?.workspaceId === workspaceId ? previous.candidates : [];
        return {
          workspaceId,
          candidates: candidates.some((entry) => sameCandidate(entry, candidate))
            ? candidates
            : [...candidates, candidate],
        };
      });
      setComparisonOpen(true);
    },
    [workspaceId, comparisonLocked]
  );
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
  const selected = useArtifact(workspaceId, selectedId ?? '');
  const unavailableArtifact = Boolean(catalogAuthorized && requestedArtifactId && !selectedId);

  // Workspace identity is the reset trigger even though its bytes are not rendered here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear workspace-bound form and command state on selection change
  useEffect(() => {
    setComparisonOpen(false);
    setImporting(false);
    setTitle('');
    setMediaType('');
    setContent('');
    setFile(null);
    setFilter('');
    setThreadId('');
    setListDeniedUntilSettled(false);
    importArtifact.reset();
    introduceArtifact.reset();
  }, [workspaceId]);

  // Access-denied list refetch keeps TanStack cache; fail closed until a later list success.
  // biome-ignore lint/correctness/useExhaustiveDependencies: drop cached selection and mutation projections only on typed denial
  useEffect(() => {
    if (!listDenied) {
      if (artifacts.isSuccess) setListDeniedUntilSettled(false);
      return;
    }
    setListDeniedUntilSettled(true);
    setImporting(false);
    setTitle('');
    setMediaType('');
    setContent('');
    setFile(null);
    setThreadId('');
    importArtifact.reset();
    introduceArtifact.reset();
    if (requestedArtifactId || requestedWorkspaceId) {
      navigate('/artifacts', { replace: true });
    }
  }, [listDenied, artifacts.isSuccess]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: drop introduction draft when the listed selection identity changes
  useEffect(() => {
    introduceArtifact.reset();
    setThreadId('');
  }, [selectedId]);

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
    setTitle('');
    setMediaType('');
    setContent('');
    setFile(null);
    importArtifact.reset();
  }

  function submitImport(input: ArtifactImportInput) {
    const sourceWorkspaceId = input.workspaceId;
    importArtifact.mutate(input, {
      onSuccess: () => {
        if (workspaceIdRef.current !== sourceWorkspaceId) return;
        resetImportForm();
        void artifacts.refetch();
      },
    });
  }

  function submitIntroduce(input: ArtifactIntroduceInput) {
    introduceArtifact.mutate(input);
  }

  function tryImport() {
    if (!workspaceId || !isArtifactImportMediaType(mediaType) || !title || (!file && !content))
      return;
    submitImport({
      workspaceId,
      title,
      mediaType,
      content: file ?? content,
      requestId: createRequestId(),
    });
  }

  function tryIntroduce(listed: ArtifactListItem) {
    if (!workspaceId || !selectedId || !threadId) return;
    if (!isImportedDetailEligible(listed, selected.data, selected.isError)) return;
    submitIntroduce({
      workspaceId,
      threadId,
      artifactId: selectedId,
      expectedArtifactVersion: listed.version,
      requestId: createRequestId(),
    });
  }

  function retryImport() {
    if (disconnected) return;
    if (isWorkspaceAccessDenied(importArtifact.error)) {
      void workspaces.refetch().finally(() => importArtifact.reset());
      return;
    }
    if (isImportRefreshError(importArtifact.error)) {
      void artifacts.refetch().finally(() => importArtifact.reset());
      return;
    }
    if (importArtifact.variables) submitImport(importArtifact.variables);
  }

  function retryIntroduce() {
    if (disconnected) return;
    if (isWorkspaceAccessDenied(introduceArtifact.error)) {
      void workspaces.refetch().finally(() => introduceArtifact.reset());
      return;
    }
    if (isIntroduceRefreshError(introduceArtifact.error)) {
      void Promise.all([artifacts.refetch(), selected.refetch()]).finally(() =>
        introduceArtifact.reset()
      );
      return;
    }
    if (introduceArtifact.variables) submitIntroduce(introduceArtifact.variables);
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
    if (id !== selectedId) {
      introduceArtifact.reset();
      setThreadId('');
    }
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
  const showList = !phone || !previewOpen;
  const listedItem = selectedId ? (items.find((item) => item.id === selectedId) ?? null) : null;
  const importBound = importArtifact.variables?.workspaceId === workspaceId;
  const introduceBound =
    introduceArtifact.variables?.workspaceId === workspaceId &&
    introduceArtifact.variables?.artifactId === selectedId &&
    introduceArtifact.variables?.expectedArtifactVersion === inspectedVersion?.version;
  const introduced =
    introduceBound &&
    introduceArtifact.isSuccess &&
    introduceArtifact.data &&
    introduceArtifact.variables &&
    isAuthoritativeIntroduceItem(introduceArtifact.data, introduceArtifact.variables.requestId);
  const introducedThreadName = introduced
    ? (threads.data?.find((thread) => thread.id === introduceArtifact.variables?.threadId)?.name ??
      null)
    : null;
  const writeBlocked =
    !acceptsChanges ||
    disconnected ||
    artifacts.isError ||
    artifacts.isFetching ||
    importArtifact.isPending ||
    introduceArtifact.isPending;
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
      threads.data.length &&
      isImportedDetailEligible(listedItem, selected.data, selected.isError)
  );
  const importActionBlocked =
    writeBlocked || (importBound && isWorkspaceAccessDenied(importArtifact.error));
  const introduceActionBlocked =
    writeBlocked || (introduceBound && Boolean(introduceArtifact.isError));
  const importSubmitBlocked =
    importActionBlocked ||
    !canImport ||
    (importBound && importArtifact.isError && !isCorrectableImportError(importArtifact.error));
  const listStale = artifacts.isError;

  return (
    <Page>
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
                {importing ? null : (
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

      {listStale ? (
        <InlineAlert
          message={artifactListErrorMessage(artifacts.error)}
          onRetry={retryArtifactList}
        />
      ) : null}

      {acceptsChanges && importing ? (
        <Card className="flex flex-col gap-3">
          <FileTrigger
            onSelect={(files) => {
              const selectedFile = files?.item(0);
              if (!selectedFile) return;
              setFile(selectedFile);
              setTitle(selectedFile.name);
              setMediaType(
                isArtifactImportMediaType(selectedFile.type)
                  ? selectedFile.type
                  : 'application/octet-stream'
              );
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
            onChange={setTitle}
            isDisabled={importActionBlocked}
          />
          {file || content.trim() ? <p className="text-sm text-fg-muted">{mediaType}</p> : null}
          {!file ? (
            <ImportContentField
              value={content}
              onChange={(value) => {
                setContent(value);
                setMediaType(value.trim() ? inferImportMediaType(value) : '');
              }}
              isDisabled={importActionBlocked}
            />
          ) : (
            <ActionButton
              isQuiet
              isDisabled={importActionBlocked}
              onPress={() => {
                setFile(null);
                setMediaType(content.trim() ? inferImportMediaType(content) : '');
              }}
            >
              Remove selected file
            </ActionButton>
          )}
          {importBound && importArtifact.isError ? (
            <fieldset disabled={disconnected} className="contents">
              <InlineAlert
                message={artifactImportErrorMessage(importArtifact.error)}
                onRetry={isRetryableImportError(importArtifact.error) ? retryImport : undefined}
              />
            </fieldset>
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" isDisabled={importSubmitBlocked} onPress={tryImport}>
              Import
            </Button>
            <Button size="sm" variant="secondary" onPress={resetImportForm}>
              Cancel
            </Button>
          </div>
        </Card>
      ) : null}

      {acceptsChanges && comparisonOpen ? (
        <Card>
          <ArtifactCandidateSets
            workspaceId={workspaceId}
            draftCandidates={comparisonCandidates}
            disabled={writeBlocked}
            onDraftLockedChange={comparisonLockChanged}
            onClearDraft={clearComparisonDraft}
            onRemoveCandidate={(candidate) => {
              if (!comparisonLocked)
                setComparisonDraft({
                  workspaceId,
                  candidates: comparisonCandidates.filter(
                    (entry) => !sameCandidate(entry, candidate)
                  ),
                });
            }}
          />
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
                <>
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
                      onSelectionChange={(key) => setThreadId(key == null ? '' : String(key))}
                    />
                  )}
                  {introduceBound && introduceArtifact.isError ? (
                    <fieldset disabled={disconnected} className="contents">
                      <InlineAlert
                        message={artifactIntroduceErrorMessage(introduceArtifact.error)}
                        onRetry={
                          isRetryableIntroduceError(introduceArtifact.error)
                            ? retryIntroduce
                            : undefined
                        }
                      />
                    </fieldset>
                  ) : null}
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
                </>
              ) : null}
            </Card>
          </div>
        ) : null}
      </div>
    </Page>
  );
}
