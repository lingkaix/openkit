import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MessageChannel, type Worker } from 'node:worker_threads';
import {
  allocateEntityId,
  type PolicyDocumentV1,
  PolicyPermissionV1Schema,
  writeRetainedV1,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditStorageOperations, prepareAuditEvent } from '../audit-events.js';
import { hashOpenKitAccessTokenSecret } from '../auth/access-token.js';
import type { Actor } from '../auth/identity.js';
import { applyAccessTokenLifecycleOffMain } from '../auth/identity-storage.js';
import { artifactStorageOperations } from '../history/artifact-storage-operations.js';
import {
  artifactVersionRecordPath,
  removeUnacceptedVersions,
} from '../history/artifact-version-records.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { admitGovernedPolicyWrite } from '../policy/configuration.js';
import {
  computePolicyReviewedGenerationInTx,
  type PolicyDecisionBinding,
  type PolicyHistoryGuard,
  readPolicyReviewedGenerationOffMain,
  toStoragePolicyActor,
} from '../policy/permission-decisions.js';
import {
  type PolicyWriteAdmitInput,
  policyStorageOperations,
  verifyStoredDecisionBinding,
} from '../policy/policy-storage.js';
import { EMPTY_POLICY_DOCUMENT, preparePolicyDocument } from '../policy/statements.js';
import { storageOperationRegistry } from '../storage-worker-entry.js';
import { controlStoreFor } from './control-store.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { executeRegisteredStorageWrite, type StorageReadTx } from './core-write-operation-table.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { wireStorageWorker } from './storage-worker.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { coreTarget, workspaceGenerationTarget } from './workspace-target.js';

const PAST = '2026-12-01T00:00:00.000Z';
const FAR_FUTURE = '2099-01-01T00:00:00.000Z';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MultiWorkspaceHarness {
  readonly fixture: StorageFixture;
  readonly dataRoot: string;
  readonly adminUserId: string;
  readonly memberUserId: string;
  readonly adminTokenId: string;
  readonly adminSessionId: string;
  readonly adminActor: Actor;
  readonly historyWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly unrelatedWorkspaceId: string;
  readonly threadId: string;
  readonly idleThreadId: string;
  readonly turnId: string;
  readonly close: () => Promise<void>;
}

function addWorkspace(
  fixture: StorageFixture,
  ownerUserId: string,
  memberIds: readonly string[],
  kind: 'personal' | 'general' = 'general'
): { readonly workspaceId: string; readonly dbPath: string } {
  const workspaceId = allocateEntityId('ws');
  fixture.core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, ?, ?)`
    )
    .run(workspaceId, ownerUserId, PAST, PAST);
  const dbPath = workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  mkdirSync(dirname(dbPath), { recursive: true });
  const ws = new Database(dbPath);
  applyNativeScopeMigrations(ws, 'workspace');
  ws.pragma('foreign_keys = OFF');
  ws.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
  ).run(workspaceId, JSON.stringify({ kind }));
  for (const userId of memberIds) {
    ws.prepare(
      `INSERT INTO workspace_members
         (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', ?, 1, ?, ?)`
    ).run(workspaceId, userId, PAST, PAST, PAST);
  }
  ws.close();
  return { workspaceId, dbPath };
}

function seedThreadAndTurn(
  dbPath: string,
  workspaceId: string,
  ownerUserId: string
): { readonly threadId: string; readonly idleThreadId: string; readonly turnId: string } {
  const threadId = allocateEntityId('th');
  const idleThreadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const ws = new Database(dbPath);
  ws.pragma('foreign_keys = OFF');
  const insertThread = ws.prepare(
    `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
     VALUES (?, ?, 'active', 1, 1, ?)`
  );
  for (const id of [threadId, idleThreadId]) {
    insertThread.run(
      id,
      workspaceId,
      JSON.stringify(
        writeRetainedV1({
          id,
          owner: { kind: 'workspace', workspaceId },
          name: 'Administration',
          preview: 'Administration thread',
          visibility: 'private',
          privateOwnerUserId: ownerUserId,
          entryPath: 'administration',
          status: 'active',
          defaultAgentId: null,
          createdAt: PAST,
          updatedAt: PAST,
        })
      )
    );
  }
  ws.prepare(
    `INSERT INTO control_turns
       (id, thread_id, admission_order, thread_read_order, status, schema_version, revision, record_json)
     VALUES (?, ?, 1, 1, 'Running', 1, 1, ?)`
  ).run(
    turnId,
    threadId,
    JSON.stringify(
      writeRetainedV1({
        id: turnId,
        owner: { kind: 'workspace', workspaceId },
        threadId,
        triggerActor: { kind: 'user', id: ownerUserId },
        triggerSource: { kind: 'user-input', summary: null },
        error: null,
        agentId: null,
        agentProfileId: null,
        configVersion: null,
        startedAt: PAST,
        completedAt: null,
        durationMs: null,
      })
    )
  );
  ws.close();
  return { threadId, idleThreadId, turnId };
}

