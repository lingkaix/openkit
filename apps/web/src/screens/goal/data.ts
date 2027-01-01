import type { OperationInput, WorkspaceQuickAction } from '@openkit/app-api-schemas';
import type { CoreClient, GetArtifactResponse } from '@openkit/core-client';
import type { QueryClient } from '@tanstack/react-query';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { type Baseline, defineForm, type ReadSource } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import {
  changeKey,
  held,
  threadHome,
  useChangeResult,
  useSentChanges,
} from '../../app/sent-change';
import { useAccountVisit } from '../account/AccountScope';
import { accountGeneration } from '../account/generation';
import { useAccountCredentials, useAccountIdentity } from '../account/session';
import { decisionKey, threadPath, threadRouteState } from '../chat/data';
import { workspaceKeys } from '../workspace/data';
import {
  activeCoordinatorPermission,
  buildDelegationProposal,
  type GoalAgentChoice,
  type GoalCard,
  type GoalDelegationRecord,
  type GoalPermissionAction,
  type GoalRecord,
  type GoalSettings,
  type GoalView,
  parseOptionalFutureTimestamp,
  withGoalContainer,
} from './goal-authority';

export { useCurrentWorkspaceId } from '../chat/data';
export type { GoalCard, GoalDelegationRecord, GoalRecord, GoalSettings, GoalView };
/** One server-owned, version-keyed Artifact Review projection. */
export type ArtifactReview = Awaited<
  ReturnType<CoreClient['operations']['artifact.review-list']>
>['reviews'][number];
/** Public decision input accepted by the exact Artifact Review endpoint. */
export type ArtifactReviewDecisionInput = Omit<
  Parameters<CoreClient['operations']['artifact.review.decide']>[0],
  'workspaceId' | 'artifactId' | 'artifactVersion'
>;

/** Query identity follows the ordinary Coordinator Thread and retains Artifact Review ownership. */
export const goalKeys = {
  view: (workspaceId: string, threadId: string) => ['goal', workspaceId, threadId] as const,
  artifact: (workspaceId: string, artifactId: string) =>
    ['artifact', workspaceId, artifactId] as const,
  reviews: (workspaceId: string, artifactId: string) =>
    ['artifact-reviews', workspaceId, artifactId] as const,
};
const EMPTY_AGENTS: readonly GoalAgentChoice[] = [];

/** Lists enabled Worker agents available in one Workspace for explicit Goal permission selection. */
export function useGoalWorkspaceAgents(workspaceId: string | null, enabled: boolean) {
  const client = useCoreClient();
  const hasOp = typeof client.operations?.['workspace.resources'] === 'function';
  const query = useQuery<readonly GoalAgentChoice[]>({
    queryKey: ['goal-workspace-agents', workspaceId ?? ''],
    enabled: enabled && Boolean(workspaceId) && hasOp,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await client.operations['workspace.resources'](
        { workspaceId: workspaceId as string },
        { signal }
      );
      return response.agents
        .filter((agent) => agent.status === 'enabled' && agent.id !== 'goal-coordinator')
        .map((agent) => ({ id: agent.id, name: agent.name }));
    },
  });
  return {
    agents: query.data ?? EMPTY_AGENTS,
    isLoading: hasOp && enabled && Boolean(workspaceId) && query.isPending,
    isError: query.isError,
    refetch: () => void query.refetch(),
  };
}

/**
 * Resolves the signed-in user ID and deployment-administrator capability for Goal authority gating.
 * Fails closed (`userId: null`, `isAdministrator: false`) whenever identity or credentials are
 * pending, errored, or unverified so non-authorized readers never see privileged controls or links.
 */
