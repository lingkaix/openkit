/**
 * Contract witnesses for `work.peer.list` and `work.peer.read` (`openkit-work-peers.ts`).
 *
 * Proves per-call live Agent-scoped `thread.read` authorization:
 * - Co-resident authorized peers see each other via opaque Turn-scoped handles and read newest-first
 *   product Turns and Items with pagination.
 * - Private Threads of another user and Threads closed to the calling Agent by Workspace Policy are
 *   completely omitted from `work.peer.list` (no handle, id, runtime, title, or count) and return
 *   `peer_not_found` (404) from `work.peer.read` so existence cannot be probed.
 * - Mid-Turn Policy revocation immediately hides the peer on the very next call.
 *
 * Anchors:
 * - docs/core/sandbox.md (A-SBX-15, A-SBX-19, A-SBX-50)
 * - docs/decisions/20261225-worker_peer_tools_return_with_shared_sandbox.md
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreServices } from '../composition/core-module.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { OperationError } from '../operation-error.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import {
  listOpenExecutionSandboxesOffMain,
  mutateExecutionSandboxLifecycleOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { createWorkPeerTools } from '../runtime/openkit-work-peers.js';
import { mutateWorkerBackendSessionOffMain } from '../runtime/worker-backend-session-storage-ops.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import type { CallingWorker, ToolUse } from '../runtime/worker-tool-server.js';
import { storeServerSettingsInTx } from '../test-support/server-settings.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { openWorkspaceDbBesideCore } from './test-support/databases-beside-core.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { publishFixtureWorkspacePolicy } from './test-support/workspace-restore-policy.js';
import { recordNanoHostDatabase } from './user-database.js';

const BASE_TIME = '2026-12-25T12:00:00.000Z';
const PHYSICAL_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000003';
const RECEIPT_STORE_ID = '2'.repeat(64);
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const COMPAT_KEY = `compat-v2:${'c'.repeat(64)}`;
const SHARING_GROUP = `sharing-v1:token:${'d'.repeat(64)}`;
const EXPOSURE_DIGEST = `sha256:${'e'.repeat(64)}`;
const LAUNCH_SPEC_DIGEST = `sha256:${'f'.repeat(64)}`;

const BASE_LAYOUT: WorkerStorageLayout = {
  family: null,
  version: null,
  platform: { os: 'linux', architecture: 'x86_64' },
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  targets: [{ target: '/workspace' }],
};

function seedActiveUser(coreDb: Database.Database, userId: string): void {
  coreDb
    .prepare(
      `INSERT OR REPLACE INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`
    )
    .run(userId, `User ${userId}`, `${userId}@example.invalid`);
}

function seedAccessToken(
  coreDb: Database.Database,
  input: { readonly tokenId: string; readonly ownerUserId: string; readonly workspaceId: string }
): void {
  coreDb
    .prepare(
      `INSERT INTO openkit_access_tokens (
         token_id, token_hash, owner_user_id, scope,
         status, issued_at, expires_at, schema_version
       ) VALUES (?, ?, ?, 'workspace', 'active', ?, '2099-12-31T00:00:00.000Z', 1)`
    )
    .run(input.tokenId, sha256Hex(`tok-${input.tokenId}`), input.ownerUserId, BASE_TIME);
  coreDb
    .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
    .run(input.tokenId, input.workspaceId);
}

function makeAep(input: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly adapter: 'codex' | 'pi';
}): AgentEnvironmentPackage {
  return AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: `aepkg_${input.agentId}`,
    snapshotId: input.packageSnapshotId,
    createdAt: BASE_TIME,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      launchId: input.launchId,
      requestId: `req_${input.turnId}`,
      triggerActor: { kind: 'user', id: input.userId },
    },
    agent: {
      agentId: input.agentId,
      profileId: null,
      displayName: `Agent ${input.agentId}`,
      runtimeKind: input.adapter,
      runtimeVersion: input.adapter === 'codex' ? '0.180.0' : '1.11.0',
      instructions: [],
      capabilityRequests: [],
    },
    runtime: {
      image: { kind: 'reference', ref: `fixture@${IMAGE_DIGEST}`, pullPolicy: 'never' },
      binaries: [{ id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' }],
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: '/workspace',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
      session: { reuse: 'never', resumeHandleRef: null },
    },
    workspace: { root: '/workspace', inputs: [], generatedFiles: [], outputs: [] },
    supply: { skills: [], mcpServers: [], services: [] },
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
        root: '/openkit/threads',
        eventsPath: '/openkit/threads/events.jsonl',
        itemsPath: '/openkit/threads/items.jsonl',
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: { events: 'batch', artifacts: 'batch', heartbeats: true, logs: 'summary-only' },
      events: ['worker.ready', 'turn.started', 'turn.completed'],
      adapter: { kind: 'openkit-worker-shim', targetRuntime: input.adapter },
    },
    capabilities: { protocol: 'openkit-worker-capability-v1', mode: 'disabled', routes: [] },
    credentials: { declarations: [] },
    vault: { grants: [], references: [] },
    policy: {
      snapshotId: `pol_${input.packageSnapshotId}`,
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { allowedProviderInstanceIds: ['openkit-gateway'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      preferredLogicalModelId: 'smart',
      routes: [
        {
          id: 'smart',
          providerInstanceId: 'openkit-gateway',
          model: 'smart',
          endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
          credentialVisibility: 'placeholder',
        },
      ],
    },
    resources: {},
    observability: {
      captureCoverage: { scope: 'server', value: 'off' },
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: { collectBackendLogs: false, collectSessionFiles: false },
    },
    backend: {
      preferred: 'openshell',
      allowedKinds: ['openshell'],
      requiredCapabilities: [],
      degrade: { allowHostMode: false, allowMissingAudit: false },
    },
  });
}

describe('work.peer.list and work.peer.read contract (per-call Agent-scoped thread.read)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    await shutdownAllCoreStorageClients();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('lists and reads authorized co-resident peers, completely omits private or Agent-Policy-denied Threads, and enforces mid-Turn Policy revocation on the very next call', async () => {
    const userA = allocateEntityId('usr');
    const userOther = allocateEntityId('usr');
    const fixture = createStorageFixture([userA, userOther]);
    cleanups.push(() => fixture.close());
    seedActiveUser(fixture.core, userA);
    seedActiveUser(fixture.core, userOther);
    const tokA = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId: tokA,
      ownerUserId: userA,
      workspaceId: fixture.workspaceId,
    });

    // Attach nanohost.sqlite at latest migration (0003).
    const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
    mkdirSync(dirname(nhPath), { recursive: true });
    const nh = new Database(nhPath);
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.close();
    recordNanoHostDatabase(fixture.core);
    const scope = { kind: 'workspace', workspaceId: fixture.workspaceId } as const;
    controlStoreFor(fixture.core).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
      storeServerSettingsInTx(tx);
    });
    const initial = controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, scope)
    );
    expect(initial.document.statements).toEqual([]);

    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const threadA = allocateEntityId('th');
    const threadB = allocateEntityId('th');
    const threadPrivate = allocateEntityId('th');
    const threadOtherSbx = allocateEntityId('th');

    for (const [id, name, visibility, privateOwnerUserId] of [
      [threadA, 'Thread A (Caller)', 'workspace', null],
      [threadB, 'Thread B (Authorized Peer)', 'workspace', null],
      [threadPrivate, 'Secret Private Thread', 'private', userOther],
      [threadOtherSbx, 'Thread In Another Sandbox', 'workspace', null],
    ] as const) {
      await createThread(history, {
        id,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name,
        preview: name,
        visibility,
        ...(privateOwnerUserId ? { privateOwnerUserId } : {}),
        createdAt: BASE_TIME,
        updatedAt: BASE_TIME,
        status: 'active',
        entryPath: 'conversation',
      } as never);
    }

    // Seed two Turns + Items on Thread B (so pagination + newest-first ordering are proved!).
    const turnBOld = allocateEntityId('tu');
    const turnBCurrent = allocateEntityId('tu');
    await createTurn(history, {
      turn: {
        id: turnBOld,
        threadId: threadB,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        agentId: 'agent_pi',
        agentProfileId: 'default',
        configVersion: null,
        error: null,
        triggerActor: { kind: 'user', id: userA },
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Older peer prompt',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    await recordTurn(history, turnBOld, {
      items: [
        {
          id: allocateEntityId('it'),
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId: threadB,
          turnId: turnBOld,
          type: 'user-message',
          actor: { kind: 'user', id: userA },
          text: 'Older peer prompt',
          status: 'completed',
          createdAt: '2026-12-25T11:55:00.000Z',
          completedAt: '2026-12-25T11:55:00.000Z',
        },
        {
          id: allocateEntityId('it'),
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId: threadB,
          turnId: turnBOld,
          type: 'assistant-message',
          status: 'completed',
          text: 'Older peer answer',
          createdAt: '2026-12-25T11:55:30.000Z',
          completedAt: '2026-12-25T11:55:30.000Z',
        },
      ],
    });
    await endTurn(history, turnBOld, {
      outcome: 'completed',
      completedAt: '2026-12-25T11:56:00.000Z',
    });

    const seedAdmittedTurn = async (opts: {
      readonly threadId: string;
      readonly turnId?: string;
      readonly userId: string;
      readonly agentId: string;
      readonly adapter: 'codex' | 'pi';
      readonly text: string;
    }) => {
      const turnId = opts.turnId ?? allocateEntityId('tu');
      const launchId = allocateEntityId('launch');
      const attemptId = allocateEntityId('attempt');
      const packageSnapshotId = `aep_${turnId}`;
      const queueEntryId = `qent_${turnId}`;
      await createTurn(history, {
        turn: {
          id: turnId,
          threadId: opts.threadId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          agentId: opts.agentId,
          agentProfileId: 'default',
          configVersion: null,
          error: null,
          triggerActor: { kind: 'user', id: opts.userId },
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: opts.text,
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });
      await recordTurn(history, turnId, {
        items: [
          {
            id: allocateEntityId('it'),
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            threadId: opts.threadId,
            turnId,
            type: 'user-message',
            actor: { kind: 'user', id: opts.userId },
            text: opts.text,
            status: 'completed',
            createdAt: BASE_TIME,
            completedAt: BASE_TIME,
          },
        ],
      });
      fixture.core
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
             server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json,
             workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id,
             enqueued_at, status, schema_version
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', 1)`
        )
        .run(
          'nanohost',
          sha256Hex(`input-${turnId}`),
          queueEntryId,
          `req_${turnId}`,
          JSON.stringify({ kind: 'user', id: opts.userId }),
          JSON.stringify({ kind: 'token', id: tokA }),
          '/workspace',
          JSON.stringify([{ id: 'root', path: '/workspace', access: 'read-write' }]),
          fixture.workspaceId,
          opts.threadId,
          turnId,
          workerInputId(turnId),
          sha256Hex(`digest-${turnId}`),
          opts.agentId,
          BASE_TIME
        );
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, phase, disposition, deadline, created_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'accepted', ?, ?, 1)`
        )
        .run(
          attemptId,
          queueEntryId,
          fixture.workspaceId,
          opts.threadId,
          turnId,
          launchId,
          packageSnapshotId,
          '2099-01-01T00:00:00.000Z',
          BASE_TIME
        );
      return {
        threadId: opts.threadId,
        turnId,
        launchId,
        attemptId,
        packageSnapshotId,
        userId: opts.userId,
        agentId: opts.agentId,
        adapter: opts.adapter,
        aep: makeAep({
          workspaceId: fixture.workspaceId,
          threadId: opts.threadId,
          turnId,
          launchId,
          packageSnapshotId,
          userId: opts.userId,
          agentId: opts.agentId,
          adapter: opts.adapter,
        }),
      };
    };

    const workerA = await seedAdmittedTurn({
      threadId: threadA,
      userId: userA,
      agentId: 'agent_codex_host',
      adapter: 'codex',
      text: 'Caller prompt',
    });
    const workerB = await seedAdmittedTurn({
      threadId: threadB,
      turnId: turnBCurrent,
      userId: userA,
      agentId: 'agent_pi',
      adapter: 'pi',
      text: 'Newest peer prompt',
    });
    const workerPrivate = await seedAdmittedTurn({
      threadId: threadPrivate,
      userId: userOther,
      agentId: 'agent_pi',
      adapter: 'pi',
      text: 'Top secret prompt',
    });
    const workerOtherSbx = await seedAdmittedTurn({
      threadId: threadOtherSbx,
      userId: userA,
      agentId: 'agent_pi',
      adapter: 'pi',
      text: 'Other sandbox prompt',
    });

    // Bring Host online and create Sandbox 1 (A, B, and a private-Thread row for defense-in-depth proof)
    // plus Sandbox 2 (workerOtherSbx).
    const targetId = 'nh_peers';
    await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_peers',
      observedAt: BASE_TIME,
    });
    await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
      kind: 'ready',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_peers',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      slotCount: 2,
      freshEmpty: true,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      hostSequence: 1,
      observedAt: BASE_TIME,
    });

    const createReadySandbox = async (creator: typeof workerA, sbxSuffix: string) => {
      const sandboxRuntimeId = allocateEntityId('sbxi');
      const sandboxBindingRef = `sbind_${sandboxRuntimeId}`;
      const storageRef = allocateEntityId('wst');
      const createRequestId = `creq_${sbxSuffix}`;
      const c1 = prepareWorkerStorageContributor(
        { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
        {
          workspaceId: fixture.workspaceId,
          threadId: creator.threadId,
          responsibleUserId: creator.userId,
          layout: BASE_LAYOUT,
          purpose: 'work',
        },
        BASE_TIME,
        1
      );
      const reserved = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'create-and-reserve',
        storageRef,
        expectedRevision: 1,
        deploymentId: 'dep_peers',
        runtimeTargetId: targetId,
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: creator.userId,
        threadId: creator.threadId,
        launchId: creator.launchId,
        sandboxBindingRef,
        purpose: 'work',
        authorizedContributorRefs: [c1.contributorRef],
        hostStoreId: RECEIPT_STORE_ID,
        sandboxAllocation: {
          sandboxRuntimeId,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: `sibind_${sbxSuffix}`,
          sandboxCompatibilityKey: COMPAT_KEY,
          originPhysicalEpoch: PHYSICAL_EPOCH,
          imageDigest: IMAGE_DIGEST,
          environmentClass: 'default',
          maxOpenSessions: 8,
          maxHarnesses: 4,
          maxActiveTurns: 4,
          createRequestId,
          allocDeadlineAt: '2099-01-01T00:00:00.000Z',
        },
      });
      const storage = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'activate',
        storageRef,
        expectedRevision: reserved.revision,
        attachmentGeneration: reserved.attachmentGeneration,
        sandboxBindingRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        createOriginPhysicalEpoch: PHYSICAL_EPOCH,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'sandbox-ready',
        sandboxRuntimeId,
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
        createRequestId,
      });
      return { sandboxRuntimeId, sandboxBindingRef, storage };
    };

    const sbx1 = await createReadySandbox(workerA, 'shared_1');
    const sbx2 = await createReadySandbox(workerOtherSbx, 'other_2');

    // Join workerA and workerB into sbx1 through the normal lifecycle API, and workerOtherSbx into sbx2.
    const joinNormal = async (
      sbx: typeof sbx1,
      w: typeof workerA,
      pid: string,
      hid: string,
      hnd: string,
      expectedRev: number,
      workSlotRef: string
    ) => {
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'materializing',
        attemptId: w.attemptId,
        identity: {
          launchId: w.launchId,
          backendKind: 'openshell',
          backendSessionId: sbx.sandboxRuntimeId,
          deploymentId: 'dep_peers',
          packageSnapshotId: w.packageSnapshotId,
          runtimeTargetId: targetId,
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${w.packageSnapshotId}`,
          transientProviderInstanceId: null,
        },
        backendVersion: '1.0.0',
        backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
        lineage: { workspaceId: fixture.workspaceId, threadId: w.threadId, turnId: w.turnId },
        sandboxBindingRef: sbx.sandboxBindingRef,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: w.threadId,
        turnId: w.turnId,
        attemptId: w.attemptId,
        launchId: w.launchId,
        agentId: w.agentId,
        principalId: w.userId,
        adapterId: w.adapter,
        adapterVersion: w.adapter === 'codex' ? '0.180.0' : '1.11.0',
        runtimeFamily: w.adapter,
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storage.storageRef,
        attachmentGeneration: sbx.storage.attachmentGeneration,
        workSlotRef,
        harnessInstanceId: hid,
        harnessHandleId: hnd,
        participantId: pid,
        sharing: {
          expectedMembershipRevision: expectedRev,
          expectedCompatibilityKey: COMPAT_KEY,
          sharingGroup: SHARING_GROUP,
          exposureDigest: EXPOSURE_DIGEST,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      });
    };

    const slotA = sbx1.storage.contributors[0]!.workSlotRef;
    await joinNormal(sbx1, workerA, 'sp_a', 'h_a', 'hnd_a', 1, slotA);
    const prepB = prepareWorkerStorageContributor(
      sbx1.storage,
      {
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: userA,
        threadId: threadB,
        purpose: 'work',
      },
      BASE_TIME,
      sbx1.storage.attachmentGeneration
    );
    const updatedSbx1Storage = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'admit-contributor',
      storageRef: sbx1.storage.storageRef,
      expectedRevision: sbx1.storage.revision,
      workspaceId: fixture.workspaceId,
      layout: BASE_LAYOUT,
      responsibleUserId: userA,
      threadId: threadB,
      purpose: 'work',
      authorizedContributorRefs: [
        ...sbx1.storage.contributors.map((c) => c.contributorRef),
        prepB.contributorRef,
      ],
    });
    const slotB = updatedSbx1Storage.contributors.find((c) => c.threadId === threadB)!.workSlotRef;
    const revAfterA = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx1.sandboxRuntimeId
    )!.membershipRevision;
    await joinNormal(sbx1, workerB, 'sp_b', 'h_b', 'hnd_b', revAfterA, slotB);
    await joinNormal(
      sbx2,
      workerOtherSbx,
      'sp_other',
      'h_other',
      'hnd_other',
      1,
      sbx2.storage.contributors[0]!.workSlotRef
    );

    // Defense-in-depth: also place a co-resident row for another user's private Thread directly in
    // nanohost.sqlite to prove work.peer.list/read NEVER leaks a private Thread even if co-resident!
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const nhSeedPriv = new Database(nhPath);
    try {
      nhSeedPriv
        .prepare(
          `INSERT INTO harness_instance_records (
             schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
             harness_compatibility_key, runtime_family, adapter_id, adapter_version,
             protocol_version, capabilities_json, max_open_sessions, max_active_turns,
             open_session_count, active_turn_count, lifecycle_state, drain_state,
             next_sequence, operation_state, created_at, updated_at
           ) VALUES (1, 'h_priv', ?, 'hbind_priv', 'compat_priv', 'pi', 'pi', '1.11.0',
                     1, '{}', 2, 1, 1, 1, 'ready', 'accepting', 1, 'idle', ?, ?)`
        )
        .run(sbx1.sandboxRuntimeId, BASE_TIME, BASE_TIME);
      nhSeedPriv
        .prepare(
          `INSERT INTO harness_handles (
             schema_version, harness_handle_id, harness_instance_id, launch_id,
             workspace_id, thread_id, binding_compatibility_key, effective_setup_generation,
             native_handle_state, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
           ) VALUES (1, 'hnd_priv', 'h_priv', ?, ?, ?, 'compat_priv', 1, 'pending', 1, 'clean', ?, ?, ?)`
        )
        .run(
          workerPrivate.launchId,
          fixture.workspaceId,
          threadPrivate,
          BASE_TIME,
          BASE_TIME,
          IMAGE_DIGEST
        );
      nhSeedPriv
        .prepare(
          `INSERT INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, volume_id, volume_generation, storage_ref, attachment_generation,
             work_slot_ref, harness_handle_id, harness_instance_id, state, harness_sequence,
             schema_version
           ) VALUES (?, 1, ?, ?, 'sp_priv', 'agent_pi', ?, ?, ?, 1, ?, 'worker', ?, ?, '2',
                     'pg_priv', ?, ?, 'place_priv', ?, NULL, NULL, NULL, NULL,
                     NULL, 'hnd_priv', 'h_priv', 'claimed', 1, 1)`
        )
        .run(
          fixture.workspaceId,
          sbx1.sandboxRuntimeId,
          sbx1.sandboxRuntimeId,
          threadPrivate,
          workerPrivate.turnId,
          workerPrivate.attemptId,
          userOther,
          SHARING_GROUP,
          EXPOSURE_DIGEST,
          workerPrivate.launchId,
          LAUNCH_SPEC_DIGEST,
          workerPrivate.attemptId
        );
    } finally {
      nhSeedPriv.close();
    }

    const services = {
      dataRoot: fixture.dataRoot,
      runtimeConfig: {
        current: () => ({
          openKitConfig: { schemaVersion: 1 },
          workspaceConfigs: [
            {
              workspaceId: fixture.workspaceId,
              workspaceRoot: `/tmp/${fixture.workspaceId}`,
              config: {
                schemaVersion: 1,
                workspace: {
                  id: fixture.workspaceId,
                  name: 'Peer WS',
                },
              },
            },
          ],
        }),
      } as unknown as RuntimeConfigManager,
    } as unknown as CoreServices;

    const peerTools = createWorkPeerTools(services);
    const callingA: CallingWorker = {
      environment: workerA.aep,
      userId: userA,
      caller: { kind: 'user', userId: userA, isDeploymentAdministrator: false },
    };
    const useA: ToolUse = {
      signal: new AbortController().signal,
      authorize: async () => callingA,
      approvedBy: null,
      turnMayBeOver: false,
    };

    // 1. work.peer.list returns ONLY authorized co-resident Thread B — private Thread & other Sandbox
    // are completely absent (no handle, id, runtime, title, or count!).
    const list1 = (await peerTools.list(callingA, {}, useA).run('call_list_1')) as {
      peers: Array<{
        handle: string;
        agentId: string;
        runtime: string;
        title: string;
        activeTurn: boolean;
      }>;
    };
    expect(list1.peers).toHaveLength(1);
    expect(list1.peers[0]).toMatchObject({
      agentId: 'agent_pi',
      runtime: 'pi',
      title: 'Thread B (Authorized Peer)',
      activeTurn: true,
    });
    expect(list1.peers[0]!.handle).toMatch(/^peer_[A-Za-z0-9_-]+$/u);
    expect(JSON.stringify(list1)).not.toContain('Secret Private Thread');
    expect(JSON.stringify(list1)).not.toContain(threadPrivate);
    expect(JSON.stringify(list1)).not.toContain(threadOtherSbx);

    // 2. work.peer.read returns newest-first product Turns & Items with cursor pagination!
    const peerHandleB = list1.peers[0]!.handle;
    const readPage1 = (await peerTools
      .read(callingA, { handle: peerHandleB, cursor: '0', limit: 1 }, useA)
      .run('call_read_1')) as {
      turns: Array<{ id: string; status: string }>;
      items: Array<{ type: string; text?: string }>;
      nextCursor: string | null;
    };
    expect(readPage1.turns).toHaveLength(1);
    expect(readPage1.turns[0]!.id).toBe(turnBCurrent);
    expect(readPage1.items).toHaveLength(1);
    expect(readPage1.items[0]!.text).toBe('Newest peer prompt');
    expect(readPage1.nextCursor).toBe('1');

    const readPage2 = (await peerTools
      .read(callingA, { handle: peerHandleB, cursor: '1', limit: 5 }, useA)
      .run('call_read_2')) as {
      turns: Array<{ id: string }>;
      items: Array<{ text?: string }>;
      nextCursor: string | null;
    };
    expect(readPage2.turns.map((t) => t.id)).toEqual([turnBOld]);
    expect(readPage2.items.map((i) => i.text)).toEqual(['Older peer answer', 'Older peer prompt']);
    expect(readPage2.nextCursor).toBeNull();

    // 3. Probing a nonexistent handle OR attempting to read the private peer fails with identical 404 peer_not_found!
    await expect(
      peerTools.read(callingA, { handle: 'peer_nonexistent_handle' }, useA).run('call_read_bad')
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OperationError && err.code === 'peer_not_found' && err.status === 404
    );

    // 4. Mid-Turn Workspace Policy closes Thread B to agent_codex_host ONLY (person userA still owns Workspace!).
    // On the very next call, work.peer.list omits Thread B completely and work.peer.read returns 404 peer_not_found!
    const currentWorkspacePolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'pol_boundary_tb',
          kind: 'managed-boundary',
          state: 'active',
          author: { kind: 'human', id: userA },
          authority: { kind: 'human', userId: userA },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            },
          },
          scope: {
            subjects: [],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'thread',
                  id: threadB,
                  owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
                },
              },
            ],
            actions: [],
          },
        },
        {
          id: 'pol_deny_tb_codex',
          kind: 'permission',
          state: 'active',
          author: { kind: 'human', id: userA },
          authority: { kind: 'human', userId: userA },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            },
          },
          scope: {
            subjects: [{ kind: 'human', id: userA }],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'thread',
                  id: threadB,
                  owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
                },
              },
            ],
            actions: ['thread.read'],
          },
          effect: 'allow',
          grant: { kind: 'agent-process', agentId: 'agent_pi' },
        },
      ],
    };

    const current = openWorkspaceDbBesideCore(fixture.dataRoot, fixture.workspaceId);
    try {
      publishFixtureWorkspacePolicy(
        current.sqlite,
        fixture.workspaceId,
        userA,
        currentWorkspacePolicy
      );
      const active = controlStoreFor(current.sqlite).read((tx) =>
        readActiveCompiledPolicyInTx(tx, scope)
      );
      expect(active.headRevisionId).not.toBe(initial.revisionId);
      expect(active.revision.document).toEqual(currentWorkspacePolicy);
    } finally {
      current.sqlite.close();
    }
    const listAfterRevoke = await peerTools.list(callingA, {}, useA).run('call_list_2');
    expect(listAfterRevoke).toEqual({ peers: [] });
    await expect(
      peerTools.read(callingA, { handle: peerHandleB }, useA).run('call_read_after_revoke')
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OperationError && err.code === 'peer_not_found' && err.status === 404
    );
  });
});
