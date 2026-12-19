import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { createBetterAuth } from './auth/better-auth.js';
import { isScopeAdmitted, refuseScope, scopeAdmissionFailures } from './bootstrap/readiness.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { recordWorkspaceEvidenceBundle } from './evidence-bundles.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { FsStore } from './lib/store.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  requireSchedulerExecutionAttempt,
} from './runtime/execution-attempts.js';
import { createDefaultWorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  markWorkerStorageAttachmentUnknown,
} from './runtime/worker-storage-bindings.js';
import { recordWorkspaceQuarantineRecord } from './runtime/workspace-quarantine-records.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { isCoreWriteWireCommandEnvelope } from './storage/core-write-ports.js';
import * as databases from './storage/db.js';
import { workspaceDbPath } from './storage/fs-layout.js';
import { applyMigrations } from './storage/migrate.js';
import {
  readRetirementNanoHostTables,
  readRetirementWorkerStorageStates,
} from './storage/test-support/workspace-retirement.fixture.js';
import { verifyAndMigrateExistingScopedDatabases } from './storage/workspace-storage-migration.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from './test-support/native-environment.js';
import { workspaceMembershipDecisionFixture } from './test-support/resource-policy.js';
import {
  setTestNanoHostSandboxSlots,
  testVolumeAllocation,
} from './test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from './test-support/scheduler-admissions.js';
import { TEST_NANOHOST_PHYSICAL_EPOCH } from './test-support/stock-nanohost-peer.js';
import { createTestStore } from './test-support/store.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from './test-support/workspace-membership.js';
import { readMembershipLocationRows } from './test-support/workspace-membership-location.js';
import { createWorkspaceDeletionRequest } from './workspace-deletion-request.js';
import { createWorkspaceInvitation } from './workspace-sharing.js';

const OPERATION = 'workspace.retire-quarantined';
const NOW = '2026-10-20T00:00:00.000Z';
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

/** Inventories every entry without following links; inode identity detects replacement and hard-link loss. */
function retainedTree(root: string): unknown[] {
  if (!existsSync(root)) return [];
  const entries: unknown[] = [];
  const visit = (relative: string) => {
    const path = join(root, relative);
    const stat = lstatSync(path);
    entries.push({
      relative,
      mode: stat.mode,
      ino: stat.ino,
      nlink: stat.nlink,
      value: stat.isSymbolicLink()
        ? readlinkSync(path)
        : stat.isFile()
          ? readFileSync(path).toString('base64')
          : null,
    });
    if (stat.isDirectory())
      for (const name of readdirSync(path).sort()) visit(join(relative, name));
  };
  visit('.');
  return entries;
}

