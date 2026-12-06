// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  mkdtempSync as createTemporaryDirectory,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import {
  conversationTaskThreadId,
  conversationTaskTurnId,
} from '../runtime/conversation-identity.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { LLM_PROJECTION_EXCLUSION_REASONS } from './projection-policy.js';
import {
  buildWorkerContextPackageWorkspaceInput,
  createWorkerContextPackageFiles,
  createWorkerContextPackagePolicyDigest,
  createWorkerContextPackageTrace,
  parseWorkerContextPackageTrace,
  projectWorkerContextRequest,
  readPortableWorkerContextPackageTrace,
  readPortableWorkerContextPackageTraceSteps,
  readWorkerContextPackageTrace,
  serializeWorkerContextPackageTrace,
  verifyImportedWorkerContextPackageTrace,
  verifyPortableWorkerContextPackageTrace,
  verifyWorkerContextPackageTrace,
  type WorkerContextPackageAuthorityReader,
  type WorkerContextPackageAuthorityStepReader,
  type WorkerContextPackageFiles,
  WorkerContextPackageManifestSchema,
  type WorkerContextPackageProjection,
  type WorkerContextPackageSourceFileInput,
  type WorkerContextPackageTrace,
  writeWorkerContextPackageFiles,
  writeWorkerContextPackageTrace,
} from './worker-context-package.js';

const KNOWLEDGE_BASE_ID = 'kb_0190f4c8-0000-7000-8000-000000000001';

/** Fixed timestamp shared by accepted-Turn authority fixtures. */
const TURN_STARTED_AT = '2026-07-18T00:00:00.000Z';

