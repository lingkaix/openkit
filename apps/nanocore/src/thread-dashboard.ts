import { THREAD_TIMELINE_PLACEMENT, ThreadDashboardResponseSchema } from '@openkit/app-api-schemas';
import { type Item, ItemTypeSchema } from '@openkit/protocol';
import {
  pendingProjectionFacts,
  pendingResponseRights,
  readScopedHumanAttention,
} from './action-center.js';
import type { readThreadDashboard } from './app-dashboard.js';
import { isWorkspaceOperationAuthorized } from './auth/operation-authorizer.js';
import { isArtifactVisible } from './auth/thread-visibility.js';
import { boundedJsonText } from './bounded-read-text.js';
import { resolveDefaultAgentId } from './config/runtime-config.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import { readGoalAttentionScope } from './runtime/goal-owner.js';
import {
  needsApprovalEvidence,
  prepareApprovalEvidence,
  projectApprovalEffect,
} from './runtime/pending-request-disclosure.js';
import type { PendingRequestRecord } from './runtime/pending-requests.js';
import { readPendingRequest } from './runtime/pending-requests.js';
import { readLatestThreadRuntimeObservation } from './runtime/runtime-evidence.js';
import type { MemoryUser } from './storage/user-memory-records.js';
import { readPublishedTurnRun } from './storage/work-turn-admission-read.js';
import { hasWorkspaceReviewArtifact } from './storage/workspace-review-records.js';
import { projectTimelineItem } from './thread-timeline.js';
import { projectProductTurn } from './turn-error-presentation.js';

interface ThreadDashboardCoreFacts {
  readonly turnId: string | null;
  readonly turnStatus: string | null;
  readonly admission: {
    readonly status: string;
    readonly modelId: string | null;
    readonly enqueuedAt: string;
    readonly queueEntryId: string;
  } | null;
  readonly queuePosition: number | null;
  readonly userDisplayNames: Readonly<Record<string, string>>;
}

function peekDashboardCoreLookup(input: Parameters<typeof readThreadDashboard>[0]): {
  readonly turnId: string | null;
  readonly turnStatus: string | null;
  readonly userIds: readonly string[];
} {
  return input.store.readThreadTimelineSnapshot(input.workspaceId, input.threadId, (snapshot) => {
    const activeTurn = snapshot.activeTurn();
    const current =
      activeTurn ??
      snapshot.turns({
        upper: snapshot.upperOrder,
        direction: 'before',
        limit: 1,
      })[0];
    const record = current?.record;
    if (!record) return { turnId: null, turnStatus: null, userIds: [] };
    const turnId = typeof record.id === 'string' ? record.id : null;
    const turnStatus = typeof record.status === 'string' ? record.status : null;
    const triggerActor = record.triggerActor as { kind?: unknown; id?: unknown } | undefined;
    const userIds =
      triggerActor?.kind === 'user' && typeof triggerActor.id === 'string' ? [triggerActor.id] : [];
    return { turnId, turnStatus, userIds };
  });
}

type ReadThreadDashboardCoreFacts = (
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string | null,
  turnStatus: string | null,
  userIds: readonly string[]
) => Promise<ThreadDashboardCoreFacts>;

