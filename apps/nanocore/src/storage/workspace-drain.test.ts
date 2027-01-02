// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { goalOperations } from '../goals/goal-commands.js';
import { createGate, getGate } from '../history/gate.js';
import { turnCommandOperations } from '../history/turn-command-operations.js';
import { getTurn, listTurnItems, workspaceHistory } from '../history/work-history.js';
import {
  cancelTurn,
  createThread,
  createTurn,
  endTurn,
  recordTurn,
  startWorkerTurn,
} from '../history/work-history-writes.js';
import { previewCascadeImpact } from '../history/work-lineage.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  recoverWorkspaceLifecyclesOffMain,
  stopWorkspaceLifecycles,
  unarchiveWorkspaceOffMain,
} from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOperations } from '../workspace/workspace-operations.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { restoreWorkspaceWithChoice } from '../workspace/workspace-restore-evidence.js';
import {
  captureWorkspaceBackupOffMain,
  withWorkspacePublisherGate,
} from '../workspace/workspace-snapshot-service.js';
import {
  type CoreWorkspaceRegistryReadResult,
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { prepareDatabases } from './boot-preparation.js';
import { contentMount } from './content-body.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreBusyError } from './control-store-errors.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import {
  fileWorkerCaptureWorkspaceBackup,
  fileWorkerRemoveDeletedWorkspace,
} from './file-worker-client.js';
import { ensureLayout, workspaceGenerationPath } from './fs-layout.js';
import { agentScopeKey } from './lifecycle-bindings-agents.js';
import { applyMigrations } from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './workspace-target.js';

vi.mock('./file-worker-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-worker-client.js')>();
  return {
    ...actual,
    fileWorkerRemoveDeletedWorkspace: vi.fn(actual.fileWorkerRemoveDeletedWorkspace),
  };
});

let dataRoot: string;
let workspaceId: string;
const caller = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: true,
  closed: EMPTY_CLOSED_THREADS,
};
const actor = { kind: 'session' as const, userId: caller.userId };
const history = () => workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
beforeEach(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-archive-'));
  ensureLayout(dataRoot);
  const db = openCoreDb(dataRoot);
  try {
    applyMigrations(db);
    db.sqlite
      .prepare(
        `INSERT INTO users (id,display_name,email,email_verified,kind,status,created_at,updated_at) VALUES (?, 'Owner','owner@example.invalid',1,'human','active',1734825600000,1734825600000)`
      )
      .run(caller.userId);
    controlStoreFor(db.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
  } finally {
    db.sqlite.close();
  }
  workspaceId = (
    await createWorkspaceOffMain(dataRoot, {
      name: 'Archive test',
      requestId: randomUUID(),
      caller,
    })
  ).id;
});
afterEach(async () => {
  await shutdownAllCoreStorageClients();
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true });
});
async function run() {
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadId = allocateEntityId('th');
  const now = new Date().toISOString();
  const scope = history();
  await createThread(scope, {
    id: threadId,
    owner,
    preview: 'Work',
    name: 'Notes',
    visibility: 'workspace',
    entryPath: 'conversation',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  return createTurn(scope, {
    turn: {
      id: allocateEntityId('tu'),
      threadId,
      owner,
      triggerActor: { kind: 'user', id: caller.userId },
      agentId: 'writer',
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Work',
    start: true,
  });
}
async function capture() {
  const backupId = allocateEntityId('wsbak');
  await captureWorkspaceBackupOffMain(dataRoot, {
    caller,
    workspaceId,
    backupId,
    purpose: 'backup',
    requestId: randomUUID(),
  });
  return backupId;
}
/** Builds a sealed historical backup fixture of active unsettled work for W1 sanitation tests. */
async function captureHistoricalFixture() {
  const backupId = allocateEntityId('wsbak');
  const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
  if (reg.kind !== 'registry' || !reg.record || reg.record.activeDbGeneration === null) {
    throw new Error('Missing Workspace registry for historical fixture.');
  }
  await getCoreStorageClient(dataRoot).withWorkspaceFreeze(workspaceId, async () => {
    await fileWorkerCaptureWorkspaceBackup({
      dataRoot,
      workspaceId,
      backupId,
      sourceGeneration: reg.record!.activeDbGeneration!,
      capturedRevision: reg.record!.registryRevision,
      purpose: 'backup',
      request: null,
      createdAt: new Date().toISOString(),
    });
  });
  return backupId;
}
const restore = async (backupId: string) =>
  restoreWorkspaceWithChoice(dataRoot, {
    ...(await reviewedStorageRestore(dataRoot, {
      workspaceId,
      caller,
      actor: seedRestoreActor(dataRoot, caller),
      recheck: async () => {},
      backupId,
    })),
    requestId: randomUUID(),
  });
const archive = async () => {
  const preview = await previewCascadeImpact(
    dataRoot,
    { workspaceId, action: 'workspace.archive' },
    caller
  );
  return archiveWorkspaceOffMain(dataRoot, {
    workspaceId,
    caller,
    modelRole: null,
    ...(preview.confirmationRequired ? { confirmCascadeDigest: preview.confirmationDigest } : {}),
    requestId: randomUUID(),
  });
};
function states(generation: number) {
  const path = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  return withReadOnlySqliteCopy(path, (db) =>
    db
      .prepare(
        `SELECT json_extract(j.value,'$.state') AS state,json_extract(j.value,'$.active_turn_id') AS slot FROM control_threads t,json_each(t.agent_scopes_json) j`
      )
      .all()
  );
}
const stopped = [{ state: 'Stopped', slot: null }];

it.each(['Running', 'idle'])(
  'W1 interrupts captured work and stops the %s Agent before selecting the restored generation',
  async (state) => {
    const turn = await run();
    if (state === 'idle') await endTurn(history(), turn.id, { outcome: 'completed' });
    let backup: string;
    if (state === 'Running') {
      await expect(capture()).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
      backup = await captureHistoricalFixture();
    } else {
      backup = await capture();
    }
    if (state === 'Running') await endTurn(history(), turn.id, { outcome: 'completed' });
    await archive();
    await restore(backup);
    expect((await getTurn(history(), turn.id)).status).toBe(
      state === 'Running' ? 'failed' : 'completed'
    );
    expect(states(2)).toEqual(stopped);
  }
);

it('W5 cannot publish an idle Active Agent in an Archived Workspace', async () => {
  const turn = await run();
  await endTurn(history(), turn.id, { outcome: 'completed' });
  expect((await archive()).state).toBe('archived');
  expect(states(1)).toEqual(stopped);
});

it('W4 drains a blocked Goal and its Coordinator without assuming that a missing state means terminal', async () => {
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const {
    value: { goal },
  } = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    requestId: randomUUID(),
    caller,
    actor,
    operation: 'goal.create',
    intent: 'Review expenses',
  });
  await expect(capture()).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
  await client.write(target, goalOperations.ops['goal.pause'], {
    workspaceId,
    threadId: goal!.threadId,
    goalId: goal!.goalId,
    expectedRevision: goal!.changeRevision,
    reason: 'Hold for backup.',
    requestId: randomUUID(),
    caller,
    actor,
    operation: 'goal.pause',
  });
  const backup = await capture();
  expect((await archive()).state).toBe('archived');
  const current = await client.read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalOperations.ops.read,
    { workspaceId, threadId: goal!.threadId, caller }
  );
  expect(current.goal?.disposition?.kind).toBe('cancelled');
  expect(states(1)).toEqual(stopped);
  await restore(backup);
  const restored = await client.read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalOperations.ops.read,
    { workspaceId, threadId: goal!.threadId, caller }
  );
  expect(restored.goal?.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actorId: caller.userId,
  });
  expect(states(2)).toEqual(stopped);
});