/** Exact structured worker request retained by the same-Turn request Item. */
const WORKER_REQUEST_BYTES = serializeStructuredWorkerDelegationRequest(
  createStructuredWorkerDelegationRequest({
    acceptanceCriteria: ['The S39 verifier remains fail closed.'],
    constraints: { maxContextTokens: 4_096, maxWorkerIterations: 1 },
    contextRefs: [
      { kind: 'workspace', id: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      { kind: 'thread', id: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5' },
      { kind: 'item', id: 'it_00000000-0000-767c-97eb-d0af46940f44' },
      { kind: 'item', id: 'it_00000000-0000-7d5c-b364-336c2c54fdf3' },
      { kind: 'item', id: 'it_00000000-0000-7a18-85bb-ebc66a6f69bc' },
    ],
    escalationConditions: [],
    expectedArtifacts: [],
    objective: 'Implement S39.',
    resources: [],
    reviewContext: null,
    reviewPolicy: {
      instructions: 'Review the exact S39 trace.',
      required: true,
      reviewers: ['human'],
    },
    verification: [
      {
        command: 'pnpm --filter @openkit/nanocore exec vitest run src/context',
        description: 'Run the focused Context Package tests.',
        kind: 'command',
      },
    ],
  })
);

/** Exact reviewed Knowledge Page bytes selected by the governed retrieval owner. */
const KNOWLEDGE_PAGE_BYTES = [
  '---',
  'type: "KnowledgePage"',
  'title: "Task Mode conventions"',
  'openkit_status: "active"',
  'status: "stable"',
  'scope: "workspace"',
  'source_refs: ["source:ks_00000000-0000-7971-9553-9dd821fd7f55", "source:ks_00000000-0000-7930-9f0d-0ed5d41a7410"]',
  'review_state: "accepted"',
  'sensitivity: "public"',
  'freshness: "current"',
  '---',
  'Use the existing direct Task worker path.',
  '',
].join('\n');

/** Computes the public SHA-256 format for exact text or binary bytes. */
function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/** Recomputes the canonical trace digest after a test changes immutable trace fields. */
function rewriteTrace(
  trace: WorkerContextPackageTrace,
  changes: Partial<Omit<WorkerContextPackageTrace, 'contextPackageDigest'>>
): WorkerContextPackageTrace {
  const { contextPackageDigest: _priorDigest, ...traceWithoutDigest } = { ...trace, ...changes };
  return {
    ...traceWithoutDigest,
    contextPackageDigest: `ctxpkg_sha256_${commandInputHash(traceWithoutDigest).slice('sha256:'.length)}`,
  };
}

/** Derives the fixture's receiving Thread and first Turn from the complete user handoff name. */
function fixtureChatTaskTurnId(
  actorId: string,
  workspaceId: string,
  originatingThreadId: string,
  requestId: string
): string {
  const actor = { kind: 'user' as const, id: actorId };
  const receivingThreadId = conversationTaskThreadId(
    actor,
    workspaceId,
    originatingThreadId,
    requestId
  );
  return conversationTaskTurnId(
    actor,
    workspaceId,
    originatingThreadId,
    receivingThreadId,
    requestId
  );
}
const temporaryRoots: string[] = [];
/** Tracks each fixture root for deterministic per-test cleanup. */
function mkdtempSync(prefix: string): string {
  const root = createTemporaryDirectory(prefix);
  temporaryRoots.push(root);
  return root;
}
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates deterministic package bytes for one worker Turn. */
async function createPackage(
  workspaceRoot: string,
  writeFiles = true,
  turnId = 'tu_00000000-0000-71df-9e29-90f5b5578e47',
  threadId = 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
  sourceFiles?: readonly WorkerContextPackageSourceFileInput[],
  knowledgeOverview?: string,
  workerRequestBytes = WORKER_REQUEST_BYTES
): Promise<WorkerContextPackageFiles> {
  const packageFiles = createWorkerContextPackageFiles({
    sourceFiles,
    knowledgeOverview,
    contextBudgetTokens: 4_096,
    includedItemIds: [
      'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      'it_00000000-0000-767c-97eb-d0af46940f44',
      'it_00000000-0000-7d5c-b364-336c2c54fdf3',
      'it_00000000-0000-7a18-85bb-ebc66a6f69bc',
    ],
    materialSelections: [
      {
        bindingMutationRequestId: 'req_bind_2',
        content: 'Second material.\n',
        contentDigest: sha256('Second material.\n'),
        inclusionReason: 'thread_binding',
        materialId: 'mat_00000000-0000-71c3-b271-61d90d2cd29c',
        mediaType: 'text/plain',
        parentRevisionId: null,
        revisionId: 'mrev_00000000-0000-7000-8000-000000000003',
        sensitivity: 'internal',
      },
      {
        bindingMutationRequestId: 'req_bind_1',
        content: '# First material\n',
        contentDigest: sha256('# First material\n'),
        inclusionReason: 'thread_binding',
        materialId: 'mat_00000000-0000-7dff-bea7-c084ff4fb19f',
        mediaType: 'text/markdown',
        parentRevisionId: 'mrev_00000000-0000-7000-8000-000000000001',
        revisionId: 'mrev_00000000-0000-7000-8000-000000000002',
        sensitivity: 'public',
      },
    ],
    threadId,
    turnId,
    workerRequestBytes,
    workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
    workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
  });

  if (writeFiles) {
    await writeWorkerContextPackageFiles(workspaceRoot, packageFiles, {
      admission: new FileStorageAdmission(workspaceRoot, () => 0n),
    });
  }
  return packageFiles;
}

/** Creates one resolved AEP carrying the exact dedicated generated context input. */
async function createEnvironmentPackage(
  packageFiles: WorkerContextPackageFiles,
  requestId = 'req_context'
): Promise<AgentEnvironmentPackage> {
  const unresolved = await resolveAgentEnvironmentPackage({
    captureCoverage: { scope: 'server', value: 'off' },
    agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
    agentSetup: createTestAgentSetup(),
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    backend: {
      kind: 'openshell',
    },
    requestId,
    turn: {
      completedAt: null,
      configVersion: null,
      durationMs: null,
      error: null,
      id: packageFiles.turnId,
      items: [],
      startedAt: TURN_STARTED_AT,
      status: 'running',
      threadId: packageFiles.threadId,
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      owner: { kind: 'workspace', workspaceId: packageFiles.workspaceId },
    },
    turnInput: Buffer.from(
      packageFiles.files.find((file) => file.path === 'instructions.md')!.bytes
    ).toString('utf8'),
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });

  return AgentEnvironmentPackageSchema.parse({
    ...unresolved,
    scope: { ...unresolved.scope, itemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d' },
    workspace: {
      ...unresolved.workspace,
      inputs: [
        buildWorkerContextPackageWorkspaceInput({
          agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
          packageRootDigest: packageFiles.packageRootDigest,
          threadId: packageFiles.threadId,
          turnId: packageFiles.turnId,
        }),
      ],
    },
  });
}

/** Creates an accepted trace and every dependency used by the shared verifier. */
async function createAcceptedFixture(
  workspaceRoot: string,
  options: {
    readonly workerRequestBytes?: string;
    readonly requestId?: string;
    readonly turnId?: string;
    readonly threadId?: string;
    readonly knowledge?: boolean;
    readonly exclusionNotebookRevision?: string;
    readonly restrictedExclusionReason?:
      | 'sensitive_content'
      | 'explicit_scope_excluded'
      | 'policy_excluded'
      | 'budget_exceeded';
    readonly sourceFiles?: readonly WorkerContextPackageSourceFileInput[];
  } = {}
): Promise<{
  authorities: WorkerContextPackageAuthorityReader;
  packageFiles: WorkerContextPackageFiles;
  trace: WorkerContextPackageTrace;
}> {
  const threadId = options.threadId ?? 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5';
  const requestId = options.requestId ?? 'req_context';
  const turnId = options.turnId ?? 'tu_00000000-0000-71df-9e29-90f5b5578e47';
  let packageFiles = await createPackage(
    workspaceRoot,
    !options.knowledge,
    turnId,
    threadId,
    options.sourceFiles,
    undefined,
    options.workerRequestBytes
  );
  if (options.knowledge) {
    packageFiles = createWorkerContextPackageFiles({
      contextBudgetTokens: 4_096,
      includedItemIds: packageFiles.includedItemIds,
      knowledgeSelections: [
        {
          content: KNOWLEDGE_PAGE_BYTES,
          contentDigest: sha256(KNOWLEDGE_PAGE_BYTES),
          knowledgeBaseId: KNOWLEDGE_BASE_ID,
          knowledgePageId: 'lessons/task-mode',
          sourceRefs: [
            'source:ks_00000000-0000-7971-9553-9dd821fd7f55',
            'source:ks_00000000-0000-7930-9f0d-0ed5d41a7410',
          ],
        },
      ],
      materialSelections: packageFiles.materialSelections.map((selection) => ({
        ...selection,
        content:
          selection.materialId === 'mat_00000000-0000-7dff-bea7-c084ff4fb19f'
            ? '# First material\n'
            : 'Second material.\n',
      })),
      threadId,
      turnId,
      workerRequestBytes: options.workerRequestBytes ?? WORKER_REQUEST_BYTES,
      workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    });
    await writeWorkerContextPackageFiles(workspaceRoot, packageFiles, {
      admission: new FileStorageAdmission(workspaceRoot, () => 0n),
    });
  }
  const environmentPackage = await createEnvironmentPackage(packageFiles, requestId);
  const trace = createWorkerContextPackageTrace({
    agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
    excludedItems: [
      { itemId: 'it_00000000-0000-7c65-bb19-0a17869ca8da', reason: 'policy_excluded' },
    ],
    goalId: options.knowledge ? null : 'goal_context',
    knowledgeSelectionInput: options.knowledge
      ? {
          retrievalTraceRef: {
            scopeId: `retrieval-trace/turn/ws_00000000-0000-7990-bde7-4411160ea0db/${threadId}/${turnId}`,
            objectId: 'krt_0190f4c8-0000-7000-8000-000000000399',
          },
        }
      : null,
    knowledgeExclusions: options.knowledge
      ? [
          {
            knowledgeBaseId: KNOWLEDGE_BASE_ID,
            knowledgePageId: 'lessons/omitted',
            ...(options.exclusionNotebookRevision
              ? { notebookRevision: options.exclusionNotebookRevision }
              : {}),
            contentDigest: sha256('Omitted page'),
            reason: 'budget_exceeded',
          },
        ]
      : [],
    materialExclusions: [
      {
        materialId: 'mat_00000000-0000-7d3d-a336-0dbae085eb7e',
        reason: options.restrictedExclusionReason ?? 'sensitive_content',
        revisionId: 'mrev_00000000-0000-7000-8000-000000000004',
        sensitivity: 'restricted',
      },
    ],
    packageFiles,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId,
    taskId: options.knowledge ? null : 'task_context',
  });
  const requiredCapabilities = environmentPackage.backend.requiredCapabilities;
  const workspaceInputSnapshot = {
    backend: {
      capabilitySummary: [...requiredCapabilities],
      kind: 'openshell' as const,
      label: 'openshell worker backend',
    },
    base: { commit: null, contentDigest: packageFiles.packageRootDigest },
    createdAt: TURN_STARTED_AT,
    generatedFiles: [],
    id: trace.workspaceInputSnapshotId,
    ignoredPaths: [],
    pathScope: [`context_${turnId}`],
    resourceId: `context_${turnId}`,
    resourceKind: 'filesystem' as const,
    strategy: 'filesystem' as const,
    workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    writableRoots: [],
  };
  const readinessEvidence = [
    { kind: 'backend.ready', ref: 'version:0.0.80' },
    { kind: 'sandbox.created', ref: 'sandbox_context' },
  ];
  const workspaceMaterializationRecord = {
    backendKind: 'openshell' as const,
    base: workspaceInputSnapshot.base,
    createdAt: TURN_STARTED_AT,
    id: trace.workspaceMaterializationRecordId,
    inputSnapshotId: workspaceInputSnapshot.id,
    materializedRootRef: '/openkit/sessions/as_00000000-0000-77fe-a8c9-41ee91fa0b94/context',
    packageSnapshotId: environmentPackage.snapshotId,
    policyDigest: createWorkerContextPackagePolicyDigest({
      backendKind: 'openshell',
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities,
    }),
    readinessEvidence,
    strategy: 'filesystem' as const,
    workerSessionId: 'sandbox_context',
    workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
  };
  const materials = new Map<
    string,
    NonNullable<ReturnType<WorkerContextPackageAuthorityReader['readMaterialRevision']>>
  >([
    ...packageFiles.materialSelections.map(
      (selection) =>
        [
          `${selection.materialId}:${selection.revisionId}`,
          {
            ...selection,
            content:
              selection.materialId === 'mat_00000000-0000-7dff-bea7-c084ff4fb19f'
                ? '# First material\n'
                : 'Second material.\n',
            workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
          },
        ] as const
    ),
    [
      'mat_00000000-0000-7d3d-a336-0dbae085eb7e:mrev_00000000-0000-7000-8000-000000000004',
      {
        content: 'Restricted material.\n',
        contentDigest: sha256('Restricted material.\n'),
        materialId: 'mat_00000000-0000-7d3d-a336-0dbae085eb7e',
        mediaType: 'text/plain',
        parentRevisionId: null,
        revisionId: 'mrev_00000000-0000-7000-8000-000000000004',
        sensitivity: 'restricted' as const,
        workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
      },
    ] as const,
  ]);
  const authorities: WorkerContextPackageAuthorityReader = {
    readAdmission: () => ({
      requestId,
      status: 'admitted',
      threadId,
      turnId,
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    }),
    readAgentEnvironmentPackage: () => environmentPackage,
    readAgentSession: () => ({
      environmentPackageSnapshotId: environmentPackage.snapshotId,
      id: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
      stale: false,
      threadId,
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    }),
    readBackendHandoff: () => ({
      agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
      backendKind: 'openshell',
      backendSessionId: 'sandbox_context',
      packageSnapshotId: environmentPackage.snapshotId,
      readinessEvidence,
      threadId,
      turnId,
      workspaceHandoffState: 'complete',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    }),
    readMaterialRevision: (_workspaceId, materialId, revisionId) =>
      materials.get(`${materialId}:${revisionId}`) ?? null,
    readThreadItems: () => [
      {
        id: 'it_00000000-0000-767c-97eb-d0af46940f44',
        status: 'completed',
        text: 'Prior context',
        threadId,
        turnId: 'tu_00000000-0000-744f-ab60-309003770eba',
        type: 'user-message',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      },
      {
        id: 'it_00000000-0000-7c65-bb19-0a17869ca8da',
        status: 'completed',
        text: 'Private diagnostic',
        threadId,
        turnId: 'tu_00000000-0000-744f-ab60-309003770eba',
        type: 'status',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      },
      {
        id: 'it_00000000-0000-7d5c-b364-336c2c54fdf3',
        status: 'completed',
        text: 'Approve the next attempt?',
        threadId,
        turnId: 'tu_00000000-0000-7dbb-847c-c60d46fbd63a',
        type: 'approval-request',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      },
      {
        id: 'it_00000000-0000-7a18-85bb-ebc66a6f69bc',
        status: 'completed',
        text: 'Approved',
        threadId,
        turnId: 'tu_00000000-0000-7dbb-847c-c60d46fbd63a',
        type: 'approval-decision',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        causationId: 'it_00000000-0000-7d5c-b364-336c2c54fdf3',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      },
      {
        id: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
        status: 'completed',
        text: options.workerRequestBytes ?? WORKER_REQUEST_BYTES,
        threadId,
        turnId,
        type: 'user-message',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
      },
    ],
    readThreadParent: () => null,
    readTurn: () => ({
      agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
      id: turnId,
      startedAt: TURN_STARTED_AT,
      threadId,
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db' },
    }),
    readWorkspaceInputSnapshot: () => workspaceInputSnapshot,
    readWorkspaceImportedFrom: () => null,
    readWorkspaceMaterializationRecord: () => workspaceMaterializationRecord,
  };

  return { authorities, packageFiles, trace };
}

/**
 * Creates one reminted imported-history trace with matching portable owners and runtime lookalikes.
 *
 * @param workspaceRoot Temporary Workspace root that receives exact package files.
 * @param directLike Whether the portable trace omits Goal and Task lineage with null Knowledge.
 * @returns Imported trace authorities, trace, and a counter for forbidden runtime-owner reads.
 */
async function createImportedHistoryFixture(
  workspaceRoot: string,
  directLike = false
): Promise<{
  authorities: WorkerContextPackageAuthorityReader;
  runtimeAuthorityReads: () => number;
  trace: WorkerContextPackageTrace;
}> {
  const accepted = await createAcceptedFixture(workspaceRoot);
  const requestId = `import-lineage:sha256:${'a'.repeat(64)}`;
  const packageSnapshotId = 'aepsnap_imported_ws_context_1';
  const agentSessionId = 'as_00000000-0000-7f31-8c50-7698630923dd';
  const historicalWorkerSessionId = `import-history-worker_${packageSnapshotId}`;
  const importedTrace = createWorkerContextPackageTrace({
    agentSessionId,
    excludedItems: accepted.trace.excludedItems,
    goalId: accepted.trace.goalId,
    materialExclusions: accepted.trace.materialExclusions,
    packageFiles: accepted.packageFiles,
    packageSnapshotId,
    requestId,
    taskId: accepted.trace.taskId,
  });
  const trace = directLike
    ? rewriteTrace(importedTrace, { goalId: null, taskId: null })
    : importedTrace;
  const sourceEnvironmentPackage = accepted.authorities.readAgentEnvironmentPackage(
    accepted.trace.workspaceId,
    accepted.trace.packageSnapshotId
  )!;
  const environmentPackage = {
    ...sourceEnvironmentPackage,
    snapshotId: packageSnapshotId,
    scope: {
      ...sourceEnvironmentPackage.scope,
      agentSessionId,
      requestId,
    },
    workspace: {
      ...sourceEnvironmentPackage.workspace,
      inputs: sourceEnvironmentPackage.workspace.inputs.map((input) => ({
        ...input,
        target: `/openkit/sessions/${agentSessionId}/context`,
      })),
    },
  };
  const sourceInputSnapshot = accepted.authorities.readWorkspaceInputSnapshot(
    accepted.trace.workspaceId,
    accepted.trace.workspaceInputSnapshotId
  )!;
  const workspaceInputSnapshot = {
    ...sourceInputSnapshot,
    id: trace.workspaceInputSnapshotId,
  };
  const sourceMaterialization = accepted.authorities.readWorkspaceMaterializationRecord(
    accepted.trace.workspaceId,
    accepted.trace.workspaceMaterializationRecordId
  )!;
  const readinessEvidence = [
    { kind: 'backend.ready', ref: 'version:0.0.80' },
    { kind: 'sandbox.created', ref: historicalWorkerSessionId },
  ];
  const workspaceMaterializationRecord = {
    ...sourceMaterialization,
    id: trace.workspaceMaterializationRecordId,
    materializedRootRef: `/openkit/sessions/${agentSessionId}/context`,
    inputSnapshotId: trace.workspaceInputSnapshotId,
    packageSnapshotId,
    policyDigest: createWorkerContextPackagePolicyDigest({
      backendKind: 'openshell',
      packageSnapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
    }),
    readinessEvidence,
    workerSessionId: historicalWorkerSessionId,
  };
  let runtimeAuthorityReads = 0;

  return {
    authorities: {
      ...accepted.authorities,
      readAdmission: () => {
        runtimeAuthorityReads += 1;
        return null;
      },
      readAgentEnvironmentPackage: () => environmentPackage,
      readAgentSession: () => ({
        environmentPackageSnapshotId: packageSnapshotId,
        id: agentSessionId,
        stale: true,
        threadId: trace.threadId,
        workspaceId: trace.workspaceId,
      }),
      readBackendHandoff: () => {
        runtimeAuthorityReads += 1;
        return null;
      },
      readTurn: (...args) => {
        const turn = accepted.authorities.readTurn(...args);
        return turn ? { ...turn, agentSessionId } : null;
      },
      readWorkspaceInputSnapshot: () => workspaceInputSnapshot,
      readWorkspaceImportedFrom: () => ({
        exportCreatedAt: TURN_STARTED_AT,
        manifestDigest: `sha256:${'b'.repeat(64)}`,
        sourceDeploymentId: 'deployment_source',
        sourceWorkspaceId: 'ws_00000000-0000-71b1-9af2-985861a05396',
      }),
      readWorkspaceMaterializationRecord: () => workspaceMaterializationRecord,
    },
    runtimeAuthorityReads: () => runtimeAuthorityReads,
    trace,
  };
}

/**
 * Creates a complete live trace fixture whose structured request carries null Knowledge.
 *
 * @param workspaceRoot Temporary Workspace root that receives the package bytes.
 * @param options Exact Turn identity and persisted trigger actor.
 * @returns Strict-verifier authorities and a digest-valid null-Knowledge trace.
 */
async function createLiveNullKnowledgeFixture(
  workspaceRoot: string,
  options: {
    readonly turnId: string;
    readonly triggerActor?:
      | NonNullable<ReturnType<WorkerContextPackageAuthorityReader['readTurn']>>['triggerActor']
      | undefined;
  }
): Promise<{
  authorities: WorkerContextPackageAuthorityReader;
  trace: WorkerContextPackageTrace;
}> {
  const originatingThreadId = 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5';
  const threadId = conversationTaskThreadId(
    { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    'ws_00000000-0000-7990-bde7-4411160ea0db',
    originatingThreadId,
    'req_context'
  );
  const fixture = await createAcceptedFixture(workspaceRoot, { turnId: options.turnId, threadId });
  const triggerActor = options.triggerActor ?? {
    kind: 'user' as const,
    id: 'usr_00000000-0000-7000-8000-000000000001',
  };
  return {
    authorities: {
      ...fixture.authorities,
      readThreadParent: () => originatingThreadId,
      readTurn: (...args) => {
        const turn = fixture.authorities.readTurn(...args);
        return turn ? { ...turn, triggerActor } : null;
      },
    },
    trace: rewriteTrace(fixture.trace, { goalId: null, taskId: null }),
  };
}

describe('worker request source selector projection', () => {
  it('projects ordered exact Artifact selectors without interpreting resource display strings', () => {
    const request = JSON.parse(WORKER_REQUEST_BYTES);
    request.contextRefs.push(
      { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-0000000003ea', artifactVersion: 7 },
      { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-0000000003e8' }
    );
    request.resources = [
      { kind: 'artifact', reference: 'ar_display:v99', reason: 'Display only.' },
    ];
    expect(projectWorkerContextRequest(JSON.stringify(request))).toEqual({
      contextBudgetTokens: 4096,
      requestKind: 'structured-delegation',
      requestedItemIds: [
        'it_00000000-0000-767c-97eb-d0af46940f44',
        'it_00000000-0000-7d5c-b364-336c2c54fdf3',
        'it_00000000-0000-7a18-85bb-ebc66a6f69bc',
      ],
      requestedArtifactRefs: [
        { artifactId: 'ar_00000000-0000-7000-8000-0000000003ea', artifactVersion: 7 },
        { artifactId: 'ar_00000000-0000-7000-8000-0000000003e8' },
      ],
    });
  });

  it('projects the exact Artifact Review follow-up version', () => {
    const artifactContent = 'Exact original content.';
    expect(
      projectWorkerContextRequest(
        JSON.stringify({
          kind: 'artifact-review-follow-up',
          workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
          reviewId: deriveEntityId('arev', ['context-review-selected']),
          artifactId: 'ar_00000000-0000-7000-8000-0000000003ea',
          artifactVersion: 7,
          contentDigest: sha256(artifactContent),
          artifactContent,
          artifactMediaType: 'text/plain',
          sourceThreadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
          sourceTurnId: 'tu_00000000-0000-7000-8000-0000000003fd',
          sourceAgentId: 'agent_selected',
          materialProposal: null,
          decision: 'redo',
          feedback: 'Revise the selected version.',
          decisionRequestId: 'req_decision',
          workerRequestId: 'req_follow_up',
        })
      )
    ).toEqual({
      contextBudgetTokens: 240000,
      requestKind: 'artifact-review',
      requestedItemIds: [],
      requestedArtifactRefs: [
        { artifactId: 'ar_00000000-0000-7000-8000-0000000003ea', artifactVersion: 7 },
      ],
    });
  });

  it('projects no Artifact selector from a frozen pending outcome', () => {
    expect(
      projectWorkerContextRequest(
        JSON.stringify({
          triggerInput: 'Continue with the answered request.',
          pendingOutcomes: [
            {
              requestId: 'req_pending',
              requestItemId: 'it_00000000-0000-7000-8000-0000000003ed',
              publicationTurnId: 'tu_00000000-0000-7000-8000-0000000003fd',
              kind: 'user-input',
              resolution: 'answered',
              ending: null,
            },
          ],
        })
      )
    ).toEqual({
      contextBudgetTokens: 240000,
      requestKind: 'pending-outcomes',
      requestedItemIds: [],
      requestedArtifactRefs: [],
    });
  });
});

describe('worker Context Package owner', () => {
  it('retains the base identity while preserving the default delivered path', () => {
    const input = {
      contextBudgetTokens: 4096,
      includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
      knowledgeSelections: [
        {
          knowledgeBaseId: KNOWLEDGE_BASE_ID,
          knowledgePageId: 'lessons/example',
          content: 'Exact page bytes.',
          contentDigest: sha256('Exact page bytes.'),
          sourceRefs: [],
        },
      ],
      materialSelections: [],
      threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workerRequestBytes: WORKER_REQUEST_BYTES,
      workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    };
    const first = createWorkerContextPackageFiles(input);
    const otherBase = 'kb_0190f4c8-0000-7000-8000-000000000002';
    const second = createWorkerContextPackageFiles({
      ...input,
      knowledgeSelections: [{ ...input.knowledgeSelections[0]!, knowledgeBaseId: otherBase }],
    });
    expect(first.knowledgeSelections[0]?.knowledgeBaseId).toBe(KNOWLEDGE_BASE_ID);
    expect(second.knowledgeSelections[0]?.knowledgeBaseId).toBe(otherBase);
    expect(first.knowledgeSelections[0]?.packagePath).toBe('knowledge/pages/lessons/example.md');
    expect(second.knowledgeSelections[0]?.packagePath).toBe(
      first.knowledgeSelections[0]?.packagePath
    );
    expect(second.packageRootDigest).not.toBe(first.packageRootDigest);
  });

  it('inventories exact bounded overview bytes without changing the worker request', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-overview-'));
    const baseline = await createPackage(workspaceRoot, false);
    const overview =
      '<knowledge_overviews>{"overviews":[{"path":"index.md","notebookRevision":"abc123","truncated":true,"content":"Bounded scope overview.\\n"}]}</knowledge_overviews>';
    const supplied = await createPackage(
      workspaceRoot,
      false,
      undefined,
      undefined,
      undefined,
      overview
    );
    expect(baseline.fileInventory.some((file) => file.path === 'knowledge-overview.md')).toBe(
      false
    );
    expect(supplied.files.find((file) => file.path === 'knowledge-overview.md')?.bytes).toEqual(
      Buffer.from(overview)
    );
    const expected = {
      path: 'knowledge-overview.md',
      byteLength: Buffer.byteLength(overview),
      contentDigest: sha256(overview),
    };
    expect(supplied.fileInventory).toContainEqual(expected);
    const manifest = JSON.parse(
      Buffer.from(supplied.files.find((file) => file.path === 'package.json')!.bytes).toString(
        'utf8'
      )
    );
    expect(manifest.fileInventory).toContainEqual(expected);
    expect(supplied.files.find((file) => file.path === 'instructions.md')?.bytes).toEqual(
      Buffer.from(WORKER_REQUEST_BYTES)
    );
    expect(supplied.workerRequestDigest).toBe(baseline.workerRequestDigest);
    expect(supplied.packageRootDigest).not.toBe(baseline.packageRootDigest);
  });

  it.each([false, true])(
    'verifies additive annotation bytes and reopens (Knowledge: %s)',
    async (knowledge) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-extended-'));
      const fixture = await createAcceptedFixture(workspaceRoot, { knowledge });
      const packagePath = join(
        workspaceRoot,
        'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package/package.json'
      );
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest.annotation = 'manifest';
      manifest.materialSelections[0].annotation = 'manifest selection';
      if (knowledge) manifest.knowledgeSelections[0].annotation = 'manifest Knowledge selection';
      const canonical = (value: unknown): string => {
        const sort = (entry: unknown): unknown => {
          if (Array.isArray(entry)) return entry.map(sort);
          if (entry && typeof entry === 'object')
            return Object.fromEntries(
              Object.entries(entry)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, item]) => [key, sort(item)])
            );
          return entry;
        };
        return JSON.stringify(sort(value));
      };
      const bytes = canonical(manifest);
      writeFileSync(packagePath, bytes);
      const raw = JSON.parse(JSON.stringify(fixture.trace));
      raw.annotation = 'trace';
      raw.retainedTrace = {
        ignored: 'untrusted metadata cannot replace trace bytes',
        a: 'historical',
        Z: 'trace',
      };
      if (knowledge) {
        raw.knowledgeSelectionInput.annotation = 'retrieval input';
        raw.knowledgeSelectionInput.retrievalTraceRef.annotation = 'qualified reference';
        raw.knowledgeSelections = structuredClone(manifest.knowledgeSelections);
        raw.knowledgeExclusions[0].annotation = 'Knowledge exclusion';
      }
      // Selected payload annotations now have one retained owner: the manifest.
      raw.materialSelections = structuredClone(manifest.materialSelections);
      raw.materialExclusions[0].annotation = 'exclusion';
      raw.excludedItems[0].annotation = 'item';
      const entry = raw.fileInventory.find(
        (entry: { path: string }) => entry.path === 'package.json'
      );
      entry.byteLength = Buffer.byteLength(bytes);
      entry.contentDigest = sha256(bytes);
      const { contextPackageDigest: _prior, ...withoutDigest } = raw;
      raw.contextPackageDigest = `ctxpkg_sha256_${sha256(canonical(withoutDigest)).slice(7)}`;
      const originalAuthorities = fixture.authorities;
      const packageRootDigest = sha256(canonical(raw.fileInventory));
      fixture.authorities = {
        ...originalAuthorities,
        readWorkspaceInputSnapshot: (...args) => ({
          ...originalAuthorities.readWorkspaceInputSnapshot(...args)!,
          base: { commit: null, contentDigest: packageRootDigest },
        }),
        readAgentEnvironmentPackage: (...args) => {
          const aep = structuredClone(originalAuthorities.readAgentEnvironmentPackage(...args)!);
          aep.workspace.inputs[0]!.materialization!.contentDigest = packageRootDigest;
          return aep;
        },
        readWorkspaceMaterializationRecord: (...args) => ({
          ...originalAuthorities.readWorkspaceMaterializationRecord(...args)!,
          base: { commit: null, contentDigest: packageRootDigest },
        }),
      };
      const read = parseWorkerContextPackageTrace(raw);
      expect(read).not.toHaveProperty('annotation');
      expect(JSON.stringify(read)).not.toContain('annotation');
      expect(
        verifyWorkerContextPackageTrace({ ...fixture, trace: read, workspaceRoot })
          .contextPackageDigest
      ).toBe(raw.contextPackageDigest);
      writeWorkerContextPackageTrace({ ...fixture, trace: read, workspaceRoot });
      expect(
        readWorkerContextPackageTrace({
          authorities: fixture.authorities,
          workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
          threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
          turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
          workspaceRoot,
        })
      ).toEqual(read);
      expect(readFileSync(packagePath, 'utf8')).toBe(bytes);
      const serialized = serializeWorkerContextPackageTrace(read);
      expect(JSON.parse(serialized).annotation).toBe('trace');
      expect(parseWorkerContextPackageTrace(JSON.parse(serialized), Buffer.from(bytes))).toEqual(
        read
      );
      expect(
        serializeWorkerContextPackageTrace(
          parseWorkerContextPackageTrace(JSON.parse(serialized), Buffer.from(bytes))
        )
      ).toBe(serialized);
      Object.assign(read, { requestId: 'req_changed' });
      expect(() => parseWorkerContextPackageTrace(read)).toThrow('retained core mismatch');
      expect(() => serializeWorkerContextPackageTrace(read)).toThrow('retained core mismatch');
    }
  );

  it('builds deterministic files, inventory, digests, and the exact generated AEP input', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-'));
    const first = await createPackage(workspaceRoot);
    const second = createWorkerContextPackageFiles({
      contextBudgetTokens: 4_096,
      includedItemIds: [
        'it_00000000-0000-7a3c-ae74-d9d096838a5d',
        'it_00000000-0000-767c-97eb-d0af46940f44',
        'it_00000000-0000-7d5c-b364-336c2c54fdf3',
        'it_00000000-0000-7a18-85bb-ebc66a6f69bc',
      ],
      materialSelections: first.materialSelections.map((selection) => ({
        ...selection,
        content:
          selection.materialId === 'mat_00000000-0000-7dff-bea7-c084ff4fb19f'
            ? '# First material\n'
            : 'Second material.\n',
      })),
      threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workerRequestBytes: WORKER_REQUEST_BYTES,
      workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    });

    expect(second).toEqual(first);
    expect(first.fileInventory.map((entry) => entry.path)).toEqual([
      'instructions.md',
      'package.json',
      'workspace/materials/mat_00000000-0000-71c3-b271-61d90d2cd29c/mrev_00000000-0000-7000-8000-000000000003.txt',
      'workspace/materials/mat_00000000-0000-7dff-bea7-c084ff4fb19f/mrev_00000000-0000-7000-8000-000000000002.md',
    ]);
    expect(
      first.fileInventory.every((entry) => /^sha256:[a-f0-9]{64}$/.test(entry.contentDigest))
    ).toBe(true);
    expect(first.packageRootDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(first.workerRequestDigest).toBe(sha256(WORKER_REQUEST_BYTES));

    const manifestBytes = first.files.find((file) => file.path === 'package.json')?.bytes;
    const manifest = JSON.parse(Buffer.from(manifestBytes ?? []).toString('utf8'));
    expect(manifest).toMatchObject({
      contextPackageId: 'ctxpkg_tu_00000000-0000-71df-9e29-90f5b5578e47',
      includedItemIds: [
        'it_00000000-0000-7a3c-ae74-d9d096838a5d',
        'it_00000000-0000-767c-97eb-d0af46940f44',
        'it_00000000-0000-7d5c-b364-336c2c54fdf3',
        'it_00000000-0000-7a18-85bb-ebc66a6f69bc',
      ],
      policyVersion: 'worker-context-v1',
      schemaVersion: 1,
      threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    });
    expect(manifest).not.toHaveProperty('contextPackageDigest');
    expect(manifest.fileInventory.map((entry: { path: string }) => entry.path)).not.toContain(
      'package.json'
    );
    expect(
      buildWorkerContextPackageWorkspaceInput({
        agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
        packageRootDigest: first.packageRootDigest,
        threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      })
    ).toEqual({
      access: 'read-only',
      id: 'context_tu_00000000-0000-71df-9e29-90f5b5578e47',
      kind: 'generated',
      materialization: {
        contentDigest: first.packageRootDigest,
        slotId: 'context',
        strategy: 'filesystem',
      },
      source: {
        kind: 'generated',
        pathRef:
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package',
      },
      target: '/openkit/sessions/as_00000000-0000-77fe-a8c9-41ee91fa0b94/context',
    });
    expect(
      readFileSync(
        join(
          workspaceRoot,
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package/instructions.md'
        ),
        'utf8'
      )
    ).toBe(WORKER_REQUEST_BYTES);
  });

  it('materializes one governed Knowledge selection into the existing package and trace', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-knowledge-'));
    const retrievalTraceId = 'krt_0190f4c8-0000-7000-8000-000000000399';
    const retrievalTraceRef = {
      scopeId:
        'retrieval-trace/turn/ws_00000000-0000-7990-bde7-4411160ea0db/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/tu_00000000-0000-71df-9e29-90f5b5578e47',
      objectId: retrievalTraceId,
    };
    const contentDigest = sha256(KNOWLEDGE_PAGE_BYTES);
    const notebookRevision = 'a'.repeat(40);
    const packageFiles = createWorkerContextPackageFiles({
      contextBudgetTokens: 4_096,
      includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
      knowledgeSelections: [
        {
          content: KNOWLEDGE_PAGE_BYTES,
          contentDigest,
          notebookRevision,
          knowledgeBaseId: KNOWLEDGE_BASE_ID,
          knowledgePageId: 'lessons/task-mode',
          sourceRefs: [
            'source:ks_00000000-0000-7930-9f0d-0ed5d41a7410',
            'source:ks_00000000-0000-7971-9553-9dd821fd7f55',
          ],
        },
      ],
      materialSelections: [],
      threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workerRequestBytes: WORKER_REQUEST_BYTES,
      workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    });
    await writeWorkerContextPackageFiles(workspaceRoot, packageFiles, {
      admission: new FileStorageAdmission(workspaceRoot, () => 0n),
    });

    const expectedSelection = {
      contentDigest,
      notebookRevision,
      knowledgeBaseId: KNOWLEDGE_BASE_ID,
      knowledgePageId: 'lessons/task-mode',
      packagePath: 'knowledge/pages/lessons/task-mode.md',
      sourceRefs: [
        'source:ks_00000000-0000-7930-9f0d-0ed5d41a7410',
        'source:ks_00000000-0000-7971-9553-9dd821fd7f55',
      ],
    };
    expect(packageFiles).toMatchObject({
      knowledgeSelections: [expectedSelection],
    });
    expect(packageFiles.fileInventory.map((entry) => entry.path)).toEqual([
      'instructions.md',
      'knowledge/pages/lessons/task-mode.md',
      'package.json',
    ]);
    expect(
      readFileSync(
        join(
          workspaceRoot,
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package/knowledge/pages/lessons/task-mode.md'
        ),
        'utf8'
      )
    ).toBe(KNOWLEDGE_PAGE_BYTES);
    const manifestBytes = packageFiles.files.find((file) => file.path === 'package.json')?.bytes;
    expect(JSON.parse(Buffer.from(manifestBytes ?? []).toString('utf8'))).toMatchObject({
      knowledgeSelections: [expectedSelection],
    });
    expect(JSON.parse(Buffer.from(manifestBytes ?? []).toString('utf8'))).not.toHaveProperty(
      'knowledgeSelectionInput'
    );
    expect(JSON.parse(Buffer.from(manifestBytes ?? []).toString('utf8'))).not.toHaveProperty(
      'knowledgeExclusions'
    );

    const traceInput = {
      agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
      excludedItems: [],
      goalId: null,
      knowledgeExclusions: [],
      knowledgeSelectionInput: { retrievalTraceRef },
      packageFiles,
      packageSnapshotId: 'aepsnap_context',
      requestId: 'req_context',
      taskId: null,
    };
    expect(createWorkerContextPackageTrace(traceInput)).toMatchObject({
      knowledgeExclusions: [],
      knowledgeSelectionInput: { retrievalTraceRef },
      knowledgeSelections: [expectedSelection],
    });
    expect(() =>
      parseWorkerContextPackageTrace(
        createWorkerContextPackageTrace({
          ...traceInput,
          knowledgeSelectionInput: {
            retrievalTraceRef: {
              ...retrievalTraceRef,
              scopeId: 'retrieval-trace/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
            },
          },
        })
      )
    ).toThrow('Worker Context Package trace is malformed.');
    expect(() =>
      createWorkerContextPackageTrace({
        ...traceInput,
        goalId: 'goal_context',
        taskId: 'task_context',
      })
    ).toThrow();
    expect(
      createWorkerContextPackageTrace({
        ...traceInput,
        knowledgeSelectionInput: null,
        packageFiles: await createPackage(workspaceRoot, false),
      })
    ).toMatchObject({
      goalId: null,
      knowledgeExclusions: [],
      knowledgeSelectionInput: null,
      knowledgeSelections: [],
      taskId: null,
    });
  });

  it('retains an explicitly prepared Knowledge selection on a receiving Chat Task Thread', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-chat-selection-'));
    const origin = 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5';
    const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
    const workspaceId = 'ws_00000000-0000-7990-bde7-4411160ea0db';
    const requestId = 'req_context';
    const threadId = conversationTaskThreadId(actor, workspaceId, origin, requestId);
    const turnId = conversationTaskTurnId(actor, workspaceId, origin, threadId, requestId);
    const fixture = await createAcceptedFixture(workspaceRoot, {
      threadId,
      turnId,
      knowledge: true,
    });
    expect(
      writeWorkerContextPackageTrace({
        workspaceRoot,
        trace: fixture.trace,
        authorities: { ...fixture.authorities, readThreadParent: () => origin },
      })
    ).toEqual(fixture.trace);
  });

  it('accepts null Knowledge for a confirmed outcome only through its exact current source proof', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-confirmed-outcome-'));
    onTestFinished(() => rmSync(workspaceRoot, { recursive: true, force: true }));
    const turnId = deriveEntityId('tu', { confirmedOutcomeFixture: 'source-bound' });
    const fixture = await createLiveNullKnowledgeFixture(workspaceRoot, { turnId });
    const proof = vi.fn(() => ({
      sourceTurnId: 'confirmed-source-turn',
      sourceInputHash: sha256('frozen-source'),
    }));
    expect(() =>
      writeWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toThrow('Task Knowledge selection authority is contradictory');
    const authorities = { ...fixture.authorities, readAssistantTaskHandoffSource: proof };
    expect(
      writeWorkerContextPackageTrace({ authorities, trace: fixture.trace, workspaceRoot })
    ).toEqual(fixture.trace);
    expect(proof).toHaveBeenCalledWith({
      workspaceId: fixture.trace.workspaceId,
      threadId: fixture.trace.threadId,
      turnId,
      requestId: fixture.trace.requestId,
      workerRequest: WORKER_REQUEST_BYTES,
    });
    const selectors = {
      workspaceRoot,
      workspaceId: fixture.trace.workspaceId,
      threadId: fixture.trace.threadId,
      turnId,
    };
    expect(readWorkerContextPackageTrace({ authorities, ...selectors })).toEqual(fixture.trace);
    expect(() =>
      readWorkerContextPackageTrace({
        authorities: { ...authorities, readAssistantTaskHandoffSource: () => null },
        ...selectors,
      })
    ).toThrow('Task Knowledge selection authority is contradictory');
  });

  it('accepts null Knowledge only for the exact persisted user Chat-subordinate Turn', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-chat-task-'));
    const turnId = fixtureChatTaskTurnId(
      'usr_00000000-0000-7000-8000-000000000001',
      'ws_00000000-0000-7990-bde7-4411160ea0db',
      'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      'req_context'
    );
    const fixture = await createLiveNullKnowledgeFixture(workspaceRoot, { turnId });

    expect(
      writeWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual(fixture.trace);
    expect(
      existsSync(
        join(
          workspaceRoot,
          `threads/${fixture.trace.threadId}/turns/${turnId}/context-package.json`
        )
      )
    ).toBe(true);
  });

  it.each([
    {
      name: 'ordinary direct Task',
      turnId: deriveEntityId('tu', {
        actorId: 'usr_00000000-0000-7000-8000-000000000001',
        command: 'task.start',
        requestId: 'req_context',
        threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
      }),
    },
    {
      name: 'trigger kind mismatch',
      triggerActor: {
        id: 'agent_context',
        kind: 'agent' as const,
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      },
      turnId: fixtureChatTaskTurnId(
        'agent_context',
        'ws_00000000-0000-7990-bde7-4411160ea0db',
        'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        'req_context'
      ),
    },
    {
      name: 'actor mismatch',
      turnId: fixtureChatTaskTurnId(
        'usr_00000000-0000-73d4-904a-d4c4b905df7c',
        'ws_00000000-0000-7990-bde7-4411160ea0db',
        'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        'req_context'
      ),
    },
    {
      name: 'Workspace mismatch',
      turnId: fixtureChatTaskTurnId(
        'usr_00000000-0000-7000-8000-000000000001',
        'ws_00000000-0000-71f5-922f-6fd42f52f580',
        'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        'req_context'
      ),
    },
    {
      name: 'Thread mismatch',
      turnId: fixtureChatTaskTurnId(
        'usr_00000000-0000-7000-8000-000000000001',
        'ws_00000000-0000-7990-bde7-4411160ea0db',
        'th_00000000-0000-78ce-b458-8347d12d1da2',
        'req_context'
      ),
    },
    {
      name: 'request mismatch',
      turnId: fixtureChatTaskTurnId(
        'usr_00000000-0000-7000-8000-000000000001',
        'ws_00000000-0000-7990-bde7-4411160ea0db',
        'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        'req_other'
      ),
    },
  ])(
    'rejects null Knowledge for $name before immutable trace write',
    async ({ triggerActor, turnId }) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-chat-reject-'));
      const fixture = await createLiveNullKnowledgeFixture(workspaceRoot, { triggerActor, turnId });

      expect(() =>
        writeWorkerContextPackageTrace({
          authorities: fixture.authorities,
          trace: fixture.trace,
          workspaceRoot,
        })
      ).toThrow();
      expect(
        existsSync(
          join(
            workspaceRoot,
            `threads/${fixture.trace.threadId}/turns/${turnId}/context-package.json`
          )
        )
      ).toBe(false);
    }
  );

  it('persists one immutable trace and verifies every durable owner without a checkpoint', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-trace-'));
    const fixture = await createAcceptedFixture(workspaceRoot);

    expect(parseWorkerContextPackageTrace(JSON.parse(JSON.stringify(fixture.trace)))).toEqual(
      fixture.trace
    );
    expect(
      parseWorkerContextPackageTrace(
        rewriteTrace(fixture.trace, { unexpected: true } as Partial<WorkerContextPackageTrace>)
      )
    ).not.toHaveProperty('unexpected');

    expect(
      writeWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual(fixture.trace);
    expect(
      verifyPortableWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual({ trace: fixture.trace, verification: 'strict' });
    expect(
      readWorkerContextPackageTrace({
        authorities: fixture.authorities,
        threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
        workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
        workspaceRoot,
      })
    ).toEqual(fixture.trace);
    expect(
      writeWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual(fixture.trace);
    expect(
      existsSync(
        join(
          workspaceRoot,
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package.json'
        )
      )
    ).toBe(true);
    expect(
      readFileSync(
        join(
          workspaceRoot,
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package.json'
        ),
        'utf8'
      )
    ).toBe(serializeWorkerContextPackageTrace(fixture.trace));

    const conflicting = createWorkerContextPackageTrace({
      agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
      excludedItems: [],
      goalId: 'goal_context',
      packageFiles: fixture.packageFiles,
      packageSnapshotId: fixture.trace.packageSnapshotId,
      requestId: 'req_context',
      taskId: 'task_context',
    });
    expect(() =>
      writeWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: conflicting,
        workspaceRoot,
      })
    ).toThrow(/conflict/);
  });

  it('maps projection Item exclusions into the retained trace enum', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-projection-exclusion-'));
    const fixture = await createAcceptedFixture(workspaceRoot);
    const reasons = [...LLM_PROJECTION_EXCLUSION_REASONS, 'budget_exceeded'] as const;
    const excludedItems = reasons.map((reason, index) => ({
      itemId: `it_00000000-0000-7c65-bb19-0a17869cb${index.toString(16).padStart(3, '0')}`,
      reason,
    }));
    const trace = createWorkerContextPackageTrace({
      agentSessionId: fixture.trace.agentSessionId,
      excludedItems,
      goalId: fixture.trace.goalId,
      knowledgeExclusions: fixture.trace.knowledgeExclusions,
      knowledgeSelectionInput: fixture.trace.knowledgeSelectionInput,
      materialExclusions: fixture.trace.materialExclusions,
      packageFiles: fixture.packageFiles,
      packageSnapshotId: fixture.trace.packageSnapshotId,
      requestId: fixture.trace.requestId,
      taskId: fixture.trace.taskId,
    });
    const parsed = parseWorkerContextPackageTrace(trace);
    const durableReason = (reason: (typeof reasons)[number]) => {
      if (reason === 'unsupported_item_type') return 'unsupported_type';
      if (
        reason === 'sensitive_content' ||
        reason === 'policy_excluded' ||
        reason === 'budget_exceeded'
      )
        return reason;
      return 'policy_excluded';
    };
    expect(
      Object.fromEntries(parsed.excludedItems.map((item) => [item.itemId, item.reason]))
    ).toEqual(
      Object.fromEntries(excludedItems.map((item) => [item.itemId, durableReason(item.reason)]))
    );
    expect(new Set(parsed.excludedItems.map((item) => item.reason))).not.toContain(
      'unsupported_item_type'
    );
  });

  it('accepts an explicitly excluded restricted Material through immutable trace publication and readback', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-explicit-restricted-'));
    const fixture = await createAcceptedFixture(workspaceRoot, {
      restrictedExclusionReason: 'explicit_scope_excluded',
    });
    // S39's first matching Material predicate retains explicit exclusion before sensitivity.
    const exclusion = {
      materialId: 'mat_00000000-0000-7d3d-a336-0dbae085eb7e',
      revisionId: 'mrev_00000000-0000-7000-8000-000000000004',
      sensitivity: 'restricted',
      reason: 'explicit_scope_excluded',
    };
    expect(fixture.trace.materialExclusions).toEqual([exclusion]);
    writeWorkerContextPackageTrace({ ...fixture, workspaceRoot });
    const reopened = readWorkerContextPackageTrace({
      authorities: fixture.authorities,
      workspaceRoot,
      workspaceId: fixture.trace.workspaceId,
      threadId: fixture.trace.threadId,
      turnId: fixture.trace.turnId,
    });
    expect(reopened?.materialExclusions).toEqual([exclusion]);
    const excludedRoot = `workspace/materials/${exclusion.materialId}/`;
    expect(fixture.packageFiles.files.some((file) => file.path.startsWith(excludedRoot))).toBe(
      false
    );
    expect(reopened?.fileInventory.some((file) => file.path.startsWith(excludedRoot))).toBe(false);
  });

  it.each(['policy_excluded', 'budget_exceeded'] as const)(
    'refuses a restricted Material trace mislabeled %s',
    async (reason) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-restricted-reason-'));
      const fixture = await createAcceptedFixture(workspaceRoot, {
        restrictedExclusionReason: reason,
      });
      expect(() => writeWorkerContextPackageTrace({ ...fixture, workspaceRoot })).toThrow(
        'Restricted Material exclusion reason is invalid.'
      );
    }
  );

  it('retains the exact excluded Knowledge notebook revision across trace publication and reopening', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-exclusion-revision-'));
    const notebookRevision = 'excluded-page-notebook-commit';
    const fixture = await createAcceptedFixture(workspaceRoot, {
      knowledge: true,
      exclusionNotebookRevision: notebookRevision,
    });
    // S39 Knowledge Selection Input And Delivery retains the exact omitted page commit.
    expect(fixture.trace.knowledgeExclusions).toEqual([
      expect.objectContaining({ notebookRevision }),
    ]);
    writeWorkerContextPackageTrace({ ...fixture, workspaceRoot });
    const reopened = readWorkerContextPackageTrace({
      authorities: fixture.authorities,
      workspaceRoot,
      workspaceId: fixture.trace.workspaceId,
      threadId: fixture.trace.threadId,
      turnId: fixture.trace.turnId,
    });
    expect(reopened?.knowledgeExclusions).toEqual(fixture.trace.knowledgeExclusions);
  });

  it.each(['live', 'imported'] as const)(
    'retains manifest payload once while reopening the full %s trace view',
    async (kind) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-manifest-authority-'));
      const fixture =
        kind === 'live'
          ? await createAcceptedFixture(workspaceRoot, { knowledge: true })
          : await createImportedHistoryFixture(workspaceRoot);
      const turnRoot = join(
        workspaceRoot,
        'threads',
        fixture.trace.threadId,
        'turns',
        fixture.trace.turnId
      );
      const manifestPath = join(turnRoot, 'context-package/package.json');
      const manifestBytes = readFileSync(manifestPath);
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      expect(
        manifest.fileInventory.some((entry: { path: string }) => entry.path === 'package.json')
      ).toBe(false);

      if (kind === 'live') {
        expect(writeWorkerContextPackageTrace({ ...fixture, workspaceRoot })).toEqual(
          fixture.trace
        );
      } else {
        writeFileSync(
          join(turnRoot, 'context-package.json'),
          serializeWorkerContextPackageTrace(fixture.trace)
        );
      }
      const selectors = {
        authorities: fixture.authorities,
        workspaceId: fixture.trace.workspaceId,
        threadId: fixture.trace.threadId,
        turnId: fixture.trace.turnId,
        workspaceRoot,
      };
      // Reopen through the retained files, without passing the producer's in-memory trace.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const reopened = readPortableWorkerContextPackageTrace(selectors);
        expect(reopened).toEqual({
          trace: fixture.trace,
          verification: kind === 'live' ? 'strict' : 'imported-history',
        });
        // Retained traces that predate exclusion revisions remain readable without inventing one.
        if (kind === 'live')
          expect(reopened.trace.knowledgeExclusions[0]).not.toHaveProperty('notebookRevision');
        expect(reopened.trace.fileInventory).toEqual(
          [
            ...manifest.fileInventory,
            {
              path: 'package.json',
              byteLength: manifestBytes.byteLength,
              contentDigest: sha256(manifestBytes),
            },
          ].sort((left, right) => left.path.localeCompare(right.path))
        );
        if (kind === 'live') {
          expect(readWorkerContextPackageTrace(selectors)).toEqual(fixture.trace);
        } else {
          expect(() => readWorkerContextPackageTrace(selectors)).toThrow(
            'strict delivery rejects reserved import lineage'
          );
        }
      }
      expect(readFileSync(manifestPath)).toEqual(manifestBytes);

      const retained = JSON.parse(readFileSync(join(turnRoot, 'context-package.json'), 'utf8'));
      expect(retained).toMatchObject({
        agentSessionId: fixture.trace.agentSessionId,
        excludedItems: fixture.trace.excludedItems,
        knowledgeExclusions: fixture.trace.knowledgeExclusions,
        knowledgeSelectionInput: fixture.trace.knowledgeSelectionInput,
        materialExclusions: fixture.trace.materialExclusions,
        packageSnapshotId: fixture.trace.packageSnapshotId,
        requestId: fixture.trace.requestId,
      });
      for (const field of [
        'fileInventory',
        'includedItemIds',
        'knowledgeSelections',
        'materialSelections',
        'policyVersion',
        'sourceFiles',
        'workerRequestDigest',
        'workerRequestItemId',
      ]) {
        expect(retained, `Retained trace duplicates manifest field: ${field}`).not.toHaveProperty(
          field
        );
      }
    }
  );

  it.each(['live', 'imported'] as const)(
    'refuses altered exact manifest bytes when reopening %s history',
    async (kind) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-context-manifest-integrity-'));
      const fixture =
        kind === 'live'
          ? await createAcceptedFixture(workspaceRoot)
          : await createImportedHistoryFixture(workspaceRoot);
      const turnRoot = join(
        workspaceRoot,
        'threads',
        fixture.trace.threadId,
        'turns',
        fixture.trace.turnId
      );
      if (kind === 'live') {
        writeWorkerContextPackageTrace({ ...fixture, workspaceRoot });
      } else {
        writeFileSync(
          join(turnRoot, 'context-package.json'),
          serializeWorkerContextPackageTrace(fixture.trace)
        );
      }
      const selectors = {
        authorities: fixture.authorities,
        workspaceId: fixture.trace.workspaceId,
        threadId: fixture.trace.threadId,
        turnId: fixture.trace.turnId,
        workspaceRoot,
      };
      expect(readPortableWorkerContextPackageTrace(selectors).trace).toEqual(fixture.trace);
      const manifestPath = join(turnRoot, 'context-package/package.json');
      const originalBytes = readFileSync(manifestPath);
      chmodSync(manifestPath, 0o600);
      // The parsed manifest is unchanged, but delivery proof binds the original exact bytes.
      writeFileSync(manifestPath, Buffer.concat([originalBytes, Buffer.from('\n')]));
      expect(() => readPortableWorkerContextPackageTrace(selectors)).toThrow(
        /digest mismatch|manifest is malformed/
      );
      writeFileSync(manifestPath, originalBytes);
      expect(readPortableWorkerContextPackageTrace(selectors).trace).toEqual(fixture.trace);
    }
  );

  it('rejects reserved import lineage before consulting live authorities', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-import-lineage-'));
    const fixture = await createAcceptedFixture(workspaceRoot);
    const authorities = new Proxy(fixture.authorities, {
      get: () => () => {
        throw new Error('live authority was consulted');
      },
    });

    expect(() =>
      verifyWorkerContextPackageTrace({
        authorities,
        trace: {
          ...fixture.trace,
          requestId: `import-lineage:sha256:${'a'.repeat(64)}`,
        },
        workspaceRoot,
      })
    ).toThrow('strict delivery rejects reserved import lineage');
    expect(() =>
      verifyPortableWorkerContextPackageTrace({
        authorities,
        trace: {
          ...fixture.trace,
          requestId: `import-lineage:sha256:${'g'.repeat(64)}`,
        },
        workspaceRoot,
      })
    ).toThrow('strict delivery rejects reserved import lineage');
  });

  it('accepts exact imported history without promoting matching runtime lookalikes', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-history-'));
    const fixture = await createImportedHistoryFixture(workspaceRoot, true);

    expect(
      verifyImportedWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual(fixture.trace);
    expect(fixture.trace.knowledgeSelectionInput).toBeNull();
    expect(
      verifyPortableWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toEqual({ trace: fixture.trace, verification: 'imported-history' });
    writeFileSync(
      join(
        workspaceRoot,
        'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package.json'
      ),
      serializeWorkerContextPackageTrace(fixture.trace)
    );
    expect(
      readPortableWorkerContextPackageTrace({
        authorities: fixture.authorities,
        threadId: fixture.trace.threadId,
        turnId: fixture.trace.turnId,
        workspaceId: fixture.trace.workspaceId,
        workspaceRoot,
      })
    ).toEqual({ trace: fixture.trace, verification: 'imported-history' });
    expect(fixture.runtimeAuthorityReads()).toBe(0);
    expect(() =>
      verifyWorkerContextPackageTrace({
        authorities: fixture.authorities,
        trace: fixture.trace,
        workspaceRoot,
      })
    ).toThrow('strict delivery rejects reserved import lineage');
    expect(fixture.runtimeAuthorityReads()).toBe(0);
  });

  it.each([
    {
      name: 'runtime request lookalike',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        _workspaceRoot: string
      ) => ({
        authorities: fixture.authorities,
        trace: { ...fixture.trace, requestId: `import-lineage:sha256:${'g'.repeat(64)}` },
      }),
    },
    {
      name: 'historical worker-session tamper',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        _workspaceRoot: string
      ) => ({
        authorities: {
          ...fixture.authorities,
          readWorkspaceMaterializationRecord: (...args: [string, string]) => {
            const record = fixture.authorities.readWorkspaceMaterializationRecord(...args);
            return record ? { ...record, workerSessionId: 'sandbox_runtime_lookalike' } : null;
          },
        },
        trace: fixture.trace,
      }),
    },
    {
      name: 'backend kind disallowed by AEP',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        _workspaceRoot: string
      ) => ({
        authorities: {
          ...fixture.authorities,
          readAgentEnvironmentPackage: (...args: [string, string]) => {
            const environmentPackage = fixture.authorities.readAgentEnvironmentPackage(...args);
            return environmentPackage
              ? {
                  ...environmentPackage,
                  backend: { ...environmentPackage.backend, allowedKinds: ['docker' as const] },
                }
              : null;
          },
        },
        trace: fixture.trace,
      }),
    },
    {
      name: 'missing Workspace import lineage',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        _workspaceRoot: string
      ) => ({
        authorities: { ...fixture.authorities, readWorkspaceImportedFrom: () => null },
        trace: fixture.trace,
      }),
    },
    {
      name: 'non-stale AgentSession',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        _workspaceRoot: string
      ) => ({
        authorities: {
          ...fixture.authorities,
          readAgentSession: (...args: [string, string]) => {
            const session = fixture.authorities.readAgentSession(...args);
            return session ? { ...session, stale: false } : null;
          },
        },
        trace: fixture.trace,
      }),
    },
    {
      name: 'package byte tamper',
      alter: (
        fixture: Awaited<ReturnType<typeof createImportedHistoryFixture>>,
        workspaceRoot: string
      ) => {
        writeFileSync(
          join(
            workspaceRoot,
            'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package/instructions.md'
          ),
          'Tampered request.\n'
        );
        return { authorities: fixture.authorities, trace: fixture.trace };
      },
    },
  ])('rejects imported-history $name', async ({ alter }) => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-history-tamper-'));
    const changed = alter(await createImportedHistoryFixture(workspaceRoot), workspaceRoot);

    expect(() => verifyImportedWorkerContextPackageTrace({ ...changed, workspaceRoot })).toThrow();
  });

  it('fails closed for malformed traces, unsafe paths, and mismatched durable owners', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-verify-'));
    const fixture = await createAcceptedFixture(workspaceRoot);
    const verify = (
      authorities: WorkerContextPackageAuthorityReader = fixture.authorities,
      trace: WorkerContextPackageTrace = fixture.trace
    ) => verifyWorkerContextPackageTrace({ authorities, trace, workspaceRoot });
    const cases: Array<[string, () => unknown, RegExp?]> = [
      [
        'unsafe namespace id',
        () =>
          createWorkerContextPackageFiles({
            contextBudgetTokens: 1,
            includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
            materialSelections: [],
            threadId: '..',
            turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
            workerRequestBytes: WORKER_REQUEST_BYTES,
            workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
            workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
          }),
      ],
      [
        'digest-uncovered nested trace annotation',
        () =>
          verify(fixture.authorities, {
            ...fixture.trace,
            materialSelections: fixture.trace.materialSelections.map((selection, index) =>
              index === 0 ? { ...selection, unexpected: true } : selection
            ),
          } as WorkerContextPackageTrace),
        /digest mismatch/,
      ],
      [
        'pre-existing ancestor link',
        async () => {
          const linkedRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-context-link-'));
          const redirected = mkdtempSync(join(tmpdir(), 'openkit-worker-context-redirect-'));
          mkdirSync(join(linkedRoot, 'threads'));
          symlinkSync(
            redirected,
            join(linkedRoot, 'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5')
          );
          return writeWorkerContextPackageFiles(
            linkedRoot,
            await createPackage(linkedRoot, false),
            { admission: new FileStorageAdmission(linkedRoot, () => 0n) }
          );
        },
      ],
      [
        'request Item',
        () =>
          verify({
            ...fixture.authorities,
            readThreadItems: (...args) =>
              fixture.authorities
                .readThreadItems(...args)
                .map((item) =>
                  item.id === 'it_00000000-0000-7a3c-ae74-d9d096838a5d'
                    ? { ...item, text: '{"task":"changed"}' }
                    : item
                ),
          }),
      ],
      [
        'Turn AgentSession',
        () =>
          verify({
            ...fixture.authorities,
            readTurn: (...args) => {
              const turn = fixture.authorities.readTurn(...args);
              return turn
                ? { ...turn, agentSessionId: 'as_00000000-0000-7436-9246-ac6dd3ca3fe4' }
                : null;
            },
          }),
      ],
      [
        'AEP',
        () =>
          verify({
            ...fixture.authorities,
            readAgentEnvironmentPackage: (...args) => {
              const environmentPackage = fixture.authorities.readAgentEnvironmentPackage(...args);
              return environmentPackage
                ? {
                    ...environmentPackage,
                    workspace: {
                      ...environmentPackage.workspace,
                      inputs: environmentPackage.workspace.inputs.map((input) => ({
                        ...input,
                        target: '/workspace/inputs',
                      })),
                    },
                  }
                : null;
            },
          }),
      ],
      [
        'competing AEP context input',
        () =>
          verify({
            ...fixture.authorities,
            readAgentEnvironmentPackage: (...args) => {
              const environmentPackage = fixture.authorities.readAgentEnvironmentPackage(...args);
              const contextInput = environmentPackage?.workspace.inputs[0];
              return environmentPackage && contextInput
                ? {
                    ...environmentPackage,
                    workspace: {
                      ...environmentPackage.workspace,
                      inputs: [contextInput, { ...contextInput, id: 'context_shadow' }],
                    },
                  }
                : null;
            },
          }),
      ],
      [
        'WIS',
        () =>
          verify({
            ...fixture.authorities,
            readWorkspaceInputSnapshot: (...args) => {
              const snapshot = fixture.authorities.readWorkspaceInputSnapshot(...args);
              return snapshot
                ? { ...snapshot, base: { commit: null, contentDigest: sha256('changed') } }
                : null;
            },
          }),
      ],
      [
        'WMR',
        () =>
          verify({
            ...fixture.authorities,
            readWorkspaceMaterializationRecord: (...args) => {
              const record = fixture.authorities.readWorkspaceMaterializationRecord(...args);
              return record ? { ...record, materializedRootRef: '/workspace/inputs' } : null;
            },
          }),
      ],
      [
        'handoff',
        () =>
          verify({
            ...fixture.authorities,
            readBackendHandoff: (...args) => {
              const handoff = fixture.authorities.readBackendHandoff(...args);
              return handoff ? { ...handoff, workspaceHandoffState: 'pending' } : null;
            },
          }),
      ],
      [
        'selected Material sensitivity',
        () =>
          verify({
            ...fixture.authorities,
            readMaterialRevision: (...args) => {
              const material = fixture.authorities.readMaterialRevision(...args);
              return material
                ? {
                    ...material,
                    sensitivity: material.sensitivity === 'public' ? 'internal' : 'public',
                  }
                : null;
            },
          }),
      ],
      [
        'excluded Material revision',
        () =>
          verify({
            ...fixture.authorities,
            readMaterialRevision: (...args) =>
              args[1] === 'mat_00000000-0000-7d3d-a336-0dbae085eb7e'
                ? null
                : fixture.authorities.readMaterialRevision(...args),
          }),
      ],
      [
        'untraced file or link',
        () => {
          const packageRoot = join(
            workspaceRoot,
            'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package'
          );
          writeFileSync(join(packageRoot, 'unexpected.txt'), 'unexpected');
          symlinkSync(join(packageRoot, 'instructions.md'), join(packageRoot, 'unexpected-link'));
          verify();
        },
      ],
    ];

    for (const [label, run, expected] of cases) {
      await expect(async () => run(), label).rejects.toThrow(expected);
    }
  });
});

