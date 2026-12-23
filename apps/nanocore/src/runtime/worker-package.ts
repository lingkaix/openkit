import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import type { Turn } from '@openkit/protocol';
import { workerSessionInputPaths, workerTurnCapturePaths } from '@openkit/worker-protocol';
import type { AgentManifest } from '../agents/manifest.js';
import { createOpenkitGenerativeMcpSupply } from './openkit-generative-supply.js';
import { createOpenkitWorkMcpSupply } from './openkit-work-supply.js';
import type { WorkerSource } from './worker-sources.js';

/** Builds the package that a Worker reads at the start of a Turn. */
export function buildWorkerEnvironmentPackage(input: {
  readonly snapshotId: string;
  readonly launchId: string;
  readonly requestId: string;
  readonly turn: Turn;
  readonly inputText: string;
  readonly agent: AgentManifest;
  readonly imageDigest: string;
  readonly preferredLogicalModelId: string;
  readonly providerInstanceId: string;
  readonly adapterKind: string;
  readonly workingDirectory: string;
  /** Names the directory of this Worker in its storage. The Host collects exactly this one. */
  readonly workSlotRef: string;
  /** The repository to check out there, or null for an empty directory. */
  readonly source: WorkerSource | null;
  readonly teamServers: AgentEnvironmentPackage['supply']['mcpServers'];
  readonly now: string;
}): AgentEnvironmentPackage {
  const {
    snapshotId,
    launchId,
    requestId,
    turn,
    inputText,
    agent,
    imageDigest,
    preferredLogicalModelId,
    providerInstanceId,
    adapterKind,
    workingDirectory,
    workSlotRef,
    source,
    now,
    teamServers,
  } = input;
  const workspaceId = turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '';
  const sessionPaths = workerSessionInputPaths(launchId);
  const capturePaths = workerTurnCapturePaths(turn.threadId, adapterKind, turn.id);
  const workspaceRoot = workingDirectory.replace(/\/+$/, '') || '/';
  const worktreePath = `${workspaceRoot === '/' ? '' : workspaceRoot}/worktrees/${workSlotRef}`;
  const binaries =
    agent.runtime.binaries && agent.runtime.binaries.length > 0
      ? agent.runtime.binaries
      : [{ id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' }];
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
      requestId,
    },
    agent: {
      agentId: agent.id,
      profileId: turn.agentProfileId ?? agent.defaultProfileId ?? null,
      displayName: agent.displayName,
      runtimeKind: agent.runtime.kind,
      runtimeVersion: agent.runtime.version ?? '1.0.0',
      profileKind: 'coder',
      instructions: [],
      capabilityRequests: ['llm', 'shell', 'filesystem', 'network', 'artifacts'],
    },
    runtime: {
      image: {
        kind: 'reference',
        ref: imageDigest,
        pullPolicy: 'never',
      },
      binaries,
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
      root: workspaceRoot,
      inputs: source ? [{ ...source, target: worktreePath }] : [],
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
      skills: [],
      mcpServers: [
        createOpenkitWorkMcpSupply(),
        createOpenkitGenerativeMcpSupply(),
        ...teamServers,
      ],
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
    credentials: { declarations: [] },
    vault: { references: [], grants: [] },
    policy: {
      snapshotId: `pol_${snapshotId}`,
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', enforcement: 'openshell', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { mode: 'gateway' },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
      preferredLogicalModelId,
      routes: [
        {
          id: `route:${preferredLogicalModelId}`,
          providerInstanceId,
          model: preferredLogicalModelId,
          endpoint: {
            kind: 'openai-compatible',
            upstream: { kind: 'nanocore-gateway' },
          },
          credentialVisibility: 'placeholder',
        },
      ],
    },
    resources: {
      cpu: { maxCores: 2 },
      memory: { maxBytes: 4_294_967_296 },
      wallClock: { maxSeconds: 3600 },
    },
    observability: {
      captureCoverage: { scope: 'server', value: 'off' },
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: { collectBackendLogs: true, collectSessionFiles: true },
    },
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
            ],
          },
        },
      },
    },
  });
}