/** Current bounded dashboard joins each source only after its own admission. */
export async function readBoundedThreadDashboard(
  input: Parameters<typeof readThreadDashboard>[0],
  readCoreFacts: ReadThreadDashboardCoreFacts
) {
  // Never hold a timeline transaction or borrowed Workspace read over a Core or User snapshot.
  let coreFacts: ThreadDashboardCoreFacts | null = null;
  if (input.coreDb) {
    const lookup = peekDashboardCoreLookup(input);
    coreFacts = await readCoreFacts(
      input.coreDb.dataRoot,
      input.workspaceId,
      input.threadId,
      lookup.turnId,
      lookup.turnStatus,
      lookup.userIds
    );
    const postCoreLookup = peekDashboardCoreLookup(input);
    if (
      postCoreLookup.turnId !== lookup.turnId ||
      postCoreLookup.turnStatus !== lookup.turnStatus
    ) {
      coreFacts = await readCoreFacts(
        input.coreDb.dataRoot,
        input.workspaceId,
        input.threadId,
        postCoreLookup.turnId,
        postCoreLookup.turnStatus,
        postCoreLookup.userIds
      );
    }
  }
  const pending: PendingRequestRecord[] = [];
  const view = projectThreadDashboard(input, null, coreFacts, pending);
  if (!input.coreDb || !pending.length) return view;
  const memoryUser = await prepareApprovalEvidence(pending[0]!, input.coreDb, input.actor);
  const refreshedLookup = peekDashboardCoreLookup(input);
  const refreshedCoreFacts =
    refreshedLookup.turnId === coreFacts?.turnId &&
    refreshedLookup.turnStatus === coreFacts?.turnStatus
      ? coreFacts
      : await readCoreFacts(
          input.coreDb.dataRoot,
          input.workspaceId,
          input.threadId,
          refreshedLookup.turnId,
          refreshedLookup.turnStatus,
          refreshedLookup.userIds
        );
  return projectThreadDashboard(input, memoryUser, refreshedCoreFacts);
}