// Independent Python hashlib oracle frozen before the source-original streaming implementation.
const STREAMED_ORIGINAL_BYTES = 16_777_217;
const STREAMED_ORIGINAL_DIGEST =
  'sha256:1003b1b5dc078189799a1216ce0f9fbcebb94e8b6b83c58c4b03345f07f94ced';

describe('bounded S39 source representations', () => {
  it('keeps the original Material digest separate from its delivered excerpt digest', async () => {
    const content = '# Original material\nThe rest remains outside the excerpt.\n';
    const deliveredContent = '# Original';
    const projection: WorkerContextPackageProjection = {
      kind: 'excerpt',
      sourceRevision: 'mrev_00000000-0000-7000-8000-0000000003f7',
      representationId: 'original-utf8',
      representationDigest: sha256(content),
      representationByteLength: Buffer.byteLength(content),
      deliveredDigest: sha256(deliveredContent),
      ranges: [{ start: 0, end: Buffer.byteLength(deliveredContent) }],
      byteLength: Buffer.byteLength(deliveredContent),
      truncated: true,
      availability: 'incomplete',
    };
    const files = createWorkerContextPackageFiles({
      workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
      threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
      workerRequestBytes: WORKER_REQUEST_BYTES,
      includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
      contextBudgetTokens: 4096,
      materialSelections: [
        {
          materialId: 'mat_00000000-0000-7000-8000-0000000003f3',
          revisionId: 'mrev_00000000-0000-7000-8000-0000000003f7',
          parentRevisionId: null,
          mediaType: 'text/markdown',
          content,
          contentDigest: sha256(content),
          inclusionReason: 'thread_binding',
          bindingMutationRequestId: 'req_binding',
          sensitivity: 'public',
          deliveredContent,
          projection,
        },
      ],
    });
    const selected = files.materialSelections[0]!;
    const inventory = files.fileInventory.find((entry) => entry.path === selected.packagePath)!;
    expect(inventory.contentDigest).toBe(sha256(deliveredContent));
    expect(inventory.contentDigest).not.toBe(selected.contentDigest);
    expect(
      Buffer.from(files.files.find((file) => file.path === selected.packagePath)!.bytes).toString()
    ).toBe(deliveredContent);
    expect(selected).toMatchObject({ contentDigest: sha256(content), projection });
  });

  it('verifies an original larger than 16 MiB without retaining another copy and replays accepted delivery without reopening it', async () => {
    const root = mkdtempSync(join(tmpdir(), 's39-streamed-original-'));
    const sourcePath = join(root, 'original.bin');
    let descriptor: number | undefined;
    try {
      const writer = openSync(sourcePath, 'wx', 0o600);
      try {
        const chunk = Buffer.alloc(65_536);
        let total = 0;
        while (total < STREAMED_ORIGINAL_BYTES)
          total += writeSync(
            writer,
            chunk,
            0,
            Math.min(chunk.length, STREAMED_ORIGINAL_BYTES - total)
          );
      } finally {
        closeSync(writer);
      }
      descriptor = openSync(
        sourcePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      const held = descriptor;
      const before = fstatSync(held, { bigint: true });
      const delivered = 'Original binary source; text representation unavailable.\n';
      let streamedBytes = 0;
      const streamedHash = createHash('sha256');
      const open = vi.fn(async function* (_signal: AbortSignal) {
        const chunk = Buffer.alloc(65_536);
        let offset = 0;
        while (offset < STREAMED_ORIGINAL_BYTES) {
          const count = readSync(
            held,
            chunk,
            0,
            Math.min(chunk.length, STREAMED_ORIGINAL_BYTES - offset),
            offset
          );
          if (!count) throw new Error('Unexpected original EOF.');
          offset += count;
          streamedBytes += count;
          streamedHash.update(chunk.subarray(0, count));
          yield chunk.subarray(0, count);
        }
      });
      const sourceFile: WorkerContextPackageSourceFileInput = {
        source: {
          kind: 'artifact',
          reference: {
            scopeId: 'artifact/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
            objectId: 'ar_00000000-0000-7000-8000-0000000003ec',
          },
          artifactVersion: 1,
        },
        originalDigest: STREAMED_ORIGINAL_DIGEST,
        byteLength: STREAMED_ORIGINAL_BYTES,
        mediaType: 'application/octet-stream',
        packagePath: 'sources/ar_00000000-0000-7000-8000-0000000003ec.txt',
        deliveredBytes: Buffer.from(delivered),
        projection: {
          kind: 'descriptor',
          sourceRevision: '1',
          representationId: 'binary-descriptor-v1',
          representationDigest: sha256(delivered),
          representationByteLength: Buffer.byteLength(delivered),
          deliveredDigest: sha256(delivered),
          ranges: [],
          byteLength: Buffer.byteLength(delivered),
          truncated: true,
          availability: 'unavailable',
        },
        open,
        assertUnchanged() {
          const after = fstatSync(held, { bigint: true });
          for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'] as const)
            expect(after[field]).toBe(before[field]);
        },
      };
      const projected = createWorkerContextPackageFiles({
        workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
        threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        turnId: 'tu_00000000-0000-7000-8000-000000000400',
        workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
        workerRequestBytes: WORKER_REQUEST_BYTES,
        includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
        contextBudgetTokens: 4096,
        materialSelections: [],
        sourceFiles: [sourceFile],
      });
      expect(projected.fileInventory.some((entry) => entry.path.startsWith('originals/'))).toBe(
        false
      );
      expect(open).not.toHaveBeenCalled();
      const admission = new FileStorageAdmission(root, () => 0n);
      const fixture = await createAcceptedFixture(root, {
        sourceFiles: [sourceFile],
        turnId: 'tu_00000000-0000-7000-8000-000000000400',
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(streamedBytes).toBe(STREAMED_ORIGINAL_BYTES);
      expect(`sha256:${streamedHash.digest('hex')}`).toBe(STREAMED_ORIGINAL_DIGEST);
      const published = join(
        root,
        'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-7000-8000-000000000400/context-package',
        sourceFile.packagePath
      );
      expect(readFileSync(published, 'utf8')).toBe(delivered);
      writeWorkerContextPackageTrace({
        ...fixture,
        workspaceRoot: root,
        authorities: {
          ...fixture.authorities,
          readSourceFile: () => ({
            originalDigest: STREAMED_ORIGINAL_DIGEST,
            byteLength: STREAMED_ORIGINAL_BYTES,
            mediaType: 'application/octet-stream',
          }),
        },
      });
      expect(open).toHaveBeenCalledTimes(1);
      closeSync(held);
      descriptor = undefined;
      rmSync(sourcePath);
      await writeWorkerContextPackageFiles(root, fixture.packageFiles, { admission });
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Creates a small, pinned fixture source with an independently supplied digest. */
function sourceFixture(
  bytes: Uint8Array = Buffer.from([0, 255, 1])
): WorkerContextPackageSourceFileInput {
  const text = Buffer.from('Original is referenced by digest; its text view is unavailable.\n');
  return {
    source: {
      kind: 'artifact',
      reference: {
        scopeId: 'artifact/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
        objectId: 'ar_00000000-0000-7000-8000-0000000003e9',
      },
      artifactVersion: 1,
    },
    originalDigest: sha256(Buffer.from(bytes)),
    byteLength: bytes.byteLength,
    mediaType: 'application/octet-stream',
    packagePath: 'sources/ar_00000000-0000-7000-8000-0000000003e9.txt',
    projection: {
      kind: 'descriptor',
      sourceRevision: '1',
      representationId: 'unavailable-v1',
      representationDigest: sha256(text),
      representationByteLength: text.byteLength,
      deliveredDigest: sha256(text),
      ranges: [],
      byteLength: text.byteLength,
      truncated: true,
      availability: 'unavailable',
    },
    deliveredBytes: text,
    async *open() {
      yield bytes;
    },
    assertUnchanged() {},
  };
}

/** Creates package inputs without adding unrelated selection authority. */
function boundedInputs() {
  return {
    workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
    turnId: 'tu_00000000-0000-7000-8000-0000000003fb',
    workerRequestItemId: 'it_00000000-0000-7a3c-ae74-d9d096838a5d',
    workerRequestBytes: WORKER_REQUEST_BYTES,
    includedItemIds: ['it_00000000-0000-7a3c-ae74-d9d096838a5d'],
    contextBudgetTokens: 4096,
    materialSelections: [],
  };
}

describe('S39 bounded delivery and publication refusal', () => {
  it.each([
    ['byte ceiling', 'a'.repeat(51_200), true],
    ['byte ceiling plus one', 'a'.repeat(51_201), false],
    ['line ceiling', 'a\n'.repeat(2000), true],
    ['line ceiling plus one', 'a\n'.repeat(2001), false],
  ] as const)('enforces the independent %s', (_name, content, accepted) => {
    const build = () =>
      createWorkerContextPackageFiles({
        ...boundedInputs(),
        knowledgeSelections: [
          {
            knowledgeBaseId: KNOWLEDGE_BASE_ID,
            knowledgePageId: 'limits/example',
            content,
            contentDigest: sha256(content),
            sourceRefs: [],
          },
        ],
      });
    if (accepted) expect(build().knowledgeSelections).toHaveLength(1);
    else expect(build).toThrow(/byte or line bound/);
  });

  it('keeps selected Notebook identity separate from exact delivered Knowledge bytes', () => {
    const content = '界'.repeat(30_000);
    const deliveredContent = '界'.repeat(682);
    const selection = {
      knowledgeBaseId: KNOWLEDGE_BASE_ID,
      knowledgePageId: 'limits/pinned',
      notebookRevision: 'selected-notebook-commit',
      content,
      contentDigest: sha256(content),
      sourceRefs: [],
      deliveredContent,
      projection: {
        kind: 'excerpt' as const,
        sourceRevision: 'selected-notebook-commit',
        representationId: 'original-utf8',
        representationDigest: sha256(content),
        representationByteLength: Buffer.byteLength(content),
        deliveredDigest: sha256(deliveredContent),
        ranges: [{ start: 0, end: Buffer.byteLength(deliveredContent) }],
        byteLength: Buffer.byteLength(deliveredContent),
        truncated: true,
        availability: 'incomplete' as const,
      },
    };
    const files = createWorkerContextPackageFiles({
      ...boundedInputs(),
      knowledgeSelections: [selection],
    });
    expect(files.knowledgeSelections[0]).toMatchObject({
      notebookRevision: selection.notebookRevision,
      contentDigest: sha256(content),
      projection: selection.projection,
    });
    expect(
      Buffer.from(
        files.files.find((file) => file.path === 'knowledge/pages/limits/pinned.md')!.bytes
      ).toString()
    ).toBe(deliveredContent);
    expect(() =>
      createWorkerContextPackageFiles({
        ...boundedInputs(),
        knowledgeSelections: [
          {
            ...selection,
            projection: { ...selection.projection, sourceRevision: 'another-notebook-commit' },
          },
        ],
      })
    ).toThrow();
    expect(() =>
      createWorkerContextPackageFiles({
        ...boundedInputs(),
        knowledgeSelections: [
          {
            ...selection,
            deliveredContent: 'different bytes',
          },
        ],
      })
    ).toThrow();
  });

  it('counts exact escaped aggregate metadata and refuses an impossible envelope budget', () => {
    const input = {
      ...boundedInputs(),
      materialSelections: [
        {
          bindingMutationRequestId: 'req_"escaped',
          content: 'Bounded material.',
          contentDigest: sha256('Bounded material.'),
          inclusionReason: 'thread_binding' as const,
          materialId: 'mat_00000000-0000-7000-8000-0000000007d6',
          mediaType: 'text/plain' as const,
          parentRevisionId: null,
          revisionId: 'mrev_00000000-0000-7000-8000-0000000007d7',
          sensitivity: 'public' as const,
        },
      ],
    };
    const full = createWorkerContextPackageFiles(input);
    const manifest = full.files.find((file) => file.path === 'package.json')!.bytes;
    expect(() =>
      createWorkerContextPackageFiles({ ...input, maxMetadataBytes: manifest.byteLength })
    ).not.toThrow();
    expect(() =>
      createWorkerContextPackageFiles({ ...input, maxMetadataBytes: manifest.byteLength - 1 })
    ).toThrow(/metadata exceeds/);
    expect(() => createWorkerContextPackageFiles({ ...input, maxMetadataBytes: 1 })).toThrow(
      /metadata exceeds/
    );
  });

  it.each(['corrupt', 'overrun', 'drift', 'abort', 'oversized-chunk'] as const)(
    'refuses invalid current original after %s and leaves no readiness manifest',
    async (failure) => {
      const root = mkdtempSync(join(tmpdir(), 's39-original-refusal-'));
      try {
        const source = sourceFixture(
          failure === 'oversized-chunk' ? Buffer.alloc(65_537) : undefined
        );
        const controller = new AbortController();
        let checks = 0;
        const modified = {
          ...source,
          originalDigest:
            failure === 'corrupt' ? `sha256:${'0'.repeat(64)}` : source.originalDigest,
          byteLength: failure === 'overrun' ? source.byteLength - 1 : source.byteLength,
          assertUnchanged() {
            if (++checks === 2 && failure === 'drift') throw new Error('Original drift.');
          },
          async *open() {
            if (failure === 'abort') controller.abort();
            yield failure === 'oversized-chunk' ? Buffer.alloc(65_537) : Buffer.from([0, 255, 1]);
          },
        };
        const files = createWorkerContextPackageFiles({
          ...boundedInputs(),
          sourceFiles: [modified],
        });
        const admission = new FileStorageAdmission(root, () => 0n);
        const release = vi.fn();
        const realReserve = admission.reserve.bind(admission);
        vi.spyOn(admission, 'reserve').mockImplementation((writes) => {
          const reservation = realReserve(writes);
          return {
            ...reservation,
            release() {
              release();
              reservation.release();
            },
          };
        });
        await expect(
          writeWorkerContextPackageFiles(root, files, { admission, signal: controller.signal })
        ).rejects.toThrow();
        const packageRoot = join(
          root,
          'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-7000-8000-0000000003fb/context-package'
        );
        expect(existsSync(join(packageRoot, 'package.json'))).toBe(false);
        expect(existsSync(join(packageRoot, 'originals'))).toBe(false);
        expect(release).toHaveBeenCalledTimes(1);
        const walk = (path: string): string[] =>
          readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
            entry.isDirectory() ? walk(join(path, entry.name)) : [entry.name]
          );
        expect(walk(packageRoot)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('refuses source capture before opening when the shared configured reserve cannot admit it', async () => {
    const root = mkdtempSync(join(tmpdir(), 's39-shared-reserve-'));
    try {
      const source = sourceFixture();
      const open = vi.fn(source.open);
      const files = createWorkerContextPackageFiles({
        ...boundedInputs(),
        sourceFiles: [{ ...source, open }],
      });
      const admission = new FileStorageAdmission(
        root,
        () => 900n,
        () => 1000n
      );
      await expect(
        writeWorkerContextPackageFiles(root, files, { admission })
      ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
      expect(open).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('S39 original source authority and retained delivery proof', () => {
  it('requires the original owner for first acceptance and then verifies exact historical delivery independently', async () => {
    const root = mkdtempSync(join(tmpdir(), 's39-retained-original-'));
    const source = sourceFixture();
    const fixture = await createAcceptedFixture(root, { sourceFiles: [source] });
    expect(() => writeWorkerContextPackageTrace({ ...fixture, workspaceRoot: root })).toThrow(
      /original source authority/
    );
    const readSourceFile = vi.fn(() => ({
      originalDigest: source.originalDigest,
      byteLength: source.byteLength,
      mediaType: source.mediaType,
    }));
    const authorities = { ...fixture.authorities, readSourceFile };
    const trace = writeWorkerContextPackageTrace({
      authorities,
      trace: fixture.trace,
      workspaceRoot: root,
    });
    expect(readSourceFile).toHaveBeenCalledTimes(1);
    expect(trace.sourceFiles).toMatchObject([
      { source: source.source, originalDigest: source.originalDigest },
    ]);
    const missingOriginalOwner = { ...authorities, readSourceFile: vi.fn(() => null) };
    expect(
      readWorkerContextPackageTrace({
        authorities: missingOriginalOwner,
        workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
        threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
        turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
        workspaceRoot: root,
      })
    ).toEqual(trace);
    expect(missingOriginalOwner.readSourceFile).not.toHaveBeenCalled();
    const deliveredPath = join(
      root,
      'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package',
      source.packagePath
    );
    chmodSync(deliveredPath, 0o600);
    writeFileSync(deliveredPath, Buffer.alloc(source.deliveredBytes.byteLength, 0x58));
    expect(() =>
      verifyWorkerContextPackageTrace({ authorities, trace, workspaceRoot: root })
    ).toThrow(/digest mismatch/);
    const retained = JSON.parse(
      readFileSync(
        join(root, 'threads', trace.threadId, 'turns', trace.turnId, 'context-package.json'),
        'utf8'
      )
    );
    expect(retained).not.toHaveProperty('sourceFiles');
  });

  it.each([
    [
      'foreign Workspace',
      {
        source: {
          kind: 'artifact',
          reference: {
            scopeId: 'artifact/workspace/ws_00000000-0000-7000-8000-000000000402',
            objectId: 'ar_00000000-0000-7000-8000-0000000003e9',
          },
          artifactVersion: 1,
        },
      },
    ],
    [
      'changed revision',
      {
        source: {
          kind: 'artifact',
          reference: {
            scopeId: 'artifact/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
            objectId: 'ar_00000000-0000-7000-8000-0000000003e9',
          },
          artifactVersion: 2,
        },
      },
    ],
    ['escaping delivered path', { packagePath: '../payload' }],
    ['invalid UTF-8 delivery', { deliveredBytes: Buffer.from([0xff]) }],
  ])('refuses %s before original reads', (_label, change) => {
    const source = sourceFixture();
    const open = vi.fn(source.open);
    expect(() =>
      createWorkerContextPackageFiles({
        ...boundedInputs(),
        sourceFiles: [{ ...source, ...change, open } as WorkerContextPackageSourceFileInput],
      })
    ).toThrow();
    expect(open).not.toHaveBeenCalled();
  });
});

describe('S39 exact original UTF-8 ranges', () => {
  it('preserves BOM and codepoints in a bounded excerpt of a huge single line', () => {
    const content = `\uFEFF${'界'.repeat(100_000)}`;
    const deliveredContent = `\uFEFF${'界'.repeat(17_000)}`;
    const projection: WorkerContextPackageProjection = {
      kind: 'excerpt',
      sourceRevision: 'mrev_00000000-0000-7000-8000-0000000003f5',
      representationId: 'original-utf8',
      representationDigest: sha256(content),
      representationByteLength: Buffer.byteLength(content),
      deliveredDigest: sha256(deliveredContent),
      ranges: [{ start: 0, end: Buffer.byteLength(deliveredContent) }],
      byteLength: Buffer.byteLength(deliveredContent),
      truncated: true,
      availability: 'incomplete',
    };
    const input = {
      ...boundedInputs(),
      materialSelections: [
        {
          materialId: 'mat_00000000-0000-7000-8000-0000000003f1',
          revisionId: 'mrev_00000000-0000-7000-8000-0000000003f5',
          parentRevisionId: null,
          mediaType: 'text/plain' as const,
          content,
          contentDigest: sha256(content),
          deliveredContent,
          projection,
          inclusionReason: 'thread_binding' as const,
          bindingMutationRequestId: 'req_huge',
          sensitivity: 'internal' as const,
        },
      ],
    };
    const files = createWorkerContextPackageFiles(input);
    const delivered = files.files.find((file) =>
      file.path.endsWith('mrev_00000000-0000-7000-8000-0000000003f5.txt')
    )!.bytes;
    expect(Buffer.from(delivered).equals(Buffer.from(deliveredContent))).toBe(true);
    expect(delivered.byteLength).toBe(51_003);
    expect(() =>
      createWorkerContextPackageFiles({
        ...input,
        materialSelections: [
          {
            ...input.materialSelections[0]!,
            projection: { ...projection, ranges: [{ start: 1, end: projection.byteLength + 1 }] },
          },
        ],
      })
    ).toThrow(/excerpt does not match/);
  });
});

describe('S39 historical publication fence', () => {
  it('refuses missing accepted delivered bytes without reopening or rebuilding the source', async () => {
    const root = mkdtempSync(join(tmpdir(), 's39-no-historical-rebuild-'));
    const source = sourceFixture();
    const open = vi.fn(source.open);
    const fixture = await createAcceptedFixture(root, { sourceFiles: [{ ...source, open }] });
    const authorities = {
      ...fixture.authorities,
      readSourceFile: () => ({
        originalDigest: source.originalDigest,
        byteLength: source.byteLength,
        mediaType: source.mediaType,
      }),
    };
    writeWorkerContextPackageTrace({ authorities, trace: fixture.trace, workspaceRoot: root });
    const path = join(
      root,
      'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-71df-9e29-90f5b5578e47/context-package',
      source.packagePath
    );
    rmSync(path);
    await expect(
      writeWorkerContextPackageFiles(root, fixture.packageFiles, {
        admission: new FileStorageAdmission(root, () => 0n),
      })
    ).rejects.toThrow(/inventory mismatch/);
    expect(open).toHaveBeenCalledTimes(1);
    expect(existsSync(path)).toBe(false);
  });
});

/** Shares one exact delivered Material path while retaining separate original identity. */
function sharedMaterialInputs(): Parameters<typeof createWorkerContextPackageFiles>[0] {
  const content = '# Shared material\nOriginal remainder.\n';
  const deliveredContent = '# Shared material';
  const projection: WorkerContextPackageProjection = {
    kind: 'excerpt',
    sourceRevision: 'mrev_00000000-0000-7000-8000-0000000003f8',
    representationId: 'original-utf8',
    representationDigest: sha256(content),
    representationByteLength: Buffer.byteLength(content),
    deliveredDigest: sha256(deliveredContent),
    ranges: [{ start: 0, end: Buffer.byteLength(deliveredContent) }],
    byteLength: Buffer.byteLength(deliveredContent),
    truncated: true,
    availability: 'incomplete',
  };
  return {
    ...boundedInputs(),
    materialSelections: [
      {
        materialId: 'mat_00000000-0000-7000-8000-0000000003f4',
        revisionId: 'mrev_00000000-0000-7000-8000-0000000003f8',
        parentRevisionId: null,
        mediaType: 'text/markdown',
        content,
        contentDigest: sha256(content),
        deliveredContent,
        projection,
        inclusionReason: 'thread_binding',
        bindingMutationRequestId: 'req_shared',
        sensitivity: 'internal',
      },
    ],
    sourceFiles: [
      {
        source: {
          kind: 'material',
          reference: {
            scopeId: 'material/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
            objectId: 'mat_00000000-0000-7000-8000-0000000003f4',
          },
          revisionId: 'mrev_00000000-0000-7000-8000-0000000003f8',
        },
        originalDigest: sha256(content),
        byteLength: Buffer.byteLength(content),
        mediaType: 'text/markdown',
        packagePath:
          'workspace/materials/mat_00000000-0000-7000-8000-0000000003f4/mrev_00000000-0000-7000-8000-0000000003f8.md',
        projection,
        deliveredBytes: Buffer.from(deliveredContent),
        async *open() {
          yield Buffer.from(content);
        },
        assertUnchanged() {},
      },
    ],
  };
}

describe('S39 one bound Material delivery path', () => {
  it('retains only the exact selected Material body and its original reference without duplicate bytes', async () => {
    const input = sharedMaterialInputs();
    const files = createWorkerContextPackageFiles(input);
    const source = files.sourceFiles![0]!;
    const selected = files.materialSelections[0]!;
    expect(source.packagePath).toBe(selected.packagePath);
    expect(files.files.filter((file) => file.path === selected.packagePath)).toHaveLength(1);
    expect(files.fileInventory.filter((entry) => entry.path === selected.packagePath)).toHaveLength(
      1
    );
    expect(files.fileInventory.some((entry) => entry.path.startsWith('originals/'))).toBe(false);
    expect(files.files.some((file) => file.path.startsWith('sources/'))).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 's39-shared-material-'));
    await writeWorkerContextPackageFiles(root, files, {
      admission: new FileStorageAdmission(root, () => 0n),
    });
    const packageRoot = join(
      root,
      'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-7000-8000-0000000003fb/context-package'
    );
    expect(readFileSync(join(packageRoot, selected.packagePath), 'utf8')).toBe(
      input.materialSelections[0]!.deliveredContent
    );
    expect(existsSync(join(packageRoot, 'originals'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).sourceFiles[0].packagePath
    ).toBe(selected.packagePath);
  });

  it.each(['identity', 'path', 'projection', 'digest', 'size', 'bytes', 'kind'] as const)(
    'refuses mismatched shared Material %s before publication',
    (change) => {
      const input = sharedMaterialInputs();
      const source = input.sourceFiles![0]!;
      const modified: WorkerContextPackageSourceFileInput = {
        ...source,
        ...(change === 'identity'
          ? {
              source: {
                kind: 'material' as const,
                reference: {
                  scopeId: 'material/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
                  objectId: 'mat_00000000-0000-7000-8000-0000000003f2',
                },
                revisionId: 'mrev_00000000-0000-7000-8000-0000000003f8',
              },
            }
          : {}),
        ...(change === 'path'
          ? {
              packagePath:
                'workspace/materials/mat_00000000-0000-7000-8000-0000000003f4/mrev_00000000-0000-7000-8000-0000000003f6.md',
            }
          : {}),
        ...(change === 'projection'
          ? { projection: { ...source.projection, representationId: 'other-representation' } }
          : {}),
        ...(change === 'digest' ? { originalDigest: `sha256:${'0'.repeat(64)}` } : {}),
        ...(change === 'size' ? { byteLength: source.byteLength + 1 } : {}),
        ...(change === 'bytes' ? { deliveredBytes: Buffer.from('Changed body') } : {}),
        ...(change === 'kind'
          ? {
              source: {
                kind: 'artifact' as const,
                reference: {
                  scopeId: 'artifact/workspace/ws_00000000-0000-7990-bde7-4411160ea0db',
                  objectId: 'mat_00000000-0000-7000-8000-0000000003f4',
                },
                artifactVersion: 1,
              },
            }
          : {}),
      };
      expect(() =>
        createWorkerContextPackageFiles({ ...input, sourceFiles: [modified] })
      ).toThrow();
    }
  );
});

describe('S39 empty original stream', () => {
  it('keeps an empty original valid when its supplier emits an empty chunk', async () => {
    const source = sourceFixture(Buffer.alloc(0));
    const files = createWorkerContextPackageFiles({ ...boundedInputs(), sourceFiles: [source] });
    const root = mkdtempSync(join(tmpdir(), 's39-empty-original-'));
    await writeWorkerContextPackageFiles(root, files, {
      admission: new FileStorageAdmission(root, () => 0n),
    });
    expect(files.sourceFiles![0]).toMatchObject({
      byteLength: 0,
      originalDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
    expect(files.fileInventory.some((entry) => entry.path.startsWith('originals/'))).toBe(false);
    const delivered = join(
      root,
      'threads/th_00000000-0000-7ba9-ab4a-4397e62aa2e5/turns/tu_00000000-0000-7000-8000-0000000003fb/context-package',
      source.packagePath
    );
    expect(readFileSync(delivered)).toEqual(source.deliveredBytes);
  });
});

it.each([
  ['ws', WorkerContextPackageManifestSchema.shape.workspaceId],
  ['th', WorkerContextPackageManifestSchema.shape.threadId],
  ['tu', WorkerContextPackageManifestSchema.shape.turnId],
  ['it', WorkerContextPackageManifestSchema.shape.workerRequestItemId],
  ['it', WorkerContextPackageManifestSchema.shape.includedItemIds.element],
  ['mat', WorkerContextPackageManifestSchema.shape.materialSelections.element.shape.materialId],
  ['mrev', WorkerContextPackageManifestSchema.shape.materialSelections.element.shape.revisionId],
  [
    'mrev',
    WorkerContextPackageManifestSchema.shape.materialSelections.element.shape.parentRevisionId,
  ],
] as const)('uses canonical %s admission in retained Context Package fields', (kind, schema) => {
  for (const version of ['5', '7'])
    expect(schema.safeParse(`${kind}_00000000-0000-${version}000-8000-000000000001`).success).toBe(
      true
    );
  for (const value of [
    'legacy',
    'wrong_00000000-0000-7000-8000-000000000001',
    `${kind}_00000000-0000-4000-8000-000000000001`,
  ])
    expect(schema.safeParse(value).success).toBe(false);
});

describe('S39 complete derived representation admission', () => {
  it('requires a representation supplier and refuses changed derived bytes before readiness', async () => {
    const root = mkdtempSync(join(tmpdir(), 's39-derived-representation-'));
    try {
      const complete = Buffer.from(
        'Complete extracted representation verified before bounded delivery.\n'
      );
      const preview = complete.subarray(0, 8);
      const source: WorkerContextPackageSourceFileInput = {
        ...sourceFixture(),
        deliveredBytes: preview,
        projection: {
          ...sourceFixture().projection,
          kind: 'excerpt',
          representationId: 'fixture-derived-utf8',
          representationDigest: sha256(complete),
          representationByteLength: complete.length,
          deliveredDigest: sha256(preview),
          byteLength: preview.length,
          ranges: [{ start: 0, end: preview.length }],
          truncated: true,
          availability: 'incomplete',
        },
        async *openRepresentation() {
          yield Buffer.from('wrong derived bytes');
        },
      };
      const admission = new FileStorageAdmission(root, () => 0n);
      const missingSupplier = createWorkerContextPackageFiles({
        ...boundedInputs(),
        sourceFiles: [{ ...source, openRepresentation: undefined }],
      });
      await expect(
        writeWorkerContextPackageFiles(root, missingSupplier, { admission })
      ).rejects.toThrow(/representation supplier/);
      const files = createWorkerContextPackageFiles({ ...boundedInputs(), sourceFiles: [source] });
      await expect(writeWorkerContextPackageFiles(root, files, { admission })).rejects.toThrow(
        /digest mismatch/
      );
      const packageRoot = join(
        root,
        'threads',
        boundedInputs().threadId,
        'turns',
        boundedInputs().turnId,
        'context-package'
      );
      expect(existsSync(join(packageRoot, 'package.json'))).toBe(false);
      expect(existsSync(join(packageRoot, 'representations'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('portable Context owner steps', () => {
  /** Observes the supplied callback receiver and delegates only to the existing owner-unit fixture. */
  function observe(source: WorkerContextPackageAuthorityReader) {
    const calls: { name: string; args: unknown[] }[] = [];
    let active: string | undefined;
    const authorities = new Proxy(source, {
      get(target, key, receiver) {
        const method = Reflect.get(target, key, receiver);
        if (typeof method !== 'function') return method;
        return function (this: WorkerContextPackageAuthorityReader, ...args: unknown[]) {
          expect(this).toBe(authorities);
          calls.push({ name: String(key), args });
          return Reflect.apply(method, target, args);
        };
      },
    });
    const steps = new Proxy({} as WorkerContextPackageAuthorityStepReader, {
      get(_target, key) {
        const method = Reflect.get(authorities, key);
        if (typeof method !== 'function') return method;
        return function* (this: WorkerContextPackageAuthorityStepReader, ...args: unknown[]) {
          expect(this).toBe(steps);
          active = String(key);
          try {
            yield;
            return Reflect.apply(method, authorities, args);
          } finally {
            active = undefined;
          }
        };
      },
    });
    return { authorities, steps, calls, active: () => active };
  }

  /** Drives the public step entry and closes delegated work if a deciding assertion throws. */
  function finish<T>(steps: Generator<void, T, void>, onYield: () => void = () => {}): T {
    let complete = false;
    try {
      for (;;) {
        const next = steps.next();
        if (next.done) {
          complete = true;
          return next.value;
        }
        expect(next.value).toBeUndefined();
        onYield();
      }
    } finally {
      if (!complete) steps.return(undefined as never);
    }
  }

  /** Returns the actual thrown value so owner exceptions cannot be replaced by semantic refusals. */
  function failure(read: () => unknown): unknown {
    try {
      read();
      return undefined;
    } catch (error) {
      return error;
    }
  }

  it('preserves strict callback receivers, order, delegated yields and optional Assistant refusal', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'context-owner-steps-strict-'));
    const fixture = await createLiveNullKnowledgeFixture(workspaceRoot, {
      turnId: deriveEntityId('tu', { confirmedOutcomeFixture: 'portable-owner-steps' }),
    });
    // This is the same controlled Assistant proof boundary used by the existing owner-unit
    // case. It makes no claim about native Pending, receipts, Session or S39 integration.
    const source: WorkerContextPackageAuthorityReader = {
      ...fixture.authorities,
      readAssistantTaskHandoffSource: () => ({
        sourceTurnId: 'confirmed-source-turn',
        sourceInputHash: sha256('frozen-source'),
      }),
    };
    writeWorkerContextPackageTrace({ ...fixture, authorities: source, workspaceRoot });
    const { trace } = fixture;
    const selectors = {
      workspaceRoot,
      workspaceId: trace.workspaceId,
      threadId: trace.threadId,
      turnId: trace.turnId,
    };
    const turnArgs = [trace.workspaceId, trace.threadId, trace.turnId];
    const expected: { name: string; args: unknown[] }[] = [
      { name: 'readTurn', args: turnArgs },
      { name: 'readAdmission', args: turnArgs },
      { name: 'readAgentSession', args: [trace.workspaceId, trace.agentSessionId] },
      { name: 'readThreadItems', args: [trace.workspaceId, trace.threadId] },
      { name: 'readThreadParent', args: [trace.workspaceId, trace.threadId] },
      {
        name: 'readAssistantTaskHandoffSource',
        args: [
          {
            workspaceId: trace.workspaceId,
            threadId: trace.threadId,
            turnId: trace.turnId,
            requestId: trace.requestId,
            workerRequest: WORKER_REQUEST_BYTES,
          },
        ],
      },
    ];
    expected.push(
      { name: 'readAgentEnvironmentPackage', args: [trace.workspaceId, trace.packageSnapshotId] },
      {
        name: 'readWorkspaceInputSnapshot',
        args: [trace.workspaceId, trace.workspaceInputSnapshotId],
      },
      { name: 'readBackendHandoff', args: [trace.workspaceId, trace.packageSnapshotId] },
      {
        name: 'readWorkspaceMaterializationRecord',
        args: [trace.workspaceId, trace.workspaceMaterializationRecordId],
      },
      ...[...trace.materialSelections, ...trace.materialExclusions].map((entry) => ({
        name: 'readMaterialRevision',
        args: [trace.workspaceId, entry.materialId, entry.revisionId],
      }))
    );
    const sync = observe(source);
    expect(
      readPortableWorkerContextPackageTrace({ ...selectors, authorities: sync.authorities })
    ).toEqual({ trace, verification: 'strict' });
    expect(sync.calls).toEqual(expected);
    const staged = observe(source);
    const iterator = readPortableWorkerContextPackageTraceSteps({
      ...selectors,
      authorities: staged.steps,
    });
    expect(staged.calls).toEqual([]);
    const suspended: string[] = [];
    expect(
      finish(iterator, () => {
        const active = staged.active();
        if (active !== undefined) suspended.push(active);
      })
    ).toEqual({ trace, verification: 'strict' });
    expect(staged.calls).toEqual(expected);
    expect(suspended).toEqual(expected.map((call) => call.name));
    expect(staged.active()).toBeUndefined();

    // Remove the optional callback only after valid first publication. Both public paths
    // must keep the original semantic refusal before AEP/backend/file-proof work.
    const { readAssistantTaskHandoffSource: _assistant, ...absent } = source;
    const missingSync = observe(absent);
    const missingSteps = observe(absent);
    const syncError = failure(() =>
      readPortableWorkerContextPackageTrace({ ...selectors, authorities: missingSync.authorities })
    );
    const stepError = failure(() =>
      finish(
        readPortableWorkerContextPackageTraceSteps({
          ...selectors,
          authorities: missingSteps.steps,
        })
      )
    );
    expect(syncError).toBeInstanceOf(Error);
    expect(stepError).toBeInstanceOf(Error);
    expect(syncError).toMatchObject({
      name: 'Error',
      message: 'Worker Context Package Task Knowledge selection authority is contradictory.',
    });
    expect(stepError).toEqual(syncError);
    expect(missingSync.calls).toEqual(expected.slice(0, 5));
    expect(missingSteps.calls).toEqual(expected.slice(0, 5));
    expect(missingSteps.active()).toBeUndefined();

    const ownerError = new Error('Declared admission-owner refusal.');
    const unavailable = {
      ...source,
      readAdmission: () => {
        throw ownerError;
      },
    };
    const brokenSync = observe(unavailable);
    const brokenSteps = observe(unavailable);
    expect(
      failure(() =>
        readPortableWorkerContextPackageTrace({ ...selectors, authorities: brokenSync.authorities })
      )
    ).toBe(ownerError);
    expect(
      failure(() =>
        finish(
          readPortableWorkerContextPackageTraceSteps({
            ...selectors,
            authorities: brokenSteps.steps,
          })
        )
      )
    ).toBe(ownerError);
    expect(brokenSync.calls).toEqual(expected.slice(0, 2));
    expect(brokenSteps.calls).toEqual(expected.slice(0, 2));
    expect(brokenSteps.active()).toBeUndefined();
  });

  it('reads imported history without strict-only owners and keeps delivered-byte failure order', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'context-owner-steps-imported-'));
    const fixture = await createImportedHistoryFixture(workspaceRoot, true);
    const { trace } = fixture;
    const turnRoot = join(workspaceRoot, 'threads', trace.threadId, 'turns', trace.turnId);
    const tracePath = join(turnRoot, 'context-package.json');
    // Reuse the existing reminted-history fixture and canonical serializer, with its exact
    // real delivered files and manifest. This remains a controlled portable-owner unit case.
    writeFileSync(tracePath, serializeWorkerContextPackageTrace(trace));
    const unavailable = () => {
      throw new Error('Unused strict-only owner was consulted.');
    };
    const source: WorkerContextPackageAuthorityReader = {
      ...fixture.authorities,
      readAdmission: unavailable,
      readBackendHandoff: unavailable,
      readThreadParent: unavailable,
      readAssistantTaskHandoffSource: unavailable,
      readSourceFile: unavailable,
    };
    const selectors = {
      workspaceRoot,
      workspaceId: trace.workspaceId,
      threadId: trace.threadId,
      turnId: trace.turnId,
    };
    const expected: { name: string; args: unknown[] }[] = [
      { name: 'readWorkspaceImportedFrom', args: [trace.workspaceId] },
      { name: 'readTurn', args: [trace.workspaceId, trace.threadId, trace.turnId] },
      { name: 'readAgentSession', args: [trace.workspaceId, trace.agentSessionId] },
      { name: 'readThreadItems', args: [trace.workspaceId, trace.threadId] },
      { name: 'readAgentEnvironmentPackage', args: [trace.workspaceId, trace.packageSnapshotId] },
      {
        name: 'readWorkspaceInputSnapshot',
        args: [trace.workspaceId, trace.workspaceInputSnapshotId],
      },
      {
        name: 'readWorkspaceMaterializationRecord',
        args: [trace.workspaceId, trace.workspaceMaterializationRecordId],
      },
      ...[...trace.materialSelections, ...trace.materialExclusions].map((entry) => ({
        name: 'readMaterialRevision',
        args: [trace.workspaceId, entry.materialId, entry.revisionId],
      })),
    ];
    const sync = observe(source);
    const staged = observe(source);
    expect(
      readPortableWorkerContextPackageTrace({ ...selectors, authorities: sync.authorities })
    ).toEqual({ trace, verification: 'imported-history' });
    const iterator = readPortableWorkerContextPackageTraceSteps({
      ...selectors,
      authorities: staged.steps,
    });
    expect(staged.calls).toEqual([]);
    expect(finish(iterator)).toEqual({ trace, verification: 'imported-history' });
    expect(sync.calls).toEqual(expected);
    expect(staged.calls).toEqual(expected);
    expect(fixture.runtimeAuthorityReads()).toBe(0);
    const retainedTrace = readFileSync(tracePath);
    const manifestPath = join(turnRoot, 'context-package/package.json');
    const retainedManifest = readFileSync(manifestPath);

    // Fault only the delivered instructions after successful historical reads. There is no
    // current Artifact/version fixture or live-original repair prerequisite for this refusal.
    const deliveredPath = join(turnRoot, 'context-package/instructions.md');
    const original = readFileSync(deliveredPath);
    const corrupt = Buffer.from(original);
    corrupt[0] = corrupt[0]! ^ 1;
    chmodSync(deliveredPath, 0o600);
    writeFileSync(deliveredPath, corrupt);
    const damagedSync = observe(source);
    const damagedSteps = observe(source);
    const syncError = failure(() =>
      readPortableWorkerContextPackageTrace({ ...selectors, authorities: damagedSync.authorities })
    );
    const stepError = failure(() =>
      finish(
        readPortableWorkerContextPackageTraceSteps({
          ...selectors,
          authorities: damagedSteps.steps,
        })
      )
    );
    expect(syncError).toBeInstanceOf(Error);
    expect(stepError).toBeInstanceOf(Error);
    expect(syncError).toMatchObject({ message: 'Worker Context Package file digest mismatch.' });
    expect(stepError).toEqual(syncError);
    expect(damagedSync.calls).toEqual(expected.slice(0, 5));
    expect(damagedSteps.calls).toEqual(expected.slice(0, 5));
    expect(damagedSteps.active()).toBeUndefined();
    expect(readFileSync(deliveredPath)).toEqual(corrupt);
    expect(readFileSync(tracePath)).toEqual(retainedTrace);
    expect(readFileSync(manifestPath)).toEqual(retainedManifest);
    expect(fixture.runtimeAuthorityReads()).toBe(0);
  });
});

it('binds the delivered versioned Worker reporting text to its manifest and verified package trace', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-reporting-proof-'));
  const fixture = await createAcceptedFixture(workspaceRoot);
  const request = JSON.parse(WORKER_REQUEST_BYTES);
  expect(request.reporting).toMatchObject({ version: 'reporting-v1' });
  for (const rule of [
    'outcome',
    'criteria',
    '15 minutes',
    'three to seven',
    'options',
    'not checked',
    'AGENTS',
  ])
    expect(request.reporting.text.toLowerCase()).toContain(rule.toLowerCase());
  const expected = {
    version: request.reporting.version,
    contentDigest: sha256(request.reporting.text),
  };
  const manifest = JSON.parse(
    Buffer.from(
      fixture.packageFiles.files.find((file) => file.path === 'package.json')!.bytes
    ).toString('utf8')
  );
  expect(manifest.reporting).toEqual(expected);
  expect(fixture.trace.reporting).toEqual(expected);
  expect(verifyWorkerContextPackageTrace({ ...fixture, workspaceRoot }).reporting).toEqual(
    expected
  );
  const forged = rewriteTrace(fixture.trace, {
    reporting: { ...expected, contentDigest: sha256('Different reporting text') },
  });
  expect(() =>
    verifyWorkerContextPackageTrace({ ...fixture, trace: forged, workspaceRoot })
  ).toThrow(/reporting|manifest/i);
});

it('verifies retained packages without reporting metadata and preserves their original request bytes', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-reporting-legacy-'));
  const original = JSON.parse(WORKER_REQUEST_BYTES);
  delete original.reporting;
  const workerRequestBytes = JSON.stringify(original);
  const fixture = await createAcceptedFixture(workspaceRoot, { workerRequestBytes });
  expect(fixture.packageFiles.reporting).toBeUndefined();
  expect(fixture.trace.reporting).toBeUndefined();
  const verified = verifyWorkerContextPackageTrace({ ...fixture, workspaceRoot });
  expect(verified.reporting).toBeUndefined();
  const bytes = serializeWorkerContextPackageTrace(verified);
  expect(
    serializeWorkerContextPackageTrace(
      parseWorkerContextPackageTrace(
        JSON.parse(bytes),
        fixture.packageFiles.files.find((file) => file.path === 'package.json')!.bytes
      )
    )
  ).toBe(bytes);
  expect(
    Buffer.from(
      fixture.packageFiles.files.find((file) => file.path === 'instructions.md')!.bytes
    ).toString('utf8')
  ).toBe(workerRequestBytes);
});
