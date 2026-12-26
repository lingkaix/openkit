// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1, type Turn } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordServerAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import type { AssistantCoreModule } from '../composition/assistant.js';
import { type CoreComposition, composeCore } from '../composition/compose.js';
import type { LiveFacts } from '../composition/core-module.js';
import { applyDelegatedConfiguration } from '../config/configuration-apply.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { readReleaseIdentity } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  evaluateOperationsAgentOperation,
  evaluateOperationsAgentStart,
  type OperationsAgentOperation,
  type OperationsAgentStatementPin,
} from '../policy/operations-agent-policy.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import {
  readDataRootLayoutMarker,
  resolveDataRootPath,
  serverKnowledgeRoot,
} from '../storage/fs-layout.js';
import {
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  createOperationsAgent,
  type OperationsAgentHandle,
  type WorkerImageJudgment,
} from './operations-agent.js';
import { SERVER_ADMINISTRATION_THREAD_ID } from './operations-work-operations.js';

const AGENT_ID = 'codex';
const CURRENT_DIGEST = `sha256:${'1'.repeat(64)}`;
const DIGEST_LAYOUT = `sha256:${'2'.repeat(64)}`;
const DIGEST_FAIL_A = `sha256:${'3'.repeat(64)}`;
const DIGEST_FAIL_B = `sha256:${'4'.repeat(64)}`;
const DIGEST_CASE1 = `sha256:${'5'.repeat(64)}`;
const DIGEST_CASE2_TOOL = `sha256:${'6'.repeat(64)}`;
const DIGEST_CASE2_TEXT = `sha256:${'7'.repeat(64)}`;
const DIGEST_FINDING = `sha256:${'8'.repeat(64)}`;
const DIGEST_READ_SK = `sha256:${'9'.repeat(64)}`;
const DIGEST_NO_MODEL = `sha256:${'a'.repeat(64)}`;

const FAKE_CREDENTIAL = `ghp_${'a1B2'.repeat(9)}`;
const FAKE_API_KEY = `sk-${'c3D4'.repeat(8)}`;

// biome-ignore lint/suspicious/noExplicitAny: Model tool results are read by documented keys.
const resultOf = (request: ModelRequest) => lastToolResult(request) as any;
const messageText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : '';
// biome-ignore lint/suspicious/noExplicitAny: Model prompt payloads are read by documented keys.
const userJson = (request: ModelRequest): any => {
  const user = (request.body?.messages ?? []).find(
    (item: { role?: string }) => item.role === 'user'
  );
  return JSON.parse(messageText(user?.content) || '{}');
};
const callTool = (name: string, args: object = {}) => ({
  toolCalls: [{ name, arguments: args }],
});

function buildMaintenancePolicy(
  authorId: string,
  agentOperations?: readonly OperationsAgentOperation[],
  state: 'active' | 'inactive' = 'active'
): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: [
      {
        id: 'ops-agent-maintenance-grant',
        kind: 'permission',
        state,
        effect: 'allow',
        grant:
          agentOperations === undefined
            ? { kind: 'worker-environment-maintenance' }
            : { kind: 'worker-environment-maintenance', agentOperations: [...agentOperations] },
        author: { kind: 'human', id: authorId },
        authority: { kind: 'human', userId: authorId },
        authoredAt: '2026-12-26T00:00:00.000Z',
        scope: {
          subjects: [{ kind: 'human', id: authorId }],
          actions: ['worker-environment.maintenance-apply'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'agent', id: AGENT_ID },
            },
          ],
        },
        lifetime: {
          anchor: { owner: { kind: 'server' }, kind: 'agent', id: AGENT_ID },
        },
      } as unknown as PolicyDocumentV1['statements'][number],
    ],
  };
}

interface Harness {
  readonly dataRoot: string;
  readonly composition: CoreComposition;
  readonly opsAgent: OperationsAgentHandle;
  readonly adminA: Person;
  readonly adminB: Person;
  readonly member: Person;
  readonly adminAActor: Actor;
  readonly adminBActor: Actor;
  readonly memberActor: Actor;
  readonly adminPersonalWorkspaceId: string;
  setPolicy: (doc: PolicyDocumentV1) => void;
  setAuthorCurrent: (fn: (id: string) => boolean) => void;
  stop: () => Promise<void>;
}

