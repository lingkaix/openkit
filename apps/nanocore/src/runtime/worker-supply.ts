import type { AgentEnvironmentPackage, WorkerCredentialFileBinding } from '@openkit/config-schema';
import {
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { responsibleUserIdForActor, type Turn } from '@openkit/protocol';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { readServerCatalogOffMain, readToolServersOffMain } from '../catalog/connector-review.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import {
  evaluateGoalTaskEnvelopeEffect,
  workspaceContainerResource,
} from '../goals/goal-task-plan.js';
import {
  mayUseThread,
  policyAuthorFacts,
  type ThreadAccessEntry,
} from '../history/thread-access.js';
import {
  getThreadAudience,
  getTurnCaptureCoverage,
  workspaceHistory,
} from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  selectorForSchedulerAdmission,
  turnDecisionSubject,
} from '../policy/worker-lineage-authorizer.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { type ImageEnvironment, resolveNativeEnvironment } from './native-environment.js';
import { inspectGeneralConnectorGrant } from './team-tool-credentials.js';
import { readTeamToolSupply } from './team-tools.js';
import { type WorkerSandboxPolicy, workerSandboxPolicy } from './worker-sandbox-policy.js';
import {
  readWorkerSecretSupply,
  type WorkerSecretAuthority,
  type WorkerSecretSupply,
} from './worker-secrets.js';
import { readWorkerSkills, type WorkerSkills } from './worker-skills.js';

/** Everything that the setup of an Agent gives the Worker of one Turn, in exact versions. */
export interface WorkerSupply {
  readonly environment: ImageEnvironment;
  readonly skills: WorkerSkills;
  readonly teamServers: AgentEnvironmentPackage['supply']['mcpServers'];
  /** Exact Server connector bindings enabled for Workers in this Workspace (`Design §11`). */
  readonly connectors?: AgentEnvironmentPackage['supply']['connectors'];
  readonly secrets: WorkerSecretSupply;
  /** The secret files that the Host prepares when it makes the Sandbox. */
  readonly secretFiles: readonly WorkerCredentialFileBinding[];
  readonly policy: WorkerSandboxPolicy;
  readonly observability: AgentEnvironmentPackage['observability'];
}

/**
 * Resolves the exact Server general connector pins authorized for Workers in `workspaceId`
 * at Turn start (`Design §11`). Never widens to people-only connectors or unconfirmed entries.
 */
export async function readWorkerConnectorSupply(
  dataRoot: string,
  workspaceId: string,
  selected: readonly string[],
  vault: VaultUnlockState | undefined,
  signal?: AbortSignal
): Promise<NonNullable<AgentEnvironmentPackage['supply']['connectors']>> {
  const selections = await checkWorkerConnectors(dataRoot, workspaceId, selected, vault, signal);
  return selections.map(({ pin }) => {
    if (!pin)
      throw new OperationError(
        'worker_connector_unavailable',
        'The Agent cannot use its selected Server connectors. Ask an administrator to review the setup.',
        409
      );
    return pin;
  });
}

/** Administration sees which selected ID lacks a launch pin, never why a hidden target failed. */
export async function checkWorkerConnectors(
  dataRoot: string,
  workspaceId: string,
  selected: readonly string[],
  vault: VaultUnlockState | undefined,
  signal?: AbortSignal
) {
  if (!selected.length) return [];
  const catalog = await readServerCatalogOffMain(dataRoot, CORE_CALLER, signal, {
    confirmedTargetKinds: ['connector'],
  });
  const entries = catalog.connectors?.entries ?? [];
  const versions = catalog.connectors?.versions ?? [];
  async function resolvePin(id: string) {
    if (selected.indexOf(id) !== selected.lastIndexOf(id)) return null;
    const matching = entries.filter((entry) => entry.id === id);
    const entry = matching[0];
    if (matching.length !== 1 || !entry || entry.removed || !entry.currentDigest) return null;
    const binding = entry.binding;
    if (
      !binding?.enabled ||
      !isGeneralConnectorConnection(binding.connection) ||
      !binding.connection.workspaceIds.includes(workspaceId)
    )
      return null;
    const records = versions.filter(
      (version) => version.entryId === id && version.digest === entry.currentDigest
    );
    const record = records[0];
    if (records.length !== 1 || !record || !isGeneralConnectorDeclaration(record.declaration))
      return null;
    const grant = await inspectGeneralConnectorGrant(
      dataRoot,
      vault,
      {
        key: { scope: { kind: 'server' }, entryId: id },
        version: entry.currentDigest,
        connection: binding.connection,
        authentication: record.declaration.authentication,
      },
      'workers'
    );
    if (!grant.usable) return null;
    return {
      scope: 'server' as const,
      entryId: entry.id,
      version: entry.currentDigest,
      bindingRevision: binding.revision,
    };
  }
  const selections = [];
  for (const entryId of selected) selections.push({ entryId, pin: await resolvePin(entryId) });
  return selections;
}

/**
 * Resolves the setup of an Agent for one Turn.
 *
 * A setting that Core cannot supply ends the start with its reason. A Worker never runs with less
 * than its Agent asks for, except where the rules of its Thread close something.
 */
