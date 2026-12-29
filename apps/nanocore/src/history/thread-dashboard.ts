import {
  type OperationOutput,
  THREAD_DASHBOARD_MAX_BYTES,
  THREAD_TIMELINE_LIMITS,
  THREAD_TIMELINE_PLACEMENT,
  type TurnSandboxDrain,
  type TurnStartWait,
  threadDashboardBytes,
} from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import { identityStorageOperations } from '../auth/identity-storage.js';
import { boundedJsonText } from '../bounded-read-text.js';
import type { CoreServices } from '../composition/core-module.js';
import { resolveDefaultAgentId } from '../config/runtime-config.js';
import {
  type AttentionRequest,
  type AttentionSource,
  presentAttention,
} from '../entry/attention.js';
import { readArtifact } from '../files/artifacts.js';
import { isGoalApprovalGate } from '../goals/index.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { LiveTurnSandboxDrainInput } from '../runtime/execution-turn-storage-ops.js';
import { readVerifiedWorkerRequest } from '../runtime/worker-context-record.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import { approvalEffect } from './approval-effect.js';
import { coreAgentDisplayName } from './core-agent-ids.js';
import type { GateRecord } from './gate.js';
import { type StoredDashboard, threadDashboardOperations } from './thread-dashboard-read.js';
import { type WorkspaceHistoryScope, workspaceHistory } from './work-history.js';

type Dashboard = OperationOutput<'thread.dashboard'>;
type Permission =
  | 'workspace.read'
  | 'artifact.read'
  | 'turn.run'
  | 'approval.respond'
  | 'review.apply';

export interface ThreadDashboardPorts extends Pick<CoreServices, 'dataRoot' | 'runtimeConfig'> {
  /** Reads what waits for a decision of this person. */
  readonly attention: AttentionSource;
  /** Tells whether the Policy lets this person do something in the Workspace now. */
  readonly may: (
    context: AdmittedOperationContext,
    workspaceId: string,
    permission: Permission
  ) => boolean;
  /** Tells whether the owner of a requested command would accept an approval now. */
  readonly mayApprove: (context: AdmittedOperationContext, gate: GateRecord) => Promise<boolean>;
  /** Live wait state while a pending Turn waits to start on an execution Host; nothing is stored. */
  readonly startWait: (turnId: string) => TurnStartWait | null;
  /** Shared live Sandbox draining reader (A-SBX-34); skips storage when the Turn has no Sandbox. */
  readonly sandboxDrain: (
    input: LiveTurnSandboxDrainInput,
    signal?: AbortSignal
  ) => Promise<TurnSandboxDrain | null>;
}