async function openCall() {
  const { id: turnId, threadId } = await run();
  const wsOwner = { kind: 'workspace' as const, workspaceId };
  const item = {
    id: allocateEntityId('it'),
    owner: wsOwner,
    threadId,
    turnId,
    createdAt: new Date().toISOString(),
    completedAt: null,
    type: 'tool-call',
    status: 'in_progress',
    tool: 'publish',
    server: null,
    arguments: {},
    result: null,
    error: null,
    durationMs: null,
  } as const;
  await recordTurn(history(), turnId, { items: [item] });
  return { turnId, item };
}

it.each(['allocating', 'lost'])(
  'W5 and W9 see a %s Sandbox before the first participant joins',
  async (state) => {
    await shutdownAllCoreStorageClients();
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    await seedSandbox(dataRoot, workspaceId, caller.userId, state);
    expect((await archive()).state).toBe('archiving');
    expect(
      (await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() }))
        .state
    ).toBe('active');
    expect((await archive()).state).toBe('archiving');
  }
);

it('neither archives nor deletes a Workspace while the store of the Hosts is missing', async () => {
  // Without it nobody can tell whether a Worker still has files of the Workspace.
  await shutdownAllCoreStorageClients();
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const store = nanohostTarget(dataRoot).dbPath;
  const move = async (from: string, to: string) => {
    await shutdownAllCoreStorageClients();
    renameSync(from, to);
  };
  const place = join(dataRoot, 'workspaces', workspaceId);
  const requestId = randomUUID();
  const archive = () =>
    archiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId, modelRole: null });
  await move(store, `${store}-aside`);
  await expect(archive()).rejects.toMatchObject({ code: 'recovery_required' });
  await move(`${store}-aside`, store);
  expect((await archive()).state).toBe('archived');

  const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  const revision = registry.kind === 'registry' ? registry.record!.registryRevision : 0;
  const remove = () =>
    deleteWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
      requestId: randomUUID(),
    });
  await move(store, `${store}-aside`);
  await expect(remove()).rejects.toMatchObject({ code: 'recovery_required' });
  expect(await lifecycleState()).toBe('archived');
  expect(existsSync(place)).toBe(true);
  await move(`${store}-aside`, store);
  expect((await remove()).status).toBe('deleted');
  expect(existsSync(place)).toBe(false);
});

it('W8 follows W5 with one archive receipt and no separate delete command', async () => {
  const request = {
    caller,
    workspaceId,
    requestId: randomUUID(),
    deleteAfter: true,
    modelRole: null,
  };
  expect((await archiveWorkspaceOffMain(dataRoot, request)).state).toBe('deleted');
  expect(await lifecycleState()).toBe('deleted');
  await shutdownAllCoreStorageClients();
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect((await archiveWorkspaceOffMain(dataRoot, request)).state).toBe('deleted');
  await expect(
    archiveWorkspaceOffMain(dataRoot, { ...request, deleteAfter: false })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  await shutdownAllCoreStorageClients();
  const db = openCoreDb(dataRoot);
  try {
    expect(
      db.sqlite
        .prepare('SELECT command_name AS command FROM idempotency_requests WHERE request_id=?')
        .all(request.requestId)
    ).toEqual([{ command: 'workspace.archive' }]);
    expect(
      db.sqlite
        .prepare(
          "SELECT edge_id AS edge,json_extract(intent_json,'$.actor.id') AS actor,json_extract(intent_json,'$.command') AS command FROM lifecycle_original_commits WHERE request_id=? ORDER BY edge_id"
        )
        .all(request.requestId)
    ).toEqual(
      ['W4', 'W5', 'W8'].map((edge) => ({
        edge,
        actor: caller.userId,
        command: 'workspace.archive',
      }))
    );
  } finally {
    db.sqlite.close();
  }
});

async function stageDeletion() {
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);
  const adminCaller = caller;
  const delMarkedWs = { id: workspaceId };
  const deletionRequest = randomUUID();
  const beforeArchive = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId: delMarkedWs.id,
  });
  if (beforeArchive.kind !== 'registry' || !beforeArchive.record)
    throw Error('Missing deletion target');
  const { registryRevision, activeDbGeneration } = beforeArchive.record;
  await client.withWorkspaceFreeze(delMarkedWs.id, async () => {
    const begin = await client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
      caller: adminCaller,
      modelRole: null,
      commit: {
        workspaceId: delMarkedWs.id,
        requestId: deletionRequest,
        edgeId: 'W4',
        expectedRegistryRevision: registryRevision,
        deleteAfter: true,
      },
    });
    const finish = await client.write(
      core,
      workspaceStorageOperations.ops.lifecycleArchiveForDeletion,
      {
        caller: adminCaller,
        commit: {
          workspaceId: delMarkedWs.id,
          requestId: deletionRequest,
          edgeId: 'W5',
          expectedRegistryRevision: begin.value.registryRevision,
          deleteAfter: true,
          evidence: {
            kind: 'drained',
            workspaceId: delMarkedWs.id,
            registryRevision: begin.value.registryRevision,
            generation: activeDbGeneration!,
            unfinishedWork: 0,
            unfinishedHosting: 0,
            databaseClosed: true,
          },
        },
      }
    );
    expect(finish.value.lifecycleState).toBe('archived');
  });
  return deletionRequest;
}

