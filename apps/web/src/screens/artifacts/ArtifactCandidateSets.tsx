import type { EvaluationCandidate } from '@openkit/protocol/retained';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link as AriaLink } from 'react-aria-components';
import { Link, useNavigate } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useCoreClient } from '../../app/core-client';
import { currentList, useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  EmptyState,
  InlineAlert,
  Picker,
  Skeleton,
  StatusLight,
  TextAreaField,
} from '../../primitives';
import { InlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import { classifiedThreadPath, threadPath, useConversationNavigation } from '../chat/data';
import { useThreads } from './data';
import {
  candidateChoice,
  candidateCommandError,
  comparisonCreation,
  sameCandidate,
  useCandidateSet,
  useCandidateSets,
  useCandidateVersions,
} from './evaluation-data';

/** Exact candidate comparison uses existing unsent Artifact pins; no selection starts work. */
export function ArtifactCandidateSets(props: {
  workspaceId: string;
  draftCandidates: EvaluationCandidate[];
  disabled: boolean;
  onRemoveCandidate: (candidate: EvaluationCandidate) => void;
  onClearDraft?: () => void;
  onDraftLockedChange?: (locked: boolean) => void;
}) {
  const { workspaceId } = props;
  const client = useCoreClient();
  const navigate = useNavigate();
  const list = useCandidateSets(workspaceId);
  const [inspection, setInspection] = useState<{
    workspaceId: string;
    candidateSetId: string;
  } | null>(null);
  const selectedId = inspection?.workspaceId === workspaceId ? inspection.candidateSetId : null;
  const detail = useCandidateSet(workspaceId, selectedId);
  const visibleSet =
    list.isSuccess && list.data.some((set) => set.candidateSetId === selectedId) && detail.isSuccess
      ? detail.data
      : undefined;
  const originals = useCandidateVersions(workspaceId, visibleSet);
  const threads = useThreads(workspaceId);
  const navigation = useConversationNavigation(workspaceId);
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const comparison = changes.forms.bind(
    comparisonCreation,
    { workspaceId },
    { revision: null, values: { candidates: props.draftCandidates } },
    cache
  );
  const form = changes.forms.bind(
    candidateChoice,
    { workspaceId, candidateSetId: selectedId ?? '' },
    { revision: null, values: { candidate: null, note: '' } },
    cache
  );
  const creation = comparison.state;
  const choice = form.state;
  const [destinations, setDestinations] = useState<Record<string, string>>({});
  const destination = destinations[form.key] ?? '';
  const local = form.values;
  const candidate = local.candidate;
  const candidateIndex = candidate
    ? (visibleSet?.candidates.findIndex((c) => sameCandidate(c, candidate)) ?? -1)
    : -1;
  function changeDraft(change: Partial<typeof local>) {
    form.edit(change);
  }
  const [refreshed, setRefreshed] = useState<string>();
  const context = useRef({ workspaceId, selectedId });
  context.current = { workspaceId, selectedId };
  const creationLocked = comparison.locked || creation?.phase === 'refused';
  const onDraftLockedChange = props.onDraftLockedChange;
  useEffect(() => {
    onDraftLockedChange?.(creationLocked);
  }, [creationLocked, onDraftLockedChange]);
  const current = visibleSet?.judgements.filter((judgement) => judgement.kind === 'select').at(-1);
  const currentCandidate = current?.kind === 'select' ? current.choice : null;
  const authorizedThreads = threads.isSuccess
    ? threads.data.filter((thread) => thread.status === 'active')
    : [];
  const readReady = Boolean(
    visibleSet &&
      originals.isSuccess &&
      !list.isFetching &&
      !detail.isFetching &&
      !originals.isFetching
  );
  const writeBlocked = props.disabled || form.locked || choice?.phase === 'refused' || !readReady;
  const selectedOriginal =
    originals.isSuccess && currentCandidate
      ? originals.data.find((record) => sameCandidate(record.version, currentCandidate))
      : null;
  const nextThread = authorizedThreads.find((thread) => thread.id === destination);
  const nextDestination = nextThread
    ? classifiedThreadPath(
        workspaceId,
        nextThread.id,
        navigation.isSuccess ? navigation.data : undefined
      )
    : null;

  function createComparison() {
    if (
      props.disabled ||
      creationLocked ||
      comparison.values.candidates.length < 2 ||
      !list.isSuccess ||
      list.isFetching
    )
      return;
    createdFrom.current = { workspaceId, selectedId };
    setRefreshed(undefined);
    void comparison.send?.();
  }
  const createdFrom = useRef<{ workspaceId: string; selectedId: string | null } | undefined>(
    undefined
  );
  useChangeResult(changes, comparison.key, 'evaluation.candidate-set-create', (state) => {
    if (
      !state.reference ||
      createdFrom.current?.workspaceId !== workspaceId ||
      createdFrom.current.selectedId !== selectedId
    )
      return;
    props.onClearDraft?.();
    setInspection({ workspaceId, candidateSetId: state.reference });
  });
  function recordChoice() {
    if (writeBlocked || !visibleSet || !originals.isSuccess || candidateIndex < 0) return;
    setRefreshed(undefined);
    void form.send?.();
  }
  async function refreshComparison(key: string) {
    const source = { workspaceId, selectedId };
    const results = await Promise.all([
      list.refetch(),
      ...(selectedId ? [detail.refetch(), originals.refetch()] : []),
    ]);
    if (
      context.current.workspaceId === source.workspaceId &&
      context.current.selectedId === source.selectedId
    )
      setRefreshed(results.every((result) => result.isSuccess) ? key : undefined);
    return results.find((r) => r.isError);
  }

  function notice(state: typeof choice) {
    return (
      state &&
      state.phase !== 'confirmed' && (
        <div key={state.key} className="flex flex-col gap-2">
          {state.phase === 'sending' ? (
            <StatusLight tone="notice">
              {state === creation ? 'Creating comparison' : 'Recording choice'}
            </StatusLight>
          ) : null}
          <ChangeStatus
            changes={changes}
            state={state}
            refresh={state === creation ? () => list.refetch() : () => refreshComparison(state.key)}
            allowRepeat={
              !props.disabled &&
              list.isSuccess &&
              (state === creation || (readReady && candidateIndex >= 0))
            }
            current={
              state?.looked && (
                <p>
                  {state === creation
                    ? currentList
                    : selectedOriginal
                      ? `${selectedOriginal.artifact.title} is chosen now.`
                      : 'No choice is recorded.'}
                </p>
              )
            }
            refused={
              state.phase === 'refused' && <InlineAlert message={candidateCommandError(state)} />
            }
          />
          {state.phase === 'refused' ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={props.disabled}
                onPress={() => void refreshComparison(state.key)}
              >
                Refresh comparisons
              </Button>
              {refreshed === state.key &&
              list.isSuccess &&
              !list.isFetching &&
              (!selectedId || readReady) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={props.disabled}
                  onPress={() => {
                    changes.dismiss(state.key);
                  }}
                >
                  Edit refused request
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      )
    );
  }
  return (
    <section className="flex flex-col gap-3" aria-label="Artifact comparisons">
      <h2 className="text-sm font-bold text-fg">Compare exact candidates</h2>
      <p className="text-sm text-fg-muted">
        Add at least two exact versions from Artifact history. A comparison keeps its original
        members. Recording a choice starts no work.
      </p>
      {comparison.values.candidates.length ? (
        <ol className="flex flex-col gap-2" aria-label="New comparison candidates">
          {comparison.values.candidates.map((candidate) => (
            <li
              key={`${candidate.artifactId}:${candidate.artifactVersion}`}
              className="flex flex-wrap items-center gap-2 text-sm text-fg"
            >
              <span className="break-all">
                {candidate.artifactId} · version {candidate.artifactVersion}
              </span>
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={creationLocked || props.disabled}
                onPress={() => props.onRemoveCandidate(candidate)}
              >
                Remove version {candidate.artifactVersion}
              </ActionButton>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-fg-muted">No candidates in the new comparison.</p>
      )}
      <Button
        size="sm"
        isDisabled={
          props.disabled ||
          creationLocked ||
          comparison.values.candidates.length < 2 ||
          !list.isSuccess ||
          list.isFetching
        }
        onPress={createComparison}
      >
        Create comparison
      </Button>
      {notice(creation)}
      {(!visibleSet || !originals.isSuccess) && notice(choice)}
      {list.isError ? (
        <InlineAlert
          message="Couldn't load comparisons. Their current content is unavailable."
          onRetry={() => void list.refetch()}
        />
      ) : !list.isSuccess ? (
        <Skeleton lines={3} />
      ) : (
        <>
          {list.data.length ? (
            <ul className="flex flex-col gap-2" aria-label="Saved comparisons">
              {list.data.map((record) => (
                <li key={record.candidateSetId}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={() => {
                      setInspection({ workspaceId, candidateSetId: record.candidateSetId });
                      setRefreshed(undefined);
                    }}
                  >
                    Open comparison {record.candidateSetId}
                  </Button>
                </li>
              ))}
            </ul>
          ) : !selectedId ? (
            <EmptyState icon="file" title="No saved comparisons" />
          ) : null}
          {selectedId ? (
            detail.isError ? (
              <InlineAlert
                message="Couldn't read that comparison. Its candidates and choices are unavailable."
                onRetry={() => void detail.refetch()}
              />
            ) : !detail.isSuccess ? (
              <Skeleton lines={4} />
            ) : visibleSet ? (
              originals.isError ? (
                <InlineAlert
                  message="Couldn't read every exact candidate. Comparison content and use are unavailable."
                  onRetry={() => void originals.refetch()}
                />
              ) : !originals.isSuccess ? (
                <Skeleton lines={6} />
              ) : (
                <>
                  <p className="text-xs text-fg-muted">
                    Created by {visibleSet.createdBy.id} ·{' '}
                    <time dateTime={visibleSet.createdAt}>{visibleSet.createdAt}</time>
                  </p>
                  <section
                    className="grid gap-4 md:grid-cols-2"
                    aria-label="Exact comparison originals"
                  >
                    {originals.data.map((record) => (
                      <article
                        key={`${record.artifact.id}:${record.artifact.version}`}
                        className="flex min-w-0 flex-col gap-2"
                      >
                        <h3 className="break-words text-sm font-bold text-fg">
                          {record.artifact.title} · version {record.artifact.version}
                        </h3>
                        <dl className="text-xs text-fg-muted">
                          <dt>Parent version</dt>
                          <dd>
                            {record.version.parentVersion === null
                              ? 'No parent'
                              : `Version ${record.version.parentVersion}`}
                          </dd>
                          <dt>SHA-256</dt>
                          <dd className="break-all">{record.artifact.contentDigest}</dd>
                          <dt>Actor</dt>
                          <dd className="break-all">
                            {record.version.actor.kind}: <span>{record.version.actor.id}</span>
                          </dd>
                          <dt>Recorded at</dt>
                          <dd>
                            <time dateTime={record.version.recordedAt}>
                              {record.version.recordedAt}
                            </time>
                          </dd>
                          <dt>Producing Turn</dt>
                          <dd className="break-all">
                            {record.version.turnId ?? 'No producing Turn'}
                          </dd>
                        </dl>
                        {record.version.threadId ? (
                          <Link
                            className="text-sm text-accent underline"
                            to={threadPath(workspaceId, record.version.threadId)}
                          >
                            View producing conversation
                          </Link>
                        ) : null}
                        {record.artifact.content.format === 'file' ? (
                          <p className="text-sm text-fg-muted">
                            {record.artifact.content.mediaType} ·{' '}
                            {record.artifact.content.byteLength.toLocaleString()} bytes
                          </p>
                        ) : (
                          <InlineOutput
                            byteLength={utf8ByteLength(record.artifact.content.body)}
                            href={client.artifactFiles.browserDownloadUrl({
                              workspaceId,
                              artifactId: record.artifact.id,
                              artifactVersion: record.artifact.version,
                            })}
                          >
                            <pre className="whitespace-pre-wrap break-words text-sm text-fg">
                              {record.artifact.content.body}
                            </pre>
                          </InlineOutput>
                        )}
                        <AriaLink
                          className="text-sm text-accent underline"
                          href={client.artifactFiles.browserDownloadUrl({
                            workspaceId,
                            artifactId: record.artifact.id,
                            artifactVersion: record.artifact.version,
                          })}
                        >
                          Download version {record.artifact.version}
                        </AriaLink>
                      </article>
                    ))}
                  </section>
                  <div className="contents" data-held={form.locked}>
                    <Picker
                      label="Candidate choice"
                      items={originals.data.map((record, index) => ({
                        id: String(index),
                        label: `${record.artifact.title} · version ${record.artifact.version} · ${record.artifact.id}`,
                      }))}
                      selectedKey={candidateIndex < 0 ? null : String(candidateIndex)}
                      onSelectionChange={(key) =>
                        changeDraft({
                          candidate: key === null ? null : visibleSet.candidates[Number(key)],
                        })
                      }
                      isDisabled={writeBlocked}
                    />
                    <TextAreaField
                      label="Choice note"
                      value={local.note}
                      onChange={(note) => changeDraft({ note })}
                      isDisabled={writeBlocked}
                    />
                    <Button
                      size="sm"
                      isDisabled={writeBlocked || candidateIndex < 0}
                      onPress={recordChoice}
                    >
                      Record choice
                    </Button>
                    {notice(choice)}
                  </div>
                  <h3 className="text-sm font-bold text-fg">Choice history</h3>
                  {visibleSet.judgements.length ? (
                    <ol className="flex flex-col gap-2" aria-label="Comparison judgement history">
                      {visibleSet.judgements.map((judgement) => (
                        <li key={judgement.requestId} className="text-sm text-fg">
                          <p>
                            {judgement.kind} ·{' '}
                            <span className="break-all">{judgement.actor.id}</span> ·{' '}
                            <time dateTime={judgement.recordedAt}>{judgement.recordedAt}</time>
                          </p>
                          {judgement.kind === 'select' ? (
                            <p className="break-all">
                              {judgement.choice.artifactId} · version{' '}
                              {judgement.choice.artifactVersion} · {judgement.choice.contentDigest}
                            </p>
                          ) : judgement.kind === 'rate' ? (
                            <p>
                              {judgement.choice.value} on {judgement.choice.lowerBound} to{' '}
                              {judgement.choice.upperBound}
                            </p>
                          ) : null}
                          {judgement.note ? (
                            <p className="whitespace-pre-wrap">{judgement.note}</p>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-sm text-fg-muted">No choice recorded.</p>
                  )}
                  {currentCandidate ? (
                    <p className="break-all text-sm text-fg">
                      Current choice: {currentCandidate.artifactId} · version{' '}
                      {currentCandidate.artifactVersion}
                    </p>
                  ) : null}
                  <Picker
                    label="Next conversation"
                    items={authorizedThreads.map((thread) => ({
                      id: thread.id,
                      label: thread.name ?? 'Untitled conversation',
                    }))}
                    selectedKey={destination || null}
                    onSelectionChange={(key) =>
                      setDestinations((old) => ({
                        ...old,
                        [form.key]: key === null ? '' : String(key),
                      }))
                    }
                    isDisabled={writeBlocked || !threads.isSuccess}
                  />
                  {threads.isError ? (
                    <InlineAlert
                      message="Couldn't load conversations."
                      onRetry={() => void threads.refetch()}
                    />
                  ) : null}
                  <Button
                    size="sm"
                    isDisabled={
                      writeBlocked ||
                      !currentCandidate ||
                      !nextDestination ||
                      selectedOriginal?.artifact.status !== 'ready'
                    }
                    onPress={() => {
                      if (
                        !currentCandidate ||
                        !nextThread ||
                        !nextDestination ||
                        writeBlocked ||
                        selectedOriginal?.artifact.status !== 'ready'
                      )
                        return;
                      navigate(nextDestination, {
                        state: {
                          candidateInput: {
                            workspaceId,
                            threadId: nextThread.id,
                            ...currentCandidate,
                          },
                        },
                      });
                    }}
                  >
                    Use selected in next Turn
                  </Button>
                  <p className="text-xs text-fg-muted">
                    Use adds the exact selected version to a conversation draft. Send remains
                    explicit.
                  </p>
                </>
              )
            ) : (
              <p className="text-sm text-fg-muted" role="status">
                This comparison is not in the current authorized list.
              </p>
            )
          ) : null}
        </>
      )}
    </section>
  );
}