const MAX_ATTENTION = 8;
const SHAPE = { placement: THREAD_TIMELINE_PLACEMENT, limits: THREAD_TIMELINE_LIMITS };
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Answers what a person needs at a glance beside a Thread: its run, its outputs and its decisions. */
export function createThreadDashboard(ports: ThreadDashboardPorts) {
  const { dataRoot, runtimeConfig, attention, may, mayApprove, startWait, sandboxDrain } = ports;

  return async (
    { workspaceId, threadId }: { readonly workspaceId: string; readonly threadId: string },
    context: AdmittedOperationContext
  ): Promise<Dashboard> => {
    const { caller, signal } = context;
    const scope = { ...workspaceHistory(dataRoot, workspaceId, caller), signal };
    const viewerUserId = caller.kind === 'user' ? caller.userId : null;
    const allowed = (permission: Permission) => may(context, workspaceId, permission);
    const seesWorkspace = allowed('workspace.read');
    const mayRespond = allowed('approval.respond');
    const stored = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      threadDashboardOperations.ops.read,
      { owner: scope.owner, caller, threadId, shape: SHAPE },
      { signal }
    );
    const taskInputs: Dashboard['taskInputs'] = [];
    for (const { turnId, itemId, digest, objective } of stored.taskInputCandidates) {
      const verified = await readVerifiedWorkerRequest(scope, { threadId, turnId });
      if (verified?.itemId === itemId && verified.digest === digest)
        taskInputs.push({ itemId, objective });
    }
    const waiting = await readWaiting(stored, { workspaceId, context });
    const { thread, run } = stored;
    const turn = run ? projectProductTurn({ ...run.turn, items: [] }) : null;
    const defaultAgentId = seesWorkspace
      ? resolveDefaultAgentId(runtimeConfig.current(), workspaceId, viewerUserId ?? undefined)
      : null;
    const [artifacts, participants, pendingRequests] = await Promise.all([
      allowed('artifact.read') ? presentArtifacts(scope, stored) : [],
      turn ? nameParticipants(turn, seesWorkspace, viewerUserId) : [],
      Promise.all(
        stored.requests.map(async (gate) => {
          const inspect =
            gate.kind === 'user-input' && gate.state === 'pending' && gate.questions === null;
          const isGoalGate = isGoalApprovalGate(gate);
          const canApprovePending =
            gate.kind === 'approval' && gate.state === 'pending'
              ? await mayApprove(context, gate)
              : false;
          const effect =
            gate.kind === 'approval'
              ? gate.state !== 'pending' || canApprovePending || isGoalGate
                ? await approvalEffect(dataRoot, gate, caller, signal)
                : {
                    status: 'unavailable' as const,
                    reason: 'This request cannot be approved now.',
                  }
              : undefined;
          return {
            requestId: gate.requestId,
            state: inspect ? ('inspect-only' as const) : gate.state,
            resolution: gate.resolution,
            ending: gate.ending,
            invalidatingEvent: gate.invalidatingEvent,
            disposition: gate.disposition,
            canRespond: !inspect && gate.state === 'pending' && mayRespond,
            ...(effect ? { approvalEffect: effect } : {}),
          };
        })
      ),
    ]);
    const count = (kind: string) => waiting.filter((row) => row.kind === kind).length;
    const step = run?.step ?? null;
    const liveStartWait =
      turn && turn.status === 'pending' && !turn.completedAt ? startWait(turn.id) : null;
    const liveSandboxDrain = await sandboxDrain(
      {
        workspaceId,
        threadId,
        turn,
        isWorkerTurn: run?.isWorkerTurn ?? false,
        startWait: liveStartWait,
      },
      signal
    );

    return withinLimit({
      serverTime: new Date().toISOString(),
      viewerUserId,
      participants,
      thread: {
        ...thread,
        name: thread.name ? boundedJsonText(thread.name, 512) : null,
        preview: boundedJsonText(thread.preview, 1024),
      },
      turns: turn
        ? [
            {
              ...turn,
              error: turn.error
                ? { ...turn.error, message: boundedJsonText(turn.error.message, 1024) }
                : null,
            },
          ]
        : [],
      artifacts,
      workStatus: {
        selectedAgentId: turn ? (turn.agentId ?? null) : defaultAgentId,
        activeTurnStatus: run?.active && turn ? turn.status : 'idle',
        pendingApprovalCount: count('approval'),
        pendingQuestionCount: count('question'),
        latestArtifact: artifacts[0] ?? null,
      },
      composer: { disabled: !allowed('turn.run'), defaultAgentId },
      itemLog: { href: '/api/app/operations/thread.timeline' },
      taskInputs,
      pendingRequests,
      coverage: {
        turns: 'current-run',
        participants: 'current-run',
        artifacts: allowed('artifact.read') ? 'referenced-window' : 'restricted',
        taskInputs: 'available',
      },
      now: {
        turnId: turn?.id ?? null,
        status: turn?.status ?? 'idle',
        step: step && { ...step, title: step.title && boundedJsonText(step.title, 512) },
        lastEventAt: run?.lastEventAt ?? null,
        stepsReportedLive: step ? true : null,
        ...(liveStartWait ? { startWait: liveStartWait } : {}),
        ...(liveSandboxDrain ? { sandboxDrain: liveSandboxDrain } : {}),
      },
      latestPlan: stored.latestPlan,
      attention: {
        items: waiting.slice(0, MAX_ATTENTION),
        more: waiting.length > MAX_ATTENTION,
        restricted: !mayRespond || !allowed('review.apply'),
      },
      environment: {
        visibility: seesWorkspace ? 'available' : 'restricted',
        observationAvailability: 'unavailable',
        observation: null,
        model: seesWorkspace && run?.modelId ? { id: run.modelId, source: 'turn-admission' } : null,
      },
    });
  };

  /**
   * What waits for this person here and, on the Thread of a Goal, in its Tasks. A Task that the person
   * may not see is left out and not counted. As in Navigation, a Review counts only for an open Goal.
   */
  async function readWaiting(
    { thread, goal }: StoredDashboard,
    who: Pick<AttentionRequest, 'workspaceId' | 'context'>
  ) {
    const request = { ...who, threadIds: [thread.id, ...(goal?.taskThreadIds ?? [])] };
    const rows = await presentAttention(dataRoot, request, await attention(request));
    return rows.filter(
      (row) => row.threadId === thread.id || goal?.open || row.kind !== 'artifact_review'
    );
  }

  /** The people and agents of the current run. A person sees other names only inside the Workspace. */
  async function nameParticipants(
    { triggerActor, agentId }: { triggerActor: ActorRef; agentId?: string | null | undefined },
    seesWorkspace: boolean,
    viewerUserId: string | null
  ): Promise<Dashboard['participants']> {
    const nameOf = async ({ kind, id }: ActorRef) => {
      if (kind === 'agent') {
        const coreName = coreAgentDisplayName(id);
        if (coreName) return coreName;
        return seesWorkspace
          ? runtimeConfig.current().agentManifests.find((agent) => agent.id === id)?.displayName
          : id;
      }
      if (!seesWorkspace && id !== viewerUserId) return id;
      if (kind !== 'user') return id;
      const user = await getCoreStorageClient(dataRoot).read(
        coreTarget(dataRoot),
        identityStorageOperations.ops.userLookupRead,
        { selector: { targetUserId: id } }
      );
      return user?.displayName;
    };
    const actors: ActorRef[] = [
      triggerActor,
      ...(agentId && !(triggerActor.kind === 'agent' && triggerActor.id === agentId)
        ? [{ kind: 'agent' as const, id: agentId } as ActorRef]
        : []),
    ];
    return Promise.all(
      actors.map(async (actor) => ({
        kind: actor.kind,
        id: actor.id,
        displayName: boundedJsonText((await nameOf(actor)) || actor.id, 256),
      }))
    ) as Promise<Dashboard['participants']>;
  }
}