it('boot finishes a deletion that was interrupted before W8, with copies of its own', async () => {
  const requestId = await stageDeletion();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  let interrupted = false;
  const attempt = vi
    .spyOn(client, 'write')
    .mockImplementation(async (target, operation, input, options) => {
      if (operation === workspaceStorageOperations.ops.lifecycleArchiveDelete) {
        interrupted = true;
        throw new Error('Interrupted after sealing.');
      }
      return write(target, operation, input, options);
    });
  try {
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
  } finally {
    attempt.mockRestore();
  }
  expect(interrupted).toBe(true);
  const backups = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  const closures = join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  const sealed = [readdirSync(backups), readdirSync(closures)];
  expect(sealed.map((files) => files.length)).toEqual([1, 1]);
  await shutdownAllCoreStorageClients();
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(await lifecycleState()).toBe('deleted');
  expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(false);
  // The copies of the interrupted attempt are gone, and nobody keeps them for a person to find.
  const used = [readdirSync(backups), readdirSync(closures)];
  expect(used.map((files) => files.length)).toEqual([1, 1]);
  expect(used).not.toEqual(sealed);
  expect(
    await archiveWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      requestId,
      deleteAfter: true,
      modelRole: null,
    })
  ).toEqual({ workspaceId, state: 'deleted', remainingBackupIds: used[0] });
});

it('boot verifies a lost W8 answer and retires without another capture', async () => {
  const requestId = await stageDeletion();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  let lost = 0;
  let commitBeforeLoss = false;
  const attempt = vi
    .spyOn(client, 'write')
    .mockImplementation(async (target, operation, input, options) => {
      if (operation === workspaceStorageOperations.ops.lifecycleArchiveDelete) {
        if (commitBeforeLoss) {
          await write(target, operation, input, options);
        }
        lost++;
        throw new ControlStoreWorkerError('unavailable', 'unknown');
      }
      return write(target, operation, input, options);
    });
  try {
    // An unknown W8 answer without a committed cut must never retire or remove the Workspace.
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
    expect(lost).toBe(1);
    expect(await lifecycleState()).toBe('archived');
    expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(true);

    // An unknown W8 answer after a real commit is verified against the recorded cut and retires without another capture.
    commitBeforeLoss = true;
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
  } finally {
    attempt.mockRestore();
  }
  expect(lost).toBe(2);
  expect(await lifecycleState()).toBe('deleted');
  expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(false);
  const kept = readdirSync(join(dataRoot, 'server', 'backups', 'workspaces', workspaceId));
  expect(kept).toHaveLength(1);
  expect(
    readdirSync(join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId))
  ).toHaveLength(1);
  expect(
    await archiveWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      requestId,
      deleteAfter: true,
      modelRole: null,
    })
  ).toEqual({ workspaceId, state: 'deleted', remainingBackupIds: kept });
});

it('a busy retired tree cannot break boot for healthy Workspaces', async () => {
  await stageDeletion();
  const healthy = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Other',
  });
  const root = join(dataRoot, 'workspaces', workspaceId);
  const actual =
    await vi.importActual<typeof import('./file-worker-client.js')>('./file-worker-client.js');
  let busy = 0;
  const remove = vi
    .mocked(fileWorkerRemoveDeletedWorkspace)
    .mockImplementation(async (input, signal) => {
      if (input.workspaceId === workspaceId) {
        busy++;
        throw Object.assign(new Error('Busy.'), { code: 'EBUSY' });
      }
      return actual.fileWorkerRemoveDeletedWorkspace(input, signal);
    });
  try {
    await recoverWorkspaceLifecyclesOffMain(dataRoot);
  } finally {
    remove.mockRestore();
  }
  expect(busy).toBeGreaterThan(0);
  expect(await lifecycleState()).toBe('deleted');
  expect(existsSync(root)).toBe(true);
  expect(
    await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId: healthy.id })
  ).toMatchObject({ record: { lifecycleState: 'active' } });
  await shutdownAllCoreStorageClients();
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(existsSync(root)).toBe(false);
});

it('W9 admits only the delete chain on a blocked Archiving Workspace', async () => {
  const team = await seedTeam();
  try {
    await seedSandbox(team.dataRoot, team.workspaceId, team.owner.userId, 'lost');
    await shutdownAllCoreStorageClients();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const target = { workspaceId: team.workspaceId };
    for (const person of [team.owner, team.administrator]) {
      const requestId = randomUUID();
      const start = () =>
        core.call(
          'workspace.archive',
          { ...target, deleteAfter: true },
          team.owner.session,
          requestId
        );
      expect(ok(await start())).toMatchObject({ state: 'archiving', deletionPending: true });
      expect(ok(await start())).toMatchObject({ state: 'archiving', deletionPending: true });
      expect((await core.call('workspace.read', target, person.session)).status).toBe(403);
      expect((await core.call('workspace.unarchive', target, team.member.session)).status).toBe(
        403
      );
      expect(ok(await core.call('workspace.unarchive', target, person.session))).toMatchObject({
        state: 'active',
      });
    }
  } finally {
    await disposeCores();
  }
}, 60000);

async function seedSandbox(dataRoot: string, workspaceId: string, userId: string, state: string) {
  const HOST = 'nh_lost';
  const physicalEpoch = allocateEntityId('hepoch');
  const sandbox = allocateEntityId('sbxi');
  const target = { targetId: HOST, identityId: HOST, deploymentId: 'dep' };
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    ...target,
    observedAt: '2026-12-22T01:00:00.000Z',
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    ...target,
    connectionGeneration: 1,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId: 'a'.repeat(64),
    hostSequence: 1,
    slotCount: 1,
    observedAt: '2026-12-22T01:00:05.000Z',
  });
  const work = {
    workspaceId,
    threadId: allocateEntityId('th'),
    responsibleUserId: userId,
    purpose: 'work' as const,
    layout: {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    } satisfies WorkerStorageLayout,
  };
  const now = '2026-12-22T01:01:00.000Z';
  const { contributorRef } = prepareWorkerStorageContributor(
    { storageRef: 'vol_1', workspaceId: work.workspaceId, contributors: [] },
    work,
    now,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    ...work,
    storageRef: 'vol_1',
    expectedRevision: 1,
    deploymentId: 'dep',
    runtimeTargetId: HOST,
    launchId: 'launch_1',
    sandboxBindingRef: 'bind_1',
    authorizedContributorRefs: [contributorRef],
    sandboxAllocation: {
      sandboxRuntimeId: sandbox,
      sandboxBindingRef: 'bind_1',
      sandboxIntegrationBindingRef: 'int_1',
      sandboxCompatibilityKey: 'compat_1',
      originPhysicalEpoch: physicalEpoch,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      createRequestId: 'req_1',
      allocDeadlineAt: '2026-12-22T01:10:00.000Z',
      maxActiveTurns: 1,
    },
    now,
  });

  if (state === 'lost')
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: HOST,
      expectedPhysicalEpoch: physicalEpoch,
      observedAt: '2026-12-22T01:05:00.000Z',
    });
}