/** Composes native HTTP, current credentials, real Core, file Store and the existing mutation gate. */
async function fixture(
  fault: 'corrupt' | 'missing' | 'records' | 'index' | 'healthy' = 'corrupt',
  options: { readonly runtimeFences?: boolean } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'retained-retirement-'));
  const coreDb = databases.openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const adminEmail = [randomUUID(), ['example', 'invalid'].join('.')].join('@');
  const auth = createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  });
  const administrator = await auth.api.signUpEmail({
    body: { name: 'Retirement administrator', email: adminEmail, password: randomUUID() },
  });
  const store = createTestStore({ dataRoot });
  const workspaceId = (await store.createWorkspace('Retained private canary')).id;
  const siblingId = (await store.createWorkspace('Healthy sibling')).id;
  for (const id of [workspaceId, siblingId])
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: id, ownerUserId: FIXTURE_LOCAL_USER_ID });
  const invitation = coreDb.sqlite.transaction(() =>
    createWorkspaceInvitation({
      authorization: workspaceMembershipDecisionFixture(coreDb, FIXTURE_LOCAL_USER_ID, workspaceId),
      coreDb,
      workspaceId,
      inviterUserId: FIXTURE_LOCAL_USER_ID,
      inviteeEmail: adminEmail,
      now: new Date(NOW),
    })
  )();
  expect(invitation.kind).toBe('created');
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: administrator.user.id,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const member = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    scope: 'workspace',
    workspaceIds: [workspaceId, siblingId],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const gateway = createDefaultWorkerMcpGateway(coreDb);
  const executor = new SimulatedTurnExecutor({ coreDb });
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    mode: 'server',
    workerMcpGateway: gateway,
    turnExecutor: executor,
  });
  disposals.push(async () => {
    await gateway.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const db = databases.openWorkspaceDb(dataRoot, workspaceId);
  try {
    recordWorkspaceEvidenceBundle(db, {
      id: 'ev_retirement_hold',
      workspaceId,
      threadId: null,
      goalId: null,
      turnId: null,
      launchId: null,
      backendType: null,
      sourceKind: 'test',
      summary: 'Retained hold',
      rawEvidenceRefs: [],
      redactedEvidenceRefs: [],
      contentDigests: [],
      retentionClass: 'legal-hold',
      sensitivityClass: 'product-safe',
      importStatus: 'verified',
      requiredFeatures: [],
      createdAt: NOW,
    });
    recordWorkspaceQuarantineRecord(db, {
      id: 'quarantine_retirement_hold',
      workspaceId,
      lifecycleRecordIds: [],
      failureKind: 'schema_failure',
      storageRef: 'evidence/quarantine/retained.json',
      retentionClass: 'legal-hold',
      requiredHumanDecision: 'Release legal hold.',
      resolution: 'pending',
      createdAt: NOW,
      updatedAt: NOW,
      resolvedAt: null,
    });
  } finally {
    db.sqlite.close();
  }
  // Opaque retained material is not an invented product record or a replacement hold authority.
  const opaque = join(workspaceRoot, 'evidence', 'retained-opaque');
  mkdirSync(opaque, { recursive: true });
  writeFileSync(join(opaque, 'original.bin'), Buffer.from([0, 255, 1, 128]));
  // Earlier healthy Turns produced the runtime facts; the Workspace authority fails afterwards.
  const runtimeFences = options.runtimeFences
    ? await retainRuntimeFences({ coreDb, store, workspaceId })
    : undefined;
  await shutdownControlStoreWorkerClient();
  if (fault === 'missing') rmSync(workspaceDbPath(dataRoot, workspaceId));
  if (fault === 'corrupt')
    writeFileSync(
      workspaceDbPath(dataRoot, workspaceId),
      'Unreadable Workspace authority; never an empty hold inventory.'
    );
  // Readable product records do not own admission after the native cutover.
  if (fault === 'records')
    writeFileSync(
      join(workspaceRoot, 'workspace-record.json'),
      '{invalid disposable record projection'
    );
  if (fault === 'index')
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'index' });
  await verifyAndMigrateExistingScopedDatabases(dataRoot, () =>
    FsStore.validateFileAuthority(dataRoot)
  );
  expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(
    fault === 'healthy' || fault === 'index' || fault === 'records'
  );
  expect(isScopeAdmitted(dataRoot, 'workspace', siblingId)).toBe(true);
  // The retained Native facts stay readable through the owner that Boot admits again.
  if (runtimeFences) await reopenAdmittedTestNanoHost(coreDb);
  // Add opaque links after the real admission check; the command must not traverse or change them.
  linkSync(join(opaque, 'original.bin'), join(opaque, 'hardlink.bin'));
  symlinkSync('original.bin', join(opaque, 'relative-link'));
  const revision = readPublishedWorkspaceRevision(coreDb, workspaceId);
  const request = {
    workspaceId,
    requestId: randomUUID(),
    expectedRegistryRevision: revision,
    confirmation: `retire-quarantined-workspace:${workspaceId}:${revision}`,
  };
  const call = (operation: string, input: Record<string, unknown> = {}, secret = admin.secret) =>
    app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        ...(typeof input.requestId === 'string' ? { 'x-openkit-request-id': input.requestId } : {}),
      },
      body: JSON.stringify(input),
    });
  return {
    dataRoot,
    coreDb,
    store,
    workspaceId,
    siblingId,
    workspaceRoot,
    admin,
    member,
    gateway,
    executor,
    app,
    request,
    call,
    runtimeFences,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Reads Core authority, not a content projection or a response-derived expectation. */
function registry(f: Fixture) {
  return f.coreDb.sqlite
    .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
    .get(f.workspaceId);
}

/** Keeps the native Core rows byte-for-byte, including unknown outcomes and storage associations. */
function rows(f: Fixture, table: string) {
  if (table === 'workspace_members' || table === 'workspace_invitations') {
    const path = workspaceDbPath(f.dataRoot, f.workspaceId);
    if (!existsSync(path)) return [];
    try {
      return readMembershipLocationRows(path, table) ?? [];
    } catch {
      return [];
    }
  }
  return f.coreDb.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

/** Creates existing runtime facts without launching a Worker or claiming an external effect. */
async function retainRuntimeFences(f: {
  readonly coreDb: databases.CoreDb;
  readonly store: FsStore;
  readonly workspaceId: string;
}) {
  const target = await recordTestNativeRuntimeTarget(f.coreDb, 'retirement-target');
  // Three earlier Turns each hold one Sandbox allocation on this Host.
  await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    setTestNanoHostSandboxSlots(sqlite, target.targetId, 3)
  );
  const nanoHost = currentAdmittedTestNanoHostOwner(f.coreDb);
  if (!nanoHost) throw new Error('Retirement fixture has no admitted NanoHost owner.');
  const configManager = createRuntimeConfigManager({ dataRoot: f.coreDb.dataRoot });
  await configManager.bindNativePolicyPublication(f.coreDb);
  const emptyPolicy = { schemaVersion: 1, statements: [] } as const;
  const layout = {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/tmp/openkit-bootstrap',
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/workspace' }],
  };
  for (const state of ['allocating', 'attached', 'unknown']) {
    // Each storage association comes from an earlier Turn's own attempt, as production writes it:
    // reservation and activation bound to that attempt, the uncertain-contact fence on the admitted owner.
    const thread = await f.store.createThread(f.workspaceId, `Earlier Turn ${state}`);
    const entry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `retirement-history-${state}`,
      requestedAgentId: 'agent_retirement',
      text: 'Earlier Turn that prepared the retained storage.',
      threadId: thread.id,
      triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
      turnId: testEntityId('tu', `retirement-history-${state}`),
      workspaceId: f.workspaceId,
    });
    const { attemptId } = await createSchedulerExecutionAttempt(f.coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    // The original preparation tuple, committed through the same owner commands production uses
    // before any storage post (commitPreparedLaunchForTurn on an admitted NanoHost owner).
    const launchId = testEntityId('launch', `retirement-${state}`);
    const preparation = {
      attemptId,
      launchId,
      inputRef: `aepsnap_${entry.turnId}_${launchId}`,
      bindingRef: `attempt-binding:${attemptId}`,
    };
    try {
      await bindSchedulerExecutionAttemptSession(f.coreDb, preparation);
      await finalizeSchedulerExecutionAttemptInput(f.coreDb, preparation);
      const original = requireSchedulerExecutionAttempt(f.coreDb, attemptId);
      const owner: AdmittedWorkerStorageAttachment = {
        attemptId,
        target,
        readSnapshot: nanoHost.readSnapshot,
        write: nanoHost.writeStorageAttachment,
        // The production storageAttachmentAdmission predicate: the open, pre-submission attempt
        // still carries its original non-null binding, exact package input and exact AgentSession.
        expectedAttempt: {
          expectedAttemptBackendId: 'nanohost',
          expectedAttemptBindingRef: original.bindingRef ?? '',
          expectedAttemptInputRef: preparation.inputRef,
          expectedAttemptLaunchId: preparation.launchId,
        },
      };
      // The Volume reservation and its Sandbox(Allocating) row commit together
      // (worker-storage-binding-codecs.ts reservation, worker-storage-binding-native.ts).
      const { sandboxAllocation, sandboxBindingRef } = testVolumeAllocation(
        TEST_NANOHOST_PHYSICAL_EPOCH,
        NOW,
        undefined,
        testEntityId('sbxi', `retirement-${state}`)
      );
      const reserved = await createAndReserveWorkerStorageAttachment(
        f.coreDb,
        {
          sandboxAllocation,
          sandboxBindingRef,
          launchId,
          authorizeContributors: async (contributors) => {
            const policy =
              configManager
                .current()
                .workspaceConfigs.find((entry) => entry.workspaceId === f.workspaceId)?.config
                .workspace.policy?.mediation ?? emptyPolicy;
            const audience = await nanoHost.readSnapshot(
              'nanohost.core-workspace-storage-audience',
              [
                f.workspaceId,
                {
                  workspaceId: f.workspaceId,
                  threadId: entry.threadId,
                  turnId: entry.turnId,
                  triggerActor: entry.triggerActor,
                  launchId,
                  packageSnapshotId: preparation.inputRef,
                  agentId: entry.requestedAgentId,
                },
                policy,
                contributors.map(({ workspaceId, threadId, contributorRef }) => ({
                  workspaceId,
                  threadId,
                  contributorRef,
                })),
              ]
            );
            if (audience.state !== 'ready')
              throw new Error(`NanoHost audience read: ${audience.reason}`);
            return audience.value;
          },
          deploymentId: target.deploymentId,
          layout,
          now: NOW,
          purpose: 'work',
          responsibleUserId: FIXTURE_LOCAL_USER_ID,
          runtimeTargetId: target.targetId,
          threadId: thread.id,
          workspaceId: f.workspaceId,
        },
        owner
      );
      if (state === 'attached')
        await activateWorkerStorageAttachment(
          f.coreDb,
          {
            attachmentGeneration: reserved.attachmentGeneration,
            expectedRevision: reserved.revision,
            sandboxBindingRef,
            createOriginPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
            storageRef: reserved.storageRef,
            targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
            now: NOW,
          },
          owner
        );
      if (state === 'unknown')
        await markWorkerStorageAttachmentUnknown(
          f.coreDb,
          {
            attachmentGeneration: reserved.attachmentGeneration,
            expectedRevision: reserved.revision,
            storageRef: reserved.storageRef,
            now: NOW,
          },
          nanoHost.workerStorageBinding
        );
    } finally {
      await closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
        attemptId,
        cause: 'worker-final-phase',
        noOutstandingEffects: true,
      });
    }
  }
  // A later Turn's submission is still unresolved; it holds the Workspace placement.
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'retirement-queue',
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    workspaceId: f.workspaceId,
    threadId: testEntityId('th', 'retirement-thread'),
    turnId: testEntityId('tu', 'retirement-turn'),
    inputRef: schedulerFixtureInput(
      f.workspaceId,
      testEntityId('tu', 'retirement-turn'),
      'Retained private runtime input'
    ),
    requestedAgentId: 'agent_retirement',
    now: () => NOW,
  });
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'retirement-attempt'),
    launchId: testEntityId('launch', 'retirement-session'),
    inputRef: 'retained-package',
    bindingRef: 'retained-binding',
    sessionCompatibilityKey: 'b'.repeat(64),
    operationId: 'retained-uncertain-submission',
    now: () => NOW,
  });
  const coreTables = ['scheduler_execution_attempts', 'scheduler_admission_entries'];
  const all = (sqlite: { prepare(sql: string): { all(): unknown[] } }, table: string) =>
    sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const states = readRetirementWorkerStorageStates(f.coreDb.dataRoot);
  // Create publishes the Volume Attached with its Sandbox Allocating (S1/V1); activation opens the
  // Sandbox; the third association is fenced unknown.
  expect(states, 'precondition: the actual allocating, attached and unknown associations').toEqual([
    'attached',
    'attached',
    'unknown',
  ]);
  return () => ({
    ...Object.fromEntries(coreTables.map((table) => [table, all(f.coreDb.sqlite, table)])),
    ...readRetirementNanoHostTables(f.coreDb.dataRoot),
  });
}

