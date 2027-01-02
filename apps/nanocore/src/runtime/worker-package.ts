import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { responsibleUserIdForActor, type Turn } from '@openkit/protocol';
import { workerSessionInputPaths, workerTurnCapturePaths } from '@openkit/worker-protocol';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { createOpenkitGenerativeMcpSupply } from './openkit-generative-supply.js';
import { createOpenkitWorkMcpSupply } from './openkit-work-supply.js';
import type { WorkerSource } from './worker-sources.js';
import type { WorkerSupply } from './worker-supply.js';

/**
 * Where a Worker keeps the files of its work. The Host collects them from the Volume that it mounts
 * here, so the directory in which the image starts its software says nothing about it.
 */
const WORKER_FILES_ROOT = '/workspace';

/** Builds the package that a Worker reads at the start of a Turn. */
export function buildWorkerEnvironmentPackage(input: {
  readonly snapshotId: string;
  readonly launchId: string;
  readonly requestId: string;
  readonly turn: Turn;
  readonly inputText: string;
  /** The Agent as the Workspace, the person and the profile compose it. */
  readonly setup: ResolvedAgentSetup;
  readonly supply: WorkerSupply;
  readonly imageDigest: string;
  /** Names the directory of this Worker in its storage. The Host collects exactly this one. */
  readonly workSlotRef: string;
  /** The repository to check out there, or null for an empty directory. */
  readonly source: WorkerSource | null;
  /** The directory with what the Worker can read before it works. */
  readonly context: AgentEnvironmentPackage['workspace']['inputs'][number];
  readonly now: string;
}): AgentEnvironmentPackage {
  const {
    snapshotId,
    launchId,
    requestId,
    turn,
    inputText,
    setup: { manifest: agent, profileId, logicalModels },
    supply,
    imageDigest,
    workSlotRef,
    source,
    context,
    now,
  } = input;
  const adapterKind = agent.runtime.adapter;
  const workspaceId = turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '';
  const sessionPaths = workerSessionInputPaths(launchId);
  const capturePaths = workerTurnCapturePaths(turn.threadId, adapterKind, turn.id);
  const worktreePath = `${WORKER_FILES_ROOT}/worktrees/${workSlotRef}`;
  const workerDelegatedBy = resolveDelegatedBy({
    kind: 'handover',
    actor: {
      kind: 'agent',
      id: agent.id,
      responsibleUserId: responsibleUserIdForActor(turn.triggerActor),
    },
    previousActor: turn.triggerActor,
    previousDelegatedBy: turn.delegatedBy,
  });
  return AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: `aepkg_${snapshotId}`,
    snapshotId,
    createdAt: now,
    scope: {
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      launchId,
      triggerActor: turn.triggerActor,
      ...(workerDelegatedBy === undefined ? {} : { delegatedBy: workerDelegatedBy }),
      requestId,
    },
    agent: {
      agentId: agent.id,
      profileId,
      displayName: agent.displayName,
      runtimeKind: agent.runtime.kind,
      runtimeVersion: agent.runtime.version ?? '1.0.0',
      profileKind: 'coder',
      instructions: [],
      capabilityRequests: ['llm', 'shell', 'filesystem', 'network', 'artifacts'],
    },
    runtime: {
      environment: supply.environment,
      image: {
        kind: 'reference',
        ref: imageDigest,
        pullPolicy: 'never',
      },
      binaries: agent.runtime.binaries,
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: worktreePath,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: {
        user: 'openkit-worker',
        group: 'openkit-worker',
        umask: '0022',
      },
      session: {
        reuse: 'never',
        resumeHandleRef: null,
      },
    },
    workspace: {
      root: WORKER_FILES_ROOT,
      inputs: [...(source ? [{ ...source, target: worktreePath }] : []), context],
      generatedFiles: [],
      outputs: [
        {
          id: 'turn-output-root',
          path: `${sessionPaths.root}/outputs`,
          registerAsArtifacts: true,
          retention: 'sync-on-turn-end',
        },
      ],
    },
    supply: {
      skills: [...supply.skills.skills],
      mcpServers: [
        createOpenkitWorkMcpSupply(),
        createOpenkitGenerativeMcpSupply(),
        ...supply.teamServers,
      ],
      ...(supply.connectors && supply.connectors.length > 0
        ? { connectors: [...supply.connectors] }
        : {}),
      services: [],
    },
    control: {
      protocol: 'openkit-worker-control-v1',
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      transcript: {
        root: capturePaths.root,
        eventsPath: capturePaths.eventsPath,
        itemsPath: capturePaths.itemsPath,
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: {
        events: 'batch',
        artifacts: 'batch',
        heartbeats: true,
        logs: 'summary-only',
      },
      events: ['turn.completed', 'turn.failed'],
      adapter: {
        kind: 'openkit-worker-shim',
        targetRuntime: adapterKind,
      },
    },
    capabilities: {
      protocol: 'openkit-worker-capability-v1',
      mode: 'enabled',
      routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
    },
    ...supply.secrets,
    policy: {
      snapshotId: `pol_${snapshotId}`,
      ...supply.policy.rules,
      process: { default: 'deny', rules: [] },
      inference: { mode: 'gateway' },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
      preferredLogicalModelId: logicalModels.preferredLogicalModelId,
      routes: logicalModels.allowed.map(({ id, modelParameters, reasoningEffortLevels }) => ({
        id: `route:${id}`,
        providerInstanceId: 'openkit-gateway',
        model: id,
        endpoint: {
          kind: 'openai-compatible',
          upstream: { kind: 'nanocore-gateway' },
        },
        credentialVisibility: 'placeholder',
        ...(modelParameters ? { modelParameters } : {}),
        ...(reasoningEffortLevels ? { reasoningEffortLevels } : {}),
      })),
    },
    resources: {
      cpu: { maxCores: 2 },
      memory: { maxBytes: 4_294_967_296 },
      wallClock: { maxSeconds: 3600 },
    },
    observability: supply.observability,
    backend: {
      preferred: 'openshell',
      allowedKinds: ['openshell'],
      requiredCapabilities: [
        'container',
        'transcript-sink',
        'network-policy',
        'worker-control',
        'credential-placeholder',
        'nanocore-inference-upstream',
        'trusted-worker-inference-relay',
        'audit-export',
      ],
      degrade: {
        allowHostMode: false,
        allowMissingAudit: false,
      },
    },
    extensions: {
      openkit: {
        turnInput: inputText,
        ...(supply.toolServersNotSupplied
          ? { toolServersNotSupplied: [...supply.toolServersNotSupplied] }
          : {}),
        sessionWorkspace: {
          layout: {
            slots: [
              {
                id: 'main-worktree',
                kind: 'worktree',
                access: 'read-write',
                path: worktreePath,
                retention: 'session',
                allowedSourceKinds: ['git', 'workspace-dir'],
                allowedMaterializationModes: [
                  'checkout',
                  'fetch',
                  'bind',
                  'copy',
                  'upload',
                  'rsync',
                ],
                lineageRequired: true,
                writeBack: 'reviewed-change-set',
              },
              {
                id: 'turn-output',
                kind: 'output',
                access: 'read-write',
                path: `${sessionPaths.root}/outputs`,
                retention: 'turn',
                allowedSourceKinds: ['generated'],
                allowedMaterializationModes: ['create-empty'],
                lineageRequired: false,
                writeBack: 'artifact-or-reviewed-change-set',
              },
              {
                id: 'context',
                kind: 'context',
                access: 'read-only',
                path: sessionPaths.contextRoot,
                retention: 'turn',
                allowedSourceKinds: ['generated'],
                allowedMaterializationModes: ['copy', 'upload'],
                lineageRequired: true,
                writeBack: 'discard',
              },
            ],
          },
        },
      },
    },
  });
}