function projectThreadDashboard(
  input: Parameters<typeof readThreadDashboard>[0],
  memoryUser: MemoryUser | null,
  coreFacts: ThreadDashboardCoreFacts | null,
  pending?: PendingRequestRecord[]
) {
  const { store, coreDb, workspaceId, threadId, actor, administratorEligible } = input;
  const thread = store.getThread(workspaceId, threadId);
  const allowed = (
    operation: Parameters<typeof isWorkspaceOperationAuthorized>[3]['policyOperation'],
    mutating = false
  ) =>
    !coreDb ||
    isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
      policyOperation: operation,
      mutating,
    });
  const workspaceRead = allowed('workspace.read');
  const observationRead = workspaceRead && allowed('audit.read');
  const canRun = allowed('turn.run', true);
  const defaultAgentId = workspaceRead
    ? resolveDefaultAgentId(input.runtimeConfigManager.current(), workspaceId, actor.userId)
    : null;
  const workspaceDb = coreDb ? input.repositoryWorkspaceDb(workspaceId) : undefined;
  try {
    return store.readThreadTimelineSnapshot(workspaceId, threadId, (snapshot) => {
      const activeTurn = snapshot.activeTurn();
      const current =
        activeTurn ??
        snapshot.turns({
          upper: snapshot.upperOrder,
          direction: 'before',
          limit: 1,
        })[0];
      const record = current?.record;
      const latest = current
        ? projectProductTurn({
            id: record!.id,
            owner: record!.owner,
            threadId,
            status: record!.status,
            triggerActor: record!.triggerActor,
            agentId: record!.agentId ?? null,
            agentProfileId: record!.agentProfileId ?? null,
            configVersion: record!.configVersion,
            reasoningEffort: record!.reasoningEffort,
            startedAt: record!.startedAt,
            completedAt: record!.completedAt,
            durationMs: record!.durationMs,
            error: record!.error
              ? {
                  ...(record!.error as object),
                  code: (record!.error as { code: string | null }).code
                    ? boundedJsonText((record!.error as { code: string }).code, 256)
                    : null,
                  message: boundedJsonText((record!.error as { message: string }).message, 1024),
                }
              : null,
            items: [],
          })
        : null;
      const turnId = latest?.id ?? null;
      const active = latest?.status === 'running' || latest?.status === 'pending';
      const candidates = active
        ? ItemTypeSchema.options
            .filter(
              (type) => THREAD_TIMELINE_PLACEMENT[type] === 'step' && type !== 'knowledge-injection'
            )
            .flatMap((type) =>
              snapshot.currentPositions({ type, turnId: turnId!, status: 'in_progress', limit: 1 })
            )
            .sort((a, b) => b.sequence - a.sequence)
        : [];
      const stepItem = candidates.flatMap((position) => {
        const item = snapshot.item(position.itemId);
        return item?.status === 'in_progress' ? [item] : [];
      })[0];
      const title = (item: Item): string | null =>
        item.type === 'command-execution'
          ? item.command
          : item.type === 'tool-call'
            ? item.tool
            : item.type === 'file-change'
              ? item.path
              : null;
      const step = stepItem
        ? {
            itemId: stepItem.id,
            kind: stepItem.type,
            title: title(stepItem) ? boundedJsonText(title(stepItem)!, 512) : null,
            startedAt: stepItem.createdAt,
          }
        : null;
      const planPosition = snapshot.currentPositions({ type: 'plan', limit: 1 })[0];
      const plan = planPosition ? snapshot.item(planPosition.itemId) : undefined;
      const latestPlan = plan
        ? projectTimelineItem(
            plan,
            4608,
            {
              store,
              coreDb,
              actor,
              administratorEligible,
              repositoryWorkspaceDb: input.repositoryWorkspaceDb,
              input: { workspaceId, threadId },
            },
            snapshot
          )
        : null;
      const matchingActiveFacts =
        coreDb &&
        turnId &&
        active &&
        coreFacts?.turnId === turnId &&
        coreFacts.turnStatus === latest?.status
          ? coreFacts
          : null;
      const admission = matchingActiveFacts ? matchingActiveFacts.admission : null;
      const queuePosition = matchingActiveFacts ? matchingActiveFacts.queuePosition : null;
      const scope = workspaceDb
        ? readGoalAttentionScope(workspaceDb, threadId)
        : { threadIds: [threadId], more: false };
      const scopedAttention = workspaceDb
        ? readScopedHumanAttention({
            ...input,
            workspaceDb,
            threadIds: scope.threadIds,
            reviewLimit: 33,
          })
        : { items: [], pendingRequests: [], more: false };
      const attentionRows = scopedAttention.items;
      const attention = {
        items: attentionRows.slice(0, 8),
        more: scope.more || scopedAttention.more || attentionRows.length > 8,
        restricted: !allowed('approval.respond', true) || !allowed('review.apply', true),
      };
      // Keep bounded current-run outcomes visible after a decision, without walking request history.
      if (workspaceDb && turnId) {
        const selected = new Set(
          scopedAttention.pendingRequests.map((request) => request.requestId)
        );
        for (const type of [
          'approval-request',
          'user-input-request',
          'approval-decision',
          'user-input-response',
        ]) {
          for (const position of snapshot.currentPositions({ type, turnId, limit: 8 })) {
            const item = snapshot.item(position.itemId);
            const requestId =
              item && 'approvalRequestId' in item
                ? item.approvalRequestId
                : item && 'userInputRequestId' in item
                  ? item.userInputRequestId
                  : null;
            if (!requestId || selected.has(requestId)) continue;
            let record: ReturnType<typeof readPendingRequest>;
            try {
              record = readPendingRequest(workspaceDb.sqlite, requestId);
            } catch {
              scopedAttention.pendingRequests.push({
                requestId,
                state: 'inspect-only',
                resolution: null,
                ending: null,
                disposition: null,
              });
              selected.add(requestId);
              continue;
            }
            if (
              !record ||
              record.workspaceId !== workspaceId ||
              record.threadId !== threadId ||
              (record.responsibleUserId !== actor.userId && !administratorEligible)
            )
              continue;
            const { contradiction } = pendingProjectionFacts({ ...input, workspaceDb }, record);
            scopedAttention.pendingRequests.push({
              requestId,
              state: contradiction ? 'inspect-only' : record.state,
              resolution: record.resolution,
              ending: record.ending,
              disposition: record.disposition,
              canRespond:
                !contradiction &&
                allowed('approval.respond', true) &&
                pendingResponseRights(input, record).canRespond,
            });
            selected.add(requestId);
          }
        }
      }
      const pendingRequests = scopedAttention.pendingRequests
        .filter(
          (request) =>
            request.state !== 'pending' ||
            attention.items.some(
              (row) =>
                row.id === `approval:${request.requestId}` ||
                row.id === `question:${request.requestId}`
            )
        )
        .slice(0, 8)
        .map((request) => {
          if (!workspaceDb || request.state === 'inspect-only') return request;
          const record = readPendingRequest(workspaceDb.sqlite, request.requestId);
          if (record && needsApprovalEvidence(record, actor)) pending?.push(record);
          return record?.kind === 'approval'
            ? {
                ...request,
                approvalEffect: projectApprovalEffect({ record, store, coreDb, actor, memoryUser }),
              }
            : request;
        });
      const artifacts = workspaceRead
        ? snapshot
            .currentPositions({ type: 'artifact-reference', limit: 8 })
            .flatMap((position) => {
              const item = snapshot.item(position.itemId);
              if (item?.type !== 'artifact-reference') return [];
              try {
                const artifact = store.getArtifact(workspaceId, item.artifactId);
                if (
                  !isArtifactVisible(store, artifact, actor.userId, administratorEligible) ||
                  artifact.threadId !== threadId ||
                  artifact.status !== 'ready' ||
                  artifact.version !== item.artifactVersion ||
                  artifact.origin.kind !== 'turn-output' ||
                  (workspaceDb && hasWorkspaceReviewArtifact(workspaceDb, workspaceId, artifact.id))
                )
                  return [];
                return [
                  {
                    id: artifact.id,
                    title: boundedJsonText(artifact.title, 512),
                    status: artifact.status,
                    summary: artifact.summary ? boundedJsonText(artifact.summary, 1024) : null,
                    updatedAt: artifact.updatedAt,
                  },
                ];
              } catch {
                return [];
              }
            })
        : [];
      const uniqueArtifacts = [
        ...new Map(artifacts.reverse().map((artifact) => [artifact.id, artifact])).values(),
      ];
      const actors = latest
        ? [
            latest.triggerActor,
            ...(latest.agentId ? [{ kind: 'agent' as const, id: latest.agentId }] : []),
          ]
        : [];
      const participants = [
        ...new Map(actors.map((entry) => [`${entry.kind}:${entry.id}`, entry])).values(),
      ].map((entry) => {
        const userName =
          entry.kind === 'user' && coreDb && (workspaceRead || entry.id === actor.userId)
            ? coreFacts?.userDisplayNames[entry.id]
            : undefined;
        const agent =
          workspaceRead && entry.kind === 'agent'
            ? input.runtimeConfigManager
                .current()
                .agentManifests.find((manifest) => manifest.id === entry.id)
            : undefined;
        return {
          kind: entry.kind,
          id: entry.id,
          displayName: boundedJsonText(userName || agent?.displayName || entry.id, 256),
        };
      });
      const internal = record?.internalExecution as { logicalModelId?: string } | undefined;
      let modelId = internal?.logicalModelId ?? admission?.modelId;
      let modelSource: 'turn-admission' | 'scheduler-admission' | 'package-preference' =
        internal?.logicalModelId ? 'turn-admission' : 'scheduler-admission';
      if (workspaceRead && !modelId && workspaceDb && turnId) {
        const launch = readPublishedTurnRun(workspaceDb.sqlite, {
          workspaceId,
          threadId,
          turnId,
        })?.launch;
        if (launch) {
          try {
            const pkg = findNamedAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              launch.launchId,
              launch.packageSnapshotId
            );
            if (
              pkg?.snapshot.scope.workspaceId === workspaceId &&
              pkg.snapshot.scope.threadId === threadId &&
              pkg.snapshot.scope.turnId === turnId &&
              pkg.snapshot.scope.launchId === launch.launchId
            ) {
              modelId = pkg.snapshot.llm.preferredLogicalModelId;
              modelSource = 'package-preference';
            }
          } catch {
            /* Unproven package intent stays unavailable; current catalog values are not a substitute. */
          }
        }
      }
      let observation: ReturnType<typeof readLatestThreadRuntimeObservation> = null;
      if (observationRead && workspaceDb && turnId) {
        try {
          observation = readLatestThreadRuntimeObservation(
            workspaceDb,
            workspaceId,
            threadId,
            turnId
          );
        } catch {
          /* An unproved source stays unavailable; current attention keeps its independent owner. */
        }
      }
      const environment = {
        visibility: workspaceRead ? ('available' as const) : ('restricted' as const),
        observation,
        observationAvailability: !observationRead
          ? ('restricted' as const)
          : observation
            ? ('available' as const)
            : ('unavailable' as const),
        model:
          workspaceRead && modelId
            ? {
                id: modelId,
                source: modelSource,
              }
            : null,
      };
      const result = {
        serverTime: new Date().toISOString(),
        viewerUserId: actor.userId,
        participants,
        thread: {
          ...thread,
          name: thread.name ? boundedJsonText(thread.name, 512) : null,
          preview: boundedJsonText(thread.preview, 1024),
        },
        turns: latest ? [latest] : [],
        artifacts: uniqueArtifacts,
        workStatus: {
          selectedAgentId: latest ? (latest.agentId ?? null) : defaultAgentId,
          activeTurnStatus: activeTurn ? latest!.status : 'idle',
          pendingApprovalCount: attentionRows.filter((row) => row.kind === 'approval').length,
          pendingQuestionCount: attentionRows.filter((row) => row.kind === 'question').length,
          latestArtifact: uniqueArtifacts.reduce<(typeof uniqueArtifacts)[number] | null>(
            (latest, artifact) =>
              !latest || artifact.updatedAt > latest.updatedAt ? artifact : latest,
            null
          ),
        },
        composer: { disabled: !canRun, defaultAgentId },
        itemLog: { href: '/api/app/operations/thread.timeline' },
        // Keep summaries unavailable until provenance verification is history-independent (#374).
        taskInputs: [],
        pendingRequests,
        coverage: {
          turns: 'current-run' as const,
          participants: 'current-run' as const,
          artifacts: workspaceRead ? ('referenced-window' as const) : ('restricted' as const),
          taskInputs: 'unavailable' as const,
          runtimeActivity: 'unavailable' as const,
        },
        now: {
          turnId,
          status: latest?.status ?? 'idle',
          step,
          lastEventAt: turnId ? snapshot.lastEventAt(turnId) : null,
          queuePosition,
          stepsReportedLive: step ? true : null,
        },
        latestPlan,
        attention,
        environment,
      };
      // Exact effects are optional decision detail. Never truncate an effect into a different action.
      for (const request of [...result.pendingRequests].sort(
        (a, b) => JSON.stringify(b).length - JSON.stringify(a).length
      )) {
        if (Buffer.byteLength(JSON.stringify(result)) <= 32768) break;
        if ('approvalEffect' in request && request.approvalEffect?.status === 'available')
          request.approvalEffect = {
            status: 'unavailable',
            reason: 'Complete exact effect exceeds the dashboard detail limit.',
          };
      }
      while (Buffer.byteLength(JSON.stringify(result)) > 32768 && result.attention.items.length) {
        result.attention.items.pop();
        result.attention.more = true;
      }
      while (Buffer.byteLength(JSON.stringify(result)) > 32768 && result.artifacts.length)
        result.artifacts.pop();
      if (Buffer.byteLength(JSON.stringify(result)) > 32768)
        throw new TypeError('Dashboard exceeds its bounded source budget.');
      return ThreadDashboardResponseSchema.parse(result);
    });
  } finally {
    workspaceDb?.sqlite.close();
  }
}
