import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  type Item,
  nanoHostIncarnationIdFromBackendSessionId,
  responsibleUserIdForActor,
  type Turn,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import {
  WorkerTranscriptEventRecordSchema,
  WorkerTranscriptItemRecordSchema,
  workerSessionInputPaths,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import type { AgentManifest } from '../agents/manifest.js';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  type AutomationStore,
  verifyAutomationQueueEntryForDispatch,
} from '../lib/automation-store.js';
import { OperationError } from '../operation-error.js';
import { withSchedulerLaunchAuthority } from '../policy/worker-lineage-authorizer.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  claimWorkerTurnOffMain,
  isBusyRefusalAttemptRow,
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
  listUnfinishedWorkerTurnsOffMain,
  mutateExecutionSandboxLifecycleOffMain,
  type OpenExecutionSandboxSummary,
  readEffectiveLaunchOffMain,
  updateWorkerAttemptOffMain,
  type WorkerTurnClaimResult,
} from '../storage/execution-turn-storage-ops.js';
import { fileWorkerReadVerifiedBytes } from '../storage/file-worker-client.js';
import { readWorkerImageEnvironmentOffMain } from '../storage/nanohost-desired-objects-storage-ops.js';
import {
  findSchedulerAdmissionForOccurrenceOffMain,
  findSchedulerAdmissionForStartOffMain,
} from '../storage/scheduler-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { mutateWorkerBackendSessionOffMain } from '../storage/worker-backend-session-storage-ops.js';
import {
  listWorkerStorageBindingsOffMain,
  readWorkerStorageBindingsByRefsOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import {
  admittedPolicyDigest,
  findAgentEnvironmentPackageSnapshotOffMain,
  recordAgentEnvironmentPackageSnapshotOffMain,
} from './aep-snapshot-store.js';
import { EXECUTION_ATTEMPT_BUDGET_MS } from './execution-attempt-records.js';
import {
  createNanoHostEffectRequest,
  deriveNanoHostSandboxDeleteRequestId,
  NANOHOST_SANDBOX_DELETE_OPERATION,
} from './nanohost-effect-identity.js';
import { readNanoHostRuntimeTargetOffMain } from './nanohost-runtime-target-records.js';
import { executeTurnSandboxObject } from './nanohost-sandbox-objects.js';
import { executeTurnTransferObject } from './nanohost-transfer-objects.js';
import { createOpenkitGenerativeMcpSupply } from './openkit-generative-supply.js';
import { createOpenkitWorkMcpSupply } from './openkit-work-supply.js';
import { type ReadToolGrant, readTeamToolSupply } from './team-tools.js';
import type { ToolGrants } from './tool-definition-review.js';
import { readWorkerInput, submittedInput, type WorkerInput } from './turn-commands.js';
import {
  type AdmittedTurn,
  STEER_REFUSALS,
  type Steerability,
  type SteerMessage,
  type TurnExecution,
  type TurnStart,
} from './turn-execution.js';
import type { SteerResult } from './turn-steer-operations.js';
import { getTurn, getTurnMetadata, workspaceHistory } from './work-history.js';
import { endTurn, startWorkerTurn } from './work-history-writes.js';
import { beginWorkerCheckpointOffMain, bindWorkerCheckpointOffMain } from './worker-checkpoints.js';
import { WorkerReleaseIncompatibleError } from './worker-contract-check.js';
import type { WorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';
import {
  type BrokerWorkerFinalStatus,
  HarnessCommandUnsentError,
  type WorkerHarnessBroker,
} from './worker-harness-broker.js';
import {
  type WorkerStorageBinding,
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import {
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from './worker-storage-bindings.js';
import type { WorkerToolPorts } from './worker-tools.js';
import {
  collectTranscript,
  keepTranscript,
  transcriptGap,
  uncollectedTranscript,
} from './worker-transcript-collection.js';
import type { WorkerTranscriptCheck } from './worker-transcript-evidence.js';
import { WorkspaceCaptureObservationSchema } from './workspace-snapshot-chain.js';

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEFAULT_SUPPORTED_FEATURES = ['turn.steer'] as const;
const SLOT_POLL_INTERVAL_MS = 100;
const SESSION_CLOSE_TIMEOUT_MS = 3_000;
const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
const WORKSPACE_CANDIDATE_MAX_BYTES = 256 * 1024 * 1024;
const ALLOC_DEADLINE_MS = 300_000;
const STOP_DEADLINE_MS = 120_000;
const DEFAULT_STARTUP_BUDGET_MS = 1_500_000;
const DEFAULT_INTERRUPT_GRACE_MS = 30_000;
/** How long an instruction waits for a Worker that asks for its next command about once a second. */
const STEER_SEND_MS = 20_000;
/** How long the whole delivery may take. The Worker itself gives its Agent runtime eight seconds. */
const STEER_ANSWER_MS = 40_000;
/** How long the end of a Turn waits until the result of its last instruction is stored. */
const STEER_SETTLE_MS = 10_000;

/** Configurable allowances for startup, execution, interrupt confirmation, and stop waits. */
export interface WorkerTurnBudgets {
  readonly startupMs?: number | undefined;
  readonly executionMs?: number | undefined;
  readonly interruptGraceMs?: number | undefined;
  readonly stopWaitMs?: number | undefined;
}

async function readVerifiedStagedCandidate(
  value: Readonly<Record<string, unknown>>,
  signal?: AbortSignal
): Promise<{ readonly bytes: Uint8Array; readonly path: string }> {
  const stagingPath = value.stagingPath;
  const byteLength = value.byteLength;
  const sha256 = value.sha256;
  if (
    typeof stagingPath !== 'string' ||
    stagingPath.length === 0 ||
    typeof byteLength !== 'number' ||
    !Number.isInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > WORKSPACE_CANDIDATE_MAX_BYTES ||
    typeof sha256 !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(sha256)
  ) {
    throw new Error('Workspace candidate archive metadata is incomplete or invalid.');
  }
  const bytes = await fileWorkerReadVerifiedBytes(
    {
      root: dirname(stagingPath),
      relativePath: basename(stagingPath),
      expectedByteLength: byteLength,
      expectedDigest: sha256,
      maxBytes: WORKSPACE_CANDIDATE_MAX_BYTES,
    },
    signal
  );
  return { bytes, path: stagingPath };
}

function sandboxRequiresWorkspaceCollection(sandbox: OpenExecutionSandboxSummary): boolean {
  return (
    sandbox.participantCount > 0 ||
    sandbox.attemptDisposition === 'accepted' ||
    sandbox.attemptDisposition === 'unknown'
  );
}

function parseSnapshotPair(
  value: unknown
): { readonly tree: string; readonly manifest: string } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.tree === 'string' &&
    /^[0-9a-f]{40}$/.test(record.tree) &&
    typeof record.manifest === 'string' &&
    /^[0-9a-f]{40}$/.test(record.manifest)
  ) {
    return { tree: record.tree, manifest: record.manifest };
  }
  return null;
}

function isVerifiedExactSandboxStop(
  result: Readonly<Record<string, unknown>>,
  expectedEpoch: string,
  expectedSandboxId: string
): boolean {
  return (
    result.state === 'deleted' &&
    result.proofKind === 'exact' &&
    result.originPhysicalEpoch === expectedEpoch &&
    result.observingPhysicalEpoch === expectedEpoch &&
    result.sandboxId === expectedSandboxId &&
    result.incarnationId === expectedSandboxId
  );
}

interface QueuedWorkerJob {
  readonly turn: AdmittedTurn;
  readonly start: TurnStart;
  readonly workerInput: WorkerInput;
  readonly claim: WorkerTurnClaimResult;
  readonly storedTurn: Turn;
  readonly automationQueueEntryId?: string | undefined;
}

interface ActiveWorkerRun {
  readonly turn: AdmittedTurn;
  readonly attemptId: string;
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxRuntimeId: string;
  readonly launchId: string;
  readonly harnessHandleId: string;
  readonly turnSequence: number;
  readonly identity: { readonly backendSessionId: string; readonly packageSnapshotId: string };
  /** The credentials that this process gave to the Worker. */
  readonly secrets: readonly string[];
  /** What the Turn may use of its tool servers, from the write that started it. */
  toolGrants?: ToolGrants | undefined;
  turnStartSubmitted: boolean;
  interruptSent: boolean;
  interruptedByStop: boolean;
  /** Whether the Worker can take instructions: not yet, now, or no more. */
  instructions: 'starting' | 'open' | 'closed';
  /** The one instruction that is on its way. The Worker takes one at a time. */
  steer: { readonly takeBack: AbortController; readonly settled: Promise<void> } | null;
  armInterruptDeadline?: (() => void) | undefined;
  readonly done: Promise<void>;
}

/** Public Execution runtime controls wired into `composition/execution.ts`. */
export interface WorkerTurnRunner {
  readonly turnExecution: TurnExecution;
  beginAutomationTurn(input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly queueEntryId: string;
  }): Promise<void>;
  /** Copies one file that a running Worker finished, or answers null when it does not exist. */
  readonly captureFile: WorkerToolPorts['captureFile'];
  readonly secretsOf: WorkerToolPorts['secretsOf'];
  readonly toolGrantOf: ReadToolGrant;
  /** Recovers outstanding Workspace collection from a held Sandbox and releases it only after durable commit. */
  collectAndReleaseHeldSandbox(
    sandboxRuntimeId: string,
    options?: {
      readonly acceptedBase?: { readonly tree: string; readonly manifest: string } | undefined;
      readonly previousHead?: { readonly tree: string; readonly manifest: string } | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<{
    readonly collectionId: string;
    readonly outcome: 'candidate' | 'no_new_head' | 'empty';
  }>;
  recover(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

function sha256HexText(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Text(value: string | Buffer): string {
  return `sha256:${sha256HexText(value)}`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isTurnTerminalStatus(status: Turn['status']): boolean {
  return status !== 'pending' && status !== 'running';
}

function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function buildWorkerEnvironmentPackage(input: {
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
    now,
    teamServers,
  } = input;
  const workspaceId = turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '';
  const sessionPaths = workerSessionInputPaths(launchId);
  const capturePaths = workerTurnCapturePaths(turn.threadId, adapterKind, turn.id);
  const workspaceRoot = workingDirectory.replace(/\/+$/, '') || '/';
  const worktreePath = `${workspaceRoot === '/' ? '' : workspaceRoot}/worktrees/${launchId}`;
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
      inputs: [],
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

function parseAndVerifyTranscript(input: {
  readonly eventsText: string | null;
  readonly itemsText: string | null;
  readonly turn: Turn;
  readonly launchId: string;
  readonly snapshotId: string;
  readonly requestId: string;
  readonly finalStatus: BrokerWorkerFinalStatus;
  readonly liveEventFingerprints: ReadonlyMap<number, string>;
}): {
  readonly valid: boolean;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
  readonly items: readonly Item[];
} {
  const {
    eventsText,
    itemsText,
    turn,
    launchId,
    snapshotId,
    requestId,
    finalStatus,
    liveEventFingerprints,
  } = input;
  const workspaceId = turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '';
  const items: Item[] = [];
  let itemsValid = true;
  let itemsError: { readonly code: string; readonly message: string } | undefined;

  if (itemsText !== null && itemsText.trim().length > 0) {
    const lines = itemsText.split('\n').filter((line) => line.trim().length > 0);
    for (const [index, line] of lines.entries()) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        itemsValid = false;
        itemsError = {
          code: 'worker_transcript_invalid',
          message: `Worker items transcript line ${index + 1} is not valid JSON.`,
        };
        break;
      }
      const parsed = WorkerTranscriptItemRecordSchema.safeParse(raw);
      if (!parsed.success) {
        itemsValid = false;
        itemsError = {
          code: 'worker_transcript_invalid',
          message: `Worker items transcript line ${index + 1} is invalid.`,
        };
        break;
      }
      const { lineage, sequence, item } = parsed.data;
      if (
        lineage.workspaceId !== workspaceId ||
        lineage.threadId !== turn.threadId ||
        lineage.turnId !== turn.id ||
        lineage.launchId !== launchId ||
        lineage.packageSnapshotId !== snapshotId ||
        (lineage.requestId ?? null) !== requestId
      ) {
        itemsValid = false;
        itemsError = {
          code: 'worker_transcript_lineage_mismatch',
          message: 'Worker items transcript lineage does not match this Turn.',
        };
        break;
      }
      if (item.type === 'assistant-message' && typeof item.text === 'string') {
        const at = finalStatus.acceptedAt;
        items.push({
          id: deriveEntityId('it', ['worker-item', turn.id, String(sequence)]),
          owner: turn.owner,
          threadId: turn.threadId,
          turnId: turn.id,
          type: 'assistant-message',
          ingress: 'provider',
          status: 'completed',
          text: item.text,
          createdAt: at,
          completedAt: at,
        } as Item);
      }
    }
  }

  if (eventsText === null) {
    return {
      valid: false,
      error: {
        code: 'worker_transcript_missing',
        message: 'Required Worker events transcript did not arrive.',
      },
      items,
    };
  }
  const eventLines = eventsText.split('\n').filter((line) => line.trim().length > 0);
  if (eventLines.length === 0) {
    return {
      valid: false,
      error: {
        code: 'worker_transcript_missing',
        message: 'Worker events transcript is empty.',
      },
      items,
    };
  }

  // On an interrupted/cancelled Turn, worker-shim explicitly stops queued live /events/append
  // deliveries and records diagnostics.transcript='incomplete' (packages/worker-shim/src/turn.ts:400,1047).
  const allowInterruptedIncompleteLive =
    (finalStatus.status === 'interrupted' || finalStatus.status === 'cancelled') &&
    finalStatus.diagnostics?.transcript === 'incomplete';

  let matchedFinalTerminal = false;
  for (const [index, line] of eventLines.entries()) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return {
        valid: false,
        error: {
          code: 'worker_transcript_invalid',
          message: `Worker events transcript line ${index + 1} is not valid JSON.`,
        },
        items,
      };
    }
    const parsed = WorkerTranscriptEventRecordSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        valid: false,
        error: {
          code: 'worker_transcript_invalid',
          message: `Worker events transcript line ${index + 1} is invalid.`,
        },
        items,
      };
    }
    const { lineage, sequence, event } = parsed.data;
    if (
      lineage.workspaceId !== workspaceId ||
      lineage.threadId !== turn.threadId ||
      lineage.turnId !== turn.id ||
      lineage.launchId !== launchId ||
      lineage.packageSnapshotId !== snapshotId ||
      (lineage.requestId ?? null) !== requestId
    ) {
      return {
        valid: false,
        error: {
          code: 'worker_transcript_lineage_mismatch',
          message: 'Worker events transcript lineage does not match this Turn.',
        },
        items,
      };
    }
    const liveFingerprint = liveEventFingerprints.get(sequence);
    if (liveFingerprint !== undefined && liveFingerprint === canonicalJsonText(parsed.data)) {
      if (sequence === finalStatus.sequence) {
        matchedFinalTerminal = true;
      }
    } else if (
      sequence === finalStatus.sequence &&
      (event.type === 'turn.completed' || event.type === 'turn.failed')
    ) {
      const expectedType = finalStatus.status === 'completed' ? 'turn.completed' : 'turn.failed';
      if (event.type === expectedType) {
        matchedFinalTerminal = true;
      }
    } else if (liveFingerprint === undefined) {
      if (allowInterruptedIncompleteLive && sequence !== finalStatus.sequence) {
        continue;
      }
      return {
        valid: false,
        error: {
          code: 'worker_transcript_live_event_missing',
          message: 'Worker transcript event was not accepted through live worker control.',
        },
        items,
      };
    } else {
      return {
        valid: false,
        error: {
          code: 'worker_transcript_conflict',
          message: 'Worker transcript event conflicts with accepted live worker control.',
        },
        items,
      };
    }
  }

  if (!matchedFinalTerminal) {
    return {
      valid: false,
      error: {
        code: 'worker_transcript_incomplete',
        message: 'Worker events transcript is missing its accepted terminal event.',
      },
      items,
    };
  }
  if (!itemsValid) {
    return { valid: false, error: itemsError, items };
  }
  return { valid: true, items };
}

/** Creates the off-Main Worker Turn execution runner and `TurnExecution` seam. */
export function createWorkerTurnRunner(deps: {
  readonly dataRoot: string;
  readonly hosts: HostsCoreModule;
  readonly gateway: GatewayModule;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly runtimeEffects: Pick<WorkerEnvironmentRuntimeEffects, 'inspectImage'>;
  readonly broker: WorkerHarnessBroker;
  readonly automationStore?: AutomationStore | undefined;
  readonly budgets?: WorkerTurnBudgets | undefined;
  readonly shutdown: AbortSignal;
}): WorkerTurnRunner {
  const {
    dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    runtimeEffects,
    broker,
    automationStore,
    budgets,
    shutdown,
  } = deps;
  const startupBudgetMs = budgets?.startupMs ?? DEFAULT_STARTUP_BUDGET_MS;
  const executionBudgetMs = budgets?.executionMs ?? EXECUTION_ATTEMPT_BUDGET_MS;
  const interruptGraceMs = budgets?.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
  const stopWaitMs = budgets?.stopWaitMs ?? STOP_DEADLINE_MS;

  const queue: QueuedWorkerJob[] = [];
  const activeRuns = new Map<string, ActiveWorkerRun>();
  const interruptRequested = new Set<string>();
  const cleaningSandboxes = new Set<string>();
  let pumping = false;
  let pumpPromise: Promise<void> | null = null;
  let wakeWaiter: (() => void) | null = null;

  function notifyPump(): void {
    wakeWaiter?.();
    wakeWaiter = null;
    if (!pumping && !shutdown.aborted) {
      pumping = true;
      pumpPromise = runPump().finally(() => {
        pumping = false;
      });
    }
  }

  /** From now on the Worker gets no instruction, also not one that still waits to be sent. */
  function closeInstructions(run: ActiveWorkerRun): void {
    run.instructions = 'closed';
    run.steer?.takeBack.abort();
  }

  function steerability({ workspaceId, threadId, turnId }: AdmittedTurn): Steerability {
    const run = activeRuns.get(turnId);
    if (
      !run ||
      run.instructions === 'closed' ||
      run.turn.workspaceId !== workspaceId ||
      run.turn.threadId !== threadId
    )
      return 'unavailable';
    // What the Worker can do is known when it has started.
    if (run.instructions === 'starting') return 'busy';
    if (!broker.hasFeature(run.sandboxBindingRef, 'turn.steer')) return 'unsupported';
    return run.steer ? 'busy' : 'available';
  }

  /** Sends an instruction that is stored, and tells what became of it. It never throws. */
  async function deliverSteer(
    run: ActiveWorkerRun,
    { itemId, text }: Pick<SteerMessage, 'itemId' | 'text'>,
    takeBack: AbortSignal
  ): Promise<SteerResult> {
    const operationId = randomBytes(32).toString('hex');
    const known = { operationId, executionId: run.attemptId };
    const unknown = { disposition: 'unknown', reason: 'steer_outcome_unknown', ...known } as const;
    const refused = (why: keyof typeof STEER_REFUSALS): SteerResult => {
      const { code, message } = STEER_REFUSALS[why];
      return {
        disposition: 'refused',
        reason: code,
        refusal: { code, message, status: 409 },
        ...known,
      };
    };
    const { turnId, threadId, workspaceId } = run.turn;
    const inputDigest = sha256HexText(text);
    try {
      const { disposition, body } = await broker.sendHarnessCommand(
        run.sandboxBindingRef,
        'turn.steer',
        {
          launchId: run.launchId,
          harnessHandleId: run.harnessHandleId,
          workspaceId,
          threadId,
          turnId,
          leaseId: run.attemptId,
          packageSnapshotId: run.snapshotId,
          turnSequence: run.turnSequence,
          input: text,
          inputItemId: itemId,
          inputDigest,
        },
        AbortSignal.any([shutdown, AbortSignal.timeout(STEER_ANSWER_MS)]),
        {
          operationId,
          whileQueued: AbortSignal.any([takeBack, AbortSignal.timeout(STEER_SEND_MS)]),
        }
      );
      if (disposition === 'refused')
        return refused(
          body.reasonCode === 'busy' || body.reasonCode === 'unsupported'
            ? body.reasonCode
            : 'unavailable'
        );
      return disposition === 'succeeded' &&
        body.turnId === turnId &&
        body.inputItemId === itemId &&
        body.inputDigest === inputDigest
        ? { disposition: 'accepted', reason: null, ...known }
        : unknown;
    } catch (error) {
      if (!(error instanceof HarnessCommandUnsentError)) return unknown;
      return refused(takeBack.aborted ? 'unavailable' : 'busy');
    }
  }

  async function steer(turn: AdmittedTurn, message: SteerMessage): Promise<void> {
    const state = steerability(turn);
    const run = activeRuns.get(turn.turnId);
    if (state !== 'available' || !run) {
      const { code, message: explanation } =
        STEER_REFUSALS[state === 'available' ? 'unavailable' : state];
      throw new OperationError(code, explanation, 409);
    }
    const takeBack = new AbortController();
    const settling = (async () => {
      await message.open();
      await message.settle(await deliverSteer(run, message, takeBack.signal));
    })();
    const settled = settling
      .catch(() => {})
      .then(() => {
        run.steer = null;
      });
    run.steer = { takeBack, settled };
    await settling;
  }

  async function safeEndTurn(
    workspaceId: string,
    turnId: string,
    ending: Parameters<typeof endTurn>[2]
  ): Promise<void> {
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    try {
      await endTurn(history, turnId, ending);
    } catch (error) {
      try {
        const current = await getTurnMetadata(history, turnId);
        if (isTurnTerminalStatus(current.status)) return;
      } catch {
        // Ignore secondary read failure when logging the original error.
      }
      logRedactedErrorCause('worker_turn_end_failed', error, { workspaceId, turnId });
    }
  }

  /** The Policy of a package that an earlier Core admitted, or null when the package cannot be read. */
  async function readAdmittedPolicyDigest(
    ...place: Parameters<typeof findAgentEnvironmentPackageSnapshotOffMain>
  ): Promise<string | null> {
    try {
      const stored = await findAgentEnvironmentPackageSnapshotOffMain(...place);
      return stored && admittedPolicyDigest(stored.retainedSnapshot);
    } catch (error) {
      logRedactedErrorCause('worker_package_unreadable', error, place[1]);
      return null;
    }
  }

  async function stopLingeringSandbox(sandbox: OpenExecutionSandboxSummary): Promise<void> {
    // Physical stop and Workspace data return are separate facts: never auto-delete or release
    // a Sandbox whose Worker may have written Workspace files without verified collection proof.
    if (sandboxRequiresWorkspaceCollection(sandbox)) return;
    if (cleaningSandboxes.has(sandbox.sandboxRuntimeId)) return;
    cleaningSandboxes.add(sandbox.sandboxRuntimeId);
    try {
      for (;;) {
        if (shutdown.aborted) return;
        await hosts.objectExchange.waitForSessionReady(shutdown);
        if (shutdown.aborted) return;
        const readiness = hosts.readCurrentReadiness();
        if (!readiness || readiness.targetId !== sandbox.runtimeTargetId) {
          await delay(SLOT_POLL_INTERVAL_MS, shutdown);
          continue;
        }
        const backendSessionId = sandbox.backendSessionId ?? sandbox.sandboxRuntimeId;
        const packageSnapshotId = sandbox.packageSnapshotId ?? sandbox.sandboxRuntimeId;
        const attemptId = sandbox.attemptId ?? sandbox.sandboxRuntimeId;
        const stopRequestId =
          sandbox.stopRequestId ??
          deriveNanoHostSandboxDeleteRequestId(
            { backendSessionId, packageSnapshotId },
            attemptId,
            sandbox.sandboxRuntimeId
          );
        if (sandbox.lifecycleState !== 'closing' && sandbox.lifecycleState !== 'lost') {
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'begin-stop',
              sandboxRuntimeId: sandbox.sandboxRuntimeId,
              stopRequestId,
              stopDeadlineAt: new Date(Date.now() + STOP_DEADLINE_MS).toISOString(),
            },
            shutdown
          ).catch(() => {});
        }
        let deleteResult: Record<string, unknown>;
        try {
          deleteResult = await executeTurnSandboxObject(
            hosts.objectExchange,
            NANOHOST_SANDBOX_DELETE_OPERATION,
            {
              identity: { backendSessionId, packageSnapshotId },
              attemptId,
              originPhysicalEpoch: sandbox.originPhysicalEpoch,
              requestId: stopRequestId,
              carriage: { sandboxId: sandbox.sandboxRuntimeId },
              signal: shutdown,
            }
          );
        } catch (error) {
          if (shutdown.aborted) return;
          logRedactedErrorCause('worker_lingering_sandbox_delete_retry', error, {
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
          });
          await delay(500, shutdown);
          continue;
        }
        const postReadiness = hosts.readCurrentReadiness();
        if (
          !postReadiness ||
          postReadiness.physicalEpoch !== sandbox.originPhysicalEpoch ||
          !isVerifiedExactSandboxStop(
            deleteResult,
            sandbox.originPhysicalEpoch,
            sandbox.sandboxRuntimeId
          )
        ) {
          await delay(500, shutdown);
          continue;
        }
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'complete-stop',
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            physicalEpoch: postReadiness.physicalEpoch,
            receiptStoreId: postReadiness.receiptStoreId,
            workspaceCleanupVerified: true,
            workspaceCleanupProof: { kind: 'no-participant-launched' },
            stopProof: { kind: 'exact-stop', stopRequestId },
          },
          shutdown
        );
        if (sandbox.attemptId) {
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'close',
              attemptId: sandbox.attemptId,
              terminalCause: 'boot_recovery_stopped',
            },
            shutdown
          ).catch(() => {});
        }
        notifyPump();
        return;
      }
    } finally {
      cleaningSandboxes.delete(sandbox.sandboxRuntimeId);
    }
  }

  async function waitForAvailableHostSlot(): Promise<{
    readonly targetId: string;
    readonly deploymentId: string;
    readonly physicalEpoch: string;
    readonly receiptStoreId: string;
    readonly slotCount: number;
  }> {
    for (;;) {
      if (shutdown.aborted) throw new Error('Core is shutting down.');
      await hosts.objectExchange.waitForSessionReady(shutdown);
      if (shutdown.aborted) throw new Error('Core is shutting down.');
      const readiness = hosts.readCurrentReadiness();
      if (!readiness) {
        await delay(SLOT_POLL_INTERVAL_MS, shutdown);
        continue;
      }
      const target = await readNanoHostRuntimeTargetOffMain(dataRoot, readiness.targetId, {
        signal: shutdown,
      }).catch(() => null);
      const slotCount = Math.max(1, target?.slotCount ?? 1);
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
      const onTarget = openSandboxes.filter((row) => row.runtimeTargetId === readiness.targetId);
      if (onTarget.length < slotCount) {
        return {
          targetId: readiness.targetId,
          deploymentId: readiness.deploymentId,
          physicalEpoch: readiness.physicalEpoch,
          receiptStoreId: readiness.receiptStoreId,
          slotCount,
        };
      }
      // Kick cleanup ONLY for pre-launch lingering Sandboxes that have no outstanding Worker data.
      for (const lingering of onTarget) {
        if (sandboxRequiresWorkspaceCollection(lingering)) continue;
        const tracked = [...activeRuns.values()].some(
          (run) => run.sandboxRuntimeId === lingering.sandboxRuntimeId
        );
        if (!tracked && !cleaningSandboxes.has(lingering.sandboxRuntimeId)) {
          void stopLingeringSandbox(lingering).catch(() => {});
        }
      }
      await delay(SLOT_POLL_INTERVAL_MS, shutdown);
    }
  }

  async function exportTranscriptFile(input: {
    readonly identity: { readonly backendSessionId: string; readonly packageSnapshotId: string };
    readonly attemptId: string;
    readonly sandboxId: string;
    readonly launchId: string;
    readonly turnId: string;
    readonly relativePath: string;
    readonly presence: 'required' | 'optional';
    readonly finalStatusAccepted: boolean;
    readonly deliveryDeadlineUnixMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Readonly<Record<string, unknown>>> {
    const requestId = createNanoHostEffectRequest(input.identity, input.attemptId, 'file.export', {
      slot: 'session-runtime',
      relativePath: input.relativePath,
    }).requestId;
    return executeTurnTransferObject(hosts.objectExchange, 'file.export', {
      identity: input.identity,
      attemptId: input.attemptId,
      requestId,
      carriage: {
        sandboxId: input.sandboxId,
        slot: 'session',
        relativePath: input.relativePath,
        presence: input.presence,
        purpose: 'terminal',
        maxByteLength: TRANSCRIPT_MAX_BYTES,
        terminalBarrierProved: true,
        finalStatusAccepted: input.finalStatusAccepted,
        turnId: input.turnId,
        launchId: input.launchId,
        packageSnapshotId: input.identity.packageSnapshotId,
        leaseId: input.attemptId,
        backendSessionId: input.identity.backendSessionId,
      },
      ...(input.deliveryDeadlineUnixMs !== undefined
        ? { deliveryDeadlineUnixMs: input.deliveryDeadlineUnixMs }
        : {}),
      signal: input.signal ?? shutdown,
    });
  }

  async function executeJob(job: QueuedWorkerJob): Promise<void> {
    const { turn, start, workerInput, claim, storedTurn } = job;
    const { workspaceId, threadId, turnId } = turn;
    const { attemptId, launchId, packageSnapshotId } = claim;
    const inputText = workerInput.text;
    const deliveredInputText = submittedInput(workerInput, attemptId);
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    async function closeIfTurnAlreadyEnded(): Promise<boolean> {
      const current = await getTurnMetadata(history, turnId).catch(() => null);
      if (current && isTurnTerminalStatus(current.status)) {
        interruptRequested.delete(turnId);
        await updateWorkerAttemptOffMain(dataRoot, {
          kind: 'close',
          attemptId,
          terminalCause: 'cancelled_before_launch',
          admissionStatus: 'cancelled',
        }).catch(() => {});
        return true;
      }
      if (interruptRequested.has(turnId)) {
        interruptRequested.delete(turnId);
        await updateWorkerAttemptOffMain(dataRoot, {
          kind: 'close',
          attemptId,
          terminalCause: 'interrupted_before_launch',
          admissionStatus: 'cancelled',
        }).catch(() => {});
        await safeEndTurn(workspaceId, turnId, {
          outcome: 'cancelled',
          completedAt: new Date().toISOString(),
          error: { code: 'turn_interrupted', message: 'Turn was cancelled before launch.' },
          requestId: start.requestId,
        });
        return true;
      }
      return false;
    }

    if (await closeIfTurnAlreadyEnded()) {
      return;
    }

    async function verifyLiveLaunchAuthority(): Promise<boolean> {
      const authorized = await withSchedulerLaunchAuthority(
        { dataRoot },
        {
          workspaceId,
          triggerActor: storedTurn.triggerActor,
          serverAdminTokenId: start.serverAdminTokenId,
          credentialRef: start.credential,
        },
        (allowed) => allowed
      ).catch(() => false);
      if (!authorized) return false;
      if (storedTurn.triggerActor.kind === 'automation') {
        if (!automationStore) return false;
        const queueId = job.automationQueueEntryId ?? claim.queueEntryId;
        const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
          queueEntryId: queueId,
          turnId,
        }).catch(() => ({ kind: 'none' as const }));
        if (lookup.kind !== 'one') return false;
        const verified = await verifyAutomationQueueEntryForDispatch(
          automationStore,
          lookup.entry
        ).catch(() => null);
        return verified !== null;
      }
      return true;
    }

    // 1. Recheck live user & Workspace launch authority (and Automation occurrence proof) before claiming Host resources.
    const launchAuthorized = await verifyLiveLaunchAuthority();
    if (shutdown.aborted) return;
    if (!launchAuthorized) {
      // Preserve an accepted Automation occurrence's 'admitted' reservation so automation.history
      // retains the acceptance and terminal failed Turn link rather than projecting pending (9f9083994 A2).
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'authority_denied',
        ...(storedTurn.triggerActor.kind === 'automation' ? {} : { admissionStatus: 'denied' }),
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'workspace_access_denied',
          message: 'Caller no longer has authority to run this Turn.',
        },
        requestId: start.requestId,
      });
      return;
    }

    // 2. Resolve Agent setup and pinned/admitted Worker image environment.
    const snapshot = runtimeConfig.current();
    const agent = selectAgent(
      { defaultAgentId: storedTurn.agentId ?? '' },
      storedTurn.agentId ? { agentId: storedTurn.agentId } : {},
      snapshot.agentManifests
    );
    if (!('id' in agent)) {
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'agent_not_found',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: agent.error.code, message: agent.error.message },
        requestId: start.requestId,
      });
      return;
    }
    const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
    const responsibleUserId = responsibleUserIdForActor(storedTurn.triggerActor);
    const userConfig = responsibleUserId
      ? snapshot.userConfigs.find(({ userId }) => userId === responsibleUserId)?.config
      : undefined;
    const supply =
      typeof gateway.observeSupply === 'function'
        ? await gateway.observeSupply(snapshot)
        : {
            providerCredentialConfigured: gateway.providerCredentialConfigured,
            subscriptionAccounts: gateway.providerSubscriptionAccountManager,
          };
    const { setup, diagnostics } = resolveAgentSetup(agent, {
      supportedRequiredFeatures: DEFAULT_SUPPORTED_FEATURES,
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: supply.providerCredentialConfigured,
      subscriptionAccounts: supply.subscriptionAccounts,
      selectedProfileId: storedTurn.agentProfileId ?? null,
      requestedLogicalModelId: start.modelId ?? null,
      workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
    if (!setup || diagnostics.length > 0) {
      const message =
        diagnostics.map((d) => d.message).join(' ') || 'Agent setup could not be resolved.';
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'agent_not_ready',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: 'agent_not_ready', message },
        requestId: start.requestId,
      });
      return;
    }

    const pinnedDigest =
      agent.runtime.image.kind === 'reference' &&
      /^sha256:[0-9a-f]{64}$/.test(agent.runtime.image.ref)
        ? agent.runtime.image.ref
        : null;
    const imageEnv = await readWorkerImageEnvironmentOffMain(
      dataRoot,
      {
        imageDigest: pinnedDigest,
        inputDigest: commandInputHash(materializeRuntimeImage(agent.runtime.image)),
        mode: 'defaults',
      },
      { signal: shutdown }
    ).catch(() => null);
    if (shutdown.aborted) return;
    const imageDigest = pinnedDigest ?? imageEnv?.defaults?.imageDigest ?? null;
    if (!imageDigest || !imageEnv?.defaults) {
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'worker_environment_not_prepared',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_environment_not_prepared',
          message: 'Worker image environment must be prepared and activated before launching.',
        },
        requestId: start.requestId,
      });
      return;
    }

    // 3. Wait for an available Host slot (never launches a second Worker while the slot is occupied).
    const slot = await waitForAvailableHostSlot();
    if (shutdown.aborted) return;

    // 3a. Recheck durable Turn status right after obtaining a slot (never open Sandbox for cancelled Turn).
    if (await closeIfTurnAlreadyEnded()) {
      return;
    }

    // 3b. Recheck live authority after waiting for the Host slot (member may have lost access while queued).
    const postSlotAuthorized = await verifyLiveLaunchAuthority();
    if (shutdown.aborted) return;
    if (!postSlotAuthorized) {
      // Preserve an accepted Automation occurrence's 'admitted' reservation so automation.history
      // retains the acceptance and terminal failed Turn link rather than projecting pending (9f9083994 A2).
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'authority_denied',
        ...(storedTurn.triggerActor.kind === 'automation' ? {} : { admissionStatus: 'denied' }),
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'workspace_access_denied',
          message: 'Caller no longer has authority to run this Turn.',
        },
        requestId: start.requestId,
      });
      return;
    }

    // 4. Inspect image on the live Host to verify digest/defaults and obtain exact storageLayout.
    let inspected: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>;
    try {
      inspected = await runtimeEffects.inspectImage({
        authorize: async () => !shutdown.aborted,
        imageDigest,
        requestId: createNanoHostEffectRequest(
          { backendSessionId: allocateEntityId('sbxi'), packageSnapshotId },
          attemptId,
          'image.inspect',
          { imageDigest }
        ).requestId,
      });
    } catch (error) {
      if (shutdown.aborted) return;
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'image_inspect_failed',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_image_unavailable',
          message: errorMessageOf(error, 'Worker image inspection failed.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    if (
      inspected.imageDigest !== imageDigest ||
      !inspected.environmentDefaults ||
      inspected.environmentDefaults.defaultsDigest !== imageEnv.defaults.defaultsDigest ||
      !inspected.layout
    ) {
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'image_mismatch',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_image_mismatch',
          message: 'Host image inspection no longer matches the confirmed Worker environment.',
        },
        requestId: start.requestId,
      });
      return;
    }

    const storageLayout: WorkerStorageLayout = inspected.layout;

    const backendSessionId = allocateEntityId('sbxi');
    const incarnationId = nanoHostIncarnationIdFromBackendSessionId(backendSessionId);
    const sandboxBindingRef = `sbind_${incarnationId}`;
    const sandboxIntegrationBindingRef = `sibind_${incarnationId}`;
    const harnessInstanceId = `hinst_${randomUUID()}`;
    const harnessHandleId = `hnd_${randomUUID()}`;
    const participantId = allocateEntityId('sp');
    const createRequestId = createNanoHostEffectRequest(
      { backendSessionId, packageSnapshotId },
      attemptId,
      'sandbox.create',
      { sandboxId: incarnationId, imageDigest }
    ).requestId;
    const identity = { backendSessionId, packageSnapshotId };
    const preferredLogicalModelId =
      start.modelId ?? setup.logicalModels.preferredLogicalModelId ?? 'smart';
    const providerInstanceId = 'openkit-gateway';
    const adapterKind = agent.runtime.adapter ?? agent.runtime.kind;
    const workingDirectory = storageLayout.workingDirectory;

    const now = new Date().toISOString();
    let environmentPackage: AgentEnvironmentPackage;
    try {
      environmentPackage = buildWorkerEnvironmentPackage({
        snapshotId: packageSnapshotId,
        launchId,
        requestId: start.requestId,
        turn: storedTurn,
        inputText: deliveredInputText,
        agent,
        imageDigest,
        preferredLogicalModelId,
        providerInstanceId,
        adapterKind,
        workingDirectory,
        teamServers: await readTeamToolSupply(
          dataRoot,
          workspaceId,
          (agent.mcp ?? []).map(({ id }) => id),
          shutdown
        ),
        now,
      });
    } catch (error) {
      if (shutdown.aborted) return;
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'package_build_failed',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_package_invalid',
          message: errorMessageOf(error, 'Worker environment package could not be constructed.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    // 4b. Enter Workspace exclusion (B1), resolve target inside it, and durably persist redacted
    //     AEP snapshot off-Main inside the file worker (A4). Fail closed before launch on error (A3).
    try {
      const leaveWorkspace = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
      try {
        const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
          access: 'write',
          signal: shutdown,
        });
        await recordAgentEnvironmentPackageSnapshotOffMain(
          { workspaceId, databasePath: wsTarget.dbPath },
          { environmentPackage, createdAt: now },
          shutdown
        );
      } finally {
        leaveWorkspace();
      }
    } catch (error) {
      if (shutdown.aborted) return;
      logRedactedErrorCause('worker_aep_snapshot_write_failed', error, {
        workspaceId,
        turnId,
        launchId,
        packageSnapshotId,
      });
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'aep_snapshot_write_failed',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_package_snapshot_failed',
          message: errorMessageOf(
            error,
            'Worker environment package snapshot could not be persisted.'
          ),
        },
        requestId: start.requestId,
      });
      return;
    }

    // 5. Begin checkpoint + reserve Volume and Sandbox(Allocating) atomically in nanohost.sqlite.
    await beginWorkerCheckpointOffMain(dataRoot, {
      workspaceId,
      threadId,
      turnId,
      goalId: null,
      taskId: null,
      requestId: start.requestId,
      requestInputHash: sha256Text(inputText),
      iteration: 0,
      contextDigest: `ctxpkg_sha256_${sha256CanonicalJson(environmentPackage)}`,
      diagnosticsSummary: null,
      timestamp: now,
    }).catch(() => {});

    const contributorUserId = responsibleUserId ?? 'usr_system';
    const sandboxAllocation = {
      sandboxRuntimeId: incarnationId,
      sandboxBindingRef,
      sandboxIntegrationBindingRef,
      sandboxCompatibilityKey: sha256CanonicalJson({
        imageDigest,
        layoutDigest: workerStorageLayoutDigest(storageLayout),
      }),
      originPhysicalEpoch: slot.physicalEpoch,
      imageDigest,
      createRequestId,
      allocDeadlineAt: new Date(Date.now() + ALLOC_DEADLINE_MS).toISOString(),
      maxActiveTurns: 1,
    };

    const authorizeAllContributors = async (
      contributors: readonly { readonly contributorRef: string }[]
    ) => ({
      authorizedContributorRefs: contributors.map((c) => c.contributorRef),
      proof: null,
    });

    let binding: WorkerStorageBinding;
    try {
      const chosenStorage = start.storageChoice?.kind === 'selected' ? start.storageChoice : null;
      if (chosenStorage) {
        const existingList = await readWorkerStorageBindingsByRefsOffMain(dataRoot, [
          chosenStorage.storageRef,
        ]);
        const existing = existingList[0] ?? null;
        if (!existing || existing.workspaceId !== workspaceId || existing.state !== 'idle') {
          throw new OperationError(
            'worker_storage_unavailable',
            'Requested Worker storage is unavailable.',
            409
          );
        }
        binding = await reserveWorkerStorageAttachment(
          { dataRoot },
          {
            storageRef: existing.storageRef,
            expectedRevision: chosenStorage.expectedRevision,
            runtimeTargetId: slot.targetId,
            workspaceId,
            layout: storageLayout,
            responsibleUserId: contributorUserId,
            threadId,
            purpose: chosenStorage.purpose,
            ...(chosenStorage.adjudicatedThreadIds
              ? { adjudicatedThreadIds: chosenStorage.adjudicatedThreadIds }
              : {}),
            ...(chosenStorage.reuseWorkSlotRef
              ? { reuseWorkSlotRef: chosenStorage.reuseWorkSlotRef }
              : {}),
            launchId,
            sandboxBindingRef,
            authorizeContributors: authorizeAllContributors,
            sandboxAllocation,
            inspectedClean: true,
          }
        );
      } else {
        // Reuse an idle Volume for this Workspace + Target + Layout if present (unless kind === 'fresh').
        let reusable: WorkerStorageBinding | null = null;
        if (start.storageChoice?.kind !== 'fresh') {
          const allWorkspaceBindings = await listWorkerStorageBindingsOffMain(
            dataRoot,
            workspaceId
          ).catch(() => []);
          const wantedLayoutDigest = workerStorageLayoutDigest(storageLayout);
          reusable =
            allWorkspaceBindings.find(
              (b) =>
                b.state === 'idle' &&
                b.runtimeTargetId === slot.targetId &&
                b.layoutDigest === wantedLayoutDigest &&
                (!b.hostStoreId || b.hostStoreId === slot.receiptStoreId)
            ) ?? null;
        }
        if (reusable) {
          binding = await reserveWorkerStorageAttachment(
            { dataRoot },
            {
              storageRef: reusable.storageRef,
              expectedRevision: reusable.revision,
              runtimeTargetId: slot.targetId,
              workspaceId,
              layout: storageLayout,
              responsibleUserId: contributorUserId,
              threadId,
              purpose: 'work',
              launchId,
              sandboxBindingRef,
              authorizeContributors: authorizeAllContributors,
              sandboxAllocation,
              inspectedClean: true,
            }
          );
        } else {
          binding = await createAndReserveWorkerStorageAttachment(
            { dataRoot },
            {
              deploymentId: slot.deploymentId,
              runtimeTargetId: slot.targetId,
              workspaceId,
              layout: storageLayout,
              responsibleUserId: contributorUserId,
              threadId,
              purpose: 'work',
              launchId,
              sandboxBindingRef,
              authorizeContributors: authorizeAllContributors,
              sandboxAllocation,
            }
          );
        }
      }
    } catch (error) {
      await updateWorkerAttemptOffMain(dataRoot, {
        kind: 'close',
        attemptId,
        terminalCause: 'storage_reservation_failed',
      }).catch(() => {});
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_storage_unavailable',
          message: errorMessageOf(error, 'Worker storage could not be reserved.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    let backendSessionState:
      | 'none'
      | 'materializing'
      | 'materialized'
      | 'launching'
      | 'cleanup-pending'
      | 'physical-cleaned'
      | 'cleaned' = 'none';

    let sandboxCreateAdmitted = false;
    let sessionOpened = false;
    let participantJoined = false;
    let turnStartDispatched = false;
    let finalStatusAccepted = false;
    let workspaceCleanupVerified = false;
    let committedCollectionProof: {
      readonly kind: 'collection-committed';
      readonly collectionId: string;
      readonly storageRef: string;
      readonly workSlot: string;
    } | null = null;
    let timedOutByBudget = false;
    let finalOutcome: 'completed' | 'failed' | 'interrupted' = 'failed';
    let finalError: { readonly code: string; readonly message: string } | null = null;
    let finalItems: readonly Item[] = [];
    let transcriptCheck: WorkerTranscriptCheck | undefined;
    const transcriptIdentity = {
      launchId,
      packageSnapshotId,
      policyDigest: admittedPolicyDigest(environmentPackage),
    };
    let activeRunRecord: ActiveWorkerRun | null = null;
    const runDone = createDeferred<void>();

    try {
      // Recheck durable Turn cancellation immediately before the first Host Sandbox effect.
      if (await closeIfTurnAlreadyEnded()) {
        workspaceCleanupVerified = true;
        finalOutcome = 'interrupted';
        return;
      }

      // Durably record backend materialization BEFORE any Host Sandbox effect (A1: never swallow).
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'materializing',
        attemptId,
        identity: {
          launchId,
          backendKind: 'openshell',
          backendSessionId,
          deploymentId: slot.deploymentId,
          packageSnapshotId,
          runtimeTargetId: slot.targetId,
          stagingDirectoryRef: `/tmp/openkit-staging/${launchId}`,
          transientProviderInstanceId: null,
        },
        backendVersion: agent.runtime.version ?? null,
        backendLineage: { kind: 'reference', imageRef: imageDigest },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });
      backendSessionState = 'materializing';

      // Register Harness BEFORE sandbox.create because the Host begins polling as soon as bridge.open runs.
      broker.registerHarness({
        harnessInstanceId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef,
        requiredAdapterKind: adapterKind,
      });

      // Single placement & launch allowance covering sandbox.create through turn.start (A3).
      const placementDeadlineAt = Date.now() + startupBudgetMs;
      const placementController = new AbortController();
      const onShutdownPlacement = () => placementController.abort();
      shutdown.addEventListener('abort', onShutdownPlacement, { once: true });
      const placementTimer = setTimeout(() => {
        timedOutByBudget = true;
        placementController.abort();
      }, startupBudgetMs);

      let workSlot: string;
      let baselineIdentity: {
        readonly workspaceId: string;
        readonly storageRef: string;
        readonly scopeDigest: string;
        readonly workSlot: string;
        readonly attachmentGeneration: number;
        readonly sandboxId: string;
        readonly collectionId: string;
        readonly launchId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly packageSnapshotId: string;
      };
      let wsWriteTarget: Awaited<ReturnType<typeof workspaceTarget>>;
      let baselineHead: { readonly tree: string; readonly manifest: string } | null;
      let runSecrets: readonly string[];
      let executionDeadlineAt: number;
      try {
        // 6. Open Sandbox on Host and verify initialized storage outcomeDigest.
        const storageCarriage = {
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          storageRef: binding.storageRef,
          targets: binding.targets.map(({ target, volumeRef }) => ({ target, volumeRef })),
        };
        // Mark admitted BEFORE executeTurnSandboxObject so an unknown creation outcome ALWAYS requires
        // an authenticated exact_stop proof before releasing the Sandbox or Volume (A1).
        sandboxCreateAdmitted = true;
        const createResult = await executeTurnSandboxObject(
          hosts.objectExchange,
          'sandbox.create',
          {
            identity,
            attemptId,
            originPhysicalEpoch: slot.physicalEpoch,
            targetId: slot.targetId,
            requestId: createRequestId,
            carriage: {
              sandboxId: incarnationId,
              imageDigest,
              policyIntent: {},
              storage: storageCarriage,
            },
            createBinding: {
              sandboxBindingRef,
              sandboxIntegrationBindingRef,
            },
            signal: placementController.signal,
          }
        );

        const initializedTargets = binding.targets.map((t) => ({ ...t, initialized: true }));
        const expectedDigest = `sha256:${sha256CanonicalJson({
          sandboxId: incarnationId,
          state: 'created',
          storage: {
            ...storageCarriage,
            targets: storageCarriage.targets
              .map((t) => ({ ...t, initialized: true }))
              .sort((left, right) => (left.target < right.target ? -1 : 1)),
          },
        })}`;
        if (
          createResult.state !== 'created' ||
          (typeof createResult.outcomeDigest === 'string' &&
            createResult.outcomeDigest !== expectedDigest)
        ) {
          throw new OperationError(
            'sandbox_create_mismatch',
            'Host Sandbox creation proof did not match expected storage targets.',
            409
          );
        }

        await activateWorkerStorageAttachment(
          { dataRoot },
          {
            storageRef: binding.storageRef,
            expectedRevision: binding.revision,
            attachmentGeneration: binding.attachmentGeneration,
            sandboxBindingRef,
            targets: initializedTargets,
            createOriginPhysicalEpoch: slot.physicalEpoch,
          }
        );
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'sandbox-ready',
            sandboxRuntimeId: incarnationId,
            physicalEpoch: slot.physicalEpoch,
            receiptStoreId: slot.receiptStoreId,
            createRequestId,
          },
          shutdown
        );
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'transition',
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
        backendSessionState = 'materialized';

        // 7. Open Sandbox bridge.
        await executeTurnSandboxObject(hosts.objectExchange, 'bridge.open', {
          identity,
          attemptId,
          originPhysicalEpoch: slot.physicalEpoch,
          requestId: createNanoHostEffectRequest(identity, attemptId, 'bridge.open', {
            incarnationId,
          }).requestId,
          carriage: { sandboxId: incarnationId },
          signal: placementController.signal,
        });

        // 8. Import Agent Environment Package JSON and collect Workspace baseline.
        const sessionPaths = workerSessionInputPaths(launchId);
        const packageBytes = Buffer.from(JSON.stringify(environmentPackage), 'utf8');
        const importRequestId = createNanoHostEffectRequest(
          identity,
          attemptId,
          'reference.import',
          {
            slot: 'package-config',
            relativePath: sessionPaths.packageRelativePath,
          }
        ).requestId;
        await executeTurnTransferObject(hosts.objectExchange, 'reference.import', {
          identity,
          attemptId,
          requestId: importRequestId,
          carriage: {
            sandboxId: incarnationId,
            attachmentGeneration: binding.attachmentGeneration,
            slot: 'package-config',
            relativePath: sessionPaths.packageRelativePath,
            entryKind: 'file',
            executable: false,
            byteLength: packageBytes.byteLength,
            sha256: sha256Text(packageBytes),
            body: packageBytes,
          },
          deliveryDeadlineUnixMs: placementDeadlineAt,
          signal: placementController.signal,
        });

        workSlot = binding.currentWorkSlotRef ?? 'slot_default';
        const baselineCollectionId = allocateEntityId('col');
        baselineIdentity = {
          workspaceId,
          storageRef: binding.storageRef,
          scopeDigest: binding.scopeDigest,
          workSlot,
          attachmentGeneration: binding.attachmentGeneration,
          sandboxId: incarnationId,
          collectionId: baselineCollectionId,
          launchId,
          threadId,
          turnId,
          packageSnapshotId,
        };
        wsWriteTarget = await workspaceTarget(dataRoot, workspaceId, {
          access: 'write',
          signal: shutdown,
        });
        const isNewWorkSlot = !binding.contributors.some(
          (contributor) =>
            contributor.workSlotRef === workSlot &&
            contributor.attachmentGeneration < binding.attachmentGeneration
        );
        if (isNewWorkSlot) {
          await getCoreStorageClient(dataRoot).write(
            wsWriteTarget,
            filesSyncStorageOperations.ops.baselinePublish,
            {
              workspaceId,
              caller: CORE_CALLER,
              baseline: { action: 'initialize', identity: baselineIdentity },
            },
            { signal: shutdown }
          );
        }
        const baselineResult = await executeTurnTransferObject(
          hosts.objectExchange,
          'workspace.collect',
          {
            identity,
            attemptId,
            requestId: createNanoHostEffectRequest(identity, attemptId, 'workspace.collect', {
              mode: 'baseline',
              collectionId: baselineCollectionId,
            }).requestId,
            carriage: {
              sandboxId: incarnationId,
              mode: 'baseline',
              storageRef: binding.storageRef,
              scopeDigest: binding.scopeDigest,
              attachmentGeneration: binding.attachmentGeneration,
              workSlot,
              collectionId: baselineCollectionId,
            },
            deliveryDeadlineUnixMs: placementDeadlineAt,
            signal: placementController.signal,
          }
        );
        baselineHead = parseSnapshotPair(baselineResult.head);
        if (baselineResult.outcome === 'baseline' && baselineHead && isNewWorkSlot) {
          await getCoreStorageClient(dataRoot).write(
            wsWriteTarget,
            filesSyncStorageOperations.ops.baselinePublish,
            {
              workspaceId,
              caller: CORE_CALLER,
              baseline: {
                action: 'accept',
                identity: baselineIdentity,
                head: baselineHead,
                expectedTree: baselineHead.tree,
                acceptedCommit: null,
              },
            },
            { signal: shutdown }
          );
        }

        // 9. Register Worker session and wait for openkit-worker-v2 contract check (bounded by placement allowance)!
        const registration = broker.registerWorkerSession(environmentPackage, sandboxBindingRef, {
          leaseId: attemptId,
        });
        const capabilityLoopbackCredential = randomBytes(32).toString('base64url');
        let inferenceLoopbackCredential = randomBytes(32).toString('base64url');
        while (inferenceLoopbackCredential === capabilityLoopbackCredential) {
          inferenceLoopbackCredential = randomBytes(32).toString('base64url');
        }
        runSecrets = [
          registration.token,
          registration.workerCapabilityToken,
          registration.workerInferenceToken,
          capabilityLoopbackCredential,
          inferenceLoopbackCredential,
        ];

        activeRunRecord = {
          turn,
          attemptId,
          snapshotId: packageSnapshotId,
          sandboxBindingRef,
          sandboxRuntimeId: incarnationId,
          launchId,
          harnessHandleId,
          turnSequence: 0,
          identity,
          secrets: runSecrets,
          turnStartSubmitted: false,
          interruptSent: false,
          interruptedByStop: interruptRequested.has(turnId),
          instructions: 'starting',
          steer: null,
          done: runDone.promise,
        };
        activeRuns.set(turnId, activeRunRecord);

        if (interruptRequested.has(turnId) || activeRunRecord.interruptedByStop) {
          throw new OperationError('turn_interrupted', 'Turn was interrupted before launch.', 409);
        }

        await broker.waitForCompatiblePoll(sandboxBindingRef, placementController.signal);
        if (interruptRequested.has(turnId) || activeRunRecord.interruptedByStop) {
          throw new OperationError('turn_interrupted', 'Turn was interrupted before launch.', 409);
        }

        // 10. Open Harness session.
        const openAllowanceMs = Math.max(1, placementDeadlineAt - Date.now());
        const sessionOpen = await broker.sendHarnessCommand(
          sandboxBindingRef,
          'session.open',
          {
            launchId,
            harnessHandleId,
            adapterId: adapterKind,
            maxActiveTurns: 1,
            bindingCompatibilityKey: sandboxAllocation.sandboxCompatibilityKey,
            effectiveSetupGeneration: 1,
            resume: null,
            threadId,
            workspaceId,
            capabilityLoopbackCredential,
            inferenceLoopbackCredential,
            openAllowanceMs,
          },
          placementController.signal
        );
        if (sessionOpen.disposition !== 'succeeded') {
          throw new OperationError(
            'harness_session_open_failed',
            'Worker Harness refused to open a session.',
            409
          );
        }
        sessionOpened = true;

        // Recheck interrupt BEFORE durable handoff, participant join, or native turn.start (B1).
        if (interruptRequested.has(turnId) || activeRunRecord.interruptedByStop) {
          throw new OperationError('turn_interrupted', 'Turn was interrupted before launch.', 409);
        }

        // Single execution + collection deadline computed once for route binding, attempt, turn.start, wait, export, and capture.
        executionDeadlineAt = Date.now() + executionBudgetMs;
        const deadline = new Date(executionDeadlineAt).toISOString();

        // 11. Require confirmed durable handoff, route-token hash binding, and launching state
        //     BEFORE joining participant or sending turn.start (A2 durable control auth across restart).
        if (backendSessionState !== 'materialized') {
          throw new OperationError(
            'backend_launch_unconfirmed',
            'Backend session is not materialized for launch.',
            409
          );
        }
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'handoff',
          attemptId,
        });
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'launching',
          attemptId,
          routeBinding: {
            version: 1,
            operationId: commandInputHash({
              attemptId,
              inputRef: packageSnapshotId,
              operation: 'submit',
            }),
            generation: '1',
            deadline,
            control: registration.workerControlTokenHash,
            inference: registration.workerInferenceTokenHash,
            capability: registration.workerCapabilityTokenHash,
            harnessInstanceId,
            harnessOperationId: sha256HexText(`turn.start:${turnId}:${launchId}`),
            harnessSequence: 1,
          },
        });
        backendSessionState = 'launching';

        // Join SandboxParticipant (S4 + Claimed), mark Attempt accepted, start Turn in History.
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'join-participant',
            sandboxRuntimeId: incarnationId,
            sandboxBindingRef,
            workspaceId,
            threadId,
            turnId,
            attemptId,
            launchId,
            agentId: agent.id,
            principalId: contributorUserId,
            adapterId: adapterKind,
            adapterVersion: agent.runtime.version ?? '1.0.0',
            runtimeFamily: agent.runtime.kind,
            imageDigest,
            storageRef: binding.storageRef,
            attachmentGeneration: binding.attachmentGeneration,
            workSlotRef: workSlot,
            harnessInstanceId,
            harnessHandleId,
            participantId,
          },
          shutdown
        );
        participantJoined = true;

        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'accept',
            attemptId,
            bindingRef: sandboxBindingRef,
            operationId: `turn-start:${turnId}`,
            deadline,
          },
          shutdown
        );
        activeRunRecord.toolGrants = (
          await startWorkerTurn(
            history,
            turnId,
            environmentPackage.supply.mcpServers,
            start.requestId
          )
        ).toolGrants;
        await bindWorkerCheckpointOffMain(dataRoot, {
          workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          requestId: start.requestId,
          timestamp: new Date().toISOString(),
        }).catch(() => {});

        // 12. Start the Turn on the Worker Harness (delivers the 3 live bearer tokens).
        // Mark dispatched and submitted BEFORE crossing the Harness boundary so a lost acknowledgement
        // or timeout never assumes the Worker did not write, and stop() knows turn.start was submitted (B1).
        turnStartDispatched = true;
        activeRunRecord.turnStartSubmitted = true;
        const turnStartResult = await broker.sendHarnessCommand(
          sandboxBindingRef,
          'turn.start',
          {
            launchId,
            harnessHandleId,
            aepRef: sessionPaths.packagePath,
            contextPackageId: `ctxpkg_${turnId}`,
            contextRef: sessionPaths.contextRoot,
            deadline,
            leaseId: attemptId,
            packageSnapshotId,
            threadId,
            turnId,
            turnSequence: activeRunRecord.turnSequence,
            workspaceId,
            workerControlToken: registration.token,
            capabilityToken: registration.workerCapabilityToken,
            inferenceToken: registration.workerInferenceToken,
          },
          placementController.signal
        );
        if (turnStartResult.disposition !== 'succeeded') {
          throw new OperationError(
            'harness_turn_start_failed',
            'Worker Harness refused to start the Turn.',
            409
          );
        }
        if (!activeRunRecord.interruptedByStop) activeRunRecord.instructions = 'open';
      } finally {
        clearTimeout(placementTimer);
        shutdown.removeEventListener('abort', onShutdownPlacement);
      }

      // 13. Carry ONE remaining execution allowance across final-status wait, transcript export, and capture (A3).
      const runWaitController = new AbortController();
      const onShutdownRun = () => runWaitController.abort();
      shutdown.addEventListener('abort', onShutdownRun, { once: true });
      const remainingExecutionMs = Math.max(1, executionDeadlineAt - Date.now());
      const runTimer = setTimeout(() => {
        timedOutByBudget = true;
        runWaitController.abort();
      }, remainingExecutionMs);
      let interruptTimer: ReturnType<typeof setTimeout> | null = null;
      const armInterruptDeadline = () => {
        if (interruptTimer !== null) return;
        interruptTimer = setTimeout(() => {
          timedOutByBudget = true;
          runWaitController.abort();
        }, interruptGraceMs);
      };
      activeRunRecord.armInterruptDeadline = armInterruptDeadline;

      // If turn.interrupt arrived right during launch or during the turn.start reply wait,
      // ALWAYS arm the interrupt grace deadline (even if stop() already sent turn.interrupt),
      // and send turn.interrupt if not yet sent (B1).
      if (interruptRequested.has(turnId) || activeRunRecord.interruptedByStop) {
        activeRunRecord.interruptedByStop = true;
        armInterruptDeadline();
        if (!activeRunRecord.interruptSent) {
          activeRunRecord.interruptSent = true;
          void broker
            .sendHarnessCommand(
              sandboxBindingRef,
              'turn.interrupt',
              {
                launchId,
                harnessHandleId,
                leaseId: attemptId,
                purpose: 'interrupt',
                turnId,
              },
              shutdown
            )
            .catch(() => {});
        }
      }

      let finalStatus: BrokerWorkerFinalStatus;
      let collectionFailure: { readonly code: string; readonly message: string } | null = null;
      let transcriptProblem: { readonly code: string; readonly message: string } | null = null;
      try {
        try {
          finalStatus = await broker.waitForFinalStatus(
            packageSnapshotId,
            runWaitController.signal
          );
          finalStatusAccepted = true;
        } finally {
          closeInstructions(activeRunRecord);
          if (interruptTimer !== null) {
            clearTimeout(interruptTimer);
            interruptTimer = null;
          }
        }
        const liveEvents = broker.readLiveEventFingerprints(packageSnapshotId);

        // Immediately revoke all 3 live Worker tokens now that final-status was accepted!
        broker.unregisterWorkerSession(packageSnapshotId);
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            terminalCause: finalStatus.stopReason,
          },
          shutdown
        ).catch(() => {});

        // 14. Export Worker transcript files and collect Workspace changes within the SAME remaining allowance (A3).
        const capturePaths = workerTurnCapturePaths(threadId, adapterKind, turnId);
        const captureRelativeDir = capturePaths.root.slice('/openkit/threads/'.length);
        const collect = (name: 'events.jsonl' | 'items.jsonl', presence: 'required' | 'optional') =>
          collectTranscript(name, runSecrets, () =>
            exportTranscriptFile({
              identity,
              attemptId,
              sandboxId: incarnationId,
              launchId,
              turnId,
              relativePath: `${captureRelativeDir}/${name}`,
              presence,
              finalStatusAccepted: true,
              deliveryDeadlineUnixMs: executionDeadlineAt,
              signal: runWaitController.signal,
            })
          );
        const events = await collect('events.jsonl', 'required');
        const items = await collect('items.jsonl', 'optional');
        const transcript = parseAndVerifyTranscript({
          eventsText: events.text,
          itemsText: items.text,
          turn: storedTurn,
          launchId,
          snapshotId: packageSnapshotId,
          requestId: start.requestId,
          finalStatus,
          liveEventFingerprints: liveEvents,
        });
        finalItems = transcript.items;
        transcriptProblem =
          transcriptGap([events, items]) ??
          (transcript.valid
            ? null
            : (transcript.error ?? {
                code: 'worker_transcript_invalid',
                message: 'Worker transcript verification failed.',
              }));
        transcriptCheck = await keepTranscript(
          dataRoot,
          { workspaceId, threadId, turnId },
          { ...transcriptIdentity, problem: transcriptProblem },
          [events, items],
          shutdown
        );

        // Collect Workspace changes AND durably publish candidate archives to the Files owner (A2/A3/A4).
        try {
          if (runWaitController.signal.aborted) {
            throw new OperationError(
              'workspace_collection_failed',
              'Workspace collection exceeded the Turn execution budget.',
              409
            );
          }
          const captureCollectionId = allocateEntityId('col');
          const captureIdentity = {
            ...baselineIdentity,
            collectionId: captureCollectionId,
          };
          const captureResult = await executeTurnTransferObject(
            hosts.objectExchange,
            'workspace.collect',
            {
              identity,
              attemptId,
              requestId: createNanoHostEffectRequest(identity, attemptId, 'workspace.collect', {
                mode: 'capture',
                collectionId: captureCollectionId,
              }).requestId,
              carriage: {
                sandboxId: incarnationId,
                mode: 'capture',
                storageRef: binding.storageRef,
                scopeDigest: binding.scopeDigest,
                attachmentGeneration: binding.attachmentGeneration,
                workSlot,
                collectionId: captureCollectionId,
                ...(baselineHead ? { acceptedBase: baselineHead, previousHead: baselineHead } : {}),
              },
              deliveryDeadlineUnixMs: executionDeadlineAt,
              signal: runWaitController.signal,
            }
          );
          const outcome = captureResult.outcome;
          if (outcome === 'candidate') {
            // Verify staged candidate bytes off-Main before publishing; keep staged archive intact on failure (A4).
            const staged = await readVerifiedStagedCandidate(
              captureResult,
              runWaitController.signal
            );
            const { stagingPath: _stagingPath, ...durable } = captureResult;
            const parsedCapture = WorkspaceCaptureObservationSchema.safeParse(durable);
            if (!parsedCapture.success || parsedCapture.data.outcome !== 'candidate') {
              throw new Error('Workspace candidate capture observation is malformed.');
            }
            await getCoreStorageClient(dataRoot).write(
              wsWriteTarget,
              filesSyncStorageOperations.ops.capturePublish,
              {
                workspaceId,
                caller: CORE_CALLER,
                capture: {
                  action: 'accept',
                  identity: captureIdentity,
                  source: null,
                  result: parsedCapture.data,
                  idleAnchor: null,
                },
                candidateBytes: staged.bytes,
              },
              { signal: shutdown }
            );
            committedCollectionProof = {
              kind: 'collection-committed',
              collectionId: captureCollectionId,
              storageRef: binding.storageRef,
              workSlot,
            };
            workspaceCleanupVerified = true;
            await removePrivateTree(dirname(staged.path)).catch(() => {});
          } else if (outcome === 'no_new_head' || outcome === 'empty') {
            const { stagingPath: _stagingPath, ...durable } = captureResult;
            const parsedCapture = WorkspaceCaptureObservationSchema.safeParse(durable);
            if (!parsedCapture.success || parsedCapture.data.outcome !== outcome) {
              throw new Error('Workspace capture observation is malformed.');
            }
            await getCoreStorageClient(dataRoot).write(
              wsWriteTarget,
              filesSyncStorageOperations.ops.capturePublish,
              {
                workspaceId,
                caller: CORE_CALLER,
                capture: {
                  action: 'accept',
                  identity: captureIdentity,
                  source: null,
                  result: parsedCapture.data,
                  idleAnchor: null,
                },
                candidateBytes: null,
              },
              { signal: shutdown }
            );
            committedCollectionProof = {
              kind: 'collection-committed',
              collectionId: captureCollectionId,
              storageRef: binding.storageRef,
              workSlot,
            };
            workspaceCleanupVerified = true;
          } else {
            collectionFailure = {
              code: 'workspace_collection_failed',
              message: `Workspace file changes could not be collected from the Sandbox (outcome: ${String(outcome ?? 'unknown')}).`,
            };
          }
        } catch (error) {
          collectionFailure = {
            code: timedOutByBudget ? 'workspace_collection_failed' : 'workspace_publication_failed',
            message: errorMessageOf(
              error,
              'Workspace file changes could not be published to the Workspace owner.'
            ),
          };
        }
      } finally {
        clearTimeout(runTimer);
        if (interruptTimer !== null) clearTimeout(interruptTimer);
        shutdown.removeEventListener('abort', onShutdownRun);
      }

      // Close Harness session (bounded best-effort before Sandbox stop).
      const bestEffortCloseMs = Math.min(SESSION_CLOSE_TIMEOUT_MS, stopWaitMs);
      const closeTimeout = AbortSignal.any([shutdown, AbortSignal.timeout(bestEffortCloseMs)]);
      await broker
        .sendHarnessCommand(
          sandboxBindingRef,
          'session.close',
          { launchId, harnessHandleId },
          closeTimeout
        )
        .catch(() => {});
      sessionOpened = false;

      const wasInterrupted =
        activeRunRecord.interruptedByStop ||
        interruptRequested.has(turnId) ||
        finalStatus.status === 'cancelled' ||
        finalStatus.status === 'interrupted';

      if (transcriptProblem) {
        finalOutcome = 'failed';
        finalError = transcriptProblem;
      } else if (collectionFailure) {
        finalOutcome = 'failed';
        finalError = collectionFailure;
      } else if (wasInterrupted) {
        finalOutcome = 'interrupted';
        finalError = {
          code: 'turn_interrupted',
          message: 'Turn was interrupted by request.',
        };
      } else if (finalStatus.status === 'completed') {
        finalOutcome = 'completed';
        finalError = null;
      } else {
        finalOutcome = 'failed';
        finalError = {
          code: 'worker_turn_failed',
          message: `Worker ended with status ${finalStatus.status} (${finalStatus.stopReason}).`,
        };
      }
    } catch (error) {
      if (shutdown.aborted) {
        // Core is shutting down; leave durable state for boot recovery.
        broker.unregisterWorkerSession(packageSnapshotId);
        broker.unregisterHarness(sandboxBindingRef);
        activeRuns.delete(turnId);
        runDone.resolve();
        return;
      }
      if (turnStartDispatched) {
        // Once turn.start crossed the Harness boundary, a silent timeout or lost acknowledgement
        // has an unknown execution result: report interrupted, mark attempt unknown, and NEVER
        // claim Workspace cleanup without verified collection (A2).
        finalOutcome = 'interrupted';
        finalError = timedOutByBudget
          ? {
              code: 'worker_deadline_exceeded',
              message:
                'Worker Harness did not respond within its execution budget; outcome is unknown.',
            }
          : {
              code: 'worker_outcome_unknown',
              message: errorMessageOf(
                error,
                'Worker execution outcome could not be confirmed after turn.start was dispatched.'
              ),
            };
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            disposition: 'unknown',
            terminalCause: finalError.code,
          },
          shutdown
        ).catch(() => {});
      } else if (timedOutByBudget) {
        finalOutcome = 'failed';
        finalError = {
          code: 'worker_deadline_exceeded',
          message: 'Worker startup did not complete within its placement budget.',
        };
        workspaceCleanupVerified = true;
      } else if (error instanceof WorkerReleaseIncompatibleError) {
        finalOutcome = 'failed';
        finalError = { code: error.code, message: error.message };
      } else if (error instanceof OperationError && error.code === 'turn_interrupted') {
        finalOutcome = 'interrupted';
        finalError = { code: 'turn_interrupted', message: error.message };
        workspaceCleanupVerified = true;
      } else if (error instanceof OperationError) {
        finalOutcome = 'failed';
        finalError = { code: error.code, message: error.message };
      } else {
        finalOutcome = 'failed';
        finalError = {
          code: 'worker_execution_failed',
          message: errorMessageOf(error, 'Worker execution failed.'),
        };
      }
    } finally {
      broker.unregisterWorkerSession(packageSnapshotId);
    }

    if (shutdown.aborted) {
      broker.unregisterHarness(sandboxBindingRef);
      activeRuns.delete(turnId);
      runDone.resolve();
      return;
    }

    // 15. Stop Sandbox on Host (ALWAYS requires exact_stop proof once sandbox.create was admitted!)
    //     and atomically commit J2 + S12 + V2 + Attempt close ONLY with verified stop & cleanup proof.
    if (!turnStartDispatched && !workspaceCleanupVerified) {
      workspaceCleanupVerified = true;
    }
    const stopRequestId = deriveNanoHostSandboxDeleteRequestId(identity, attemptId, incarnationId);
    if (turnStartDispatched && !workspaceCleanupVerified) {
      if (!finalStatusAccepted) {
        // Silent Worker / lost turn.start ack (A2): stop the physical process separately from
        // relinquishing Workspace data. Commit begin-stop (S7 + J1) and send sandbox.delete, but
        // DO NOT commit complete-stop (J2 + S12 + V2): Sandbox and Volume stay held until verified collection.
        try {
          const bestEffortStopMs = Math.min(SESSION_CLOSE_TIMEOUT_MS, stopWaitMs);
          if (activeRunRecord && !activeRunRecord.interruptSent) {
            activeRunRecord.interruptSent = true;
            const interruptSignal = AbortSignal.any([
              shutdown,
              AbortSignal.timeout(bestEffortStopMs),
            ]);
            await broker
              .sendHarnessCommand(
                sandboxBindingRef,
                'turn.interrupt',
                {
                  launchId,
                  harnessHandleId,
                  leaseId: attemptId,
                  purpose: 'interrupt',
                  turnId,
                },
                interruptSignal
              )
              .catch(() => {});
          }
          if (sessionOpened) {
            const closeTimeout = AbortSignal.any([shutdown, AbortSignal.timeout(bestEffortStopMs)]);
            await broker
              .sendHarnessCommand(
                sandboxBindingRef,
                'session.close',
                { launchId, harnessHandleId },
                closeTimeout
              )
              .catch(() => {});
            sessionOpened = false;
          }
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'begin-stop',
              sandboxRuntimeId: incarnationId,
              stopRequestId,
              stopDeadlineAt: new Date(Date.now() + stopWaitMs).toISOString(),
            },
            shutdown
          ).catch(() => {});
          if (
            backendSessionState === 'materializing' ||
            backendSessionState === 'materialized' ||
            backendSessionState === 'launching'
          ) {
            try {
              await mutateWorkerBackendSessionOffMain(dataRoot, {
                kind: 'transition',
                attemptId,
                fromState: backendSessionState,
                toState: 'cleanup-pending',
              });
              backendSessionState = 'cleanup-pending';
            } catch {
              // Continue physical stop; incomplete backend state stays non-cleaned.
            }
          }
          if (sandboxCreateAdmitted) {
            const stopSignal = AbortSignal.any([shutdown, AbortSignal.timeout(stopWaitMs)]);
            const deleteResult = await executeTurnSandboxObject(
              hosts.objectExchange,
              NANOHOST_SANDBOX_DELETE_OPERATION,
              {
                identity,
                attemptId,
                originPhysicalEpoch: slot.physicalEpoch,
                requestId: stopRequestId,
                carriage: { sandboxId: incarnationId },
                signal: stopSignal,
              }
            );
            if (
              isVerifiedExactSandboxStop(deleteResult, slot.physicalEpoch, incarnationId) &&
              backendSessionState === 'cleanup-pending'
            ) {
              try {
                await mutateWorkerBackendSessionOffMain(dataRoot, {
                  kind: 'transition',
                  attemptId,
                  fromState: 'cleanup-pending',
                  toState: 'physical-cleaned',
                });
                backendSessionState = 'physical-cleaned';
              } catch {
                // Keep cleanup-pending if backend transition fails.
              }
            }
          }
        } catch (error) {
          if (!shutdown.aborted) {
            logRedactedErrorCause('worker_turn_process_stop_failed', error, {
              workspaceId,
              turnId,
              attemptId,
              sandboxRuntimeId: incarnationId,
            });
          }
        } finally {
          broker.unregisterHarness(sandboxBindingRef);
        }
      } else {
        // Collection or publication failed after Worker ended cleanly (A1): preserve live Sandbox,
        // Volume attachment, and staged material on disk; hold attempt closing.
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            terminalCause: finalError?.code ?? 'workspace_publication_failed',
          },
          shutdown
        ).catch(() => {});
        broker.unregisterHarness(sandboxBindingRef);
      }
    } else {
      try {
        if (sessionOpened) {
          const closeTimeout = AbortSignal.any([
            shutdown,
            AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
          ]);
          await broker
            .sendHarnessCommand(
              sandboxBindingRef,
              'session.close',
              { launchId, harnessHandleId },
              closeTimeout
            )
            .catch(() => {});
          sessionOpened = false;
        }
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'begin-stop',
            sandboxRuntimeId: incarnationId,
            stopRequestId,
            stopDeadlineAt: new Date(Date.now() + stopWaitMs).toISOString(),
          },
          shutdown
        );
        if (
          backendSessionState === 'materializing' ||
          backendSessionState === 'materialized' ||
          backendSessionState === 'launching'
        ) {
          try {
            await mutateWorkerBackendSessionOffMain(dataRoot, {
              kind: 'transition',
              attemptId,
              fromState: backendSessionState,
              toState: 'cleanup-pending',
            });
            backendSessionState = 'cleanup-pending';
          } catch {
            // Continue physical stop; incomplete backend state stays non-cleaned.
          }
        }
        if (sandboxCreateAdmitted) {
          const stopSignal = AbortSignal.any([shutdown, AbortSignal.timeout(stopWaitMs)]);
          const deleteResult = await executeTurnSandboxObject(
            hosts.objectExchange,
            NANOHOST_SANDBOX_DELETE_OPERATION,
            {
              identity,
              attemptId,
              originPhysicalEpoch: slot.physicalEpoch,
              requestId: stopRequestId,
              carriage: { sandboxId: incarnationId },
              signal: stopSignal,
            }
          );
          if (!isVerifiedExactSandboxStop(deleteResult, slot.physicalEpoch, incarnationId)) {
            throw new OperationError(
              'recovery_required',
              'Host did not return exact same-Epoch stop proof for Sandbox deletion.',
              409
            );
          }
        }
        const postReadiness = hosts.readCurrentReadiness();
        const stopEpoch = postReadiness?.physicalEpoch ?? slot.physicalEpoch;
        const stopStoreId = postReadiness?.receiptStoreId ?? slot.receiptStoreId;
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'complete-stop',
            sandboxRuntimeId: incarnationId,
            physicalEpoch: stopEpoch,
            receiptStoreId: stopStoreId,
            workspaceCleanupVerified: true,
            workspaceCleanupProof: committedCollectionProof ?? { kind: 'no-participant-launched' },
            stopProof: sandboxCreateAdmitted
              ? { kind: 'exact-stop', stopRequestId }
              : { kind: 'never-admitted' },
          },
          shutdown
        );
        if (backendSessionState === 'cleanup-pending') {
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'cleanup-pending',
            toState: 'physical-cleaned',
          });
          backendSessionState = 'physical-cleaned';
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'physical-cleaned',
            toState: 'cleaned',
          });
          backendSessionState = 'cleaned';
        }
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'close',
            attemptId,
            terminalCause: finalError?.code ?? finalOutcome,
          },
          shutdown
        );
      } catch (error) {
        if (backendSessionState === 'cleanup-pending') {
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'cleanup-pending',
            toState: 'cleanup-failed',
          }).catch(() => {});
        }
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            ...(turnStartDispatched ? { disposition: 'unknown' as const } : {}),
            terminalCause: finalError?.code ?? 'sandbox_stop_unconfirmed',
          },
          shutdown
        ).catch(() => {});
        if (!shutdown.aborted) {
          logRedactedErrorCause('worker_turn_cleanup_failed', error, {
            workspaceId,
            turnId,
            attemptId,
            sandboxRuntimeId: incarnationId,
            participantJoined,
            turnStartDispatched,
            sandboxCreateAdmitted,
          });
        }
      } finally {
        broker.unregisterHarness(sandboxBindingRef);
      }
    }

    // 16. Publish final Turn ending in History (after Sandbox/Volume release when clean).
    // An instruction that is still on its way gets its result first, because an ended Turn takes none.
    if (activeRunRecord) {
      closeInstructions(activeRunRecord);
      await Promise.race([activeRunRecord.steer?.settled, delay(STEER_SETTLE_MS, shutdown)]);
    }
    if (!shutdown.aborted) {
      const completedAt = new Date().toISOString();
      // The files of a Worker that ran and was stopped are gone. Its evidence says so.
      if (turnStartDispatched && !transcriptCheck)
        transcriptCheck = {
          ...transcriptIdentity,
          files: uncollectedTranscript('failed', 'worker_stopped'),
          problem: {
            code: 'worker_transcript_missing',
            message: 'The Worker was stopped before its transcript could be collected.',
          },
        };
      await safeEndTurn(workspaceId, turnId, {
        outcome: finalOutcome,
        completedAt,
        ...(finalError ? { error: finalError } : {}),
        ...(finalItems.length > 0 ? { items: finalItems } : {}),
        ...(transcriptCheck ? { transcript: transcriptCheck } : {}),
        requestId: start.requestId,
      });
    }

    interruptRequested.delete(turnId);
    activeRuns.delete(turnId);
    runDone.resolve();
  }

  async function runPump(): Promise<void> {
    while (!shutdown.aborted) {
      const next = queue.shift();
      if (!next) {
        await new Promise<void>((resolve) => {
          wakeWaiter = resolve;
          if (shutdown.aborted) resolve();
        });
        continue;
      }
      try {
        await executeJob(next);
      } catch (error) {
        if (!shutdown.aborted) {
          logRedactedErrorCause('worker_turn_pump_error', error, {
            workspaceId: next.turn.workspaceId,
            turnId: next.turn.turnId,
          });
        }
      }
    }
  }

  const turnExecution: TurnExecution = {
    supportedFeatures: [...DEFAULT_SUPPORTED_FEATURES],
    steerability,
    steer,

    async begin(turn, start) {
      const history = workspaceHistory(dataRoot, turn.workspaceId, CORE_CALLER);
      const storedTurn = await getTurn(history, turn.turnId);
      if (storedTurn.threadId !== turn.threadId) {
        throw new OperationError(
          'recovery_required',
          'Admitted Turn does not belong to the requested Thread.',
          409
        );
      }
      if (isTurnTerminalStatus(storedTurn.status)) {
        return;
      }
      const input = await readWorkerInput(history, storedTurn);
      if (!input) {
        throw new OperationError('recovery_required', 'Admitted Worker Turn has no input.', 409);
      }
      const claim = await claimWorkerTurnOffMain(
        dataRoot,
        {
          backendId: 'openshell',
          requestId: start.requestId,
          workspaceId: turn.workspaceId,
          threadId: turn.threadId,
          turnId: turn.turnId,
          inputId: input.itemId,
          inputDigest: sha256HexText(input.text),
          triggerActor: storedTurn.triggerActor,
          requestedAgentId: storedTurn.agentId ?? 'agent_codex_host',
          profileRef: storedTurn.agentProfileId ?? null,
          modelId: start.modelId,
          reasoningEffort: storedTurn.reasoningEffort ?? null,
          workerStorageChoice: start.storageChoice,
          credentialRef: start.credential,
          serverAdminTokenId: start.serverAdminTokenId,
        },
        shutdown
      );
      if (claim.status === 'already-owned') {
        // Exact repeat / lost reply for a Turn already claimed: if still queued (open + not_accepted)
        // and not yet tracked in memory, resume the exact same claim once; never launch a second Worker.
        if (
          claim.phase === 'open' &&
          claim.disposition === 'not_accepted' &&
          !activeRuns.has(turn.turnId) &&
          !queue.some((item) => item.turn.turnId === turn.turnId)
        ) {
          queue.push({
            turn,
            start,
            workerInput: input,
            claim,
            storedTurn,
          });
          notifyPump();
        }
        return;
      }
      queue.push({
        turn,
        start,
        workerInput: input,
        claim,
        storedTurn,
      });
      notifyPump();
    },

    async stop(turn) {
      interruptRequested.add(turn.turnId);

      // Case 1: Turn is still waiting in the in-memory queue (not launched yet).
      const queuedIndex = queue.findIndex((item) => item.turn.turnId === turn.turnId);
      if (queuedIndex >= 0) {
        const [removed] = queue.splice(queuedIndex, 1);
        interruptRequested.delete(turn.turnId);
        if (removed) {
          await updateWorkerAttemptOffMain(dataRoot, {
            kind: 'close',
            attemptId: removed.claim.attemptId,
            terminalCause: 'interrupted_before_launch',
            admissionStatus: 'cancelled',
          }).catch(() => {});
          await safeEndTurn(turn.workspaceId, turn.turnId, {
            outcome: 'interrupted',
            completedAt: new Date().toISOString(),
            error: { code: 'turn_interrupted', message: 'Turn was interrupted before launch.' },
            requestId: removed.start.requestId,
          });
        }
        return;
      }

      // Case 2: Turn is actively running on a live Worker Harness.
      const active = activeRuns.get(turn.turnId);
      if (active) {
        active.interruptedByStop = true;
        closeInstructions(active);
        active.armInterruptDeadline?.();
        // Only send turn.interrupt once turn.start has crossed the Harness boundary; an earlier
        // stop is honored before native submission without sending an illegal pre-start interrupt (B1).
        if (active.turnStartSubmitted && !active.interruptSent) {
          active.interruptSent = true;
          // Deliver turn.interrupt to the Harness; Turn stays open until Worker confirms via final-status or grace expiry.
          void broker
            .sendHarnessCommand(
              active.sandboxBindingRef,
              'turn.interrupt',
              {
                launchId: active.launchId,
                harnessHandleId: active.harnessHandleId,
                leaseId: active.attemptId,
                purpose: 'interrupt',
                turnId: turn.turnId,
              },
              shutdown
            )
            .catch(() => {});
        }
        return;
      }

      // Case 3: Not tracked in memory — close any open queued scheduler admission/attempt immediately
      // and seal if still open in History (A6).
      await updateWorkerAttemptOffMain(
        dataRoot,
        {
          kind: 'close-cancelled-queued',
          workspaceId: turn.workspaceId,
          threadId: turn.threadId,
          turnId: turn.turnId,
          terminalCause: 'cancelled_before_launch',
        },
        shutdown
      ).catch(() => {});
      const history = workspaceHistory(dataRoot, turn.workspaceId, CORE_CALLER);
      const meta = await getTurnMetadata(history, turn.turnId).catch(() => null);
      if (meta && !isTurnTerminalStatus(meta.status)) {
        await safeEndTurn(turn.workspaceId, turn.turnId, {
          outcome: 'interrupted',
          completedAt: new Date().toISOString(),
          error: { code: 'turn_interrupted', message: 'Turn was interrupted.' },
        });
      }
      interruptRequested.delete(turn.turnId);
    },
  };

  async function beginAutomationTurn(input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly queueEntryId: string;
  }): Promise<void> {
    if (!automationStore) return;
    const { workspaceId, threadId, turnId, queueEntryId } = input;
    if (activeRuns.has(turnId) || queue.some((item) => item.turn.turnId === turnId)) {
      return;
    }
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const storedTurn = await getTurn(history, turnId);
    if (storedTurn.threadId !== threadId || isTurnTerminalStatus(storedTurn.status)) {
      return;
    }
    const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId,
      turnId,
    });
    if (lookup.kind !== 'one') {
      return;
    }
    const reservation = lookup.entry;
    const verified = await verifyAutomationQueueEntryForDispatch(automationStore, reservation);
    if (!verified) {
      const existingOccurrence = await automationStore
        .occurrence(workspaceId, { queueEntryId: reservation.queueEntryId })
        .catch(() => null);
      const settled = await updateWorkerAttemptOffMain(
        dataRoot,
        {
          kind: 'close-unsubmitted-authority-denied',
          workspaceId,
          threadId,
          turnId,
          queueEntryId: reservation.queueEntryId,
          terminalCause: 'authority_denied',
          preserveReservationAsAdmitted: existingOccurrence?.outcome?.kind === 'accepted',
        },
        shutdown
      );
      if (settled.phase !== 'closed') {
        // An external effect is still possible; keep exclusion intact for inspection/recovery.
        return;
      }
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'workspace_access_denied',
          message: 'Scheduled Automation occurrence is no longer authorized to dispatch.',
        },
        requestId: reservation.requestId ?? undefined,
      });
      return;
    }
    const { occurrence } = verified;
    const workerInput: WorkerInput = {
      itemId: reservation.inputRef.inputId,
      text: occurrence.snapshot.prompt,
      outcomesDigest: null,
    };
    const claim = await claimWorkerTurnOffMain(
      dataRoot,
      {
        queueEntryId: reservation.queueEntryId,
        backendId: reservation.backendId,
        requestId: occurrence.requestId,
        workspaceId,
        threadId,
        turnId,
        inputId: reservation.inputRef.inputId,
        inputDigest: occurrence.inputDigest,
        triggerActor: occurrence.snapshot.actor,
        requestedAgentId: reservation.requestedAgentId,
        profileRef: reservation.profileRef,
        modelId: reservation.modelId,
        reasoningEffort: reservation.reasoningEffort,
        workerStorageChoice: reservation.workerStorageChoice ?? {
          kind: 'fresh',
          goalId: null,
          taskId: null,
        },
        credentialRef: null,
        serverAdminTokenId: null,
      },
      shutdown
    );
    if (claim.status === 'already-owned') {
      // Across restart before the Host connects, reattach the exact proved unsubmitted attempt
      // (open + not_accepted) once; preserve exclusion for any accepted, unknown, or closing attempt (9f9083994 A1).
      if (
        claim.phase !== 'open' ||
        claim.disposition !== 'not_accepted' ||
        activeRuns.has(turnId) ||
        queue.some((item) => item.turn.turnId === turnId)
      ) {
        return;
      }
    }
    queue.push({
      turn: { workspaceId, threadId, turnId },
      start: {
        requestId: occurrence.requestId,
        modelId: reservation.modelId,
        storageChoice:
          reservation.workerStorageChoice?.kind === 'selected'
            ? {
                kind: 'selected',
                storageRef: reservation.workerStorageChoice.storageRef,
                expectedRevision: reservation.workerStorageChoice.expectedRevision,
                purpose: reservation.workerStorageChoice.purpose,
                ...(reservation.workerStorageChoice.adjudicatedThreadIds
                  ? {
                      adjudicatedThreadIds: [
                        ...reservation.workerStorageChoice.adjudicatedThreadIds,
                      ],
                    }
                  : {}),
                ...(reservation.workerStorageChoice.reuseWorkSlotRef
                  ? { reuseWorkSlotRef: reservation.workerStorageChoice.reuseWorkSlotRef }
                  : {}),
              }
            : { kind: 'fresh' },
        credential: null,
        serverAdminTokenId: null,
      },
      workerInput,
      claim,
      storedTurn,
      automationQueueEntryId: reservation.queueEntryId,
    });
    notifyPump();
  }

  return {
    turnExecution,
    beginAutomationTurn,

    secretsOf: (turnId) => activeRuns.get(turnId)?.secrets ?? [],

    toolGrantOf({ scope: { turnId, launchId }, snapshotId }, serverId) {
      const run = activeRuns.get(turnId);
      return run?.launchId === launchId && run.snapshotId === snapshotId
        ? (run.toolGrants?.[serverId] ?? null)
        : null;
    },

    async captureFile({ turnId, requestId, relativePath, maxByteLength, signal }) {
      const run = activeRuns.get(turnId);
      if (!run || broker.readFinalStatus(run.snapshotId) !== null)
        throw new OperationError('turn_not_active', 'The Turn does not run any more.', 409);
      const { identity, attemptId, launchId, sandboxRuntimeId: sandboxId } = run;
      const place = { slot: 'session-runtime', relativePath };
      const result = await executeTurnTransferObject(hosts.objectExchange, 'file.export', {
        identity,
        attemptId,
        // Each attempt is a copy of its own, because the file can have changed since the last one.
        requestId: createNanoHostEffectRequest(identity, attemptId, 'file.export', {
          ...place,
          submission: requestId,
          copy: randomUUID(),
        }).requestId,
        carriage: {
          ...place,
          sandboxId,
          presence: 'optional',
          purpose: 'artifact-submission',
          submissionRequestId: requestId,
          maxByteLength,
          turnId,
          launchId,
          packageSnapshotId: identity.packageSnapshotId,
          leaseId: attemptId,
          backendSessionId: identity.backendSessionId,
        },
        signal: AbortSignal.any([signal, shutdown]),
      });
      const { state, stagingPath, byteLength, sha256 } = result;
      if (state === 'absent') return null;
      if (
        typeof stagingPath !== 'string' ||
        typeof byteLength !== 'number' ||
        typeof sha256 !== 'string'
      )
        throw new Error('The copy of a Worker file has no identity.');
      return {
        path: stagingPath,
        byteLength,
        contentDigest: sha256,
        secrets: run.secrets,
        // The Host transfer made this private directory for one file.
        remove: () => removePrivateTree(dirname(stagingPath)),
      };
    },

    async collectAndReleaseHeldSandbox(sandboxRuntimeId, options) {
      const signal = options?.signal ?? shutdown;
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, signal);
      const sandbox = openSandboxes.find((row) => row.sandboxRuntimeId === sandboxRuntimeId);
      if (!sandbox) {
        throw new OperationError('not_found', 'Held Sandbox was not found.', 404);
      }
      if (
        !sandbox.workspaceId ||
        !sandbox.threadId ||
        !sandbox.turnId ||
        !sandbox.launchId ||
        !sandbox.packageSnapshotId ||
        !sandbox.storageRef ||
        !sandbox.scopeDigest ||
        !sandbox.attachmentGeneration ||
        !sandbox.workSlotRef ||
        !sandbox.attemptId
      ) {
        throw new OperationError(
          'recovery_required',
          'Held Sandbox is missing required collection lineage.',
          409
        );
      }
      const readiness = hosts.readCurrentReadiness();
      if (
        !readiness ||
        readiness.targetId !== sandbox.runtimeTargetId ||
        readiness.physicalEpoch !== sandbox.originPhysicalEpoch
      ) {
        throw new OperationError(
          'recovery_required',
          'Host is not online on the held Sandbox origin physical Epoch.',
          409
        );
      }
      const identity = {
        backendSessionId: sandbox.backendSessionId ?? sandbox.sandboxRuntimeId,
        packageSnapshotId: sandbox.packageSnapshotId,
      };
      const collectionId = allocateEntityId('col');
      const captureIdentity = {
        workspaceId: sandbox.workspaceId,
        storageRef: sandbox.storageRef,
        scopeDigest: sandbox.scopeDigest,
        workSlot: sandbox.workSlotRef,
        attachmentGeneration: sandbox.attachmentGeneration,
        sandboxId: sandbox.sandboxRuntimeId,
        collectionId,
        launchId: sandbox.launchId,
        threadId: sandbox.threadId,
        turnId: sandbox.turnId,
        packageSnapshotId: sandbox.packageSnapshotId,
      };
      const captureDeadlineAt = Date.now() + executionBudgetMs;
      const captureResult = await executeTurnTransferObject(
        hosts.objectExchange,
        'workspace.collect',
        {
          identity,
          attemptId: sandbox.attemptId,
          requestId: createNanoHostEffectRequest(identity, sandbox.attemptId, 'workspace.collect', {
            mode: 'capture',
            collectionId,
          }).requestId,
          carriage: {
            sandboxId: sandbox.sandboxRuntimeId,
            mode: 'capture',
            storageRef: sandbox.storageRef,
            scopeDigest: sandbox.scopeDigest,
            attachmentGeneration: sandbox.attachmentGeneration,
            workSlot: sandbox.workSlotRef,
            collectionId,
            ...(options?.acceptedBase ? { acceptedBase: options.acceptedBase } : {}),
            ...(options?.previousHead ? { previousHead: options.previousHead } : {}),
          },
          deliveryDeadlineUnixMs: captureDeadlineAt,
          signal,
        }
      );
      const outcome = captureResult.outcome;
      const wsWriteTarget = await workspaceTarget(dataRoot, sandbox.workspaceId, {
        access: 'write',
        signal,
      });
      if (outcome === 'candidate') {
        const staged = await readVerifiedStagedCandidate(captureResult, signal);
        const { stagingPath: _stagingPath, ...durable } = captureResult;
        const parsedCapture = WorkspaceCaptureObservationSchema.safeParse(durable);
        if (!parsedCapture.success || parsedCapture.data.outcome !== 'candidate') {
          throw new OperationError(
            'recovery_required',
            'Recovered Workspace candidate observation is malformed.',
            409
          );
        }
        await getCoreStorageClient(dataRoot).write(
          wsWriteTarget,
          filesSyncStorageOperations.ops.capturePublish,
          {
            workspaceId: sandbox.workspaceId,
            caller: CORE_CALLER,
            capture: {
              action: 'accept',
              identity: captureIdentity,
              source: null,
              result: parsedCapture.data,
              idleAnchor: null,
            },
            candidateBytes: staged.bytes,
          },
          { signal }
        );
        await removePrivateTree(dirname(staged.path)).catch(() => {});
      } else if (outcome === 'no_new_head' || outcome === 'empty') {
        const { stagingPath: _stagingPath, ...durable } = captureResult;
        const parsedCapture = WorkspaceCaptureObservationSchema.safeParse(durable);
        if (!parsedCapture.success || parsedCapture.data.outcome !== outcome) {
          throw new OperationError(
            'recovery_required',
            'Recovered Workspace capture observation is malformed.',
            409
          );
        }
        await getCoreStorageClient(dataRoot).write(
          wsWriteTarget,
          filesSyncStorageOperations.ops.capturePublish,
          {
            workspaceId: sandbox.workspaceId,
            caller: CORE_CALLER,
            capture: {
              action: 'accept',
              identity: captureIdentity,
              source: null,
              result: parsedCapture.data,
              idleAnchor: null,
            },
            candidateBytes: null,
          },
          { signal }
        );
      } else {
        throw new OperationError(
          'workspace_collection_failed',
          `Held Sandbox Workspace collection did not succeed (outcome: ${String(outcome ?? 'unknown')}).`,
          409
        );
      }

      // Collection is now durably committed in Workspace storage: physically stop and release Sandbox + Volume.
      const stopRequestId =
        sandbox.stopRequestId ??
        deriveNanoHostSandboxDeleteRequestId(identity, sandbox.attemptId, sandbox.sandboxRuntimeId);
      if (sandbox.lifecycleState !== 'closing' && sandbox.lifecycleState !== 'lost') {
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'begin-stop',
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            stopRequestId,
            stopDeadlineAt: new Date(Date.now() + stopWaitMs).toISOString(),
          },
          signal
        );
      }
      const stopSignal = AbortSignal.any([signal, AbortSignal.timeout(stopWaitMs)]);
      const deleteResult = await executeTurnSandboxObject(
        hosts.objectExchange,
        NANOHOST_SANDBOX_DELETE_OPERATION,
        {
          identity,
          attemptId: sandbox.attemptId,
          originPhysicalEpoch: sandbox.originPhysicalEpoch,
          requestId: stopRequestId,
          carriage: { sandboxId: sandbox.sandboxRuntimeId },
          signal: stopSignal,
        }
      );
      const postReadiness = hosts.readCurrentReadiness();
      if (
        !postReadiness ||
        postReadiness.physicalEpoch !== sandbox.originPhysicalEpoch ||
        !isVerifiedExactSandboxStop(
          deleteResult,
          sandbox.originPhysicalEpoch,
          sandbox.sandboxRuntimeId
        )
      ) {
        throw new OperationError(
          'recovery_required',
          'Host did not return exact same-Epoch stop proof for held Sandbox release.',
          409
        );
      }
      await mutateExecutionSandboxLifecycleOffMain(
        dataRoot,
        {
          kind: 'complete-stop',
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          physicalEpoch: postReadiness.physicalEpoch,
          receiptStoreId: postReadiness.receiptStoreId,
          workspaceCleanupVerified: true,
          workspaceCleanupProof: {
            kind: 'collection-committed',
            collectionId,
            storageRef: sandbox.storageRef,
            workSlot: sandbox.workSlotRef,
          },
          stopProof: { kind: 'exact-stop', stopRequestId },
        },
        signal
      );
      let currentBackendState = sandbox.backendState;
      if (
        currentBackendState === 'materializing' ||
        currentBackendState === 'materialized' ||
        currentBackendState === 'launching'
      ) {
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'transition',
          attemptId: sandbox.attemptId,
          fromState: currentBackendState,
          toState: 'cleanup-pending',
        }).catch(() => {});
        currentBackendState = 'cleanup-pending';
      }
      if (currentBackendState === 'cleanup-pending') {
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'transition',
          attemptId: sandbox.attemptId,
          fromState: 'cleanup-pending',
          toState: 'physical-cleaned',
        }).catch(() => {});
        currentBackendState = 'physical-cleaned';
      }
      if (currentBackendState === 'physical-cleaned') {
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'transition',
          attemptId: sandbox.attemptId,
          fromState: 'physical-cleaned',
          toState: 'cleaned',
        }).catch(() => {});
      }
      await updateWorkerAttemptOffMain(
        dataRoot,
        {
          kind: 'close',
          attemptId: sandbox.attemptId,
          terminalCause: 'workspace_collection_recovered',
        },
        signal
      ).catch(() => {});
      notifyPump();
      return { collectionId, outcome };
    },

    async recover() {
      // Never swallow storage inventory failures as empty (A4).
      const [openAttempts, openSandboxes, targets] = await Promise.all([
        listOpenWorkerAttemptsOffMain(dataRoot, shutdown),
        listOpenExecutionSandboxesOffMain(dataRoot, shutdown),
        activeWorkspaceTargets(dataRoot),
      ]);
      // Preserve ordered effective-attempt selection per Turn using the single shared busy predicate.
      const attemptByTurnId = new Map<string, (typeof openAttempts)[number]>();
      for (const openAttempt of openAttempts) {
        if (isBusyRefusalAttemptRow(openAttempt)) continue;
        attemptByTurnId.set(openAttempt.turnId, openAttempt);
      }
      const sandboxTurnIds = new Set(
        openSandboxes.map((s) => s.turnId).filter((id): id is string => id !== null)
      );

      for (const target of targets) {
        const workspaceId = target.dbKey.slice('workspace:'.length);
        const unfinished = await listUnfinishedWorkerTurnsOffMain(dataRoot, workspaceId, shutdown);
        for (const row of unfinished) {
          const attempt = attemptByTurnId.get(row.turnId);
          const launched =
            row.status !== 'Queued' ||
            attempt?.disposition === 'accepted' ||
            sandboxTurnIds.has(row.turnId);
          if (launched) {
            // Core restarted while a Worker was running: outcome is unknown, project as interrupted (A3 / T11-T13)!
            if (attempt && attempt.phase === 'open') {
              await updateWorkerAttemptOffMain(
                dataRoot,
                {
                  kind: 'closing',
                  attemptId: attempt.attemptId,
                  disposition: 'unknown',
                  terminalCause: 'core_restarted_during_execution',
                },
                shutdown
              ).catch(() => {});
            }
            const error = {
              code: 'worker_outcome_unknown',
              message: 'Core restarted while the Worker was running; its outcome is unknown.',
            };
            // The cleanup of the Worker can have closed its attempt before the Turn ended.
            const { launchId, inputRef: packageSnapshotId } =
              attempt ?? (await readEffectiveLaunchOffMain(dataRoot, row, shutdown)) ?? {};
            await safeEndTurn(row.workspaceId, row.turnId, {
              outcome: 'interrupted',
              completedAt: new Date().toISOString(),
              error,
              ...(launchId && packageSnapshotId
                ? {
                    transcript: {
                      launchId,
                      packageSnapshotId,
                      policyDigest: await readAdmittedPolicyDigest(
                        { workspaceId, databasePath: target.dbPath },
                        { launchId, snapshotId: packageSnapshotId }
                      ),
                      files: uncollectedTranscript('unknown', 'core_restarted'),
                      problem: error,
                    },
                  }
                : {}),
            });
          } else {
            // Crash fell before any Worker or Sandbox existed: resume ONLY with verified durable scheduler ownership (A4).
            try {
              if (row.triggerActor.kind === 'automation') {
                const reservation = await findSchedulerAdmissionForStartOffMain(dataRoot, {
                  turnId: row.turnId,
                });
                if (reservation && automationStore) {
                  await beginAutomationTurn({
                    workspaceId: row.workspaceId,
                    threadId: row.threadId,
                    turnId: row.turnId,
                    queueEntryId: reservation.queueEntryId,
                  });
                  continue;
                }
                throw new OperationError(
                  'recovery_required',
                  'Queued Automation Turn is missing its verified reservation after restart.',
                  409
                );
              }
              if (!attempt || !attempt.requestId || !attempt.launchId || !attempt.inputRef) {
                throw new OperationError(
                  'recovery_required',
                  'Queued Worker Turn has no durable scheduler admission after restart; submit a new request.',
                  409
                );
              }
              const history = workspaceHistory(dataRoot, row.workspaceId, CORE_CALLER);
              const storedTurn = await getTurn(history, row.turnId);
              const input = await readWorkerInput(history, storedTurn);
              if (!input) {
                throw new OperationError(
                  'recovery_required',
                  'Queued Worker Turn has no input after restart.',
                  409
                );
              }
              const parsedCredential = attempt.credentialRefJson
                ? (JSON.parse(attempt.credentialRefJson) as TurnStart['credential'])
                : null;
              const parsedStorageChoice = attempt.workerStorageChoiceJson
                ? (JSON.parse(attempt.workerStorageChoiceJson) as TurnStart['storageChoice'])
                : null;
              const claim: WorkerTurnClaimResult = {
                status: 'claimed',
                queueEntryId: attempt.queueEntryId,
                attemptId: attempt.attemptId,
                launchId: attempt.launchId,
                packageSnapshotId: attempt.inputRef,
                phase: attempt.phase,
                disposition: attempt.disposition,
              };
              queue.push({
                turn: {
                  workspaceId: row.workspaceId,
                  threadId: row.threadId,
                  turnId: row.turnId,
                },
                start: {
                  requestId: attempt.requestId,
                  modelId: attempt.modelId,
                  storageChoice: parsedStorageChoice,
                  credential: parsedCredential,
                  serverAdminTokenId: attempt.serverAdminTokenId,
                },
                workerInput: input,
                claim,
                storedTurn,
              });
            } catch (error) {
              if (attempt) {
                await updateWorkerAttemptOffMain(
                  dataRoot,
                  {
                    kind: 'close',
                    attemptId: attempt.attemptId,
                    terminalCause: 'core_restarted_before_launch',
                    admissionStatus: 'cancelled',
                  },
                  shutdown
                ).catch(() => {});
              }
              await safeEndTurn(row.workspaceId, row.turnId, {
                outcome: 'failed',
                completedAt: new Date().toISOString(),
                error: {
                  code: 'core_restarted_before_launch',
                  message: errorMessageOf(
                    error,
                    'Core restarted before this Turn started. Send the request again.'
                  ),
                },
              });
            }
          }
        }
      }
    },

    start() {
      if (queue.length > 0) notifyPump();
      // Background cleanup ONLY for pre-launch lingering Sandboxes with no outstanding Worker data.
      void listOpenExecutionSandboxesOffMain(dataRoot, shutdown)
        .then((openSandboxes) => {
          for (const sandbox of openSandboxes) {
            if (!sandboxRequiresWorkspaceCollection(sandbox)) {
              void stopLingeringSandbox(sandbox).catch(() => {});
            }
          }
        })
        .catch(() => {});
    },

    async stop() {
      wakeWaiter?.();
      wakeWaiter = null;
      for (const run of activeRuns.values()) {
        broker.unregisterWorkerSession(run.snapshotId);
        broker.unregisterHarness(run.sandboxBindingRef);
      }
      if (pumpPromise) {
        await Promise.race([pumpPromise, delay(2_000)]);
      }
    },
  };
}