it('boot carries the W4 command from the W5 cut through W8', async () => {
  const deletionRequest = await stageDeletion();
  await shutdownAllCoreStorageClients();
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(await lifecycleState()).toBe('deleted');
  expect(
    (
      await archiveWorkspaceOffMain(dataRoot, {
        caller,
        workspaceId,
        requestId: deletionRequest,
        deleteAfter: true,
        modelRole: null,
      })
    ).state
  ).toBe('deleted');
});

async function lifecycleRecord() {
  const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  if (registry.kind !== 'registry' || !registry.record) throw Error('Missing Workspace registry');
  return registry.record;
}

async function lifecycleState() {
  return (await lifecycleRecord()).lifecycleState;
}

async function observeArchive() {
  const workspaceArchive =
    vi.fn<
      (
        id: string,
        generation: number,
        state: 'pending' | 'active' | 'archiving',
        revision: number
      ) => void
    >();
  const shutdown = new AbortController();
  await recoverWorkspaceLifecyclesOffMain(dataRoot, shutdown.signal, { workspaceArchive });
  return {
    workspaceArchive,
    async stop() {
      shutdown.abort();
      await stopWorkspaceLifecycles(dataRoot);
    },
  };
}

it('holds work after a lost archive answer until the registry confirms which generation must stop', async () => {
  await openCall();
  // W9 requires a physical stop that Core cannot prove while the Host is away.
  await shutdownAllCoreStorageClients();
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  await seedSandbox(dataRoot, workspaceId, caller.userId, 'lost');
  const before = await lifecycleRecord();
  const { workspaceArchive, stop } = await observeArchive();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  const read = client.read.bind(client);
  let lost = false;
  let atWrite: typeof workspaceArchive.mock.calls | undefined;
  let beforeRead: typeof workspaceArchive.mock.calls | undefined;
  const writes = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
    if (args[1].op !== workspaceStorageOperations.ops.lifecycleArchiveCommit.op)
      return write(...args);
    atWrite = workspaceArchive.mock.calls.slice();
    await write(...args);
    lost = true;
    throw new ControlStoreWorkerError('unavailable', 'unknown');
  });
  const reads = vi.spyOn(client, 'read').mockImplementation(async (...args) => {
    const answer = await read(...args);
    if (lost && args[1].op === workspaceStorageOperations.ops.coreRegistryRead.op) {
      const fresh = answer as CoreWorkspaceRegistryReadResult;
      if (
        fresh.kind === 'registry' &&
        fresh.record?.workspaceId === workspaceId &&
        fresh.record.lifecycleState === 'archiving'
      ) {
        beforeRead ??= workspaceArchive.mock.calls.slice();
      }
    }
    return answer;
  });
  try {
    await expect(archive()).rejects.toMatchObject({ code: 'recovery_required' });
    expect(lost).toBe(true);
    const pending = [workspaceId, before.activeDbGeneration, 'pending', before.registryRevision];
    expect(atWrite).toEqual([pending]);
    await expect
      .poll(() => workspaceArchive.mock.calls.map((call) => call[2]), { timeout: 5000 })
      .toEqual(['pending', 'archiving']);
    expect(beforeRead).toEqual([pending]);
    const committed = await lifecycleRecord();
    expect(committed.lifecycleState).toBe('archiving');
    const stopping = [
      workspaceId,
      committed.activeDbGeneration,
      'archiving',
      committed.registryRevision,
    ];
    expect(workspaceArchive.mock.calls).toEqual([pending, stopping]);
    await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() });
    const active = await lifecycleRecord();
    expect(active.lifecycleState).toBe('active');
    expect(active.registryRevision).toBeGreaterThan(committed.registryRevision);
    // W9 may also observe the old archive. Its stop never applies to the reopened Workspace.
    for (const notice of workspaceArchive.mock.calls) {
      if (notice[2] === 'archiving') expect(notice).toEqual(stopping);
    }
  } finally {
    reads.mockRestore();
    writes.mockRestore();
    await stop();
  }
}, 10000);

it('resumes held work at the same revision when an archive lacks confirmation', async () => {
  await openCall();
  const before = await lifecycleRecord();
  const { workspaceArchive, stop } = await observeArchive();
  try {
    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        workspaceId,
        caller,
        requestId: randomUUID(),
        modelRole: null,
      })
    ).rejects.toMatchObject({ code: 'cascade_confirmation_required' });
    expect(await lifecycleRecord()).toEqual(before);
    expect(workspaceArchive.mock.calls).toEqual([
      [workspaceId, before.activeDbGeneration, 'pending', before.registryRevision],
      [workspaceId, before.activeDbGeneration, 'active', before.registryRevision],
    ]);
  } finally {
    await stop();
  }
});