/** Outputs that this person may open, newest first. */
async function presentArtifacts(
  scope: WorkspaceHistoryScope,
  { thread, artifacts }: StoredDashboard
): Promise<Dashboard['artifacts']> {
  const found = await Promise.all(
    artifacts.map(async ({ artifactId, version }) => {
      try {
        return (await readArtifact(scope, artifactId, version)).artifact;
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError) return null;
        throw error;
      }
    })
  );
  return found
    .flatMap((artifact) =>
      artifact?.status === 'ready' && artifact.threadId === thread.id
        ? [
            {
              id: artifact.id,
              title: boundedJsonText(artifact.title, 512),
              status: artifact.status,
              summary: artifact.summary ? boundedJsonText(artifact.summary, 1024) : null,
              updatedAt: artifact.updatedAt,
            },
          ]
        : []
    )
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

/**
 * Keeps the answer small. The effect of a request that waits for this decision always comes whole,
 * because nobody may grant what they cannot see; its own limit bounds it. A settled one can be left out.
 */
function withinLimit(dashboard: Dashboard): Dashboard {
  const settled = (dashboard.pendingRequests ?? [])
    .filter(({ state }) => state !== 'pending')
    .sort((left, right) => jsonBytes(right) - jsonBytes(left));
  for (const request of settled) {
    if (threadDashboardBytes(dashboard) <= THREAD_DASHBOARD_MAX_BYTES) return dashboard;
    if (request.approvalEffect?.status === 'available')
      request.approvalEffect = {
        status: 'unavailable',
        reason: 'The complete effect exceeds the limit of this view.',
      };
  }
  const { attention, artifacts, taskInputs } = dashboard;
  while (threadDashboardBytes(dashboard) > THREAD_DASHBOARD_MAX_BYTES && attention?.items.length) {
    attention.items.pop();
    attention.more = true;
  }
  while (threadDashboardBytes(dashboard) > THREAD_DASHBOARD_MAX_BYTES && artifacts.length)
    artifacts.pop();
  while (threadDashboardBytes(dashboard) > THREAD_DASHBOARD_MAX_BYTES && taskInputs.length)
    taskInputs.shift();
  return dashboard;
}
