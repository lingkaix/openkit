import type {
  WORKER_OPERATION_DEFINITIONS,
  WorkspaceWorker,
  WorkspaceWorkerLastUsedModel,
  WorkspaceWorkerPackageDetails,
  WorkspaceWorkerPolicyDimension,
  WorkspaceWorkerWork,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { readLatestCurrentLaunchLlmUsageOffMain } from '../capability/usage-ledger.js';
import type { CoreServices } from '../composition/core-module.js';
import {
  getThread,
  getTurnMetadata,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from '../history/work-history.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { authorizeWorkspace } from '../policy/operation-authorizer.js';
import {
  type AgentEnvironmentPackageSnapshotRecord,
  findAgentEnvironmentPackageSnapshotOffMain,
} from '../runtime/aep-snapshot-store.js';
import { toolServersNotSupplied } from '../runtime/team-tools.js';
import {
  listWorkspaceResidentWorkersOffMain,
  type WorkspaceResidentWorker,
} from '../runtime/worker-backend-session-storage-ops.js';
import { getWorkerCheckpointOffMain } from '../runtime/worker-checkpoints.js';
import { workspaceTarget } from '../storage/workspace-target.js';

/**
 * Lists the Workers that exist now in one Workspace, for the Threads that the caller may see.
 *
 * Execution knows the Workers, History the work, and the Gateway the model that was used last. What
 * an owner cannot prove for exactly this Worker is reported as unavailable, never guessed.
 */
export function createWorkerListOperation({ admission, dataRoot, runtimeConfig }: CoreServices) {
  return {
    'worker.list': async ({ workspaceId }, context) => {
      const { signal } = context;
      const history = { ...workspaceHistory(dataRoot, workspaceId, context.caller), signal };
      const mayReadUsage =
        authorizeWorkspace(admission, publicOperationActor(context), workspaceId, {
          mutating: false,
          policyOperation: 'audit.read',
        }) !== null;
      const names = new Map(
        runtimeConfig.current().agentManifests.map(({ id, displayName }) => [id, displayName])
      );
      const residents = await listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId, {
        signal,
      });
      const items = await Promise.all(
        residents.map(async (worker): Promise<WorkspaceWorker | null> => {
          const { agentId, threadId } = worker;
          const thread = await found(getThread(history, threadId));
          if (!thread) return null;
          const [work, environment, lastUsedModel] = await Promise.all([
            workOf(history, worker),
            packageOf(dataRoot, workspaceId, worker),
            mayReadUsage
              ? lastModelOf(dataRoot, workspaceId, worker)
              : ({ kind: 'restricted' } as const),
          ]);
          return {
            threadId,
            threadTitle: thread.name || thread.preview || thread.id,
            agentId,
            agentName: names.get(agentId) || environment?.agent.displayName || agentId,
            participantState: worker.state,
            turnOccupied: worker.occupied === 1,
            recordUpdatedAt: worker.updatedAt,
            work,
            packageDetails: packageDetails(environment),
            lastUsedModel,
          };
        })
      );
      return {
        workspaceId,
        items: items
          .filter((item) => item !== null)
          .sort((left, right) => compareCodeUnits(left.threadId, right.threadId)),
      };
    },
  } satisfies FamilyImplementations<typeof WORKER_OPERATION_DEFINITIONS>;
}

/** Answers null for a record that does not exist or that the caller may not see. */
async function found<T>(record: Promise<T>): Promise<T | null> {
  try {
    return await record;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}

/** What this Worker works on. The checkpoint of its Turn has to name exactly this launch. */
async function workOf(
  history: WorkspaceHistoryScope,
  { id: launchId, occupied, threadId, turnId }: WorkspaceResidentWorker
): Promise<WorkspaceWorkerWork> {
  if (occupied === 0) return { kind: 'none' };
  const { workspaceId } = history.owner;
  const [turn, checkpoint] = await Promise.all([
    found(getTurnMetadata(history, turnId)),
    getWorkerCheckpointOffMain(history.dataRoot, workspaceId, threadId, turnId),
  ]);
  const { goalId, taskId, workerSessionId } = checkpoint ?? {};
  if (turn?.threadId !== threadId || turn.status !== 'running' || workerSessionId !== launchId)
    return { kind: 'unavailable' };
  if (goalId && taskId) return { kind: 'goal', turnId, goalId, taskId };
  return goalId || taskId ? { kind: 'unavailable' } : { kind: 'task', turnId };
}

type Snapshot = AgentEnvironmentPackageSnapshotRecord['snapshot'];

/** The setup that this Worker started with, or null when its record is not exactly of this Worker. */
async function packageOf(
  dataRoot: string,
  workspaceId: string,
  { id, threadId, turnId, environmentPackageSnapshotId }: WorkspaceResidentWorker
): Promise<Snapshot | null> {
  if (!environmentPackageSnapshotId) return null;
  const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const record = await findAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId, databasePath },
    { launchId: id, snapshotId: environmentPackageSnapshotId }
  ).catch(() => null);
  const scope = record?.snapshot.scope;
  return scope?.workspaceId === workspaceId &&
    scope.threadId === threadId &&
    scope.turnId === turnId &&
    scope.launchId === id
    ? record!.snapshot
    : null;
}

function packageDetails(snapshot: Snapshot | null): WorkspaceWorkerPackageDetails {
  const preferredLogicalModelId = snapshot?.llm.preferredLogicalModelId;
  if (!snapshot || !preferredLogicalModelId) return { kind: 'unavailable' };
  const { policy, supply } = snapshot;
  const notSupplied = toolServersNotSupplied(snapshot);
  return {
    kind: 'available',
    preferredLogicalModelId,
    mcpServers: supply.mcpServers.map(({ id, allowedTools }) => ({ id, allowedTools })),
    ...(notSupplied ? { toolServersNotSupplied: notSupplied } : {}),
    filesystem: policyDimension(policy.filesystem),
    network: policyDimension(policy.network),
    process: policyDimension(policy.process),
  };
}

/** Tells how strict a rule set is. The rules themselves can name private paths and hosts. */
function policyDimension(value: unknown): WorkspaceWorkerPolicyDimension | null {
  if (!value || typeof value !== 'object') return null;
  const { default: fallback, enforcement, rules } = value as Record<string, unknown>;
  return {
    default: fallback === 'allow' || fallback === 'deny' ? fallback : null,
    enforcement: enforcement === 'openshell' || enforcement === 'none' ? enforcement : null,
    ruleCount: Array.isArray(rules) ? rules.length : 0,
  };
}

async function lastModelOf(
  dataRoot: string,
  workspaceId: string,
  { id: launchId, threadId }: WorkspaceResidentWorker
): Promise<WorkspaceWorkerLastUsedModel> {
  const usage = await readLatestCurrentLaunchLlmUsageOffMain(dataRoot, {
    workspaceId,
    threadId,
    launchId,
  });
  return usage
    ? { kind: 'available', modelId: usage.modelId, recordedAt: usage.recordedAt }
    : { kind: 'unavailable' };
}