it.each(['busy', 'unknown'] as const)(
  'resumes the same Workspace generation after an archive write without a commit (%s answer)',
  async (answer) => {
    await openCall();
    const before = await lifecycleRecord();
    const { workspaceArchive, stop } = await observeArchive();
    const pending = [workspaceId, before.activeDbGeneration, 'pending', before.registryRevision];
    const active = [workspaceId, before.activeDbGeneration, 'active', before.registryRevision];
    const client = getCoreStorageClient(dataRoot);
    const write = client.write.bind(client);
    const read = client.read.bind(client);
    let atWrite: typeof workspaceArchive.mock.calls | undefined;
    let beforeRead: typeof workspaceArchive.mock.calls | undefined;
    const writes = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
      if (args[1].op !== workspaceStorageOperations.ops.lifecycleArchiveCommit.op)
        return write(...args);
      atWrite = workspaceArchive.mock.calls.slice();
      // Neither write reaches storage. Only the busy answer proves that to Core.
      if (answer === 'busy') throw new ControlStoreBusyError();
      throw new ControlStoreWorkerError('unavailable', 'unknown');
    });
    const reads = vi.spyOn(client, 'read').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (atWrite && args[1].op === workspaceStorageOperations.ops.coreRegistryRead.op) {
        const fresh = result as CoreWorkspaceRegistryReadResult;
        if (
          fresh.kind === 'registry' &&
          fresh.record?.workspaceId === workspaceId &&
          fresh.record.lifecycleState === 'active'
        ) {
          beforeRead ??= workspaceArchive.mock.calls.slice();
        }
      }
      return result;
    });
    try {
      await expect(archive()).rejects.toThrow();
      expect(atWrite).toEqual([pending]);
      await expect
        .poll(() => workspaceArchive.mock.calls, { timeout: 5000 })
        .toContainEqual(active);
      if (answer === 'unknown') expect(beforeRead).toEqual([pending]);
      expect(workspaceArchive.mock.calls).toEqual([pending, active]);
      expect(await lifecycleRecord()).toEqual(before);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
      await stop();
    }
  }
);

it('W5 resumes after boot before the T13 deadline without a new archive command', async () => {
  const { turnId, item } = await openCall();
  const deadline = Date.now() + 2500;
  await cancelTurn(history(), turnId, {
    outcome: 'interrupted',
    abortDeadlineAt: new Date(deadline).toISOString(),
  });
  expect((await archive()).state).toBe('archiving');
  await shutdownAllCoreStorageClients();
  await recoverWorkspaceLifecyclesOffMain(dataRoot);
  expect(await lifecycleState()).toBe('archiving');
  await expect.poll(lifecycleState, { timeout: 5500, interval: 100 }).toBe('archived');
  expect(Date.now()).toBeGreaterThanOrEqual(deadline);
  expect((await getTurn(history(), turnId)).status).toBe('interrupted');
  expect(await listTurnItems(history(), turnId)).toMatchObject([
    { id: item.id, status: 'failed', error: expect.stringContaining('unknown') },
  ]);
}, 10000);

/** Lets the next pass begin, and keeps its step `op` from the storage until `release`. */
function holdNextPass(op: string = workspaceStorageOperations.ops.drainWorkspaceWork.op) {
  const client = getCoreStorageClient(dataRoot);
  const { promise: begun, resolve: begin } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const write = client.write.bind(client);
  const writes = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
    if (args[1].op === op) {
      begin();
      await released;
    }
    return write(...args);
  });
  onTestFinished(() => writes.mockRestore());
  return { begun, release };
}