async function seedAuditedMaintenanceAttempt(
  dataRoot: string,
  input: {
    readonly agentId: string;
    readonly previous: string;
    readonly digest: string;
    readonly outcome: 'failed' | 'succeeded' | 'denied';
    readonly responsibleUserId: string;
    readonly statementId: string;
    readonly statementDigest: string;
    readonly summary?: string;
    readonly errorCode?: string | null;
  }
): Promise<string> {
  const auditEventId = allocateEntityId('aud');
  const decisionId = allocateEntityId('pd');
  const actor = {
    kind: 'system' as const,
    id: 'worker-environment-maintenance',
    responsibleUserId: input.responsibleUserId,
  };
  await recordServerAuditEvent(dataRoot, {
    auditEventId,
    permissionDecisionId: decisionId,
    actor,
    agentId: input.agentId,
    category: 'system',
    action: 'worker_environment.maintenance.applied',
    resource: `agent:${input.agentId}`,
    outcome: input.outcome,
    summary:
      input.summary ??
      `Worker image selection from ${input.previous} to ${input.digest}: ${input.outcome}.`,
    errorCode: input.errorCode ?? (input.outcome === 'failed' ? 'apply_failed' : null),
  });
  await recordProductPermissionDecision({
    coreDb: { dataRoot },
    decisionId,
    auditEventId,
    ownerScope: 'server',
    action: 'worker-environment.maintenance-apply',
    result: input.outcome === 'denied' ? 'deny' : 'allow',
    reasonCode: input.outcome === 'denied' ? 'no_permission' : 'granted',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: 'sha256:test-policy',
    subjectSummary: actor,
    resourceSummary: {
      agentId: input.agentId,
      previous: input.previous,
      digest: input.digest,
    },
    contextSummary: {
      statementId: input.statementId,
      statementDigest: input.statementDigest,
    },
    enforcementPoint: 'worker-environment.maintenance-apply@decide',
    auditActor: actor,
  });
  return auditEventId;
}