export async function readWorkerSupply(
  owner: {
    readonly dataRoot: string;
    readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
    readonly vault?: VaultUnlockState | undefined;
  },
  run: {
    readonly workspaceId: string;
    readonly turn: Turn;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId: string;
    /** Whose rights the Turn uses. */
    readonly authority: WorkerSecretAuthority;
  },
  { manifest }: ResolvedAgentSetup,
  image: ImageEnvironment,
  signal: AbortSignal
): Promise<WorkerSupply> {
  const { dataRoot } = owner;
  const { workspaceId, turn, launchId, packageSnapshotId, requestId } = run;
  const environment = resolveNativeEnvironment(manifest, image);

  const history = { ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER), signal };
  const audience = await getThreadAudience(history, turn.threadId);
  const worker: ThreadAccessEntry = {
    kind: 'worker',
    actor: turn.triggerActor,
    lineage: { workspaceId, threadId: turn.threadId, turnId: turn.id, launchId, packageSnapshotId },
    requestId,
    bindings: {},
  };
  const person = selectorForSchedulerAdmission(run.authority);
  const authors = policyAuthorFacts(owner, workspaceId);
  const goal = await getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
    goalTaskOperations.ops.scope,
    { workspaceId, threadId: turn.threadId, turnId: turn.id, caller: CORE_CALLER },
    { signal }
  );
  const may = await withWorkerWorkspaceMembership(
    { dataRoot },
    {
      ...person,
      ...authors,
      extraUserIds: [...(person.extraUserIds ?? []), ...(authors.extraUserIds ?? [])],
    },
    () => {
      const uses = (operation: string) =>
        audience !== null &&
        mayUseThread(owner, worker, workspaceId, audience, operation, { agentId: manifest.id });
      const goalAllows = (operation: 'network.egress' | 'vault.use'): boolean => {
        if (!goal) return true;
        const decisionSubject = turnDecisionSubject(
          { dataRoot },
          { ...run.authority, threadId: turn.threadId, turnId: turn.id },
          manifest.id,
          {
            goalTask: true,
            isAgentCurrent: (id) =>
              owner.runtimeConfig.current().agentManifests.some((candidate) => candidate.id === id),
          }
        );
        if (!decisionSubject) return false;
        let humanKernel: PolicyDecision | undefined;
        const allowed = currentSchedulerAdmissionWorkspaceAuthority(
          { dataRoot },
          run.authority,
          operation,
          true,
          {
            onEvaluation: ({ decision }) => {
              humanKernel = decision;
            },
          }
        );
        if (!allowed || !humanKernel) return false;
        return (
          evaluateGoalTaskEnvelopeEffect(goal, {
            subject: decisionSubject.subject,
            operation,
            resource: workspaceContainerResource(workspaceId),
            humanKernel,
          }).kernel.effect === 'allow'
        );
      };
      return {
        write: uses('workspace.write'),
        network: uses('network.egress') && goalAllows('network.egress'),
        useVault: uses('vault.use') && goalAllows('vault.use'),
      };
    }
  );

  if (!may.write)
    throw new OperationError(
      'worker-files-closed',
      `The rules of this Thread do not let the Agent ${manifest.id} change files, and every Worker works on files.`,
      403
    );

  const selected = (manifest.mcp ?? []).map(({ id }) => id);
  const teamServers = await readTeamToolSupply(dataRoot, workspaceId, selected, signal);
  const connectors = await readWorkerConnectorSupply(
    dataRoot,
    workspaceId,
    manifest.connectors ?? [],
    owner.vault,
    signal
  );
  const config = owner.runtimeConfig.current();
  const policy = workerSandboxPolicy(
    manifest,
    may.network,
    config,
    selected.length > 0
      ? await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER, signal)
      : undefined
  );
  const captureCoverage = await getTurnCaptureCoverage(history, turn.id);
  if (!captureCoverage)
    throw new OperationError(
      'worker-capture-unknown',
      'The record of this work does not tell what may be kept of it. Start the work again.',
      409
    );
  const { nativeLogMaxBytes } = config.openKitConfig.policy?.workDataCapture ?? {};
  const { files: secretFiles, ...secrets } = await readWorkerSecretSupply(
    dataRoot,
    {
      workspaceId,
      launchId,
      packageSnapshotId,
      responsibleUserId: responsibleUserIdForActor(turn.triggerActor) ?? null,
    },
    manifest,
    may.useVault
  );
  return {
    environment,
    policy,
    teamServers,
    ...(connectors.length > 0 ? { connectors } : {}),
    skills: await readWorkerSkills(
      dataRoot,
      { workspaceId, launchId, skillSelections: turn.skillSelections },
      manifest,
      signal
    ),
    secrets,
    secretFiles,
    observability: {
      captureCoverage,
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: {
        collectBackendLogs: true,
        collectSessionFiles: true,
        ...(nativeLogMaxBytes === undefined ? {} : { nativeLogMaxBytes }),
      },
    },
  };
}