describe('the stop of Core', () => {
  const endOf = (turnId: string) => endTurn(history(), turnId, { outcome: 'completed' });

  function startCoreWork() {
    const shutdown = new AbortController();
    return { shutdown, recovered: recoverWorkspaceLifecyclesOffMain(dataRoot, shutdown.signal) };
  }

  /** Starts the background work, and archives while these Turns still have an open call. */
  async function archiveDuring(...turnIds: readonly string[]) {
    const { shutdown, recovered } = startCoreWork();
    await recovered;
    expect((await archive()).state).toBe('archiving');
    for (const turnId of turnIds) expect((await getTurn(history(), turnId)).completedAt).toBeNull();
    return shutdown;
  }

  /** Stops the background work while a pass is held, and tells whether that waited for the pass. */
  async function stopDuring(pass: ReturnType<typeof holdNextPass>, shutdown: AbortController) {
    await pass.begun;
    shutdown.abort();
    let hasStopped = false;
    const stopped = stopWorkspaceLifecycles(dataRoot).then(() => {
      hasStopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const waited = !hasStopped;
    pass.release();
    await stopped;
    return waited;
  }

  it.each([
    [
      'the end of its Turn',
      async () => {
        const { turnId } = await openCall();
        const shutdown = await archiveDuring(turnId);
        const pass = holdNextPass();
        await endOf(turnId);
        return { pass, shutdown };
      },
    ],
    [
      'the time limit of its Turn',
      async () => {
        const { turnId } = await openCall();
        const abortDeadlineAt = new Date(Date.now() + 2_500).toISOString();
        await cancelTurn(history(), turnId, { outcome: 'interrupted', abortDeadlineAt });
        const shutdown = await archiveDuring(turnId);
        return { pass: holdNextPass(), shutdown };
      },
    ],
    [
      'the start of Core',
      async () => {
        const { turnId } = await openCall();
        (await archiveDuring(turnId)).abort();
        await shutdownAllCoreStorageClients();
        await endOf(turnId);
        const pass = holdNextPass();
        return { pass, shutdown: startCoreWork().shutdown };
      },
    ],
  ])('waits for a pass over an archive that %s woke', async (_what, wake) => {
    const { pass, shutdown } = await wake();
    expect(await stopDuring(pass, shutdown)).toBe(true);
    // The storage closes after the stop, so the pass has done its last write before.
    expect(await lifecycleState()).toBe('archived');
  });

  it('does not wait for other work that keeps a pass from its begin', async () => {
    const { turnId } = await openCall();
    const shutdown = await archiveDuring(turnId);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const other = withWorkspacePublisherGate(dataRoot, workspaceId, () => released);
    await endOf(turnId);
    shutdown.abort();
    await stopWorkspaceLifecycles(dataRoot);
    release();
    await other;
    // The pass gets its turn now and leaves the archive to the next start.
    await withWorkspacePublisherGate(dataRoot, workspaceId, async () => undefined);
    expect(await lifecycleState()).toBe('archiving');
  });

  it('begins no removal of a deleted Workspace, and the next start removes it', async () => {
    await stageDeletion();
    await shutdownAllCoreStorageClients();
    const { lifecycleArchiveDelete, goneWorkspaceRecord } = workspaceStorageOperations.ops;
    const deletion = holdNextPass(lifecycleArchiveDelete.op);
    expect(await stopDuring(deletion, startCoreWork().shutdown)).toBe(true);
    const place = join(dataRoot, 'workspaces', workspaceId);
    expect(await lifecycleState()).toBe('deleted');
    expect(existsSync(place)).toBe(true);

    await shutdownAllCoreStorageClients();
    const removal = holdNextPass(goneWorkspaceRecord.op);
    expect(await stopDuring(removal, startCoreWork().shutdown)).toBe(true);
    expect(existsSync(place)).toBe(false);
  });

  it('keeps a start that comes to this work only after the stop from the storage', async () => {
    // A-FLT-17. Nobody waits for that work, and the storage can be closed already.
    await stageDeletion();
    const shutdown = new AbortController();
    shutdown.abort();
    await stopWorkspaceLifecycles(dataRoot);
    const reads = vi.spyOn(getCoreStorageClient(dataRoot), 'read');
    onTestFinished(() => reads.mockRestore());
    await recoverWorkspaceLifecyclesOffMain(dataRoot, shutdown.signal);
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves nothing that a Turn can wake, and the next start goes on with the archive', async () => {
    const [first, second] = [await openCall(), await openCall()];
    const shutdown = await archiveDuring(first.turnId, second.turnId);
    const pass = holdNextPass();
    const listens = vi.spyOn(getCoreStorageClient(dataRoot), 'onTurnStreamGrowth');
    onTestFinished(() => listens.mockRestore());
    await endOf(first.turnId);
    await stopDuring(pass, shutdown);
    // This pass still found the second Turn, and nobody may wait for it any more.
    expect(listens).not.toHaveBeenCalled();
    await endOf(second.turnId);
    expect(await lifecycleState()).toBe('archiving');

    await shutdownAllCoreStorageClients();
    await startCoreWork().recovered;
    expect(await lifecycleState()).toBe('archived');
  });
});

it.each(['pruned', 'expired', 'missing original'] as const)(
  'archive replay fails closed on %s proof before another W4',
  async (issue) => {
    const first = { workspaceId, caller, requestId: randomUUID(), modelRole: null };
    await archiveWorkspaceOffMain(dataRoot, first);
    await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() });
    await shutdownAllCoreStorageClients();
    const db = openCoreDb(dataRoot);
    try {
      const sql =
        issue === 'pruned'
          ? "DELETE FROM idempotency_requests WHERE command_name='workspace.archive' AND request_id=?"
          : issue === 'expired'
            ? "UPDATE idempotency_requests SET expires_at='2001-01-01T00:00:00.000Z' WHERE command_name='workspace.archive' AND request_id=?"
            : "DELETE FROM lifecycle_original_commits WHERE edge_id='W5' AND request_id=?";
      expect(db.sqlite.prepare(sql).run(first.requestId).changes).toBe(1);
    } finally {
      db.sqlite.close();
    }
    await expect(archiveWorkspaceOffMain(dataRoot, first)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect(await lifecycleState()).toBe('active');
  }
);

it('W4/W5 and W6 replay cannot affect later work or change the original request', async () => {
  const first = { workspaceId, caller, requestId: randomUUID(), modelRole: null };
  const reopen = { workspaceId, caller, requestId: randomUUID() };
  expect((await archiveWorkspaceOffMain(dataRoot, first)).state).toBe('archived');
  expect((await unarchiveWorkspaceOffMain(dataRoot, reopen)).state).toBe('active');
  const turn = await run();
  expect((await archiveWorkspaceOffMain(dataRoot, first)).state).toBe('active');
  await expect(
    archiveWorkspaceOffMain(dataRoot, { ...first, deleteAfter: true })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  expect((await getTurn(history(), turn.id)).status).toBe('running');
  await archive();
  expect((await unarchiveWorkspaceOffMain(dataRoot, reopen)).state).toBe('archived');
  expect(await lifecycleState()).toBe('archived');
});

it('T13 admits the known final Item while Archiving but still refuses ordinary work', async () => {
  const { turnId, item } = await openCall();
  expect((await archive()).state).toBe('archiving');
  await expect(run()).rejects.toMatchObject({ code: 'workspace_frozen' });
  const final = {
    ...item,
    status: 'completed' as const,
    result: 'published',
    completedAt: new Date().toISOString(),
  };
  const ended = await endTurn(history(), turnId, { outcome: 'completed', items: [final] });
  expect(ended.status).toBe('cancelled');
  await expect.poll(lifecycleState, { timeout: 2500 }).toBe('archived');
  expect(await listTurnItems(history(), turnId)).toMatchObject([
    { id: item.id, status: 'completed', result: 'published' },
  ]);
  expect(states(1)).toEqual(stopped);
});

it('W1/T13 preserves the earlier interruption and seals an unconfirmed call as unknown', async () => {
  const { turnId } = await openCall();
  await cancelTurn(history(), turnId, { outcome: 'interrupted' });
  await expect(capture()).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
  const backup = await captureHistoricalFixture();
  await endTurn(history(), turnId, { outcome: 'completed' });
  await archive();
  await restore(backup);
  expect((await getTurn(history(), turnId)).status).toBe('interrupted');
  expect(await listTurnItems(history(), turnId)).toContainEqual(
    expect.objectContaining({ status: 'failed', error: expect.stringContaining('unknown') })
  );
  expect(states(2)).toEqual(stopped);
});

it('W4 and W1 both deny a pending approval and retain distinct reasons', async () => {
  const { id: turnId, threadId } = await run();
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    { readonly: true, fileMustExist: true }
  );
  const revision = Number(
    db.prepare('SELECT revision FROM control_turns WHERE id=?').pluck().get(turnId)
  );
  db.close();
  const requestId = allocateEntityId('ar');
  const policyVersionId = 'pol_v1';
  await createGate(dataRoot, await workspaceTarget(dataRoot, workspaceId, { access: 'write' }), {
    requestId,
    workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: caller.userId,
    expectedGeneration: 1,
    expectedTurnRevision: revision,
    policyVersionId,
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
  });
  const inspect = async () =>
    getGate(dataRoot, await workspaceTarget(dataRoot, workspaceId, { access: 'read' }), requestId, {
      actorId: caller.userId,
      actorAuthority: { policyVersionId, isDeploymentAdministrator: true, policyPermits: true },
    });
  await expect(capture()).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
  const backup = await captureHistoricalFixture();
  await archive();
  expect(await inspect()).toMatchObject({
    resolution: 'denied',
    invalidatingEvent: 'workspace-archived',
  });
  await restore(backup);
  expect(await inspect()).toMatchObject({
    resolution: 'denied',
    invalidatingEvent: 'workspace-restored',
  });
  expect(await getTurn(history(), turnId)).toMatchObject({
    status: 'failed',
    error: { code: 'restored_from_snapshot' },
  });
});

function makePublicArchiveContext(requestId: string): AdmittedOperationContext {
  return {
    kind: 'public',
    delivery: 'human',
    modelRole: null,
    actor: {
      userId: caller.userId,
      kind: 'local',
    },
    caller,
    actorRef: { kind: 'user', id: caller.userId },
    publicRequestId: requestId,
    authentication: { credentialKind: 'session', credentialId: null },
    scope: { kind: 'authorized-workspace-set', workspaceIds: [workspaceId] },
  };
}

function listIfPresent(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function committedWorkspaceEdges(targetWorkspaceId: string): string[] {
  const db = openCoreDb(dataRoot);
  try {
    return (
      db.sqlite
        .prepare(
          `SELECT edge_id FROM lifecycle_original_commits WHERE json_extract(intent_json, '$.subjectId') = ? ORDER BY edge_id`
        )
        .all(targetWorkspaceId) as Array<{ edge_id: string }>
    ).map((row) => row.edge_id);
  } finally {
    db.sqlite.close();
  }
}

it('public workspace.archive with deleteAfter reserves destination space and skips final publication and W8 on low space', async () => {
  let admissionChecks = 0;
  const tinyAdmission = new FileStorageAdmission(
    dataRoot,
    () => 0n,
    () => {
      admissionChecks++;
      return 64n;
    }
  );
  const ops = createWorkspaceOperations({
    dataRoot,
    runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local' }),
    fileAdmission: tinyAdmission,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const requestId = randomUUID();
  const result = await ops['workspace.archive']!(
    { workspaceId, deleteAfter: true },
    makePublicArchiveContext(requestId)
  );
  expect(result).toMatchObject({
    workspaceId,
    state: 'archived',
    deletionPending: true,
    affected: { hasRunningDescendants: false },
  });
  expect(admissionChecks).toBeGreaterThan(0);

  const backupDir = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  const closureDir = join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  const liveRoot = join(dataRoot, 'workspaces', workspaceId);
  expect(listIfPresent(backupDir)).toEqual([]);
  expect(listIfPresent(closureDir)).toEqual([]);
  expect(existsSync(liveRoot)).toBe(true);

  const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
  expect(reg.kind === 'registry' && reg.record).toMatchObject({
    lifecycleState: 'archived',
    deleteAfter: true,
  });
  await shutdownAllCoreStorageClients();
  expect(committedWorkspaceEdges(workspaceId)).not.toContain('W8');

  // Once space returns, boot completes the pending deletion cleanly.
  const healthyAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  await recoverWorkspaceLifecyclesOffMain(dataRoot, undefined, {
    fileAdmission: healthyAdmission,
  });
  expect(await lifecycleState()).toBe('deleted');
  expect(existsSync(liveRoot)).toBe(false);
  expect(listIfPresent(backupDir)).toHaveLength(1);
  expect(listIfPresent(closureDir)).toHaveLength(1);
});

it('boot finishing Archiving with deleteAfter reserves destination space and skips final publication and W8 on low space', async () => {
  const before = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  if (before.kind !== 'registry' || !before.record) throw new Error('Missing Workspace registry');
  const requestId = randomUUID();
  const client = getCoreStorageClient(dataRoot);
  await client.withWorkspaceFreeze(workspaceId, async () => {
    await client.write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.lifecycleArchiveCommit,
      {
        caller,
        modelRole: null,
        commit: {
          dataRoot,
          workspaceId,
          edgeId: 'W4',
          expectedRegistryRevision: before.record!.registryRevision,
          deleteAfter: true,
          requestId,
        },
      }
    );
  });
  expect(await lifecycleState()).toBe('archiving');

  await shutdownAllCoreStorageClients();
  let admissionChecks = 0;
  const tinyAdmission = new FileStorageAdmission(
    dataRoot,
    () => 0n,
    () => {
      admissionChecks++;
      return 64n;
    }
  );
  await recoverWorkspaceLifecyclesOffMain(dataRoot, undefined, { fileAdmission: tinyAdmission });
  expect(admissionChecks).toBeGreaterThan(0);

  const backupDir = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  const closureDir = join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  const liveRoot = join(dataRoot, 'workspaces', workspaceId);
  const afterBoot = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  expect(afterBoot.kind === 'registry' && afterBoot.record).toMatchObject({
    lifecycleState: 'archived',
    deleteAfter: true,
  });
  expect(listIfPresent(backupDir)).toEqual([]);
  expect(listIfPresent(closureDir)).toEqual([]);
  expect(existsSync(liveRoot)).toBe(true);
  await shutdownAllCoreStorageClients();
  expect(committedWorkspaceEdges(workspaceId)).not.toContain('W8');

  // A subsequent boot while already Archived with deleteAfter still refuses on low space.
  const checksBeforeRetry = admissionChecks;
  await recoverWorkspaceLifecyclesOffMain(dataRoot, undefined, { fileAdmission: tinyAdmission });
  expect(admissionChecks).toBeGreaterThan(checksBeforeRetry);
  expect(await lifecycleState()).toBe('archived');
  expect(listIfPresent(backupDir)).toEqual([]);
  expect(listIfPresent(closureDir)).toEqual([]);
  expect(existsSync(liveRoot)).toBe(true);

  // When space returns, boot completes the pending deletion.
  const healthyAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  await recoverWorkspaceLifecyclesOffMain(dataRoot, undefined, {
    fileAdmission: healthyAdmission,
  });
  expect(await lifecycleState()).toBe('deleted');
  expect(existsSync(liveRoot)).toBe(false);
  expect(listIfPresent(backupDir)).toHaveLength(1);
  expect(listIfPresent(closureDir)).toHaveLength(1);
});

it('deferred watchDrain archive-delete wakeup preserves destination admission on low space', async () => {
  const { turnId, item } = await openCall();
  let admissionChecks = 0;
  const tinyAdmission = new FileStorageAdmission(
    dataRoot,
    () => 0n,
    () => {
      admissionChecks++;
      return 64n;
    }
  );
  const ops = createWorkspaceOperations({
    dataRoot,
    runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local' }),
    fileAdmission: tinyAdmission,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const preview = await previewCascadeImpact(
      dataRoot,
      { workspaceId, action: 'workspace.archive' },
      caller
    );
    expect(
      await ops['workspace.archive']!(
        { workspaceId, deleteAfter: true, confirmCascadeDigest: preview.confirmationDigest },
        makePublicArchiveContext(randomUUID())
      )
    ).toMatchObject({ state: 'archiving', deletionPending: true });
    expect(await lifecycleState()).toBe('archiving');

    const final = {
      ...item,
      status: 'completed' as const,
      result: 'published',
      completedAt: new Date().toISOString(),
    };
    await endTurn(history(), turnId, { outcome: 'completed', items: [final] });
    await expect.poll(lifecycleState, { timeout: 3000, interval: 50 }).toBe('archived');
    await expect
      .poll(
        () =>
          admissionChecks > 0 &&
          warnSpy.mock.calls.some(
            (call) => call[0] === 'Workspace deletion remains pending.' && call[1] === workspaceId
          ),
        { timeout: 3000, interval: 50 }
      )
      .toBe(true);
  } finally {
    warnSpy.mockRestore();
  }

  const backupDir = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  const closureDir = join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  const liveRoot = join(dataRoot, 'workspaces', workspaceId);
  expect(listIfPresent(backupDir)).toEqual([]);
  expect(listIfPresent(closureDir)).toEqual([]);
  expect(existsSync(liveRoot)).toBe(true);
  const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
  expect(reg.kind === 'registry' && reg.record).toMatchObject({
    lifecycleState: 'archived',
    deleteAfter: true,
  });
  await shutdownAllCoreStorageClients();
  expect(committedWorkspaceEdges(workspaceId)).not.toContain('W8');
});

describe('a chat Agent that an archive stopped starts again with its next Turn', () => {
  function agentRow(threadId: string, scopeKind: 'chat' | 'goal' | 'task', ref: string) {
    const path = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const row = db
        .prepare<[string], { scopes: string }>(
          'SELECT agent_scopes_json AS scopes FROM control_threads WHERE id = ?'
        )
        .get(threadId);
      if (!row) return null;
      const scopeKey = agentScopeKey(workspaceId, 1, scopeKind, ref);
      return JSON.parse(row.scopes)[scopeKey] ?? null;
    } finally {
      db.close();
    }
  }

  async function admitAndStartTask(threadId: string) {
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const owner = { kind: 'workspace' as const, workspaceId };
    const requestId = randomUUID();
    const { value: queued } = await client.write(target, turnCommandOperations.ops.startTask, {
      owner,
      caller,
      contentRoot: contentMount(dataRoot, owner).root,
      requestId,
      actor: { kind: 'user', id: caller.userId },
      authentication: null,
      threadId,
      choices: {},
      facts: {
        text: 'Continue after unarchive.',
        agentId: 'writer',
        agentProfileId: null,
        configVersion: null,
        captureCoverage: { scope: 'workspace', value: 'on' },
      },
    });
    const started = await startWorkerTurn(history(), queued.id, [], randomUUID());
    return started.turn;
  }

  it('leaves every Agent stopped after unarchive; the next Turn of a chat starts its Agent, and the Goal Agent stays stopped', async () => {
    // 1. Archive-stopped chat Agent (idle Active before W4).
    const archivedChat = await run();
    await endTurn(history(), archivedChat.id, { outcome: 'completed' });

    // 2. Goal Coordinator Agent (scope_kind === 'goal', stopped by W4 -> must stay Stopped).
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const {
      value: { goal },
    } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      requestId: randomUUID(),
      caller,
      actor,
      operation: 'goal.create',
      intent: 'Stay stopped after unarchive.',
    });

    expect((await archive()).state).toBe('archived');
    expect(agentRow(archivedChat.threadId, 'chat', archivedChat.threadId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });
    expect(agentRow(goal!.threadId, 'goal', goal!.goalId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });

    // [C-W6]
    expect(
      (await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() }))
        .state
    ).toBe('active');

    expect(agentRow(archivedChat.threadId, 'chat', archivedChat.threadId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });
    expect(agentRow(goal!.threadId, 'goal', goal!.goalId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });

    const next = await admitAndStartTask(archivedChat.threadId);
    expect(next.status).toBe('running');
    expect(agentRow(archivedChat.threadId, 'chat', archivedChat.threadId)).toMatchObject({
      state: 'Active',
      active_turn_id: next.id,
    });
    expect(agentRow(goal!.threadId, 'goal', goal!.goalId)).toMatchObject({ state: 'Stopped' });
    await endTurn(history(), next.id, { outcome: 'completed' });
  });

  it('recovers when W9 unarchives while a Turn is Cancelling and A3 finishes after W9', async () => {
    const { turnId, item } = await openCall();
    const { threadId } = item;
    await shutdownAllCoreStorageClients();
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    await seedSandbox(dataRoot, workspaceId, caller.userId, 'lost');
    expect((await archive()).state).toBe('archiving');
    expect(await lifecycleState()).toBe('archiving');
    // [C-A2]
    expect(agentRow(threadId, 'chat', threadId)).toMatchObject({
      state: 'Stopping',
      active_turn_id: turnId,
    });

    // W9 cancels the blocked archive back to Active while the Turn is still Cancelling (Agent still Stopping).
    // [C-W9]
    expect(
      (await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() }))
        .state
    ).toBe('active');
    expect(agentRow(threadId, 'chat', threadId)).toMatchObject({
      state: 'Stopping',
      active_turn_id: turnId,
    });

    // Now the cancelling Turn finishes, running A3 (Stopping -> Stopped) AFTER W9 already returned.
    await endTurn(history(), turnId, {
      outcome: 'completed',
      items: [
        {
          ...item,
          status: 'completed' as const,
          result: 'published',
          completedAt: new Date().toISOString(),
        },
      ],
    });
    expect(agentRow(threadId, 'chat', threadId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });

    // The start of the next Turn starts the stopped Agent again (A4).
    const next = await admitAndStartTask(threadId);
    expect(next.status).toBe('running');
    await endTurn(history(), next.id, { outcome: 'completed' });
  });

  it('runs the next Task of a chat whose Turn was running when the Workspace was archived', async () => {
    const running = await run();
    expect((await archive()).state).toBe('archived');
    expect((await getTurn(history(), running.id)).status).toBe('cancelled');
    expect(agentRow(running.threadId, 'chat', running.threadId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });

    expect(
      (await unarchiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() }))
        .state
    ).toBe('active');
    expect(agentRow(running.threadId, 'chat', running.threadId)).toMatchObject({
      state: 'Stopped',
      active_turn_id: null,
    });

    const next = await admitAndStartTask(running.threadId);
    expect(next.status).toBe('running');
    await endTurn(history(), next.id, { outcome: 'completed' });
  });
});