export function useGoalViewerAuthority(
  enabled: boolean,
  checkAdministrator: boolean
): { readonly userId: string | null; readonly isAdministrator: boolean } {
  const client = useCoreClient();
  const identity = useAccountIdentity();
  const visit = useAccountVisit();
  const hasCallerRead = typeof client.operations?.['caller.read'] === 'function';
  const hasCredentialList = typeof client.operations?.['credential.list'] === 'function';
  const fallbackCaller = useQuery<{
    readonly userId: string;
    readonly kind: 'local' | 'session' | 'token' | null;
  }>({
    queryKey: ['goal-viewer-caller', accountGeneration()],
    enabled: enabled && !identity.isSuccess && !identity.isError && hasCallerRead,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const caller = await visit.caller(client, signal);
      return { userId: caller.userId, kind: caller.credential?.kind ?? null };
    },
  });
  const caller = identity.isSuccess
    ? { userId: identity.data.userId, kind: identity.data.kind }
    : !identity.isError && fallbackCaller.isSuccess
      ? fallbackCaller.data
      : null;
  const { current: credentials } = useAccountCredentials(
    enabled &&
      checkAdministrator &&
      hasCredentialList &&
      caller !== null &&
      caller.kind !== null &&
      caller.kind !== 'local'
  );
  if (!caller) return { userId: null, isAdministrator: false };
  return {
    userId: caller.userId,
    isAdministrator: caller.kind === 'local' || credentials?.canManageServerCredentials === true,
  };
}

/** Reads only current owner projections; reading never proposes or admits work. */
export function useGoalView(workspaceId: string | null, threadId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.view(workspaceId ?? '', threadId),
    queryFn: async () => {
      const generation = accountGeneration();
      const view = await client.operations['goal.read']({
        workspaceId: workspaceId!,
        threadId,
      });
      if (generation !== accountGeneration()) {
        throw new Error('Discarded an earlier account response.');
      }
      return view;
    },
    enabled: Boolean(workspaceId && threadId),
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
  });
}
type Intent = Omit<OperationInput<'goal.intent.revise'>, 'requestId'>;
export type PermissionChoice = {
  selectedAgents: readonly string[];
  selectedActions: readonly GoalPermissionAction[];
  notAfterRaw: string;
};
type PermissionEditor = PermissionChoice & {
  mode: 'grant' | 'change';
  scopeKind: '' | 'whole' | 'card';
  selectedCardId: string;
};
type NewGoal = { intent: string; permission?: PermissionChoice };
function initialPermission(workspaceId: string, choice: PermissionChoice) {
  // The expiry is checked before creation. Once the press is accepted, keep
  // that exact time even if the answer arrives after it has elapsed.
  return buildDelegationProposal({
    workspaceId,
    rootCardId: null,
    agentIds: choice.selectedAgents,
    actions: choice.selectedActions,
    notAfter: choice.notAfterRaw.trim()
      ? new Date(choice.notAfterRaw.trim()).toISOString()
      : undefined,
  });
}
function readyToCreate({ intent, permission }: NewGoal) {
  return (
    !!intent.trim() &&
    (!permission ||
      (permission.selectedAgents.length > 0 &&
        permission.selectedActions.length > 0 &&
        parseOptionalFutureTimestamp(permission.notAfterRaw).ok))
  );
}
type Scope = { workspaceId: string; threadId: string; goalId: string };
type CardScope = Scope & { cardId: string };
const goalPath = (t: Scope) => ['goal', t.workspaceId, t.goalId];
const governance = (t: Scope) => [...goalPath(t), 'settings'];
const cardPath = (t: CardScope) => [...goalPath(t), 'card', t.cardId];
function scope({ workspaceId, threadId, goalId }: Scope) {
  return { workspaceId, threadId, goalId };
}
function install(cache: QueryClient, t: Scope, view: GoalView) {
  if (
    view?.goal?.goalId !== t.goalId ||
    view.goal.workspaceId !== t.workspaceId ||
    view.goal.threadId !== t.threadId
  )
    return;
  const key = goalKeys.view(t.workspaceId, t.threadId);
  void cache.cancelQueries({ queryKey: key, exact: true });
  cache.setQueryData<GoalView>(key, (old) =>
    old?.goal && old.goal.changeRevision > view.goal!.changeRevision ? old : view
  );
}
const intentPath = (t: Scope) => [...goalPath(t), 'intent'];
// A single board read covers the Goal and every card, including filtered rows.
const boardRead: ReadSource = (cache, key) => {
  if (key.length !== 3 || key[0] !== 'goal') return [];
  const view = cache.getQueryData<GoalView>(key);
  const goal = view?.goal;
  if (!goal || goal.workspaceId !== key[1] || goal.threadId !== key[2]) return [];
  return [
    { thing: goalPath(goal), revision: goal.changeRevision },
    { thing: intentPath(goal), revision: goal.intentRevision },
    ...(view.cards ?? []).map((card) => ({
      thing: cardPath({ ...scope(goal), cardId: card.cardId }),
      revision: card.revision,
    })),
  ];
};
const board = {
  answerIsRead: true as const,
  reads: boardRead,
  home: (t: Scope) => changeKey(...goalPath(t)),
  identity: goalPath,
  refresh: (cache: QueryClient, t: Scope) =>
    cache.invalidateQueries(
      { queryKey: goalKeys.view(t.workspaceId, t.threadId), exact: true },
      { throwOnError: true }
    ),
  install,
};
const governanceAction = { ...board, things: (t: Scope) => [governance(t)] };
const cardAction = {
  ...board,
  identity: cardPath,
  things: (t: CardScope) => [cardPath(t)],
  reference: (t: CardScope) => t.cardId,
};