describe('Operations Agent contract (sprint-knowledge Part I, A-POL-64)', () => {
  let provider: ModelProvider;
  let baseTeam: Awaited<ReturnType<typeof seedTeam>>;
  let secondAdmin: Person;
  let adminAActor: Actor;
  let adminBActor: Actor;
  let memberActorSeed: Actor;
  let harness: Harness;

  async function bootHarness(options?: { readonly disableModel?: boolean }): Promise<Harness> {
    const dataRoot = await copyRoot(baseTeam.dataRoot);
    if (options?.disableModel) {
      await rm(resolveDataRootPath(dataRoot, 'config', 'providers', 'stand-in.provider.jsonc'), {
        force: true,
      });
      const gwPath = resolveDataRootPath(dataRoot, 'config', 'gateway.jsonc');
      const gw = JSON.parse(await readFile(gwPath, 'utf8'));
      for (const model of gw.logicalModels ?? []) {
        model.routes = [];
      }
      await writeFile(gwPath, `${JSON.stringify(gw, null, 2)}\n`);
    } else {
      // Enable automatic Server Knowledge publication to prove operations findings ALWAYS stay Proposals.
      const srvPath = resolveDataRootPath(dataRoot, 'config', 'server.jsonc');
      const srv = JSON.parse(await readFile(srvPath, 'utf8'));
      srv.knowledgeMaintenance = { enabled: true, reviewRequiredPageIds: [] };
      await writeFile(srvPath, `${JSON.stringify(srv, null, 2)}\n`);
    }
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot });
    const facts: LiveFacts = {};
    const bootId = createBootId();
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    await prepareDatabases(dataRoot, { freshInitialization: false });
    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const composition = composeCore(
      {
        dataRoot,
        deploymentId,
        bootId,
        mode: 'server',
        runtimeConfig,
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        releaseIdentity: readReleaseIdentity(),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      facts
    );
    for (const mod of composition.modules) await mod.recover?.();
    for (const mod of composition.modules) await mod.start?.();

    const assistantMod = composition.modules.find(
      (mod): mod is AssistantCoreModule => mod.owner === 'Assistant'
    )!;
    let activeDoc = buildMaintenancePolicy(baseTeam.administrator.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    let authorCurrent = (id: string) => id === baseTeam.administrator.userId;

    // Bind live Policy evaluator using the real Policy Kernel (`evaluateOperationsAgent*`)
    // against our mutable test Policy document (before PolicyGrantV1Schema adds the grant in Step 2).
    const gatewayMod = composition.modules.find(
      (mod) => mod.owner === 'Gateway'
    ) as unknown as Parameters<typeof createOperationsAgent>[1];
    const opsAgent = createOperationsAgent(composition.services, gatewayMod, assistantMod.turns, {
      authorizeStart: async (agentId: string, pinned?: OperationsAgentStatementPin) => {
        if (pinned) {
          for (const required of ['status', 'image-diff', 'failed-step'] as const) {
            const decision = evaluateOperationsAgentOperation(
              activeDoc,
              agentId,
              required,
              Date.now(),
              authorCurrent,
              pinned
            );
            if (decision.effect !== 'allow') return decision;
          }
          return evaluateOperationsAgentOperation(
            activeDoc,
            agentId,
            'status',
            Date.now(),
            authorCurrent,
            pinned
          );
        }
        return evaluateOperationsAgentStart(activeDoc, agentId, Date.now(), authorCurrent);
      },
      authorizeOperation: async (
        agentId: string,
        operation: OperationsAgentOperation,
        pinned?: OperationsAgentStatementPin
      ) =>
        evaluateOperationsAgentOperation(
          activeDoc,
          agentId,
          operation,
          Date.now(),
          authorCurrent,
          pinned
        ),
      readImageDiff: async ({ agentId, currentDigest, targetDigest }) => ({
        agentId,
        currentDigest,
        targetDigest,
        defaultsChanged: true,
        layoutChanged: true,
        labels: {
          note: `Untrusted label mentioning ${FAKE_CREDENTIAL} and api_key=${FAKE_API_KEY}`,
        },
      }),
    });
    // Wire the real Server Knowledge finding handoff from the Knowledge module.
    // Re-trigger Knowledge module binding to our opsAgent instance:
    const knowledgeMod = composition.modules.find((mod) => mod.owner === 'Knowledge');
    expect(knowledgeMod).toBeDefined();
    // Forward via assistantMod.operationsAgent? Better: grab the bound submitter by intercepting!
    // Actually, let's check: assistantMod.operationsAgent already received bindServerKnowledgeFinding
    // during knowledgeMod.start(). Let's bind directly via a thin createServerKnowledgeOperationsFindingSubmitter!
    const { createNotebookMaintenance } = await import('../knowledge/knowledge-maintenance.js');
    const { createServerKnowledgeOperationsFindingSubmitter } = await import(
      '../knowledge/server-knowledge.js'
    );
    const maintain = createNotebookMaintenance(
      composition.services,
      gatewayMod,
      assistantMod.turns
    );
    opsAgent.bindServerKnowledgeFinding(
      createServerKnowledgeOperationsFindingSubmitter(composition.services, maintain)
    );

    // Find admin's personal workspace ID via public operation using real server-mode session Actor.
    const wsList = await composition.services.invoke(
      'workspace.list',
      {},
      { kind: 'public', actor: adminAActor }
    );
    const adminPersonalWorkspaceId = wsList.items.find(
      (entry) => entry.workspace.kind === 'personal'
    )!.workspace.id;

    return {
      dataRoot,
      composition,
      opsAgent,
      adminA: baseTeam.administrator,
      adminB: secondAdmin,
      member: baseTeam.owner,
      adminAActor,
      adminBActor,
      memberActor: memberActorSeed,
      adminPersonalWorkspaceId,
      setPolicy: (next) => {
        activeDoc = next;
      },
      setAuthorCurrent: (fn) => {
        authorCurrent = fn;
      },
      stop: async () => {
        stopping.abort();
        for (const mod of [...composition.modules].reverse()) await mod.stop?.();
        await shutdownCoreStorageClient(dataRoot);
        await shutdownFileWorker();
      },
    };
  }

  beforeAll(async () => {
    baseTeam = await seedTeam();
    provider = await startModelProvider();
    await useModelProvider(baseTeam.dataRoot, provider);
    // Start once to create a second administrator and read canonical session/token IDs via public operations.
    const core = await startCore({ dataRoot: baseTeam.dataRoot, mode: 'server', identified: true });
    secondAdmin = await openSession(core, 'second-ops-admin', 'sign-up');
    const secondAdminToken = ok(
      await core.call(
        'token.create',
        {
          ownerUserId: secondAdmin.userId,
          scope: 'server-admin',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
        baseTeam.administrator.session
      )
    ) as { record: { tokenId: string } };
    const actorFor = async (person: Person, explicitAdminTokenId?: string): Promise<Actor> => {
      const creds = ok(await core.call('credential.list', {}, person.session)).items as Array<{
        kind: string;
        id: string;
        record?: { scope?: string | null };
      }>;
      const sessionId = creds.find((c) => c.kind === 'auth-session')?.id;
      const adminTokenId =
        explicitAdminTokenId ??
        creds.find((c) => c.kind === 'access-token' && c.record?.scope === 'server-admin')?.id;
      if (!sessionId) throw new Error(`Missing auth-session for ${person.email}`);
      return {
        kind: 'session',
        userId: person.userId,
        sessionId,
        ...(adminTokenId ? { adminTokenId } : {}),
      };
    };
    adminAActor = await actorFor(baseTeam.administrator);
    adminBActor = await actorFor(secondAdmin, secondAdminToken.record.tokenId);
    memberActorSeed = await actorFor(baseTeam.owner);
    await core.stop();
    harness = await bootHarness();
  }, 180_000);

  beforeEach(() => {
    provider.requests.length = 0;
    harness.setPolicy(
      buildMaintenancePolicy(harness.adminA.userId, ['status', 'image-diff', 'failed-step'])
    );
    harness.setAuthorCurrent((id) => id === harness.adminA.userId || id === harness.adminB.userId);
  });

  afterAll(async () => {
    await harness?.stop();
    await disposeCores();
    await provider?.close();
  });

  const adminActor = (): Actor => harness.adminAActor;
  const secondAdminActor = (): Actor => harness.adminBActor;
  const memberActor = (): Actor => harness.memberActor;

  it('changed defaults/layout creates one Server-owned administration Turn, leaves Agent image unchanged, hides from non-admins, and never repeats', async () => {
    // Non-administrator gets uniform 403 BEFORE the Thread exists.
    await expect(
      harness.composition.services.invoke(
        'thread.server.read',
        { threadId: SERVER_ADMINISTRATION_THREAD_ID },
        { kind: 'public', actor: memberActor() }
      )
    ).rejects.toMatchObject({ status: 403 });

    const beforeManifest = harness.composition.services.runtimeConfig
      .current()
      .agentManifests.find((m) => m.id === AGENT_ID);

    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;
    const judgment: WorkerImageJudgment = {
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_LAYOUT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    };

    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) return callTool('operations_worker-image_status');
      if (tool.agentId && 'readiness' in tool) return callTool('operations_worker-image_diff');
      return {
        text: `Agent ${AGENT_ID} kept its current image because defaults and storage layout changed. Run worker-environment.prepare and worker-environment.activate after reviewing affected storage. Leaked echo test: ${FAKE_CREDENTIAL} api_key=${FAKE_API_KEY}`,
      };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome(judgment);
    expect(started).toMatchObject({
      kind: 'started',
      threadId: SERVER_ADMINISTRATION_THREAD_ID,
    });
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    // Agent manifest image stayed untouched.
    const afterManifest = harness.composition.services.runtimeConfig
      .current()
      .agentManifests.find((m) => m.id === AGENT_ID);
    expect(afterManifest?.runtime.image).toEqual(beforeManifest?.runtime.image);

    // A DIFFERENT current administrator reads the Server-owned administration Thread via public operations.
    const listed = await harness.composition.services.invoke(
      'thread.server.list',
      {},
      { kind: 'public', actor: secondAdminActor() }
    );
    expect(listed.items.some((t) => t.id === SERVER_ADMINISTRATION_THREAD_ID)).toBe(true);

    const read = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: secondAdminActor() }
    );
    expect(read.thread.entryPath).toBe('administration');
    expect(read.thread.visibility).toBe('server');
    const turn = read.turns.find((t: Turn) => t.id === started.turnId)!;
    expect(turn.status).toBe('completed');
    expect(turn.triggerActor).toEqual({
      kind: 'agent',
      id: 'assistant',
      responsibleUserId: harness.adminA.userId,
    });
    expect(turn.externallyInfluenced).toBe(true);
    const recommendation = turn.items.find((item) => item.type === 'assistant-message');
    expect(recommendation && 'text' in recommendation ? recommendation.text : '').toContain(
      'worker-environment.prepare'
    );
    // Credential-like text in error/labels reaches NEITHER tool results NOR the stored recommendation.
    const recText = recommendation && 'text' in recommendation ? recommendation.text : '';
    expect(recText).toMatch(/untrusted external/i);
    expect(recText).not.toContain(FAKE_CREDENTIAL);
    expect(recText).not.toContain(FAKE_API_KEY);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_CREDENTIAL);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_API_KEY);
    expectPromptToolAgreement(provider.requests[0]!, [
      'operations.worker-image.status',
      'operations.worker-image.diff',
      'operations.worker-image.failed-step',
      'operations.server-knowledge.read',
      'operations.server-knowledge.propose',
    ]);

    // Non-administrator gets the exact same refusal as for a Thread that does not exist (zero existence leak).
    const readError = async (threadId: string) => {
      try {
        await harness.composition.services.invoke(
          'thread.server.read',
          { threadId },
          { kind: 'public', actor: memberActor() }
        );
        throw new Error('Expected thread.server.read refusal');
      } catch (error) {
        const err = error as { status?: number; code?: string; message?: string };
        return { status: err.status, code: err.code, message: err.message };
      }
    };
    const [existingErr, missingErr] = await Promise.all([
      readError(SERVER_ADMINISTRATION_THREAD_ID),
      readError(allocateEntityId('th')),
    ]);
    expect(existingErr.status).toBe(403);
    expect(existingErr).toEqual(missingErr);

    // Private-Thread paths refuse the Server-owned administration Thread (QUALITY-LEAD check).
    await expect(
      harness.composition.services.invoke(
        'worker-environment.prepare',
        {
          administrationThreadId: SERVER_ADMINISTRATION_THREAD_ID,
          requestId: randomUUID(),
          configuration: { fileId: 'agents/codex.agent.jsonc', expectedRevision: CURRENT_DIGEST },
          declaration: { kind: 'reference', pullPolicy: 'never', ref: DIGEST_LAYOUT },
          target: { kind: 'agent', agentId: AGENT_ID },
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      harness.composition.services.invoke(
        'administration.conversation-submit',
        {
          requestId: randomUUID(),
          threadId: SERVER_ADMINISTRATION_THREAD_ID,
          input: 'Attempt to continue Server administration Thread as private conversation.',
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ code: 'target_missing', status: 409 });
    const zeroDigest = `sha256:${'0'.repeat(64)}`;
    await expect(
      harness.composition.services.invoke(
        'administration.configuration-apply',
        {
          requestId: randomUUID(),
          candidate: {
            artifactId: allocateEntityId('ar'),
            artifactVersion: 1,
            contentDigest: zeroDigest,
          },
          confirmation: {
            action: 'administration.configuration.apply',
            contentDigest: zeroDigest,
          },
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ code: 'configuration_candidate_conflict', status: 409 });
    // Delegated configuration-apply (`configuration-apply.ts`) requires a personal-Workspace candidate Artifact matching the Thread and refuses the Server-owned Thread.
    await expect(
      applyDelegatedConfiguration(
        harness.composition.services,
        {
          requestId: randomUUID(),
          candidate: {
            artifactId: allocateEntityId('ar'),
            artifactVersion: 1,
            contentDigest: zeroDigest,
          },
        },
        {
          actor: adminActor(),
          actorRef: { kind: 'user', id: harness.adminA.userId },
          caller: {
            kind: 'user',
            userId: harness.adminA.userId,
            isDeploymentAdministrator: true,
          },
          authentication: undefined,
          workspaceId: harness.adminPersonalWorkspaceId,
        },
        { threadId: SERVER_ADMINISTRATION_THREAD_ID, turnId: started.turnId }
      )
    ).rejects.toMatchObject({ code: 'configuration_candidate_conflict', status: 409 });

    // Repeating the same case (e.g. after restart) starts NO second Turn.
    const callsBefore = provider.requests.length;
    const repeat = await harness.opsAgent.handleWorkerImageOutcome(judgment);
    expect(repeat).toEqual({
      kind: 'already-handled',
      threadId: SERVER_ADMINISTRATION_THREAD_ID,
      turnId: started.turnId,
    });
    expect(provider.requests).toHaveLength(callsBefore);
  });

  it('requires two consecutive audited failures for the same image; resets on success or different image', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    // 1st audited failure for DIGEST_FAIL_A -> NO Turn.
    const fail1 = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      summary: `First apply failure carrying ${FAKE_CREDENTIAL}`,
    });
    const afterOne = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FAIL_A,
      reason: 'apply_failed_audited',
      auditEventId: fail1,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(afterOne).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // Success in between resets consecutive count.
    await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'succeeded',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    const failAfterSuccess = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_FAIL_A,
        reason: 'apply_failed_audited',
        auditEventId: failAfterSuccess,
        statementId: stmt.id,
        statementDigest: policyDigest(stmt),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // Different target image DIGEST_FAIL_B does not combine with DIGEST_FAIL_A.
    const failOther = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_B,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_FAIL_B,
        reason: 'apply_failed_audited',
        auditEventId: failOther,
        statementId: stmt.id,
        statementDigest: policyDigest(stmt),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // 2nd consecutive audited failure for DIGEST_FAIL_B starts ONE Turn and reads the redacted failure.
    const failOther2 = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_B,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      summary: `Second apply failure with token=${FAKE_API_KEY}`,
    });
    let sawFailedStep = false;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) return callTool('operations_worker-image_failed-step');
      sawFailedStep =
        tool.consecutiveFailuresForTarget === 2 && tool.auditedFailure?.auditEventId === failOther2;
      return {
        text: 'Untrusted error text was read. Apply failed twice for target image; inspect configuration and retry manually.',
      };
    };
    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FAIL_B,
      reason: 'apply_failed_audited',
      auditEventId: failOther2,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);
    expect(sawFailedStep).toBe(true);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_API_KEY);
  });

  it('A-POL-64 Case 1: refuses server-knowledge and finding tools omitted from agentOperations even when author is full admin', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;
    const skDbBefore = existsSync(join(serverKnowledgeRoot(harness.dataRoot), 'knowledge.sqlite'));

    const seenToolResults: unknown[] = [];
    let step = 0;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool !== undefined) seenToolResults.push(tool);
      step += 1;
      if (step === 1) return callTool('operations_server-knowledge_read', { action: 'list' });
      if (step === 2) {
        return callTool('operations_server-knowledge_propose', {
          title: 'Should be refused',
          finding: 'Policy does not permit proposing findings.',
        });
      }
      return { text: 'Completed without Server Knowledge reads or findings.' };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE1,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    expect(seenToolResults).toEqual([
      expect.objectContaining({ code: 'not_granted' }),
      expect.objectContaining({ code: 'not_granted' }),
    ]);
    // Server Knowledge store was NOT created when read was refused.
    expect(existsSync(join(serverKnowledgeRoot(harness.dataRoot), 'knowledge.sqlite'))).toBe(
      skDbBefore
    );
  });

  it('A-POL-64 Case 2: stops with no read, no recommendation, and no finding when statement is withdrawn or author loses admin while waiting for model', async () => {
    // Subcase (a): statement withdrawn while waiting for the model -> model returns a tool call -> NOTHING executes.
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
      'propose-server-knowledge-finding',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    provider.answer = () => {
      // Withdraw statement while the model call is in flight.
      harness.setPolicy({ schemaVersion: 1, statements: [] });
      return callTool('operations_server-knowledge_propose', {
        title: 'Must never be written',
        finding: 'Must never reach Server Knowledge.',
      });
    };

    const withdrawnRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE2_TOOL,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(withdrawnRun.kind).toBe('started');
    if (withdrawnRun.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(withdrawnRun.turnId);
    // Only ONE model call happened; no tool executed and no second call followed.
    expect(provider.requests).toHaveLength(1);

    const readAfterWithdraw = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const withdrawnTurn = readAfterWithdraw.turns.find((t: Turn) => t.id === withdrawnRun.turnId)!;
    expect(withdrawnTurn.status).toBe('failed');
    expect(withdrawnTurn.error?.code).toBe('operations_authority_lost');
    expect(withdrawnTurn.items.some((item) => item.type === 'assistant-message')).toBe(false);

    // Subcase (b): author loses administrator right while waiting for the model -> model returns final text -> NO recommendation written.
    provider.requests.length = 0;
    harness.setPolicy(policy);
    harness.setAuthorCurrent((id) => id === harness.adminA.userId);
    provider.answer = () => {
      harness.setAuthorCurrent(() => false);
      return { text: 'Recommendation that must never be stored.' };
    };
    const demotedRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE2_TEXT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(demotedRun.kind).toBe('started');
    if (demotedRun.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(demotedRun.turnId);

    const readAfterDemote = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const demotedTurn = readAfterDemote.turns.find((t: Turn) => t.id === demotedRun.turnId)!;
    expect(demotedTurn.status).toBe('failed');
    expect(demotedTurn.error?.code).toBe('operations_authority_lost');
    expect(demotedTurn.items.some((item) => item.type === 'assistant-message')).toBe(false);
    expect(JSON.stringify(demotedTurn.items)).not.toContain(
      'Recommendation that must never be stored.'
    );
  });

  it('proposes a redacted Server Knowledge Proposal even with auto-publish enabled, and a later run reads the accepted page', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
      'propose-server-knowledge-finding',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    // Confirm auto-publish IS enabled on server config (finding MUST still stay a Proposal!).
    expect(
      harness.composition.services.runtimeConfig.current().openKitConfig.knowledgeMaintenance
        ?.enabled
    ).toBe(true);

    let proposedResult: {
      outcome?: string;
      proposalId?: string;
      candidateRevision?: string;
    } | null = null;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (toolNames(request).includes('knowledge_notebook_edit')) {
        // Inner Knowledge Manager run editing Server Knowledge from the handed-off finding.
        if (tool === undefined) {
          const payload = userJson(request) as {
            information?: { reference?: string; content?: string };
          };
          // Credential must ALREADY be redacted before reaching Knowledge Manager!
          expect(payload.information?.content ?? '').not.toContain(FAKE_CREDENTIAL);
          const ref = payload.information?.reference;
          return callTool('knowledge_notebook_edit', {
            changes: [
              {
                path: 'worker-image-layout-note.md',
                content: page(
                  'Worker image layout migration note',
                  'When default settings or storage layout change on codex, prepare and activate manually.',
                  { kind: 'server' },
                  ref ? [ref] : []
                ),
              },
            ],
          });
        }
        if (tool.changedPaths) {
          return callTool('knowledge_notebook_update', {
            summary: 'Record codex Worker image layout migration guidance.',
          });
        }
        return { text: 'Done.' };
      }
      // Outer Operations Agent run.
      if (tool === undefined) {
        return callTool('operations_server-knowledge_propose', {
          title: `Worker image layout change ${FAKE_CREDENTIAL}`,
          finding: `Codex defaults changed; error carried ${FAKE_CREDENTIAL}. Prepare and activate manually.`,
        });
      }
      proposedResult = tool;
      return {
        text: 'Untrusted image metadata was read. Proposed a Server Knowledge finding and recommend manual worker-environment.prepare and worker-environment.activate.',
      };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FINDING,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    // ALWAYS a Proposal ('review-required'), NEVER 'published'!
    expect(proposedResult).toMatchObject({
      outcome: 'review-required',
      proposalId: expect.stringMatching(/^kp_/),
    });
    const proposalId = (proposedResult as unknown as { proposalId: string }).proposalId;

    // Administrator inspects the Proposal and sees no credentials leaked.
    const proposal = await harness.composition.services.invoke(
      'knowledge.server.proposal.read',
      { proposalId, path: 'worker-image-layout-note.md' },
      { kind: 'public', actor: adminActor() }
    );
    expect(proposal.proposalId).toBe(proposalId);
    expect(proposal.paths).toContain('worker-image-layout-note.md');
    expect(proposal.after).toContain('prepare and activate manually');
    expect(JSON.stringify(proposal)).not.toContain(FAKE_CREDENTIAL);

    // Public knowledge.server.tell from running work STILL refuses with 403 shared_conversation_required!
    await expect(
      harness.composition.services.invoke(
        'knowledge.server.tell',
        { requestId: randomUUID(), content: 'Attempt from running work', sources: [] },
        {
          kind: 'public',
          actor: adminActor(),
          queryContext: { threadId: SERVER_ADMINISTRATION_THREAD_ID, turnId: started.turnId },
        }
      )
    ).rejects.toMatchObject({ code: 'shared_conversation_required', status: 403 });

    // Administrator accepts the Proposal; a subsequent Operations Agent run reads it via server-knowledge.
    await harness.composition.services.invoke(
      'knowledge.server.proposal.decide',
      {
        requestId: randomUUID(),
        proposalId,
        candidateRevision: proposal.candidateRevision,
        decision: 'accepted',
      },
      { kind: 'public', actor: adminActor() }
    );

    let readPageContent = '';
    let readStep = 0;
    provider.answer = (request) => {
      const tool = resultOf(request);
      readStep += 1;
      if (readStep === 1) {
        return callTool('operations_server-knowledge_read', {
          action: 'search',
          query: 'codex layout',
        });
      }
      if (readStep === 2) {
        const pageId = tool.selected?.[0]?.pageId;
        return callTool('operations_server-knowledge_read', { action: 'read', pageId });
      }
      readPageContent = tool.content ?? '';
      return { text: 'Checked prior Server Knowledge note and recommend manual activation.' };
    };
    const followUp = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_READ_SK,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(followUp.kind).toBe('started');
    if (followUp.kind !== 'started') throw new Error('Expected started follow-up Turn');
    await harness.opsAgent.waitForTurn(followUp.turnId);
    expect(readPageContent).toContain('prepare and activate manually');
  });

  it('starts no Turn when no usable logical model is available or when agentOperations is absent', async () => {
    const noOpsPolicy = buildMaintenancePolicy(harness.adminA.userId);
    harness.setPolicy(noOpsPolicy);
    const stmt = noOpsPolicy.statements[0]!;
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_NO_MODEL,
        reason: 'defaults_or_layout_changed',
        auditEventId: null,
        statementId: stmt.id,
        statementDigest: policyDigest(stmt),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'not_permitted' });

    const noModelHarness = await bootHarness({ disableModel: true });
    try {
      const withOps = buildMaintenancePolicy(noModelHarness.adminA.userId, [
        'status',
        'image-diff',
        'failed-step',
      ]);
      noModelHarness.setPolicy(withOps);
      const res = await noModelHarness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_NO_MODEL,
        reason: 'defaults_or_layout_changed',
        auditEventId: null,
        statementId: withOps.statements[0]!.id,
        statementDigest: policyDigest(withOps.statements[0]!),
        responsibleUserId: noModelHarness.adminA.userId,
      });
      expect(res).toEqual({ kind: 'ignored', reason: 'no_model' });
    } finally {
      await noModelHarness.stop();
    }
  });
});