function createMultiWorkspaceHarness(options?: {
  readonly sessionExpiresAtMs?: number;
  readonly tokenExpiresAtIso?: string;
}): MultiWorkspaceHarness {
  const adminUserId = allocateEntityId('usr');
  const memberUserId = allocateEntityId('usr');
  const fixture = createStorageFixture([adminUserId, memberUserId]);
  // Close the fixture's direct workspace handle so worker freezes/checkpoints work cleanly.
  fixture.workspace.close();

  const historyWorkspaceId = fixture.workspaceId;
  // Mark fixture.workspaceId as the admin's personal Workspace.
  const historyDbPath = workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', historyWorkspaceId),
    historyWorkspaceId,
    1
  );
  const hDb = new Database(historyDbPath);
  hDb
    .prepare(`UPDATE control_workspaces SET record_json = '{"kind":"personal"}' WHERE id = ?`)
    .run(historyWorkspaceId);
  hDb.close();

  const targetWs = addWorkspace(fixture, adminUserId, [adminUserId, memberUserId], 'general');
  const unrelatedWs = addWorkspace(fixture, memberUserId, [memberUserId], 'general');

  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, status, kind, personal_workspace_id)
       VALUES (?, ?, ?, 'active', 'human', ?)`
    )
    .run(adminUserId, 'Admin', `${adminUserId}@example.test`, historyWorkspaceId);
  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, status, kind, personal_workspace_id)
       VALUES (?, ?, ?, 'active', 'human', ?)`
    )
    .run(memberUserId, 'Member', `${memberUserId}@example.test`, unrelatedWs.workspaceId);

  const adminTokenId = allocateEntityId('tok');
  const adminSessionId = allocateEntityId('auth');
  const sessionExpiresAtMs = options?.sessionExpiresAtMs ?? Date.parse(FAR_FUTURE);
  const tokenExpiresAtIso = options?.tokenExpiresAtIso ?? FAR_FUTURE;

  fixture.core
    .prepare(
      `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      adminSessionId,
      sessionExpiresAtMs,
      `tok_${adminSessionId}`,
      Date.parse(PAST),
      Date.parse(PAST),
      adminUserId
    );
  fixture.core
    .prepare(
      `INSERT INTO openkit_access_tokens (
         token_id, token_hash, owner_user_id, scope, schema_version,
         status, issued_at, expires_at, predecessor_token_id, issuer_ref_json,
         principal_ref_json, run_subject_json
       ) VALUES (?, ?, ?, 'server-admin', 1, 'active', ?, ?, NULL, NULL, NULL, NULL)`
    )
    .run(
      adminTokenId,
      hashOpenKitAccessTokenSecret(`okt_${adminTokenId}`),
      adminUserId,
      PAST,
      tokenExpiresAtIso
    );

  const { threadId, idleThreadId, turnId } = seedThreadAndTurn(
    historyDbPath,
    historyWorkspaceId,
    adminUserId
  );

  const unregister = registerLoadedServerPolicy(
    fixture.dataRoot,
    () => EMPTY_COMPILED_SERVER_POLICY
  );

  // Close direct core handle before starting off-Main worker operations (tests reopen briefly only for arrange/inspect).
  fixture.core.close();

  const adminActor: Actor = {
    kind: 'session',
    userId: adminUserId,
    sessionId: adminSessionId,
    adminTokenId,
  };

  return {
    fixture,
    dataRoot: fixture.dataRoot,
    adminUserId,
    memberUserId,
    adminTokenId,
    adminSessionId,
    adminActor,
    historyWorkspaceId,
    targetWorkspaceId: targetWs.workspaceId,
    unrelatedWorkspaceId: unrelatedWs.workspaceId,
    threadId,
    idleThreadId,
    turnId,
    close: async () => {
      unregister();
      await fixture.close();
    },
  };
}

function makeWorkspacePolicyDoc(
  adminUserId: string,
  memberUserId: string,
  workspaceId: string,
  statementId: string
): PolicyDocumentV1 {
  const statement = PolicyPermissionV1Schema.parse({
    id: statementId,
    kind: 'permission',
    state: 'active',
    effect: 'require_approval',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: adminUserId },
    authority: { kind: 'human', userId: adminUserId },
    authoredAt: PAST,
    scope: {
      subjects: [{ kind: 'human', id: memberUserId }],
      actions: ['tool.use'],
      resources: [
        {
          kind: 'mcp-tool',
          workspaceId,
          serverId: 'srv-1',
          toolName: 'read_item',
        },
      ],
    },
    lifetime: {
      anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
    },
  });
  return preparePolicyDocument({
    current: EMPTY_POLICY_DOCUMENT,
    proposed: { schemaVersion: 1, statements: [statement] },
    userId: adminUserId,
    now: PAST,
  }).document;
}

function pendingAdmission(
  h: MultiWorkspaceHarness,
  expectedReviewedGeneration: string
): PolicyWriteAdmitInput {
  const proposedDocument = makeWorkspacePolicyDoc(
    h.adminUserId,
    h.memberUserId,
    h.targetWorkspaceId,
    'pause-order'
  );
  return {
    actor: toStoragePolicyActor(h.adminActor),
    serverMode: true,
    loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
    proposedDocument,
    baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
    proposedRevision: policyDigest(proposedDocument),
    decisionId: allocateEntityId('pd'),
    candidateArtifactId: allocateEntityId('ar'),
    proposalDigest: policyDigest(proposedDocument),
    requestId: randomUUID(),
    threadId: h.threadId,
    turnId: h.turnId,
    expectedReviewedGeneration,
    affectedWorkspaces: [{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }],
  };
}

const activeHarnesses: MultiWorkspaceHarness[] = [];

function trackHarness(h: MultiWorkspaceHarness): MultiWorkspaceHarness {
  activeHarnesses.push(h);
  return h;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  await shutdownAllCoreStorageClients();
});

/**
 * A Core storage client whose in-process storage worker holds the next posted write at the
 * barrier, so a test decides when its reply comes and which worker terminal events happen.
 */
function controlledWorkerClient(dataRoot: string) {
  const writePosted = deferred<void>();
  const releaseWrite = deferred<void>();
  const terminalListeners = {
    error: [] as Array<(e: Error) => void>,
    exit: [] as Array<(c: number) => void>,
  };
  let holdNextWrite = false;
  let terminate: () => Promise<number> = async () => 0;
  let ports: MessageChannel | undefined;

  const client = new CoreStorageClient(dataRoot, (root) => {
    const channel = new MessageChannel();
    ports = channel;
    wireStorageWorker(channel.port2, storageOperationRegistry, { dataRoot: root });
    const post = channel.port1.postMessage.bind(channel.port1);
    channel.port1.postMessage = ((msg: unknown) => {
      if (
        holdNextWrite &&
        typeof msg === 'object' &&
        msg !== null &&
        (msg as { kind?: unknown }).kind === 'write'
      ) {
        holdNextWrite = false;
        writePosted.resolve();
        void releaseWrite.promise.then(() => post(msg));
        return;
      }
      post(msg);
    }) as typeof channel.port1.postMessage;
    const on = channel.port1.on.bind(channel.port1);
    return Object.assign(channel.port1, {
      on: (event: string, listener: (value: unknown) => void) => {
        if (event === 'error' || event === 'exit') {
          terminalListeners[event].push(listener);
          return channel.port1;
        }
        return on('message', listener);
      },
      terminate: () => terminate(),
      unref: () => channel.port1,
      ref: () => channel.port1,
    }) as unknown as Worker;
  });

  const closePorts = () => {
    ports?.port1.close();
    ports?.port2.close();
  };
  terminate = async () => {
    closePorts();
    return 0;
  };

  return {
    client,
    writePosted: writePosted.promise,
    holdNextWrite: () => {
      holdNextWrite = true;
    },
    releaseWrite: () => releaseWrite.resolve(),
    rejectTerminate: () => {
      terminate = async () => {
        throw new Error('worker did not stop');
      };
    },
    raiseWorkerError: () => {
      for (const listener of terminalListeners.error) listener(new Error('worker failed'));
    },
    exitWorker: () => {
      for (const listener of terminalListeners.exit) listener(1);
    },
    closePorts,
  };
}

/** Starts a backup pause and reports whether it has entered after the current turn of the loop. */
async function startBackup(client: CoreStorageClient) {
  let entered = false;
  const done = client.withoutFileWriters(async () => {
    entered = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { done, entered: () => entered };
}

describe('Storage admission ordering for Policy publication (A-STO-10/11/12/14/15/17, A-POL-87/124, A-PRT-103..106)', () => {
  it('supports distinct personal History H and affected Workspace W, coincident H === W, and refuses unavailable, frozen, changed-membership, changed-binding, and new-generation views before any effect', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const client = getCoreStorageClient(h.dataRoot);
    const historyRoot = join(h.dataRoot, 'workspaces', h.historyWorkspaceId);
    const contentRoot = join(historyRoot, 'content');
    mkdirSync(contentRoot, { recursive: true });
    const historyTarget = workspaceGenerationTarget(h.dataRoot, h.historyWorkspaceId, 1);

    // Seed an MCP schema snapshot on target Workspace W for binding verification.
    const targetDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.targetWorkspaceId),
      h.targetWorkspaceId,
      1
    );
    const tdb = new Database(targetDbPath);
    tdb
      .prepare(
        `INSERT INTO mcp_tool_schema_snapshots
         (schema_version, snapshot_id, workspace_id, catalog_entry_id, content_digest, tools_json, source, captured_at)
       VALUES (1, ?, ?, 'srv-1', 'sha256:binding-v1', '[]', 'live', ?)`
      )
      .run(`snap_${randomUUID()}`, h.targetWorkspaceId, PAST);
    tdb.close();

    const { reviewedGeneration } = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    const baseGuard = (
      affectedWorkspaces: PolicyHistoryGuard['affectedWorkspaces']
    ): PolicyHistoryGuard => ({
      actor: toStoragePolicyActor(h.adminActor),
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: reviewedGeneration,
      affectedWorkspaces,
    });

    // 1. Distinct H !== W succeeds through real registered History output op.
    const distinctArtifactId = allocateEntityId('ar');
    const distinct = await client.write(historyTarget, artifactStorageOperations.ops.output, {
      workspaceId: h.historyWorkspaceId,
      caller: CORE_CALLER,
      workspaceRoot: historyRoot,
      contentRoot,
      turnId: h.turnId,
      requestId: randomUUID(),
      artifactId: distinctArtifactId,
      kind: 'report',
      title: 'Policy candidate (distinct W)',
      content: { format: 'json', body: JSON.stringify({ target: h.targetWorkspaceId }) },
      policyGuard: baseGuard([
        {
          workspaceId: h.targetWorkspaceId,
          expectedGeneration: 1,
          requireActiveMembers: [{ userId: h.memberUserId, revision: 1 }],
          requireMcpBindings: [
            { catalogEntryId: 'srv-1', expectedContentDigest: 'sha256:binding-v1' },
          ],
        },
      ]),
    });
    expect(distinct.value.id).toBe(distinctArtifactId);

    // 2. Coincident H === W succeeds (deduplicated owner reuses target readTx without assertIdle failure).
    const coincidentArtifactId = allocateEntityId('ar');
    const coincident = await client.write(historyTarget, artifactStorageOperations.ops.output, {
      workspaceId: h.historyWorkspaceId,
      caller: CORE_CALLER,
      workspaceRoot: historyRoot,
      contentRoot,
      turnId: h.turnId,
      requestId: randomUUID(),
      artifactId: coincidentArtifactId,
      kind: 'report',
      title: 'Policy candidate (coincident H === W)',
      content: { format: 'json', body: JSON.stringify({ target: h.historyWorkspaceId }) },
      policyGuard: baseGuard([
        {
          workspaceId: h.historyWorkspaceId,
          expectedGeneration: 1,
          requireActiveMembers: [{ userId: h.adminUserId, revision: 1 }],
        },
        { workspaceId: h.historyWorkspaceId, expectedGeneration: 1 },
      ]),
    });
    expect(coincident.value.id).toBe(coincidentArtifactId);

    // 3. Unavailable Workspace view refuses before any effect.
    const missingArtifactId = allocateEntityId('ar');
    await expect(
      client.write(
        historyTarget,
        artifactStorageOperations.ops.output,
        {
          workspaceId: h.historyWorkspaceId,
          caller: CORE_CALLER,
          workspaceRoot: historyRoot,
          contentRoot,
          turnId: h.turnId,
          requestId: randomUUID(),
          artifactId: missingArtifactId,
          kind: 'report',
          title: 'Missing W',
          content: { format: 'json', body: '{}' },
          policyGuard: baseGuard([{ workspaceId: allocateEntityId('ws'), expectedGeneration: 1 }]),
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ commit: 'not-committed' });
    expect(existsSync(artifactVersionRecordPath(historyRoot, missingArtifactId, 1))).toBe(false);

    // 4. Frozen affected Workspace W refuses before any effect.
    const frozenArtifactId = allocateEntityId('ar');
    await client.withWorkspaceFreeze(h.targetWorkspaceId, async () => {
      await expect(
        client.write(
          historyTarget,
          artifactStorageOperations.ops.output,
          {
            workspaceId: h.historyWorkspaceId,
            caller: CORE_CALLER,
            workspaceRoot: historyRoot,
            contentRoot,
            turnId: h.turnId,
            requestId: randomUUID(),
            artifactId: frozenArtifactId,
            kind: 'report',
            title: 'Frozen W',
            content: { format: 'json', body: '{}' },
            policyGuard: baseGuard([{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }]),
          },
          { failOnFrozen: true }
        )
      ).rejects.toMatchObject({ code: 'frozen', commit: 'not-committed' });
    });
    expect(existsSync(artifactVersionRecordPath(historyRoot, frozenArtifactId, 1))).toBe(false);

    // 5. Changed MCP binding digest refuses before any effect.
    const changedBindingArtifactId = allocateEntityId('ar');
    await expect(
      client.write(
        historyTarget,
        artifactStorageOperations.ops.output,
        {
          workspaceId: h.historyWorkspaceId,
          caller: CORE_CALLER,
          workspaceRoot: historyRoot,
          contentRoot,
          turnId: h.turnId,
          requestId: randomUUID(),
          artifactId: changedBindingArtifactId,
          kind: 'report',
          title: 'Changed binding',
          content: { format: 'json', body: '{}' },
          policyGuard: baseGuard([
            {
              workspaceId: h.targetWorkspaceId,
              expectedGeneration: 1,
              requireMcpBindings: [
                { catalogEntryId: 'srv-1', expectedContentDigest: 'sha256:stale-binding' },
              ],
            },
          ]),
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(artifactVersionRecordPath(historyRoot, changedBindingArtifactId, 1))).toBe(
      false
    );

    // 6. Changed membership (member removed) refuses before any effect.
    await client.closeDb(`workspace:${h.targetWorkspaceId}`);
    const tdbRemove = new Database(targetDbPath);
    tdbRemove
      .prepare(
        `UPDATE workspace_members SET status = 'removed', removed_at = ?, revision = 2
         WHERE workspace_id = ? AND user_id = ?`
      )
      .run(PAST, h.targetWorkspaceId, h.memberUserId);
    tdbRemove.close();
    const removedMemberArtifactId = allocateEntityId('ar');
    await expect(
      client.write(
        historyTarget,
        artifactStorageOperations.ops.output,
        {
          workspaceId: h.historyWorkspaceId,
          caller: CORE_CALLER,
          workspaceRoot: historyRoot,
          contentRoot,
          turnId: h.turnId,
          requestId: randomUUID(),
          artifactId: removedMemberArtifactId,
          kind: 'report',
          title: 'Removed member',
          content: { format: 'json', body: '{}' },
          policyGuard: baseGuard([
            {
              workspaceId: h.targetWorkspaceId,
              expectedGeneration: 1,
              requireActiveMembers: [{ userId: h.memberUserId, revision: 1 }],
            },
          ]),
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(artifactVersionRecordPath(historyRoot, removedMemberArtifactId, 1))).toBe(
      false
    );

    // 7. New Workspace generation (active generation 2 vs expected 1) refuses before any effect.
    const gen2Path = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.targetWorkspaceId),
      h.targetWorkspaceId,
      2
    );
    await client.withWorkspaceFreeze(h.targetWorkspaceId, async () => {
      copyFileSync(targetDbPath, gen2Path);
      await client.closeDb('core');
      const core = new Database(coreTarget(h.dataRoot).dbPath);
      core
        .prepare(
          `UPDATE workspace_registry SET active_db_generation = 2, revision = 2 WHERE workspace_id = ?`
        )
        .run(h.targetWorkspaceId);
      core.close();
    });
    const newGenArtifactId = allocateEntityId('ar');
    await expect(
      client.write(
        historyTarget,
        artifactStorageOperations.ops.output,
        {
          workspaceId: h.historyWorkspaceId,
          caller: CORE_CALLER,
          workspaceRoot: historyRoot,
          contentRoot,
          turnId: h.turnId,
          requestId: randomUUID(),
          artifactId: newGenArtifactId,
          kind: 'report',
          title: 'New generation',
          content: { format: 'json', body: '{}' },
          policyGuard: baseGuard([{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }]),
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
    expect(existsSync(artifactVersionRecordPath(historyRoot, newGenArtifactId, 1))).toBe(false);
  });

  it('commits before a queued revocation and refuses the next decision after revocation', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const client = getCoreStorageClient(h.dataRoot);
    const proposedDoc = makeWorkspacePolicyDoc(
      h.adminUserId,
      h.memberUserId,
      h.targetWorkspaceId,
      'rule-order-1'
    );
    const candidateArtifactId = allocateEntityId('ar');
    const proposalDigest = policyDigest(proposedDoc);

    const { reviewedGeneration } = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    const admission = admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: candidateArtifactId, contentDigest: proposalDigest },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'Order proof',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: proposedDoc,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: reviewedGeneration,
      affectedWorkspaces: [{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }],
    });
    const competingRevocation = applyAccessTokenLifecycleOffMain(h.dataRoot, {
      kind: 'revoke',
      actor: {
        kind: 'session',
        userId: h.adminUserId,
        sessionId: h.adminSessionId,
      },
      tokenId: h.adminTokenId,
    });
    const [admitted] = await Promise.all([admission, competingRevocation]);
    expect(admitted.binding.candidateArtifactId).toBe(candidateArtifactId);
    const unrelatedTarget = workspaceGenerationTarget(h.dataRoot, h.unrelatedWorkspaceId, 1);
    const unrelatedRead = await client.read(unrelatedTarget, auditStorageOperations.ops.list, {
      dbKey: unrelatedTarget.dbKey,
      workspaceId: h.unrelatedWorkspaceId,
      caller: CORE_CALLER,
    });
    expect(unrelatedRead).toEqual([]);
    const unrelatedWrite = await client.write(unrelatedTarget, auditStorageOperations.ops.record, {
      dbKey: unrelatedTarget.dbKey,
      event: prepareAuditEvent({
        auditEventId: allocateEntityId('aud'),
        workspaceId: h.unrelatedWorkspaceId,
        actor: { kind: 'user', id: h.memberUserId },
        category: 'system',
        action: 'unrelated.progress',
        resource: `workspace:${h.unrelatedWorkspaceId}`,
        outcome: 'succeeded',
        severity: 'info',
        summary: 'Unrelated workspace progress after the Policy decision',
        now: new Date(),
      }),
    });
    expect(unrelatedWrite.replayed).toBe(false);
    const { reviewedGeneration: afterRevokeGen } = await readPolicyReviewedGenerationOffMain(
      h.dataRoot
    );
    await expect(
      admitGovernedPolicyWrite({
        coreDb: { dataRoot: h.dataRoot },
        actor: h.adminActor,
        candidate: { artifactId: allocateEntityId('ar'), contentDigest: proposalDigest },
        proposal: {
          schemaVersion: 1,
          proposer: { kind: 'human', id: h.adminUserId },
          rationale: 'After revocation',
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposed: proposedDoc,
          validation: 'valid',
        },
        requestId: randomUUID(),
        threadId: h.threadId,
        turnId: h.turnId,
        serverMode: true,
        loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
        expectedReviewedGeneration: afterRevokeGen,
      })
    ).rejects.toMatchObject({ code: 'deployment_admin_required' });

    expect((await readPolicyReviewedGenerationOffMain(h.dataRoot)).count).toBe(1);
  });

  it('rejects a stale review after reversal and distinguishes a foreign decision from its own', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const docB = makeWorkspacePolicyDoc(
      h.adminUserId,
      h.memberUserId,
      h.targetWorkspaceId,
      'rule-b'
    );
    const { reviewedGeneration: gen0 } = await readPolicyReviewedGenerationOffMain(h.dataRoot);

    // Admission d1: A -> B at gen0.
    const d1 = await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(docB) },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'A to B',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: docB,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: gen0,
    });

    const { reviewedGeneration: gen1 } = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    expect(gen1).not.toBe(gen0);

    // Admission d2: B -> A (reversal back to exact original EMPTY_POLICY_DOCUMENT bytes!).
    const d2 = await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: {
        artifactId: allocateEntityId('ar'),
        contentDigest: policyDigest(EMPTY_POLICY_DOCUMENT),
      },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'B back to A',
        baseRevision: policyDigest(docB),
        proposed: EMPTY_POLICY_DOCUMENT,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: gen1,
    });

    // 1. Stale edit reviewed at gen0 refuses even though bytes returned to A!
    const beforeCount = (await readPolicyReviewedGenerationOffMain(h.dataRoot)).count;
    await expect(
      admitGovernedPolicyWrite({
        coreDb: { dataRoot: h.dataRoot },
        actor: h.adminActor,
        candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(docB) },
        proposal: {
          schemaVersion: 1,
          proposer: { kind: 'human', id: h.adminUserId },
          rationale: 'Stale after A->B->A',
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposed: docB,
          validation: 'valid',
        },
        requestId: randomUUID(),
        threadId: h.threadId,
        turnId: h.turnId,
        serverMode: true,
        loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
        expectedReviewedGeneration: gen0,
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await readPolicyReviewedGenerationOffMain(h.dataRoot)).count).toBe(beforeCount);

    const forgedForeign: PolicyDecisionBinding = {
      ...d1.binding,
      decisionId: d2.decisionId,
      reviewedGeneration: gen1,
    };

    await shutdownCoreStorageClient(h.dataRoot);
    const db = new Database(coreTarget(h.dataRoot).dbPath, { fileMustExist: true });
    try {
      controlStoreFor(db).read((tx) => {
        const stale = computePolicyReviewedGenerationInTx(tx, { excludeDecisionId: d1.decisionId });
        expect(stale.reviewedGeneration).not.toBe(d1.reviewedGeneration);
        const current = computePolicyReviewedGenerationInTx(tx, {
          excludeDecisionId: d2.decisionId,
        });
        expect(current.reviewedGeneration).toBe(d2.reviewedGeneration);
        const decision = current.excludedDecision;
        if (!decision) throw new Error('Expected the second decision');
        verifyStoredDecisionBinding(decision, d2.binding);
        expect(() => verifyStoredDecisionBinding(decision, forgedForeign)).toThrow(
          expect.objectContaining({ code: 'conflict' })
        );
      });
    } finally {
      db.close();
    }
  });

  it.each(['History', 'Core'])(
    'checks expiry during the last %s authority read and allows expiry during COMMIT',
    (scope) => {
      const expiryT = 1_800_000_000_000;
      const h = trackHarness(
        createMultiWorkspaceHarness({
          sessionExpiresAtMs: expiryT,
          tokenExpiresAtIso: new Date(expiryT + 60_000).toISOString(),
        })
      );
      const historyRoot = join(h.dataRoot, 'workspaces', h.historyWorkspaceId);
      const contentRoot = join(historyRoot, 'content');
      mkdirSync(contentRoot, { recursive: true });
      const historyDbPath = workspaceGenerationPath(historyRoot, h.historyWorkspaceId, 1);

      let clockMs = expiryT - 1;
      let sessionReads = 0;
      let crossAt: 'read' | 'commit' = 'read';
      function arm(boundary: 'read' | 'commit') {
        clockMs = expiryT - 1;
        sessionReads = 0;
        crossAt = boundary;
      }
      function checkBoundary() {
        expect(sessionReads).toBe(2);
        expect(clockMs).toBe(expiryT);
      }
      // SQLite traces a statement as execution starts. Move time inside the final
      // authority read, or only once the target actually begins its atomic commit.
      const coreSqlite = new Database(coreTarget(h.dataRoot).dbPath, {
        verbose(sql) {
          if (String(sql).startsWith('SELECT expires_at AS expiresAt FROM session WHERE id = ')) {
            sessionReads++;
            if (sessionReads === 2 && crossAt === 'read') clockMs = expiryT;
          }
          if (scope === 'Core' && crossAt === 'commit' && sql === 'COMMIT') clockMs = expiryT;
        },
      });
      const historySqlite = new Database(historyDbPath, {
        verbose(sql) {
          if (scope === 'History' && crossAt === 'commit' && sql === 'COMMIT') clockMs = expiryT;
        },
      });
      const targetSqlite = new Database(
        workspaceGenerationPath(
          join(h.dataRoot, 'workspaces', h.targetWorkspaceId),
          h.targetWorkspaceId,
          1
        )
      );
      try {
        const reviewedGeneration = controlStoreFor(coreSqlite).read(
          (tx) => computePolicyReviewedGenerationInTx(tx).reviewedGeneration
        );

        vi.spyOn(Date, 'now').mockImplementation(() => clockMs);
        const acceptedArtifactId = allocateEntityId('ar');
        if (scope === 'History') {
          const rejectedArtifactId = allocateEntityId('ar');
          const guard: PolicyHistoryGuard = {
            actor: toStoragePolicyActor(h.adminActor),
            serverMode: true,
            loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
            expectedReviewedGeneration: reviewedGeneration,
            affectedWorkspaces: [{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }],
          };

          expect(() =>
            controlStoreFor(coreSqlite).read((coreTx) =>
              controlStoreFor(targetSqlite).read((targetTx) =>
                executeRegisteredStorageWrite(
                  storageOperationRegistry,
                  historySqlite,
                  `workspace:${h.historyWorkspaceId}`,
                  'workspace',
                  1,
                  'history.artifact.output',
                  {
                    workspaceId: h.historyWorkspaceId,
                    caller: CORE_CALLER,
                    workspaceRoot: historyRoot,
                    contentRoot,
                    turnId: h.turnId,
                    requestId: randomUUID(),
                    artifactId: rejectedArtifactId,
                    kind: 'report',
                    title: 'Refused at T before COMMIT',
                    content: { format: 'json', body: '{"proposal":"rejected-at-T"}' },
                    policyGuard: guard,
                  },
                  {
                    coreTx,
                    workspaceViews: new Map<string, StorageReadTx>([
                      [h.targetWorkspaceId, targetTx],
                    ]),
                    dataRoot: h.dataRoot,
                  }
                )
              )
            )
          ).toThrow(expect.objectContaining({ code: 'session_invalid' }));
          checkBoundary();
          const unacceptedRecordPath = artifactVersionRecordPath(
            historyRoot,
            rejectedArtifactId,
            1
          );
          expect(existsSync(unacceptedRecordPath)).toBe(true);
          expect(
            historySqlite
              .prepare('SELECT 1 FROM artifact_version_heads WHERE artifact_id = ?')
              .get(rejectedArtifactId)
          ).toBeUndefined();
          expect(
            historySqlite
              .prepare('SELECT 1 FROM audit_events WHERE resource = ?')
              .get(`artifact:${rejectedArtifactId}`)
          ).toBeUndefined();
          expect(
            historySqlite
              .prepare(`SELECT 1 FROM control_product_entries WHERE id LIKE ?`)
              .get(`%${rejectedArtifactId}%`)
          ).toBeUndefined();
          // Unaccepted directory NEVER proves an accepted proposal; cleanup removes it cleanly.
          controlStoreFor(historySqlite).read((tx) => removeUnacceptedVersions(tx, historyRoot));
          expect(existsSync(unacceptedRecordPath)).toBe(false);

          arm('commit');
          const accepted = controlStoreFor(coreSqlite).read((coreTx) =>
            controlStoreFor(targetSqlite).read((targetTx) =>
              executeRegisteredStorageWrite<{ readonly id: string }>(
                storageOperationRegistry,
                historySqlite,
                `workspace:${h.historyWorkspaceId}`,
                'workspace',
                1,
                'history.artifact.output',
                {
                  workspaceId: h.historyWorkspaceId,
                  caller: CORE_CALLER,
                  workspaceRoot: historyRoot,
                  contentRoot,
                  turnId: h.turnId,
                  requestId: randomUUID(),
                  artifactId: acceptedArtifactId,
                  kind: 'report',
                  title: 'Accepted at T - 1ms',
                  content: { format: 'json', body: '{"proposal":"accepted-at-T-minus-1"}' },
                  policyGuard: guard,
                },
                {
                  coreTx,
                  workspaceViews: new Map<string, StorageReadTx>([[h.targetWorkspaceId, targetTx]]),
                  dataRoot: h.dataRoot,
                }
              )
            )
          );
          checkBoundary();
          expect(accepted.value.id).toBe(acceptedArtifactId);
          expect(
            historySqlite
              .prepare(
                'SELECT accepted_version_id FROM artifact_version_heads WHERE artifact_id = ?'
              )
              .get(acceptedArtifactId)
          ).toEqual({ accepted_version_id: 1 });

          arm('read');
          expect(() =>
            controlStoreFor(coreSqlite).read((coreTx) =>
              controlStoreFor(targetSqlite).read((targetTx) =>
                executeRegisteredStorageWrite(
                  storageOperationRegistry,
                  historySqlite,
                  `workspace:${h.historyWorkspaceId}`,
                  'workspace',
                  1,
                  'history.artifact.commit',
                  {
                    workspaceId: h.historyWorkspaceId,
                    caller: CORE_CALLER,
                    workspaceRoot: historyRoot,
                    contentRoot,
                    actor: { kind: 'user', id: h.adminUserId },
                    requestId: randomUUID(),
                    threadId: h.idleThreadId,
                    artifactId: acceptedArtifactId,
                    expectedArtifactVersion: 1,
                    title: 'Committed v2 refused at T',
                    summary: null,
                    content: { format: 'json', body: '{"proposal":"v2-rejected-at-T"}' },
                    policyGuard: guard,
                  },
                  {
                    coreTx,
                    workspaceViews: new Map<string, StorageReadTx>([
                      [h.targetWorkspaceId, targetTx],
                    ]),
                    dataRoot: h.dataRoot,
                  }
                )
              )
            )
          ).toThrow(expect.objectContaining({ code: 'session_invalid' }));
          checkBoundary();
          expect(
            historySqlite
              .prepare(
                'SELECT accepted_version_id FROM artifact_version_heads WHERE artifact_id = ? ORDER BY accepted_version_id DESC LIMIT 1'
              )
              .get(acceptedArtifactId)
          ).toEqual({ accepted_version_id: 1 });
          controlStoreFor(historySqlite).read((tx) => removeUnacceptedVersions(tx, historyRoot));
          expect(existsSync(artifactVersionRecordPath(historyRoot, acceptedArtifactId, 2))).toBe(
            false
          );

          arm('commit');
          const committedV2 = controlStoreFor(coreSqlite).read((coreTx) =>
            controlStoreFor(targetSqlite).read((targetTx) =>
              executeRegisteredStorageWrite<{ readonly artifact: { readonly version: number } }>(
                storageOperationRegistry,
                historySqlite,
                `workspace:${h.historyWorkspaceId}`,
                'workspace',
                1,
                'history.artifact.commit',
                {
                  workspaceId: h.historyWorkspaceId,
                  caller: CORE_CALLER,
                  workspaceRoot: historyRoot,
                  contentRoot,
                  actor: { kind: 'user', id: h.adminUserId },
                  requestId: randomUUID(),
                  threadId: h.idleThreadId,
                  artifactId: acceptedArtifactId,
                  expectedArtifactVersion: 1,
                  title: 'Committed v2 accepted at T - 1ms',
                  summary: null,
                  content: { format: 'json', body: '{"proposal":"v2-accepted"}' },
                  policyGuard: guard,
                },
                {
                  coreTx,
                  workspaceViews: new Map<string, StorageReadTx>([[h.targetWorkspaceId, targetTx]]),
                  dataRoot: h.dataRoot,
                }
              )
            )
          );
          expect(committedV2.value.artifact.version).toBe(2);
          checkBoundary();
          expect(
            historySqlite
              .prepare(
                'SELECT accepted_version_id FROM artifact_version_heads WHERE artifact_id = ? ORDER BY accepted_version_id DESC LIMIT 1'
              )
              .get(acceptedArtifactId)
          ).toEqual({ accepted_version_id: 2 });
        } else {
          const proposedDoc = makeWorkspacePolicyDoc(
            h.adminUserId,
            h.memberUserId,
            h.targetWorkspaceId,
            'rule-expiry-boundary'
          );
          const admitDecisionBeforeId = allocateEntityId('pd');
          expect(() =>
            controlStoreFor(targetSqlite).read((targetTx) =>
              executeRegisteredStorageWrite(
                storageOperationRegistry,
                coreSqlite,
                'core',
                'core',
                undefined,
                'policy.policy-write.admit',
                {
                  actor: toStoragePolicyActor(h.adminActor),
                  serverMode: true,
                  loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
                  proposedDocument: proposedDoc,
                  baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
                  proposedRevision: policyDigest(proposedDoc),
                  decisionId: admitDecisionBeforeId,
                  candidateArtifactId: acceptedArtifactId,
                  proposalDigest: policyDigest(proposedDoc),
                  requestId: randomUUID(),
                  threadId: h.threadId,
                  turnId: h.turnId,
                  expectedReviewedGeneration: reviewedGeneration,
                  affectedWorkspaces: [{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }],
                },
                {
                  workspaceViews: new Map<string, StorageReadTx>([[h.targetWorkspaceId, targetTx]]),
                  dataRoot: h.dataRoot,
                }
              )
            )
          ).toThrow(expect.objectContaining({ code: 'session_invalid' }));
          checkBoundary();
          expect(
            coreSqlite
              .prepare('SELECT 1 FROM permission_decisions WHERE decision_id = ?')
              .get(admitDecisionBeforeId)
          ).toBeUndefined();

          arm('commit');
          const admitDecisionId = allocateEntityId('pd');
          const admitOk = controlStoreFor(targetSqlite).read((targetTx) =>
            executeRegisteredStorageWrite<{
              readonly decisionId: string;
              readonly binding: PolicyDecisionBinding;
              readonly expiresAtMs: number | null;
            }>(
              storageOperationRegistry,
              coreSqlite,
              'core',
              'core',
              undefined,
              'policy.policy-write.admit',
              {
                actor: toStoragePolicyActor(h.adminActor),
                serverMode: true,
                loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
                proposedDocument: proposedDoc,
                baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
                proposedRevision: policyDigest(proposedDoc),
                decisionId: admitDecisionId,
                candidateArtifactId: acceptedArtifactId,
                proposalDigest: policyDigest(proposedDoc),
                requestId: randomUUID(),
                threadId: h.threadId,
                turnId: h.turnId,
                expectedReviewedGeneration: reviewedGeneration,
                affectedWorkspaces: [{ workspaceId: h.targetWorkspaceId, expectedGeneration: 1 }],
              },
              {
                workspaceViews: new Map<string, StorageReadTx>([[h.targetWorkspaceId, targetTx]]),
                dataRoot: h.dataRoot,
              }
            )
          );
          expect(admitOk.value.decisionId).toBe(admitDecisionId);
          expect(admitOk.value.expiresAtMs).toBe(expiryT);
          checkBoundary();
          expect(
            coreSqlite
              .prepare('SELECT result FROM permission_decisions WHERE decision_id = ?')
              .get(admitDecisionId)
          ).toEqual({ result: 'allow' });
        }
      } finally {
        coreSqlite.close();
        historySqlite.close();
        targetSqlite.close();
      }
    }
  );

  it('handles both orders of backup pause and admitted work, nested counted work without deadlock, and cancellation before vs after submission', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const client = getCoreStorageClient(h.dataRoot);

    // 1. Order A: Admitted work enters first, backup pause arrives second and waits until admitted work finishes.
    const orderA: string[] = [];
    const admittedEntered = deferred<void>();
    const releaseAdmitted = deferred<void>();
    const workA = client.asFileWriter(async () => {
      orderA.push('admitted-start');
      admittedEntered.resolve();
      await releaseAdmitted.promise;
      orderA.push('admitted-end');
    });
    await admittedEntered.promise;
    const backupA = client.withoutFileWriters(async () => {
      orderA.push('backup-entered');
    });
    // Release admitted work -> backup enters strictly after.
    releaseAdmitted.resolve();
    await Promise.all([workA, backupA]);
    expect(orderA).toEqual(['admitted-start', 'admitted-end', 'backup-entered']);

    // 2. Order B: Backup pause enters first, uncounted admitted work waits until backup ends.
    const orderB: string[] = [];
    const backupStarted = deferred<void>();
    const releaseBackup = deferred<void>();
    const backupB = client.withoutFileWriters(async () => {
      orderB.push('backup-start');
      backupStarted.resolve();
      await releaseBackup.promise;
      orderB.push('backup-end');
    });
    await backupStarted.promise;
    const workB = client.asFileWriter(async () => {
      orderB.push('admitted-after-backup');
    });
    releaseBackup.resolve();
    await Promise.all([backupB, workB]);
    expect(orderB).toEqual(['backup-start', 'backup-end', 'admitted-after-backup']);

    const { reviewedGeneration } = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    const orderNested: string[] = [];
    const outerEntered = deferred<void>();
    const backupQueued = deferred<void>();
    const outer = client.inWorkspace(h.historyWorkspaceId, async () => {
      orderNested.push('outer-counted-start');
      outerEntered.resolve();
      await backupQueued.promise;
      await client.asFileWriter(() =>
        client.write(
          coreTarget(h.dataRoot),
          policyStorageOperations.ops.policyWriteAdmit,
          pendingAdmission(h, reviewedGeneration)
        )
      );
      orderNested.push('nested-admitted-ran-during-pause');
      orderNested.push('outer-counted-end');
    });
    await outerEntered.promise;
    const backupC = client.withoutFileWriters(async () => {
      orderNested.push('backup-ran-after-outer');
    });
    backupQueued.resolve();
    await Promise.all([outer, backupC]);
    expect(orderNested).toEqual([
      'outer-counted-start',
      'nested-admitted-ran-during-pause',
      'outer-counted-end',
      'backup-ran-after-outer',
    ]);

    const current = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    expect(current.count).toBe(1);
    await client.withoutFileWriters(async () => {
      const acBefore = new AbortController();
      const cancelledWaiter = client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        pendingAdmission(h, current.reviewedGeneration),
        { signal: acBefore.signal }
      );
      acBefore.abort();
      await expect(cancelledWaiter).rejects.toMatchObject({
        code: 'unavailable',
        commit: 'not-committed',
      });
    });
    expect(await readPolicyReviewedGenerationOffMain(h.dataRoot)).toEqual(current);
    expect(await client.asFileWriter(async () => 'ok')).toBe('ok');
  });

  it('keeps backup paused until an aborted posted write settles and reads the result after restart', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const w = controlledWorkerClient(h.dataRoot);
    try {
      const ac = new AbortController();
      const initial = await w.client.read(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.reviewedGenerationRead,
        {}
      );
      w.holdNextWrite();
      const postedAdmission = w.client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        pendingAdmission(h, initial.reviewedGeneration),
        { signal: ac.signal }
      );
      await w.writePosted;
      ac.abort();
      await expect(postedAdmission).rejects.toMatchObject({
        code: 'unavailable',
        commit: 'unknown',
      });

      const backup = await startBackup(w.client);
      expect(backup.entered()).toBe(false);
      w.releaseWrite();
      await backup.done;
      expect(backup.entered()).toBe(true);
    } finally {
      w.releaseWrite();
      await w.client.shutdown();
    }
    expect((await readPolicyReviewedGenerationOffMain(h.dataRoot)).count).toBe(1);
    const doc = makeWorkspacePolicyDoc(
      h.adminUserId,
      h.memberUserId,
      h.targetWorkspaceId,
      'rule-after-restart'
    );
    const { reviewedGeneration: restartGen } = await readPolicyReviewedGenerationOffMain(
      h.dataRoot
    );
    await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(doc) },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'Restart test',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: doc,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: restartGen,
    });
    await shutdownCoreStorageClient(h.dataRoot);
    const afterRestartGen = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    expect(afterRestartGen.count).toBe(2);
  });

  it('keeps backup paused after a posted write when the worker errors before exit, until the write replies', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const w = controlledWorkerClient(h.dataRoot);
    try {
      const initial = await w.client.read(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.reviewedGenerationRead,
        {}
      );
      w.holdNextWrite();
      const postedAdmission = w.client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        pendingAdmission(h, initial.reviewedGeneration)
      );
      await w.writePosted;
      w.raiseWorkerError();
      await expect(postedAdmission).rejects.toMatchObject({
        code: 'unavailable',
        commit: 'unknown',
      });

      const backup = await startBackup(w.client);
      expect(backup.entered()).toBe(false);
      w.releaseWrite();
      await backup.done;
      expect(backup.entered()).toBe(true);
    } finally {
      w.releaseWrite();
      w.closePorts();
    }
  });

  it('keeps backup out after a posted write when terminate is rejected without exit, until the worker exits', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const w = controlledWorkerClient(h.dataRoot);
    try {
      const initial = await w.client.read(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.reviewedGenerationRead,
        {}
      );
      w.holdNextWrite();
      const postedAdmission = w.client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        pendingAdmission(h, initial.reviewedGeneration)
      );
      await w.writePosted;
      w.rejectTerminate();
      await expect(w.client.shutdown()).rejects.toMatchObject({ commit: 'unknown' });
      await expect(postedAdmission).rejects.toMatchObject({
        code: 'unavailable',
        commit: 'unknown',
      });

      // The client is shut down, so a backup that would have to wait is refused, never run.
      let backupRan = false;
      const backup = (client: CoreStorageClient) =>
        client.withoutFileWriters(async () => {
          backupRan = true;
        });
      await expect(backup(w.client)).rejects.toMatchObject({ code: 'unavailable' });
      expect(backupRan).toBe(false);
      w.exitWorker();
      // Admission still refuses the retired client; the owner supplies a current client.
      await expect(backup(w.client)).rejects.toMatchObject({ code: 'unavailable' });
      expect(backupRan).toBe(false);
      await backup(getCoreStorageClient(h.dataRoot));
      expect(backupRan).toBe(true);
    } finally {
      w.closePorts();
    }
  });

  it('requires original confirmed reviewedGeneration: refuses confirmed G1 when G2 is already present before inserting d, succeeds on unchanged G1, and stops governed writes on absent reviewed evidence', async () => {
    const h = trackHarness(createMultiWorkspaceHarness());
    const client = getCoreStorageClient(h.dataRoot);
    const historyRoot = join(h.dataRoot, 'workspaces', h.historyWorkspaceId);
    const contentRoot = join(historyRoot, 'content');
    mkdirSync(contentRoot, { recursive: true });
    const historyTarget = workspaceGenerationTarget(h.dataRoot, h.historyWorkspaceId, 1);

    const doc1 = makeWorkspacePolicyDoc(
      h.adminUserId,
      h.memberUserId,
      h.targetWorkspaceId,
      'rule-gen-1'
    );
    const doc2 = makeWorkspacePolicyDoc(
      h.adminUserId,
      h.memberUserId,
      h.targetWorkspaceId,
      'rule-gen-2'
    );

    // Establish initial baseline G1.
    const { reviewedGeneration: gen0 } = await readPolicyReviewedGenerationOffMain(h.dataRoot);
    await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(doc1) },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'Establish G1',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: doc1,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: gen0,
    });
    const { reviewedGeneration: g1, count: countAtG1 } = await readPolicyReviewedGenerationOffMain(
      h.dataRoot
    );
    expect(countAtG1).toBe(1);
    expect(g1).not.toBe(gen0);

    // Intervening admission advances Core from G1 to G2 BEFORE the G1-confirmed candidate applies.
    await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(doc2) },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'Intervening edit advancing G1 -> G2',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: doc2,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: g1,
    });
    const { reviewedGeneration: g2, count: countAtG2 } = await readPolicyReviewedGenerationOffMain(
      h.dataRoot
    );
    expect(countAtG2).toBe(2);
    expect(g2).not.toBe(g1);

    // 1. Confirmed G1 with G2 already present before apply -> refuses conflict BEFORE inserting d!
    const rejectedDecisionId = allocateEntityId('pd');
    await expect(
      client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        {
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
          proposedDocument: doc1,
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposedRevision: policyDigest(doc1),
          decisionId: rejectedDecisionId,
          candidateArtifactId: allocateEntityId('ar'),
          proposalDigest: policyDigest(doc1),
          requestId: randomUUID(),
          threadId: h.threadId,
          turnId: h.turnId,
          expectedReviewedGeneration: g1,
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await readPolicyReviewedGenerationOffMain(h.dataRoot)).count).toBe(countAtG2);
    await client.closeDb('core');
    const coreCheck = new Database(coreTarget(h.dataRoot).dbPath, { readonly: true });
    expect(
      coreCheck
        .prepare('SELECT 1 FROM permission_decisions WHERE decision_id = ?')
        .get(rejectedDecisionId)
    ).toBeUndefined();
    coreCheck.close();

    // 2. Absent reviewed evidence -> stops every governed path BEFORE any effect!
    const absentCountBefore = (await readPolicyReviewedGenerationOffMain(h.dataRoot)).count;
    await expect(
      admitGovernedPolicyWrite({
        coreDb: { dataRoot: h.dataRoot },
        actor: h.adminActor,
        candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(doc1) },
        proposal: {
          schemaVersion: 1,
          proposer: { kind: 'human', id: h.adminUserId },
          rationale: 'Absent reviewedGeneration',
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposed: doc1,
          validation: 'valid',
        },
        requestId: randomUUID(),
        threadId: h.threadId,
        turnId: h.turnId,
        serverMode: true,
        loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
        expectedReviewedGeneration: undefined as unknown as string,
      })
    ).rejects.toMatchObject({ code: 'policy_generation_conflict' });

    await expect(
      client.write(
        coreTarget(h.dataRoot),
        policyStorageOperations.ops.policyWriteAdmit,
        {
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
          proposedDocument: doc1,
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposedRevision: policyDigest(doc1),
          decisionId: allocateEntityId('pd'),
          candidateArtifactId: allocateEntityId('ar'),
          proposalDigest: policyDigest(doc1),
          requestId: randomUUID(),
          threadId: h.threadId,
          turnId: h.turnId,
        } as unknown as PolicyWriteAdmitInput,
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await readPolicyReviewedGenerationOffMain(h.dataRoot)).count).toBe(absentCountBefore);

    const absentHistoryArtifactId = allocateEntityId('ar');
    await expect(
      client.write(
        historyTarget,
        artifactStorageOperations.ops.output,
        {
          workspaceId: h.historyWorkspaceId,
          caller: CORE_CALLER,
          workspaceRoot: historyRoot,
          contentRoot,
          turnId: h.turnId,
          requestId: randomUUID(),
          artifactId: absentHistoryArtifactId,
          kind: 'report',
          title: 'Absent reviewedGeneration in History guard',
          content: { format: 'json', body: '{}' },
          policyGuard: {
            actor: toStoragePolicyActor(h.adminActor),
            serverMode: true,
            loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
          } as unknown as PolicyHistoryGuard,
        },
        { failOnFrozen: true }
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(existsSync(artifactVersionRecordPath(historyRoot, absentHistoryArtifactId, 1))).toBe(
      false
    );

    const admittedAtG2 = await admitGovernedPolicyWrite({
      coreDb: { dataRoot: h.dataRoot },
      actor: h.adminActor,
      candidate: { artifactId: allocateEntityId('ar'), contentDigest: policyDigest(doc2) },
      proposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: h.adminUserId },
        rationale: 'Unchanged G2',
        baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        proposed: doc2,
        validation: 'valid',
      },
      requestId: randomUUID(),
      threadId: h.threadId,
      turnId: h.turnId,
      serverMode: true,
      loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
      expectedReviewedGeneration: g2,
    });
    expect(admittedAtG2.reviewedGeneration).toBe(g2);
  });
});