export function settingsFields(settings: GoalSettings) {
  return {
    maxConcurrent: String(settings.maxConcurrentTasks ?? ''),
    boardChangesMode: settings.approvalPolicy.boardChanges,
    maxReturns: String(settings.maxReturnsBeforeStop ?? ''),
    reviewCadence: String(settings.reviewCadenceSeconds ?? ''),
  };
}
type SettingsFields = ReturnType<typeof settingsFields>;
function count(value: string) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}
export function settingsValues(v: SettingsFields): GoalSettings {
  return {
    maxConcurrentTasks: count(v.maxConcurrent),
    approvalPolicy: { boardChanges: v.boardChangesMode },
    maxReturnsBeforeStop: count(v.maxReturns),
    reviewCadenceSeconds: count(v.reviewCadence),
  };
}
export function cardFields(card: GoalCard) {
  return {
    description: card.description,
    boardOrder: String(card.boardOrder),
    line: card.line ?? '',
    labelsText: card.labels.join(', '),
    disposition: card.disposition === 'cut' ? ('parked' as const) : card.disposition,
    dispositionReason: card.dispositionReason ?? '',
  };
}
const labels = (value: string) =>
  value
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const reasonLabels = { reason: 'Reason' };
type Reason = { reason: string };
type CancelScope = Scope & { confirmCascadeDigest?: string };
const cancelGoal = defineForm<CancelScope, Reason, number>()({
  ...board,
  id: 'cancel-goal',
  observes: goalPath,
  operation: 'goal.cancel',
  words: 'the Goal was cancelled',
  labels: reasonLabels,
  things: (t) => [goalPath(t)],
  reference: (_, v) => v.reason,
  input: (t, v, b) => ({
    ...scope(t),
    expectedRevision: b.revision,
    reason: v.reason,
    ...(t.confirmCascadeDigest ? { confirmCascadeDigest: t.confirmCascadeDigest } : {}),
  }),
});
const cancelCard = defineForm<CancelScope & CardScope, Reason, number>()({
  ...cardAction,
  id: 'cancel-card',
  observes: cardPath,
  operation: 'goal.card.cancel',
  words: 'the card was cancelled',
  verb: (_, v) => `Cancel card — ${v.reason}`,
  labels: reasonLabels,
  input: (t, v, b) => ({
    ...scope(t),
    cardId: t.cardId,
    expectedRevision: b.revision,
    reason: v.reason,
    ...(t.confirmCascadeDigest ? { confirmCascadeDigest: t.confirmCascadeDigest } : {}),
  }),
});

