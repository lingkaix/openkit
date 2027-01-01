import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useCoreClient } from '../../app/core-client';
import { held } from '../../app/sent-change';
import { ActionButton, Button, DiffView, InlineAlert, Skeleton } from '../../primitives';
import {
  type AttentionRow,
  isSupportedKnowledgeProposalOwnerScope,
  type KnowledgeProposalDecision,
  type KnowledgeProposalDecisionInput,
  type KnowledgeProposalPreview,
  knowledgeProposalDecisionErrorMessage,
  knowledgeProposalOwnerLabel,
  knowledgeProposalOwnerScopeKey,
  proposalHome,
  readKnowledgeProposal,
  type useSubmitKnowledgeProposalDecision,
} from './data';
import { readKnowledgePageLifecycle } from './knowledge-okf';

const reviewAction = 'h-auto min-h-control-sm max-w-full self-start py-1';

type Source = KnowledgeProposalDecisionInput['source'];
type Preview = KnowledgeProposalPreview;

/** Only a preview of the displayed candidate can enable its acceptance. */
function assertIdentity(preview: Preview, source: Source): Preview {
  if (
    preview.proposalId !== source.knowledgeProposalId ||
    preview.versionNumber !== source.versionNumber ||
    preview.baseRevision !== source.baseRevision ||
    preview.candidateRevision !== source.candidateRevision
  )
    throw new Error('The proposal changed. Refresh the Knowledge page.');
  return preview;
}

/** Maps only the current row's supported native decision actions. */
function decisionFor(action: AttentionRow['actions'][number]): KnowledgeProposalDecision | null {
  if (action.method !== 'POST') return null;
  switch (action.kind) {
    case 'accept_knowledge':
      return 'accepted';
    case 'reject_knowledge':
      return 'rejected';
    case 'defer':
      return 'deferred';
    default:
      return null;
  }
}

function previewKey(source: Source) {
  return [
    'knowledge-proposal-preview',
    knowledgeProposalOwnerScopeKey(source.ownerScope),
    source.workspaceId,
    source.knowledgeProposalId,
    String(source.versionNumber ?? ''),
    source.baseRevision ?? '',
    source.candidateRevision ?? '',
  ];
}

export function UnlistedDecisions({
  decision,
  workspaceId,
}: {
  decision: ReturnType<typeof useSubmitKnowledgeProposalDecision>;
  workspaceId: string;
}) {
  return decision.changes
    .unshown(proposalHome(workspaceId))
    .map((state) => (
      <ChangeStatus key={state.key} changes={decision.changes} state={state} fallback />
    ));
}