function postedCommand(frame: unknown) {
  return (isCoreWriteWireCommandEnvelope(frame) ? frame.command : frame) as
    | {
        id?: number;
        database?: string;
        operation?: string;
        input?: { command?: string; request?: { requestId?: string } };
      }
    | undefined;
}

/** Refusal must come from a registered operation, never from its absent route. */
async function expectRefused(response: Response, status: number, code: string) {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toMatchObject({ code });
}

/** The exact owner grammar makes retained retirement distinct from deletion or capacity release. */
async function expectRetired(f: Fixture, response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json();
  expect(body).toEqual({
    retirement: {
      workspaceId: f.workspaceId,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      registryRevision: f.request.expectedRegistryRevision + 1,
      status: 'retired',
      dataRetained: true,
      storageReclaimed: false,
    },
  });
  return body;
}

describe('retained-only quarantine retirement: native operation and Core authority', () => {
  it('natively retires the original whole Core tuple with Main query-only and exact cold readback', async () => {
    const f = await fixture();
    const retained = retainedTree(f.workspaceRoot);
    const ordinaryCoreRefusals: string[] = [];
    const prepare = f.coreDb.sqlite.prepare.bind(f.coreDb.sqlite);
    vi.spyOn(f.coreDb.sqlite, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (/UPDATE workspace_registry SET status = 'retired'/.test(sql)) {
        const run = statement.run.bind(statement);
        vi.spyOn(statement, 'run').mockImplementation((...args) => {
          try {
            return run(...args);
          } catch (error) {
            ordinaryCoreRefusals.push((error as { code: string }).code);
            throw error;
          }
        });
      }
      return statement;
    });
    f.coreDb.sqlite.pragma('query_only = ON');
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    const response = await f.call(OPERATION, f.request);
    expect(ordinaryCoreRefusals).toEqual([]);
    await expectRetired(f, response);
    const frames = post.mock.calls
      .map(([frame]) => postedCommand(frame))
      .filter((frame) => frame?.operation === 'core-sharing' && frame.input?.command === OPERATION);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.database).toBe(`core:${f.coreDb.sqlite.name}`);
    const committed = {
      registry: registry(f),
      audit: rows(f, 'audit_events'),
      receipts: rows(f, 'idempotency_requests'),
    };
    expect(committed.registry).toMatchObject({
      status: 'retired',
      revision: f.request.expectedRegistryRevision + 1,
    });
    expect(
      committed.audit.filter((row) => (row as { action: string }).action === OPERATION)
    ).toHaveLength(1);
    expect(
      committed.receipts.filter(
        (row) => (row as { command_name: string }).command_name === OPERATION
      )
    ).toHaveLength(1);
    expect(retainedTree(f.workspaceRoot)).toEqual(retained);
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)).toBe(
      true
    );
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    const reopened = databases.openCoreDb(f.dataRoot);
    try {
      expect(
        reopened.sqlite
          .prepare('SELECT * FROM workspace_registry WHERE workspace_id=?')
          .get(f.workspaceId)
      ).toEqual(committed.registry);
      expect(reopened.sqlite.prepare('SELECT * FROM audit_events ORDER BY rowid').all()).toEqual(
        committed.audit
      );
      expect(
        reopened.sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY rowid').all()
      ).toEqual(committed.receipts);
    } finally {
      reopened.sqlite.close();
    }
  });

  it.each(['quarantine', 'administrator'] as const)(
    'refuses a genuinely held retirement after losing current %s before its protected write',
    async (loss) => {
      const f = await fixture();
      const before = {
        registry: registry(f),
        audit: rows(f, 'audit_events'),
        receipts: rows(f, 'idempotency_requests'),
      };
      const retained = retainedTree(f.workspaceRoot);
      const client = getControlStoreWorkerClient();
      const original = client.coreSharing.bind(client);
      let release = () => {};
      let entered!: () => void;
      const admitted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      vi.spyOn(client, 'coreSharing').mockImplementation(async (...args) => {
        if (args[1].command !== OPERATION) return original(...args);
        release = await client.pauseForDataRootBackup(args[0]);
        const result = original(...args);
        entered();
        return result;
      });
      const post = vi.spyOn(Worker.prototype, 'postMessage');
      const pending = f.call(OPERATION, f.request);
      try {
        await Promise.race([
          admitted,
          pending.then(() => {
            throw new Error('Retirement did not enter the real Core posting hold.');
          }),
        ]);
        expect(
          post.mock.calls.filter(([frame]) => {
            const command = postedCommand(frame);
            return command?.operation === 'core-sharing' && command.input?.command === OPERATION;
          })
        ).toHaveLength(0);
        if (loss === 'quarantine') {
          refuseScope(f.dataRoot, { scope: 'workspace', id: f.workspaceId, check: 'retired' });
          expect(scopeAdmissionFailures(f.dataRoot)).toContainEqual({
            scope: 'workspace',
            id: f.workspaceId,
            check: 'retired',
          });
        } else
          expect(revokeOpenKitAccessTokenRecord(f.coreDb, f.admin.tokenId)?.status).toBe('revoked');
        release();
        await expectRefused(
          await pending,
          loss === 'quarantine' ? 409 : 403,
          loss === 'quarantine' ? 'recovery_required' : 'deployment_admin_required'
        );
        expect(registry(f)).toEqual(before.registry);
        expect(rows(f, 'audit_events')).toEqual(before.audit);
        expect(rows(f, 'idempotency_requests')).toEqual(before.receipts);
        expect(retainedTree(f.workspaceRoot)).toEqual(retained);
        expect(
          getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
        ).toBe(true);
        expect(
          post.mock.calls.filter(([frame]) => {
            const command = postedCommand(frame);
            return command?.operation === 'core-sharing' && command.input?.command === OPERATION;
          })
        ).toHaveLength(loss === 'quarantine' ? 0 : 1);
      } finally {
        release();
        await pending;
      }
    }
  );

  it('keeps retirement unknown after its genuine committed ACK is held then lost without reposting', async () => {
    const f = await fixture();
    const retained = retainedTree(f.workspaceRoot);
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    let selectedWorker: Worker | undefined;
    let arrived!: () => void;
    const committed = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const emit = Worker.prototype.emit;
    const crossing = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
      this: Worker,
      event: string | symbol,
      ...args: unknown[]
    ) {
      const raw = args[0] as
        | {
            kind?: string;
            id?: number;
            reply?: { id?: number; status?: string; operation?: string };
            status?: string;
            operation?: string;
          }
        | undefined;
      const reply = raw?.kind === 'core-write-reply' ? raw.reply : raw;
      const replyId = raw?.kind === 'core-write-reply' ? (raw.id ?? reply?.id) : reply?.id;
      const matchedFrame = post.mock.calls.find(([frame]) => {
        const command = postedCommand(frame);
        return (
          command?.operation === 'core-sharing' &&
          command.input?.command === OPERATION &&
          command.input?.request?.requestId === f.request.requestId
        );
      })?.[0] as { id?: number } | undefined;
      if (
        event === 'message' &&
        reply?.status === 'ok' &&
        reply.operation === 'core-sharing' &&
        matchedFrame?.id !== undefined &&
        matchedFrame.id === replyId &&
        !selectedWorker
      ) {
        selectedWorker = this;
        arrived();
        return true;
      }
      return emit.call(this, event, ...args);
    });
    let continued = false;
    const pending = f.call(OPERATION, f.request).then((response) => {
      continued = true;
      return response;
    });
    try {
      await Promise.race([
        committed,
        pending.then(() => {
          throw new Error('Retirement returned before its genuine native ACK.');
        }),
      ]);
      expect(continued).toBe(false);
      const tuple = {
        registry: registry(f),
        audit: rows(f, 'audit_events'),
        receipts: rows(f, 'idempotency_requests'),
      };
      expect(tuple.registry).toMatchObject({
        status: 'retired',
        revision: f.request.expectedRegistryRevision + 1,
      });
      expect(
        tuple.audit.filter((row) => (row as { action: string }).action === OPERATION)
      ).toHaveLength(1);
      expect(
        tuple.receipts.filter((row) => (row as { command_name: string }).command_name === OPERATION)
      ).toHaveLength(1);
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
      ).toBe(true);
      expect(retainedTree(f.workspaceRoot)).toEqual(retained);
      await selectedWorker!.terminate();
      await expectRefused(await pending, 409, 'recovery_required');
      expect(
        post.mock.calls.filter(([frame]) => {
          const command = postedCommand(frame);
          return (
            command?.operation === 'core-sharing' &&
            command.input?.command === OPERATION &&
            command.input?.request?.requestId === f.request.requestId
          );
        })
      ).toHaveLength(1);
      expect(registry(f)).toEqual(tuple.registry);
      expect(rows(f, 'audit_events')).toEqual(tuple.audit);
      expect(rows(f, 'idempotency_requests')).toEqual(tuple.receipts);
      expect(retainedTree(f.workspaceRoot)).toEqual(retained);
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
      ).toBe(true);
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      const reopened = databases.openCoreDb(f.dataRoot);
      try {
        expect(
          reopened.sqlite
            .prepare('SELECT * FROM workspace_registry WHERE workspace_id=?')
            .get(f.workspaceId)
        ).toEqual(tuple.registry);
        expect(reopened.sqlite.prepare('SELECT * FROM audit_events ORDER BY rowid').all()).toEqual(
          tuple.audit
        );
        expect(
          reopened.sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY rowid').all()
        ).toEqual(tuple.receipts);
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      crossing.mockRestore();
      if (selectedWorker && selectedWorker.threadId !== -1) await selectedWorker.terminate();
      await pending;
    }
  });

  it('CONTROL: current administrator and member reach baseline authority and the healthy sibling makes progress', async () => {
    const f = await fixture();
    const siblingRevision = readPublishedWorkspaceRevision(f.coreDb, f.siblingId);
    const response = await f.call('workspace.access-recovery-read', { workspaceId: f.siblingId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      recovery: {
        workspaceId: f.siblingId,
        registryRevision: siblingRevision,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
      },
    });
    const members = await f.call(
      'workspace.member-list',
      { workspaceId: f.siblingId },
      f.member.secret
    );
    expect(members.status).toBe(200);
    const thread = await f.store.createThread(f.siblingId, 'Retirement sibling progress');
    expect(f.store.getThread(f.siblingId, thread.id)).toMatchObject({ id: thread.id });
    expect(scopeAdmissionFailures(f.dataRoot)).toContainEqual({
      scope: 'workspace',
      id: f.workspaceId,
      check: 'database',
    });
  });

  it.each(['corrupt', 'missing'] as const)(
    'CONTROL: ordinary deletion cannot bypass %s hold authority',
    async (fault) => {
      const f = await fixture(fault);
      const before = registry(f);
      const tree = retainedTree(f.workspaceRoot);
      await expectRefused(
        await f.call('workspace.delete', {
          ...f.request,
          confirmation: `permanently-delete-workspace:${f.workspaceId}:${f.request.expectedRegistryRevision}`,
        }),
        409,
        'recovery_required'
      );
      expect(registry(f)).toEqual(before);
      expect(retainedTree(f.workspaceRoot)).toEqual(tree);
      expect(
        existsSync(join(f.dataRoot, 'server', 'exports', 'workspace-deletions', f.workspaceId))
      ).toBe(false);
    }
  );

  it.each(['corrupt', 'missing'] as const)(
    'retires %s authority without opening content, altering any retained entry or releasing runtime fences',
    async (fault) => {
      const f = await fixture(fault, { runtimeFences: true });
      const runtime = f.runtimeFences;
      if (!runtime) throw new Error('Retirement fixture has no runtime fences.');
      const beforeRuntime = runtime();
      const tree = retainedTree(f.workspaceRoot);
      const exports = retainedTree(join(f.dataRoot, 'server', 'exports'));
      const members = rows(f, 'workspace_members');
      const invitations = rows(f, 'workspace_invitations');
      const open = vi.spyOn(databases, 'openWorkspaceDb');
      const bootOpen = vi.spyOn(databases, 'openBootVerifiedWorkspaceDb');
      const content = vi.spyOn(f.store, 'getWorkspace');
      const listing = vi.spyOn(f.store, 'listWorkspaces');
      const submit = vi.spyOn(f.executor, 'submit');
      const release = vi.spyOn(f.executor, 'release');
      const response = await f.call(OPERATION, f.request);
      expect(open).not.toHaveBeenCalled();
      expect(bootOpen).not.toHaveBeenCalled();
      expect(content).not.toHaveBeenCalled();
      expect(listing).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(runtime()).toEqual(beforeRuntime);
      expect(retainedTree(f.workspaceRoot)).toEqual(tree);
      expect(retainedTree(join(f.dataRoot, 'server', 'exports'))).toEqual(exports);
      expect(rows(f, 'workspace_members')).toEqual(members);
      expect(rows(f, 'workspace_invitations')).toEqual(invitations);
      await expectRetired(f, response);
      expect(registry(f)).toMatchObject({
        status: 'retired',
        revision: f.request.expectedRegistryRevision + 1,
        owner_user_id: FIXTURE_LOCAL_USER_ID,
      });
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
      ).toBe(true);
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
      ).toBeNull();
      const sibling = await f.call(
        'workspace.member-list',
        { workspaceId: f.siblingId },
        f.member.secret
      );
      expect(sibling.status).toBe(200);
    }
  );

  it('rejects an original owner without administrator authority before disclosing a quarantined target', async () => {
    const f = await fixture();
    const before = registry(f);
    await expectRefused(
      await f.call(OPERATION, f.request, f.member.secret),
      403,
      'deployment_admin_required'
    );
    await expectRefused(
      await f.call(
        OPERATION,
        { ...f.request, workspaceId: testEntityId('ws', 'retirement-absent') },
        f.member.secret
      ),
      403,
      'deployment_admin_required'
    );
    expect(registry(f)).toEqual(before);
  });

  it.each(['healthy', 'index', 'records'] as const)(
    'refuses %s scope without canonical authority quarantine',
    async (fault) => {
      const f = await fixture(fault);
      const before = registry(f);
      const tree = retainedTree(f.workspaceRoot);
      await expectRefused(await f.call(OPERATION, f.request), 409, 'recovery_required');
      expect(registry(f)).toEqual(before);
      expect(retainedTree(f.workspaceRoot)).toEqual(tree);
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
      ).toBe(false);
    }
  );

  it.each(['revision', 'confirmation', 'missing-registry', 'deletion-owned'] as const)(
    'refuses %s without a retirement receipt or authority change',
    async (conflict) => {
      const f = await fixture();
      const request = { ...f.request };
      if (conflict === 'revision') {
        request.expectedRegistryRevision += 1;
        request.confirmation = `retire-quarantined-workspace:${f.workspaceId}:${request.expectedRegistryRevision}`;
      }
      if (conflict === 'confirmation')
        request.confirmation = `permanently-delete-workspace:${f.workspaceId}:${request.expectedRegistryRevision}`;
      if (conflict === 'missing-registry') {
        request.workspaceId = testEntityId('ws', 'retirement-absent');
        request.confirmation = `retire-quarantined-workspace:${request.workspaceId}:${request.expectedRegistryRevision}`;
      }
      if (conflict === 'deletion-owned')
        createWorkspaceDeletionRequest(f.dataRoot, {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          originalOwnerUserId: FIXTURE_LOCAL_USER_ID,
          initiatingUserId: FIXTURE_LOCAL_USER_ID,
          expectedRegistryRevision: f.request.expectedRegistryRevision,
          confirmation: `permanently-delete-workspace:${f.workspaceId}:${f.request.expectedRegistryRevision}`,
          createdAt: NOW,
        });
      const before = registry(f);
      const receipts = rows(f, 'idempotency_requests');
      const tree = retainedTree(f.workspaceRoot);
      await expectRefused(
        await f.call(OPERATION, request),
        conflict === 'confirmation' ? 400 : 409,
        conflict === 'confirmation'
          ? 'invalid_request'
          : conflict === 'revision'
            ? 'revision_conflict'
            : conflict === 'deletion-owned'
              ? 'workspace_deletion_in_progress'
              : 'recovery_required'
      );
      expect(registry(f)).toEqual(before);
      expect(rows(f, 'idempotency_requests')).toEqual(receipts);
      expect(retainedTree(f.workspaceRoot)).toEqual(tree);
    }
  );

  it('collapses duplicate delivery, retains the original audit/receipt, and conflicts on changed input or a second request', async () => {
    const f = await fixture();
    const beforeAudit = rows(f, 'audit_events');
    const beforeReceipts = rows(f, 'idempotency_requests');
    const responses = await Promise.all([
      f.call(OPERATION, f.request),
      f.call(OPERATION, f.request),
    ]);
    const result = await expectRetired(f, responses[0]!);
    expect(await expectRetired(f, responses[1]!)).toEqual(result);
    const audit = rows(f, 'audit_events');
    expect(audit).toHaveLength(beforeAudit.length + 1);
    expect(JSON.stringify(audit.at(-1))).toContain(f.workspaceId);
    expect(JSON.stringify(audit.at(-1))).toContain(f.request.requestId);
    expect(JSON.stringify(audit.at(-1))).toContain(f.admin.record.ownerUserId);
    const receipts = rows(f, 'idempotency_requests');
    expect(receipts).toEqual([
      ...beforeReceipts,
      expect.objectContaining({ command_name: OPERATION, request_id: f.request.requestId }),
    ]);
    await expectRetired(f, await f.call(OPERATION, f.request));
    await expectRefused(
      await f.call(OPERATION, {
        ...f.request,
        expectedRegistryRevision: f.request.expectedRegistryRevision + 1,
        confirmation: `retire-quarantined-workspace:${f.workspaceId}:${f.request.expectedRegistryRevision + 1}`,
      }),
      409,
      'idempotency_key_conflict'
    );
    await expectRefused(
      await f.call(OPERATION, {
        ...f.request,
        workspaceId: f.siblingId,
        confirmation: `retire-quarantined-workspace:${f.siblingId}:${f.request.expectedRegistryRevision}`,
      }),
      409,
      'idempotency_key_conflict'
    );
    await expectRefused(
      await f.call(OPERATION, { ...f.request, requestId: randomUUID() }),
      409,
      'recovery_required'
    );
    expect(rows(f, 'audit_events')).toEqual(audit);
    expect(rows(f, 'idempotency_requests')).toEqual(receipts);
    expect(registry(f)).toMatchObject({
      revision: f.request.expectedRegistryRevision + 1,
      status: 'retired',
    });
  });

  it.each([
    'missing-receipt',
    'missing-audit',
    'contradictory-registry',
    'expired-receipt',
  ] as const)('fails closed on %s instead of applying retirement again', async (fault) => {
    const f = await fixture();
    await expectRetired(f, await f.call(OPERATION, f.request));
    if (fault === 'missing-receipt')
      f.coreDb.sqlite
        .prepare('DELETE FROM idempotency_requests WHERE command_name = ? AND request_id = ?')
        .run(OPERATION, f.request.requestId);
    if (fault === 'missing-audit')
      f.coreDb.sqlite
        .prepare('DELETE FROM audit_events WHERE action = ? AND request_id = ?')
        .run(OPERATION, f.request.requestId);
    if (fault === 'contradictory-registry')
      f.coreDb.sqlite
        .prepare('UPDATE workspace_registry SET revision = revision + 1 WHERE workspace_id = ?')
        .run(f.workspaceId);
    if (fault === 'expired-receipt')
      f.coreDb.sqlite
        .prepare(
          "UPDATE idempotency_requests SET expires_at = '2000-01-01T00:00:00.000Z' WHERE command_name = ? AND request_id = ?"
        )
        .run(OPERATION, f.request.requestId);
    const before = registry(f);
    const audit = rows(f, 'audit_events');
    const receipts = rows(f, 'idempotency_requests');
    await expectRefused(await f.call(OPERATION, f.request), 409, 'recovery_required');
    expect(registry(f)).toEqual(before);
    expect(rows(f, 'audit_events')).toEqual(audit);
    expect(rows(f, 'idempotency_requests')).toEqual(receipts);
  });

  it.each(['audit_events', 'idempotency_requests'] as const)(
    'rolls back all Core retirement authority when %s insertion fails, then permits the original request',
    async (table) => {
      const f = await fixture();
      const before = registry(f);
      const audit = rows(f, 'audit_events');
      const receipts = rows(f, 'idempotency_requests');
      const post = vi.spyOn(Worker.prototype, 'postMessage');
      const exactCommand = table === 'audit_events' ? 'action' : 'command_name';
      f.coreDb.sqlite.exec(
        `CREATE TRIGGER refuse_retirement_insert BEFORE INSERT ON ${table} WHEN NEW.${exactCommand}='workspace.retire-quarantined' BEGIN SELECT RAISE(ABORT, 'retirement fault injection'); END`
      );
      const response = await f.call(OPERATION, f.request);
      // A missing route does not prove transaction rollback. The retry below must reach success too.
      await expectRefused(response, 409, 'recovery_required');
      expect(registry(f)).toEqual(before);
      expect(rows(f, 'audit_events')).toEqual(audit);
      expect(rows(f, 'idempotency_requests')).toEqual(receipts);
      expect(
        post.mock.calls.filter(([frame]) => {
          const command = postedCommand(frame);
          return command?.operation === 'core-sharing' && command.input?.command === OPERATION;
        })
      ).toHaveLength(1);
      f.coreDb.sqlite.exec('DROP TRIGGER refuse_retirement_insert');
      await expectRetired(f, await f.call(OPERATION, f.request));
      expect(
        post.mock.calls.filter(([frame]) => {
          const command = postedCommand(frame);
          return command?.operation === 'core-sharing' && command.input?.command === OPERATION;
        })
      ).toHaveLength(2);
    }
  );

  it.each(['settle', 'revoke', 'revision'] as const)(
    'closes and drains ordinary mutations and late publishers, then rechecks %s',
    async (outcome) => {
      const f = await fixture();
      const leave = getControlStoreWorkerClient().enterWorkspaceMutation(
        f.dataRoot,
        f.workspaceId
      )!;
      const leavePublisher = getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        f.dataRoot,
        f.workspaceId,
        'worker-turn-closeout'
      )!;
      const beforeReceipts = rows(f, 'idempotency_requests');
      let settled = false;
      const pending = Promise.resolve(f.call(OPERATION, f.request)).then((response) => {
        settled = true;
        return response;
      });
      try {
        await vi.waitFor(
          () =>
            expect(
              getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)
            ).toBe(true),
          {
            timeout: 15_000,
          }
        );
        expect(settled).toBe(false);
        expect(registry(f)).toMatchObject({
          status: 'active',
          revision: f.request.expectedRegistryRevision,
        });
        const siblingLeave = getControlStoreWorkerClient().enterWorkspaceMutation(
          f.dataRoot,
          f.siblingId
        );
        expect(siblingLeave).not.toBeNull();
        siblingLeave?.();
        leave();
        await Promise.resolve();
        expect(settled).toBe(false);
        if (outcome === 'revoke') revokeOpenKitAccessTokenRecord(f.coreDb, f.admin.tokenId);
        if (outcome === 'revision')
          f.coreDb.sqlite
            .prepare('UPDATE workspace_registry SET revision = revision + 1 WHERE workspace_id = ?')
            .run(f.workspaceId);
        leavePublisher();
        const response = await pending;
        if (outcome === 'settle') await expectRetired(f, response);
        else {
          await expectRefused(
            response,
            outcome === 'revoke' ? 403 : 409,
            outcome === 'revoke' ? 'deployment_admin_required' : 'revision_conflict'
          );
          expect(registry(f)).toMatchObject({
            status: 'active',
            revision: f.request.expectedRegistryRevision + Number(outcome === 'revision'),
          });
          expect(rows(f, 'idempotency_requests')).toEqual(beforeReceipts);
        }
      } finally {
        leave();
        leavePublisher();
        await pending;
      }
    }
  );

  it('exposes bounded quarantine and retirement metadata without content listing, paths or private material', async () => {
    const f = await fixture();
    const content = vi.spyOn(f.store, 'getWorkspace');
    const listing = vi.spyOn(f.store, 'listWorkspaces');
    const open = vi.spyOn(databases, 'openWorkspaceDb');
    for (const status of ['active', 'retired'] as const) {
      if (status === 'retired') await expectRetired(f, await f.call(OPERATION, f.request));
      const response = await f.call('administration.cleanup-read');
      expect(response.status).toBe(200);
      const text = await response.text();
      const body = JSON.parse(text) as { items: Array<{ target: Record<string, unknown> }> };
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(262144);
      expect(body.items.length).toBeLessThanOrEqual(100);
      expect(text).not.toContain(f.dataRoot);
      expect(text).not.toContain('Retained private canary');
      expect(content).not.toHaveBeenCalled();
      expect(listing).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(body.items.find((item) => item.target.workspaceId === f.workspaceId)).toMatchObject({
        source: 'workspace-registry',
        target: { kind: 'workspace-registry', workspaceId: f.workspaceId },
        state:
          status === 'active'
            ? {
                registryStatus: 'active',
                registryRevision: f.request.expectedRegistryRevision,
                quarantineCheck: 'database',
                retirement: null,
              }
            : {
                registryStatus: 'retired',
                registryRevision: f.request.expectedRegistryRevision + 1,
                retirement: { dataRetained: true, storageReclaimed: false },
              },
      });
    }
  });
});