export const goalForms = {
  settings: defineForm<Scope, SettingsFields, number>()({
    ...governanceAction,
    id: 'goal-settings',
    observes: goalPath,
    overwrites: true,
    operation: 'goal.settings.update',
    words: 'the Goal settings were saved',
    labels: {
      maxConcurrent: 'Max concurrent Tasks',
      boardChangesMode: 'Board change approval policy',
      maxReturns: 'Max formal returns before stop',
      reviewCadence: 'Review cadence in seconds',
    },
    input: (t, v, b) => ({
      ...scope(t),
      expectedRevision: b.revision,
      settings: settingsValues(v),
    }),
  }),
  pause: defineForm<Scope, Reason, number>()({
    ...governanceAction,
    id: 'pause',
    observes: goalPath,
    operation: 'goal.pause',
    words: 'the Goal was paused',
    labels: reasonLabels,
    input: (t, v, b) => ({ ...scope(t), reason: v.reason.trim(), expectedRevision: b.revision }),
  }),
  resume: defineForm<Scope, {}, number>()({
    ...governanceAction,
    id: 'resume',
    observes: goalPath,
    operation: 'goal.resume',
    words: 'the Goal was resumed',
    labels: {},
    input: (t, _v, b) => ({ ...scope(t), expectedRevision: b.revision }),
  }),
  continueCard: defineForm<CardScope, { settings: GoalSettings }, number>()({
    ...cardAction,
    id: 'continue-card',
    observes: goalPath,
    operation: 'goal.settings.update',
    words: 'the card was continued',
    labels: { settings: 'Goal settings' },
    things: (t) => [governance(t), cardPath(t)],
    input: (t, v, b) => ({
      ...scope(t),
      settings: v.settings,
      expectedRevision: b.revision,
      continueCardId: t.cardId,
    }),
  }),
  editCard: defineForm<CardScope, ReturnType<typeof cardFields>, number>()({
    ...cardAction,
    id: 'edit-card',
    observes: cardPath,
    overwrites: true,
    operation: 'goal.card.edit',
    dependsOn: { dispositionReason: ['disposition'] },
    words: 'the card was changed',
    labels: {
      description: 'Card description',
      line: 'Line',
      labelsText: 'Labels',
      boardOrder: 'Board order',
      disposition: 'Disposition',
      dispositionReason: 'Park reason',
    },
    input: (t, v, b) => ({
      ...scope(t),
      cardId: t.cardId,
      expectedRevision: b.revision,
      description: v.description,
      boardOrder: Number(v.boardOrder),
      line: v.line.trim() || null,
      labels: labels(v.labelsText),
      disposition: v.disposition,
      dispositionReason: v.disposition === 'parked' ? v.dispositionReason.trim() : null,
    }),
  }),
  cancelGoal,
  cancelCard,
  archive: archiveAction(false),
  restore: archiveAction(true),
  blockerGoal: { ...cancelGoal, id: 'blocker-cancel-goal' },
  blockerCard: { ...cancelCard, id: 'blocker-cancel-card' },
};
export function useGoalBlocker() {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  return (
    action: Extract<WorkspaceQuickAction, { operationId: 'goal.cancel' | 'goal.card.cancel' }>
  ) => {
    const current = {
      revision: action.input.expectedRevision,
      values: { reason: action.input.reason },
    };
    const form =
      action.operationId === 'goal.cancel'
        ? changes.forms.bind(goalForms.blockerGoal, action.input, current, cache)
        : changes.forms.bind(goalForms.blockerCard, action.input, current, cache);
    return { state: form.by ?? form.state, run: () => void form.send?.(), blocked: !form.send };
  };
}
type EntryFields = {
  body: string;
  kind: 'note' | 'decision' | 'summary' | 'request-changes';
  target: GoalView['tasks'][number]['turns'][number]['delivery'] | undefined;
};
const newCard = defineForm<
  Scope & { propose: boolean },
  { description: string; line: string; labels: string },
  null