export function KnowledgeProposalReview({
  row,
  blocked,
  decision,
  onRecorded,
}: {
  row: AttentionRow;
  blocked: boolean;
  decision: ReturnType<typeof useSubmitKnowledgeProposalDecision>;
  onRecorded?: (input: KnowledgeProposalDecisionInput) => void;
}) {
  const [reason, setReason] = useState<{ key: string; message: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  if (row.source.type !== 'knowledge') return null;
  const source = row.source;
  const key = JSON.stringify(previewKey(source));
  const form = decision.bind(source);
  const choices = [form, decision.bind(source, 'rejected'), decision.bind(source, 'deferred')];
  const state =
    form.by ??
    choices.find((entry) => held(entry.state))?.state ??
    choices.find((entry) => entry.state?.phase === 'refused')?.state;
  const disabled = blocked || !form.send;
  async function submit(input: KnowledgeProposalDecisionInput) {
    if (disabled) return;
    setReason(null);
    for (const choice of choices)
      if (choice.state?.phase === 'refused') decision.changes.dismiss(choice.key);
    const controller = new AbortController();
    active.current = controller;
    const result = await decision.bind(source, input.decision).send?.(undefined, {
      signal: controller.signal,
      refused(error) {
        if (input.decision === 'accepted') {
          const info = knowledgeProposalDecisionErrorMessage(error, input.decision);
          if (!info.uncertain) setReason({ key, message: info.message });
        }
      },
    });
    if (!controller.signal.aborted && result?.phase === 'confirmed') onRecorded?.(input);
  }
  return (
    <div className="min-w-0">
      <KnowledgeProposalRow
        key={held(state) ? `held:${key}` : key}
        row={row}
        blocked={disabled}
        onDecide={submit}
      />
      {state?.phase === 'sending' ? (
        <p role="status" className="text-sm text-fg-muted">
          Recording proposal decision.
        </p>
      ) : null}
      <ChangeStatus
        changes={decision.changes}
        state={state}
        refresh={form.refresh}
        current={
          <>
            {state?.verb && <p>You sent: {state.verb}.</p>}
            {state?.looked && <p>This proposal is still in the list.</p>}
          </>
        }
        refused={
          reason?.key === key ? (
            <InlineAlert
              message={reason.message}
              action={
                <ActionButton
                  className={reviewAction}
                  onPress={async () => {
                    await form
                      .refresh()
                      .then(() => decision.changes.dismiss(state?.key ?? form.key))
                      .catch(() => {});
                  }}
                >
                  Refresh
                </ActionButton>
              }
            />
          ) : undefined
        }
      />
    </div>
  );
}

/** Displays exact saved candidate changes before accepting the identity shown to the user. */
export function KnowledgeProposalRow({
  row,
  blocked,
  onDecide,
}: {
  row: AttentionRow;
  blocked: boolean;
  onDecide: (input: KnowledgeProposalDecisionInput) => void;
}) {
  const client = useCoreClient();
  const [open, setOpen] = useState(false);
  const [inspected, setInspected] = useState<string[]>([]);
  const [reading, setReading] = useState<string | null>(null);
  const nextPage = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const accept = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const source = row.source as Source;
  const supported = isSupportedKnowledgeProposalOwnerScope(source);
  const ownerLabel = knowledgeProposalOwnerLabel(source.ownerScope);
  const inspectable =
    supported &&
    source.status !== 'recovery_required' &&
    Boolean(source.versionNumber && source.baseRevision && source.candidateRevision);
  const key = previewKey(source);
  const preview = useQuery({
    queryKey: key,
    queryFn: async () => assertIdentity(await readKnowledgeProposal(client, source), source),
    enabled: open && inspectable,
    retry: false,
    refetchOnMount: 'always',
  });
  const displayed = open && preview.isSuccess && !preview.isFetching ? preview.data : null;
  useEffect(() => {
    if (!displayed) setInspected((current) => (current.length ? [] : current));
  }, [displayed]);
  const next = displayed?.paths.find((path) => !inspected.includes(path));
  const complete = Boolean(displayed?.paths.length && !next);
  useEffect(() => {
    if (!returnFocus.current || !inspected.length) return;
    returnFocus.current = false;
    if (complete) accept.current?.focus();
    else nextButton.current?.focus();
  }, [complete, inspected]);
  return (
    <div className="flex min-w-0 flex-col gap-3 py-2">
      <div className="flex min-w-0 flex-wrap items-start gap-2 pointer-coarse:gap-3.5">
        <div className="min-w-0 grow basis-60 py-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <p className="text-sm font-bold text-fg-strong">{row.title}</p>
            {ownerLabel ? (
              <span className="text-xs font-medium text-fg-muted">{ownerLabel}</span>
            ) : null}
            {source.versionNumber !== undefined && source.versionNumber > 1 ? (
              <span className="text-xs font-medium text-fg-muted">
                Version {source.versionNumber}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-fg-muted">{row.summary}</p>
        </div>
        {supported ? (
          <div className="flex min-w-0 flex-wrap items-start gap-2 pointer-coarse:gap-3.5">
            {inspectable ? (
              <ActionButton
                isQuiet
                size="sm"
                className={reviewAction}
                aria-expanded={open}
                isDisabled={blocked}
                onPress={() => {
                  setReading(null);
                  setOpen(!open);
                }}
              >
                {open ? 'Hide changes' : 'Inspect changes'}
              </ActionButton>
            ) : null}
            {row.actions.map((action) => {
              const decision = decisionFor(action);
              return decision ? (
                <div key={action.kind} className="flex flex-col items-start gap-1">
                  <Button
                    size="sm"
                    className={reviewAction}
                    ref={decision === 'accepted' ? accept : undefined}
                    variant={decision === 'accepted' ? 'primary' : 'secondary'}
                    isDisabled={
                      blocked || action.disabled === true || (decision === 'accepted' && !complete)
                    }
                    onPress={() => onDecide({ source, decision })}
                  >
                    {action.label}
                  </Button>
                  {action.reason ? (
                    <p className="max-w-64 text-xs text-fg-muted">{action.reason}</p>
                  ) : null}
                </div>
              ) : null;
            })}
          </div>
        ) : null}
      </div>
      {supported &&
      row.actions.some((action) => decisionFor(action) === 'accepted' && !action.disabled) &&
      !complete ? (
        <p className="text-xs text-fg-muted">
          Read every part and mark each changed page inspected to enable Accept.
        </p>
      ) : null}
      {open ? (
        <div className="flex min-w-0 flex-col gap-3 pointer-coarse:gap-3.5">
          {preview.isPending || preview.isFetching ? <Skeleton lines={2} /> : null}
          {preview.isError ? (
            <InlineAlert
              message="Couldn't read the saved proposal. Refresh if its identity changed."
              onRetry={() => {
                setInspected([]);
                void preview.refetch();
              }}
            />
          ) : null}
          {displayed ? (
            <div className="flex flex-col gap-1">
              {displayed.previousVersion ? (
                <p className="text-xs text-fg-muted">
                  Updated to version {displayed.versionNumber} from version{' '}
                  {displayed.previousVersion.versionNumber} after the base notebook changed.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-3">
                <p role="status" className="text-sm text-fg">
                  {inspected.length} of {displayed.paths.length}{' '}
                  {displayed.paths.length === 1 ? 'page' : 'pages'} inspected
                </p>
                {next ? (
                  <ActionButton
                    size="sm"
                    className={reviewAction}
                    ref={nextButton}
                    isDisabled={blocked}
                    onPress={() => {
                      setReading(next);
                      nextPage.current?.focus();
                    }}
                  >
                    Next unreviewed
                  </ActionButton>
                ) : null}
              </div>
            </div>
          ) : null}
          {displayed
            ? displayed.paths.map((path) => (
                <ProposalPage
                  key={path}
                  source={source}
                  path={path}
                  previousVersion={displayed.previousVersion}
                  open={reading === path}
                  onToggle={() => setReading(reading === path ? null : path)}
                  trigger={path === next ? nextPage : undefined}
                  paths={displayed.paths}
                  queryKey={key}
                  blocked={blocked}
                  inspected={inspected.includes(path)}
                  onUnavailable={() =>
                    setInspected((current) =>
                      current.includes(path) ? current.filter((value) => value !== path) : current
                    )
                  }
                  onInspected={() => {
                    returnFocus.current = true;
                    setInspected((current) => [...current, path]);
                  }}
                />
              ))
            : null}
        </div>
      ) : null}
    </div>
  );
}

/** Pages a selected exact before/after pair without treating an excerpt as the complete diff. */
function ProposalPage({
  source,
  path,
  paths,
  previousVersion,
  open,
  onToggle,
  trigger,
  queryKey,
  blocked,
  inspected,
  onInspected,
  onUnavailable,
}: {
  source: Source;
  path: string;
  paths: string[];
  previousVersion?: Preview['previousVersion'];
  open: boolean;
  onToggle: () => void;
  trigger?: React.Ref<HTMLButtonElement>;
  queryKey: string[];
  blocked: boolean;
  inspected: boolean;
  onInspected: () => void;
  onUnavailable: () => void;
}) {
  const client = useCoreClient();
  const chunks = useInfiniteQuery({
    queryKey: [...queryKey, path],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const value = assertIdentity(
        await readKnowledgeProposal(client, source, { path, offset: pageParam }),
        source
      );
      if (
        value.path !== path ||
        value.paths.length !== paths.length ||
        !paths.every((entry) => value.paths.includes(entry)) ||
        value.nextOffset === undefined ||
        (value.nextOffset !== null && value.nextOffset <= pageParam) ||
        value.before === undefined ||
        value.after === undefined
      )
        throw new Error('The complete page preview is unavailable.');
      return value;
    },
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    enabled: open,
    retry: false,
    refetchOnMount: 'always',
  });
  const complete = chunks.isSuccess && !chunks.isFetching && !chunks.hasNextPage;
  const lifecycle =
    complete && !path.startsWith('@sources/') && !/(^|\/)(index|log)\.md$/i.test(path)
      ? readKnowledgePageLifecycle(chunks.data.pages.map(({ after }) => after ?? '').join(''))
      : null;
  useEffect(() => {
    if (!complete) onUnavailable();
  }, [complete, onUnavailable]);
  return (
    <div className="flex min-w-0 flex-col gap-2 pointer-coarse:gap-3.5">
      <ActionButton
        ref={trigger}
        size="sm"
        className={reviewAction}
        isQuiet
        aria-expanded={open}
        isDisabled={blocked}
        onPress={onToggle}
      >
        {open ? `Hide ${path}` : `Read ${path}`}
      </ActionButton>
      {open ? (
        <>
          {chunks.isPending || chunks.isFetching ? <Skeleton lines={2} /> : null}
          {chunks.isError ? (
            <InlineAlert
              message={`Couldn't read ${path}. Acceptance remains unavailable.`}
              onRetry={() => {
                void chunks.refetch();
              }}
            />
          ) : null}
          {lifecycle && chunks.isSuccess && !chunks.isFetching ? (
            <p className="text-xs text-fg-muted">
              {lifecycle === 'draft' ? 'draft, excluded from ordinary retrieval' : lifecycle}
            </p>
          ) : null}
          {chunks.isSuccess && !chunks.isFetching
            ? chunks.data.pages.map((chunk, index) => (
                <div key={`${path}-${chunk.nextOffset ?? 'last'}`} className="flex flex-col gap-2">
                  {previousVersion &&
                  chunk.previousBase !== undefined &&
                  chunk.previousBase !== chunk.before ? (
                    <DiffView
                      before={chunk.previousBase ?? ''}
                      after={chunk.before ?? ''}
                      beforeLabel={`${path} version ${previousVersion.versionNumber} base, part ${index + 1}${chunk.previousBase === null ? ' (absent)' : ''}`}
                      afterLabel={`${path} current base, part ${index + 1}${chunk.before === null ? ' (absent)' : ''}`}
                    />
                  ) : null}
                  <DiffView
                    before={chunk.before ?? ''}
                    after={chunk.after ?? ''}
                    beforeLabel={`${path} before, part ${index + 1}${chunk.before === null ? ' (absent)' : ''}`}
                    afterLabel={`${path} after, part ${index + 1}${chunk.after === null ? ' (removed)' : ''}`}
                  />
                </div>
              ))
            : null}
          {chunks.isSuccess && chunks.hasNextPage ? (
            <Button
              size="sm"
              className={reviewAction}
              variant="secondary"
              isDisabled={blocked || chunks.isFetching}
              onPress={() => {
                void chunks.fetchNextPage();
              }}
            >
              Read next part of {path}
            </Button>
          ) : null}
          <ActionButton
            isQuiet
            size="sm"
            className={reviewAction}
            isDisabled={blocked || !complete || inspected}
            onPress={onInspected}
          >
            {inspected ? `${path} inspected` : `Mark ${path} inspected`}
          </ActionButton>
        </>
      ) : null}
    </div>
  );
}