>()({
  ...board,
  id: 'new-card',
  operation: 'goal.card.create',
  words: 'the card was added',
  labels: { description: 'Description', line: 'Line', labels: 'Labels' },
  things: (t) => [[...goalPath(t), 'new-card']],
  reference: (t) => (t.propose ? 'Propose card' : 'Add card'),
  input: (t, v) => ({
    ...scope(t),
    description: v.description,
    ...(t.propose ? { disposition: 'proposed' as const } : {}),
    ...(v.line.trim() ? { line: v.line.trim() } : {}),
    ...(labels(v.labels).length ? { labels: labels(v.labels) } : {}),
  }),
});
const link = defineForm<Scope, {}, null>()({
  ...board,
  id: 'link',
  operation: 'goal.conversation.link',
  words: 'the conversation was linked',
  labels: {},
  things: (t) => [[...goalPath(t), 'conversation']],
  input: scope,
});
const intentForm = defineForm<Scope, { intent: string }, number>()({
  ...board,
  id: 'edit-intent',
  observes: intentPath,
  overwrites: true,
  operation: 'goal.intent.revise',
  words: 'the Goal was changed',
  labels: { intent: 'Revised intent' },
  things: (t) => [intentPath(t)],
  input: (t, v, b) => ({ ...scope(t), intent: v.intent, expectedRevision: b.revision }),
});
function archiveAction(restore: boolean) {
  return defineForm<CardScope, {}, number>()({
    ...cardAction,
    id: restore ? 'restore-card' : 'archive-card',
    observes: cardPath,
    operation: 'goal.change.propose',
    words: restore ? 'the card was restored' : 'the card was archived',
    labels: {},
    input: (t, _v, b) => ({
      ...scope(t),
      summary: (restore ? 'Restore' : 'Archive') + ' card ' + t.cardId,
      applyDirectly: true,
      operations: [
        restore
          ? { op: 'card.restore', cardId: t.cardId, expectedRevision: b.revision }
          : {
              op: 'card.archive',
              cardId: t.cardId,
              expectedRevision: b.revision,
              reason: 'Archived from Goal board.',
            },
      ],
    }),
  });
}
const entry = defineForm<CardScope & { requirementRevision: number }, EntryFields, number>()({
  ...cardAction,
  id: 'entry',
  observes: cardPath,
  operation: 'goal.entry.add',
  words: 'your note was added',
  labels: { body: 'Card entry', kind: 'Entry kind', target: 'Delivery' },
  input: (t, v, b) => {
    const body = v.body.trim();
    const common = { goalId: t.goalId, cardId: t.cardId, cardRevision: b.revision, body };
    const entry =
      v.kind === 'request-changes'
        ? {
            ...common,
            kind: 'review' as const,
            outcome: 'request-changes' as const,
            category: 'quality' as const,
            deliveryItemId: v.target!.itemId,
            deliveryDigest: v.target!.digest,
          }
        : v.kind === 'note'
          ? { ...common, kind: 'note' as const }
          : v.kind === 'decision'
            ? {
                ...common,
                kind: 'decision' as const,
                scope: 'card' as const,
                rationale: body,
                replacesItemId: null,
              }
            : {
                ...common,
                kind: 'summary' as const,
                requirementRevision: t.requirementRevision,
                nodeOrder: 1,
                taskSequence: 0,
                supersedesItemId: null,
              };
    return { ...scope(t), entry };
  },
});
function completion(decision: 'granted' | 'denied') {
  return defineForm<Scope & { pendingRequestId: string }, {}, null>()({
    ...board,
    id: 'completion-' + decision,
    operation: 'goal.completion.accept',
    words: decision === 'granted' ? 'the Goal was marked complete' : 'the completion was declined',
    labels: {},
    identity: (t) => [...goalPath(t), t.pendingRequestId],
    things: (t) => [goalPath(t), ['pending', t.workspaceId, t.threadId, t.pendingRequestId]],
    reference: (t) => (decision === 'granted' ? t.pendingRequestId : undefined),
    input: (t) => ({ ...scope(t), pendingRequestId: t.pendingRequestId, decision }),
  });
}
const accept = completion('granted');
const deny = completion('denied');
export function useBoardForms(
  workspaceId: string,
  threadId: string,
  goal: GoalRecord | null,
  propose: boolean
) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const forms = changes.forms;
  const target = { workspaceId, threadId, goalId: goal?.goalId ?? '' };
  const home = board.home(target);
  const revision = goal?.changeRevision;
  const empty = { revision: null, values: {} };
  return {
    changes,
    states: changes.read().filter((s) => s.home === home),
    settings: forms.bind(
      goalForms.settings,
      target,
      goal ? { revision: goal.changeRevision, values: settingsFields(goal.settings) } : undefined,
      cache
    ),
    pause: forms.bind(
      goalForms.pause,
      target,
      revision === undefined ? undefined : { revision, values: { reason: '' } },
      cache
    ),
    resume: forms.bind(
      goalForms.resume,
      target,
      revision === undefined ? undefined : { revision, values: {} },
      cache
    ),
    cancel: (confirmCascadeDigest?: string) =>
      forms.bind(
        cancelGoal,
        { ...target, confirmCascadeDigest },
        revision === undefined ? undefined : { revision, values: { reason: '' } },
        cache
      ),
    intent: forms.bind(
      intentForm,
      target,
      goal ? { revision: goal.intentRevision, values: { intent: '' } } : undefined,
      cache
    ),
    create: forms.bind(
      newCard,
      { ...target, propose },
      goal ? { revision: null, values: { description: '', line: '', labels: '' } } : undefined,
      cache
    ),
    link: forms.bind(link, target, goal ? empty : undefined, cache),
    complete: (pendingRequestId: string, decision: 'granted' | 'denied') =>
      forms.bind(
        decision === 'granted' ? accept : deny,
        { ...target, pendingRequestId },
        goal ? empty : undefined,
        cache
      ),
    card: (card: GoalCard, confirmCascadeDigest?: string) => {
      const t = { ...target, cardId: card.cardId };
      const revision = card.revision;
      return {
        edit: forms.bind(goalForms.editCard, t, { revision, values: cardFields(card) }, cache),
        cancel: forms.bind(
          cancelCard,
          { ...t, confirmCascadeDigest },
          { revision, values: { reason: '' } },
          cache
        ),
        resume: forms.bind(
          goalForms.continueCard,
          t,
          goal ? { revision: goal.changeRevision, values: { settings: goal.settings } } : undefined,
          cache
        ),
        archive: forms.bind(
          card.archived ? goalForms.restore : goalForms.archive,
          t,
          { revision, values: {} },
          cache
        ),
        note: forms.bind(
          entry,
          { ...t, requirementRevision: card.requirementRevision },
          { revision, values: { kind: 'note', body: '', target: undefined } },
          cache
        ),
      };
    },
  };
}

/** Load one artifact for the review surface. */
export function useArtifact(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.artifact(workspaceId ?? '', artifactId),
    queryFn: (): Promise<GetArtifactResponse> =>
      client.operations['artifact.read']({ workspaceId: workspaceId as string, artifactId }),
    enabled: Boolean(workspaceId && artifactId),
  });
}

/** List version-keyed Artifact Reviews for one artifact. */
export function useArtifactReviews(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.reviews(workspaceId ?? '', artifactId),
    queryFn: async () =>
      (
        await client.operations['artifact.review-list']({
          workspaceId: workspaceId as string,
          artifactId,
        })
      ).reviews,
    enabled: Boolean(workspaceId && artifactId),
  });
}

type ReviewTarget = { workspaceId: string; artifactId: string; artifactVersion: number };
const reviewPath = (t: ReviewTarget) => [
  'review',
  t.workspaceId,
  t.artifactId,
  String(t.artifactVersion),
];
const reviewChoice = defineForm<
  ReviewTarget & { contentDigest: string },
  { reason: string },
  null
>()({
  id: 'select-version',
  operation: 'artifact.review.select',
  words: 'your choice was recorded',
  identity: reviewPath,
  things: (t) => [[...reviewPath(t), 'select']],
  labels: { reason: 'Selection reason' },
  input: (t, { reason }) => ({ ...t, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
  refresh: (cache, t) =>
    cache.invalidateQueries({ queryKey: goalKeys.reviews(t.workspaceId, t.artifactId) }),
});
type Feedback = {
  feedback: string;
  rangeFeedback: NonNullable<ArtifactReviewDecisionInput['rangeFeedback']> | null;
};
const reviewDecision = defineForm<
  ReviewTarget & { decision: ArtifactReviewDecisionInput['decision'] },
  Feedback,
  null
>()({
  id: 'decide-version',
  operation: 'artifact.review.decide',
  words: 'your review was recorded',
  identity: reviewPath,
  things: (t) => [[...reviewPath(t), 'decide']],
  labels: { feedback: 'Feedback', rangeFeedback: 'Feedback range' },
  reference: (t) => t.decision,
  input: (t, { feedback, rangeFeedback }) => ({
    ...t,
    ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
    ...(rangeFeedback ? { rangeFeedback } : {}),
  }),
  refresh: (cache, t) =>
    Promise.all(
      [goalKeys.reviews(t.workspaceId, t.artifactId), workspaceKeys.attention(t.workspaceId)].map(
        (queryKey) => cache.invalidateQueries({ queryKey })
      )
    ),
});
export function useArtifactReviewChanges(
  workspaceId: string,
  artifactId: string,
  review: ArtifactReview
) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const target = { workspaceId, artifactId, artifactVersion: review.artifactVersion };
  const bind = (decision: ArtifactReviewDecisionInput['decision']) =>
    changes.forms.bind(
      reviewDecision,
      { ...target, decision },
      { revision: null, values: { feedback: '', rangeFeedback: null } },
      cache
    );
  const feedbackForm = bind('accepted');
  const choiceForm = changes.forms.bind(
    reviewChoice,
    { ...target, contentDigest: review.contentDigest },
    { revision: null, values: { reason: '' } },
    cache
  );
  return {
    changes,
    feedbackForm,
    choiceForm,
    decision: feedbackForm.state,
    choice: choiceForm.state,
    decide: (decision: ArtifactReviewDecisionInput['decision']) => void bind(decision).send?.(),
    select: () => void choiceForm.send?.(),
  };
}

type Permission = Scope & { delegation?: Intent['delegation']; intent: string; initial?: boolean };
const permissionForm = defineForm<Permission, {}, number>()({
  ...board,
  id: 'permission',
  operation: 'goal.intent.revise',
  words: (t) =>
    t.delegation === null
      ? "the Coordinator's permission was taken back"
      : 'the Coordinator received the permission',
  identity: intentPath,
  observes: intentPath,
  things: (t) => [intentPath(t)],
  labels: {},
  reference: (t) => (t.initial ? 'goal.create' : undefined),
  input: (t, _v, b) => ({
    ...scope(t),
    expectedRevision: b.revision,
    intent: t.intent,
    delegation: t.delegation,
  }),
});
const permissionEdit = defineForm<
  Scope & { goal: GoalRecord },
  { editor?: PermissionEditor },
  number
>()({
  ...board,
  id: 'permission-edit',
  operation: 'goal.intent.revise',
  words: 'the Coordinator received the permission',
  identity: intentPath,
  observes: intentPath,
  things: (t) => [intentPath(t)],
  overwrites: true,
  labels: { editor: 'Coordinator permission' },
  input(t, { editor }, base) {
    if (!editor) throw new Error('Choose a permission.');
    const delegation = permissionProposal(t.goal, editor);
    if (!delegation) throw new Error('Check the permission.');
    return { ...scope(t), expectedRevision: base.revision, intent: t.goal.intent, delegation };
  },
});
export function permissionProposal(goal: GoalRecord, editor: PermissionEditor) {
  const time = parseOptionalFutureTimestamp(editor.notAfterRaw);
  if (!time.ok || !editor.scopeKind || (editor.scopeKind === 'card' && !editor.selectedCardId))
    return null;
  return buildDelegationProposal({
    workspaceId: goal.workspaceId,
    goalId: goal.goalId,
    rootCardId: editor.scopeKind === 'whole' ? null : editor.selectedCardId,
    agentIds: editor.selectedAgents,
    actions: editor.selectedActions,
    preservedResources:
      editor.mode === 'change'
        ? activeCoordinatorPermission(goal)?.delegation.scope.resources
        : undefined,
    notAfter: time.value,
  });
}
export function useGoalChanges(workspaceId: string, threadId: string, goal: GoalRecord | null) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const refresh = () => cache.invalidateQueries({ queryKey: goalKeys.view(workspaceId, threadId) });
  const current: Baseline<{ editor?: PermissionEditor }, number> | undefined = goal
    ? { revision: goal.intentRevision, values: {} }
    : undefined;
  const withdraw = goal
    ? changes.forms.bind(
        permissionForm,
        { ...scope(goal), intent: goal.intent, delegation: null },
        current,
        cache
      )
    : undefined;
  const previous = withdraw?.state;
  const editor = goal
    ? changes.forms.bind(
        {
          ...permissionEdit,
          install(cache, target, view) {
            install(cache, target, view);
            if (
              previous?.phase === 'refused' &&
              previous.reference === 'goal.create' &&
              changes.get(previous.key) === previous
            )
              changes.dismiss(previous.key);
          },
        },
        { ...scope(goal), goal },
        current,
        cache
      )
    : undefined;
  const state = held(withdraw?.state) || !editor?.values.editor ? withdraw?.state : editor.state;
  function revise(
    mode: 'grant' | 'change' | 'withdraw',
    onSuccess: () => void,
    onConflict: () => void
  ) {
    const action = mode === 'withdraw' ? withdraw : editor;
    void action?.send?.().then((result) => {
      if (result?.phase === 'confirmed') onSuccess();
      if (result?.phase === 'refused' && result.code === 'revision_conflict') onConflict();
    });
  }
  function approval(id: string, turnId: string) {
    const key = decisionKey(workspaceId, threadId, id);
    return {
      state: changes.get(key),
      decide: (decision: 'granted' | 'denied') =>
        void changes.send({
          key,
          home: threadHome(workspaceId, threadId),
          operation: 'approval.respond',
          words: 'your decision was recorded',
          input: { workspaceId, threadId, approvalRequestId: id, turnId, decision },
          confirmed: refresh,
        }),
    };
  }
  const creationPermissionRefused = state?.phase === 'refused' && state.reference === 'goal.create';
  return { changes, state, editor, revise, approval, creationPermissionRefused };
}

type CreationTarget = { workspaceId: string; originThreadId?: string };
const creationPath = (t: CreationTarget) => ['new-goal', t.workspaceId, t.originThreadId ?? ''];
const createForm = defineForm<CreationTarget, NewGoal, null>()({
  id: 'create',
  operation: 'goal.create',
  creates: true,
  identity: creationPath,
  things: (t) => [creationPath(t)],
  words: 'the Goal was created',
  labels: { intent: 'Goal intent', permission: 'Coordinator permission' },
  input: ({ workspaceId, originThreadId }, { intent }) => ({
    workspaceId,
    intent,
    ...(originThreadId ? { originThreadId } : {}),
  }),
  refresh: async () => {},
  followUp(created, { workspaceId }, { permission }, _id, cache, forms) {
    // Start the optional permission once. Reopening never runs either write.
    const finish = async () => {
      const goal = created.goal;
      if (!goal) return;
      const target = scope(goal);
      install(cache, target, created);
      const delegation = permission && initialPermission(workspaceId, permission);
      if (delegation) {
        const form = forms.bind(
          permissionForm,
          {
            ...target,
            intent: goal.intent,
            initial: true,
            delegation: withGoalContainer(delegation, workspaceId, goal.goalId),
          },
          { revision: goal.intentRevision, values: {} },
          cache
        );
        await form.send?.();
      }
      return { receivingWorkspaceId: workspaceId, receivingThreadId: goal.threadId };
    };
    const destination = finish();
    return () => destination;
  },
});
export function useCreateGoal(
  workspaceId: string,
  surface: { originThreadId: string } | { open: boolean; close: () => void }
) {
  const originThreadId = 'originThreadId' in surface ? surface.originThreadId : undefined;
  const active = !('open' in surface) || surface.open;
  const navigate = useNavigate();
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();

  const form = changes.forms.bind(
    createForm,
    { workspaceId, originThreadId },
    { revision: null, values: { intent: '' } },
    cache
  );
  const { key, state } = form;
  useChangeResult(changes, active ? key : undefined, 'goal.create', ({ destination }) => {
    if (!destination) return;
    if ('close' in surface) surface.close();
    navigate(threadPath(destination.receivingWorkspaceId, destination.receivingThreadId), {
      state: threadRouteState('goal'),
    });
  });

  return {
    changes,
    state,
    draft: form.values,
    canCreate: !!form.send && readyToCreate(form.values),
    setPermission: (permission: PermissionChoice | undefined) => form.edit({ permission }),
    setIntent: (intent: string) => form.edit({ intent }),
    mutate: () => {
      if (readyToCreate(form.values)) void form.send?.();
    },
    isPending: form.locked || !!state?.opening,
  };
}
