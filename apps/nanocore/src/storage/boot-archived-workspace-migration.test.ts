import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InboundCredentialRecord } from '@openkit/app-api-schemas';
import { type AuditEvent, allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { isScopeAdmitted, scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { readActiveCompiledPolicyInTx } from '../policy/policy-revision-kind.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import {
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';
import {
  copyWorkspaceTree,
  publishWorkspaceBackup,
  verifyReadableBackup,
  walkWorkspaceSourceForBackupSync,
} from '../workspace/workspace-backup-files.js';
import {
  admittedServerPolicyWithHead,
  readRestoreServerAuthority,
} from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  fileWorkerStageWorkspaceRestoreTree,
  fileWorkerVerifyWorkspaceBackup,
  shutdownFileWorker,
} from './file-worker-client.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceRestorePredecessorDir,
} from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  createStagingReadTx,
  listAppliedNativeMigrationIds,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  withStoppedSqliteInspection,
} from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';
import { coreTarget } from './workspace-target.js';

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop()!;
    rmSync(path, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await disposeCores();
});

const WORKSPACE_DRIZZLE_DIR = fileURLToPath(new URL('../../drizzle/workspace/', import.meta.url));
const WORKSPACE_JOURNAL = JSON.parse(
  readFileSync(join(WORKSPACE_DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
) as {
  readonly entries: ReadonlyArray<{
    readonly idx: number;
    readonly when: number;
    readonly tag: string;
  }>;
};

const WORKSPACE_0001_TRIGGERS = [
  'control_workspaces_single_owner_insert',
  'control_workspaces_owner_id_immutable',
  'permission_decisions_workspace_owner_insert',
  'permission_decisions_workspace_owner_update',
  'vault_use_records_workspace_owner_insert',
  'vault_use_records_workspace_owner_update',
  'audit_events_workspace_owner_insert',
  'audit_events_workspace_owner_update',
] as const;

const WORKSPACE_0001_DROPPED_TABLES = [
  'workspace_capture_records',
  'resolved_agent_setups',
  'backend_workspace_handles',
] as const;

/**
 * Rewinds one stopped Workspace database from the current journal back to `0000_baseline`
 * by comparing against the real shipped SQL files while preserving all live rows.
 */
function rewindWorkspaceDbToBaseline(dbPath: string): void {
  rewindSqliteDatabaseToMigration(dbPath, {
    scope: 'workspace',
    throughTag: '0000_baseline',
    droppedColumnDefaults: { backend_kind: 'encrypted-file' },
  });
}

function readWorkspaceMigrationState(dbPath: string): {
  readonly migrationCount: number;
  readonly triggerNames: string[];
  readonly droppedTablesPresent: string[];
  readonly hasStopRequestedAt: boolean;
  readonly hasVaultMaterial: boolean;
  readonly hasMembershipId: boolean;
} {
  const db = new Database(dbPath, { fileMustExist: true, readonly: true });
  try {
    const migrationCount = (
      db.prepare('SELECT COUNT(*) AS count FROM __drizzle_migrations').get() as { count: number }
    ).count;
    const triggerNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .pluck()
      .all() as string[];
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]
    );
    const droppedTablesPresent = WORKSPACE_0001_DROPPED_TABLES.filter((name) => tables.has(name));
    const useColumns = db.prepare('PRAGMA table_info(`vault_use_records`)').all() as Array<{
      readonly name: string;
    }>;
    const hasStopRequestedAt = useColumns.some((column) => column.name === 'stop_requested_at');
    const hasVaultMaterial = tables.has('vault_material');
    const memberColumns = db.prepare('PRAGMA table_info(`workspace_members`)').all() as Array<{
      readonly name: string;
    }>;
    const hasMembershipId = memberColumns.some((column) => column.name === 'membership_id');
    return {
      migrationCount,
      triggerNames,
      droppedTablesPresent,
      hasStopRequestedAt,
      hasVaultMaterial,
      hasMembershipId,
    };
  } finally {
    db.close();
  }
}

// The last supported prefix before Administration Tool invocations retains the original Policy.
function startupEvidence(path: string, workspaceId: string, ownerId: string, atTip: boolean) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const entries = atTip ? WORKSPACE_JOURNAL.entries : WORKSPACE_JOURNAL.entries.slice(0, 15);
    expect(listAppliedNativeMigrationIds(db, 'workspace')).toEqual(
      entries.map(({ tag }) => `workspace_${tag}`)
    );
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('capability_calls')")
      .pluck()
      .all();
    expect(columns.includes('step_ordinal')).toBe(atTip);
    expect(columns.includes('invocation_input_hash')).toBe(atTip);
    expect(
      db
        .prepare("SELECT name FROM pragma_index_list('capability_calls')")
        .pluck()
        .all()
        .includes('capability_calls_turn_step_idx')
    ).toBe(atTip);
    const tx = createStagingReadTx(db);
    expect(tx.get('SELECT id FROM control_workspaces WHERE id = ?', workspaceId)).toEqual({
      id: workspaceId,
    });
    expect(
      tx.get(
        'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
        workspaceId,
        ownerId
      )
    ).toEqual({ status: 'active' });
    const active = readActiveCompiledPolicyInTx(tx, { kind: 'workspace', workspaceId });
    return { head: active.headRevisionId, digest: active.revision.contentDigest };
  } finally {
    db.close();
  }
}

function rewindForStartup(path: string, workspaceId: string, ownerId: string) {
  const original = startupEvidence(path, workspaceId, ownerId, true);
  rewindSqliteDatabaseToMigration(path, {
    scope: 'workspace',
    throughTag: '0014_s2_runtime_config_spine',
  });
  expect(startupEvidence(path, workspaceId, ownerId, false)).toEqual(original);
  return original;
}

// A-FLT-64/65/68. Keep the older database for stopped conversion. Only migrate a separate copy.
async function checkEarlierWorkspace(
  dataRoot: string,
  workspaceId: string,
  healthyId: string,
  state: 'archived' | 'archiving'
): Promise<void> {
  const root = await copyRoot(dataRoot);
  const registry = new Database(coreDbPath(root), { readonly: true, fileMustExist: true });
  try {
    expect(
      registry
        .prepare(
          'SELECT lifecycle_state, active_db_generation FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(workspaceId)
    ).toEqual({ lifecycle_state: state, active_db_generation: 1 });
  } finally {
    registry.close();
  }
  const path = workspaceGenerationPath(join(root, 'workspaces', workspaceId), workspaceId, 1);
  rewindWorkspaceDbToBaseline(path);
  const stopped = new Database(path, { fileMustExist: true });
  try {
    stopped.pragma('wal_checkpoint(TRUNCATE)');
    stopped.pragma('journal_mode = DELETE');
  } finally {
    stopped.close();
  }
  const before = readWorkspaceMigrationState(path);
  expect(before.migrationCount).toBe(1);
  expect(before.triggerNames).not.toContain('control_workspaces_single_owner_insert');
  expect(before.droppedTablesPresent).toEqual([...WORKSPACE_0001_DROPPED_TABLES]);
  expect(before.hasVaultMaterial).toBe(false);
  expect(before.hasMembershipId).toBe(false);
  expect(before.hasStopRequestedAt).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), 'openkit-stopped-upgrade-'));
  cleanupPaths.push(dir);
  const copy = join(dir, 'copy.sqlite');
  copyFileSync(path, copy);
  const db = new Database(copy, { fileMustExist: true });
  try {
    applyNativeScopeMigrations(db, 'workspace');
  } finally {
    db.close();
  }
  const after = readWorkspaceMigrationState(copy);
  expect(after.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
  for (const trigger of WORKSPACE_0001_TRIGGERS) expect(after.triggerNames).toContain(trigger);
  expect(after.droppedTablesPresent).toEqual([]);
  expect(after.hasVaultMaterial).toBe(true);
  expect(after.hasMembershipId).toBe(true);
  expect(after.hasStopRequestedAt).toBe(true);

  const bytes = readFileSync(path);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
  try {
    await prepareDatabases(root, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    expect(isScopeAdmitted(root, 'workspace', workspaceId)).toBe(false);
    expect(scopeAuthorityFailure(root, 'workspace', workspaceId)).toMatchObject({
      check: 'database',
      reasonCategory: 'unsupported',
      cause: { code: 'policy_upgrade_required' },
    });
    await expect(listWorkspaceAuditEvents(root, workspaceId, CORE_CALLER)).rejects.toMatchObject({
      code: 'recovery_required',
      status: 409,
    });
    expect(isScopeAdmitted(root, 'workspace', healthyId)).toBe(true);
    await recordWorkspaceAuditEvent(root, {
      workspaceId: healthyId,
      action: 'probe',
      outcome: 'succeeded',
      summary: 'Healthy sibling.',
    });
    const events = await listWorkspaceAuditEvents(root, healthyId, CORE_CALLER);
    expect(events.filter((event) => event.action === 'probe')).toHaveLength(1);
  } finally {
    await shutdownAllCoreStorageClients();
  }
  expect(readFileSync(path).equals(bytes)).toBe(true);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
}

async function retryCall(core: Core, ...args: Parameters<Core['call']>) {
  const until = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(...args);
    if (
      !['capacity-exceeded', 'workspace_frozen'].includes(reply.body?.code) ||
      Date.now() >= until
    ) {
      return reply;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function seedLostSandboxBlocker(
  dataRoot: string,
  workspaceId: string,
  userId: string
): Promise<void> {
  const HOST = 'nh_boot_archiving_blocker';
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
    { storageRef: 'vol_boot_archiving', workspaceId: work.workspaceId, contributors: [] },
    work,
    now,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    ...work,
    storageRef: 'vol_boot_archiving',
    expectedRevision: 1,
    deploymentId: 'dep',
    runtimeTargetId: HOST,
    launchId: 'launch_boot_archiving',
    sandboxBindingRef: 'bind_boot_archiving',
    authorizedContributorRefs: [contributorRef],
    sandboxAllocation: {
      sandboxRuntimeId: sandbox,
      sandboxBindingRef: 'bind_boot_archiving',
      sandboxIntegrationBindingRef: 'int_boot_archiving',
      sandboxCompatibilityKey: 'compat_boot_archiving',
      originPhysicalEpoch: physicalEpoch,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      createRequestId: 'req_boot_archiving',
      allocDeadlineAt: '2026-12-22T01:10:00.000Z',
      maxActiveTurns: 1,
    },
    now,
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'lease-expired',
    targetId: HOST,
    expectedPhysicalEpoch: physicalEpoch,
    observedAt: '2026-12-22T01:05:00.000Z',
  });
  await shutdownAllCoreStorageClients();
}

function selectedWorkspace(dataRoot: string, workspaceId: string) {
  return withStoppedSqliteInspection(coreDbPath(dataRoot), (db) => {
    const selected = db
      .prepare<[string], { generation: number | null; revision: number }>(
        'SELECT active_db_generation AS generation, revision FROM workspace_registry WHERE workspace_id = ?'
      )
      .get(workspaceId);
    if (!selected?.generation) throw new Error('No selected Workspace generation');
    const { generation, revision } = selected;
    const path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      generation
    );
    return { generation, revision, path };
  });
}

function ratingEvidence(path: string, turnId: string, requestId: string) {
  return withStoppedSqliteInspection(path, (db) => {
    const schema = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('turn_feedback', 'idx_turn_feedback_turn_request', 'idx_turn_feedback_turn_ordinal') ORDER BY name"
      )
      .pluck()
      .all();
    const ratings = schema.includes('turn_feedback')
      ? db
          .prepare(
            'SELECT ordinal, request_id, rating FROM turn_feedback WHERE turn_id = ? ORDER BY ordinal'
          )
          .all(turnId)
      : [];
    // A replay alone can succeed from the Turn even if the original receipt was lost.
    const receipt = db
      .prepare(
        "SELECT * FROM idempotency_requests WHERE command_name = 'thread.message-append' AND request_id = ?"
      )
      .get(requestId);
    return { schema, ratings, receipt, journal: listAppliedNativeMigrationIds(db, 'workspace') };
  });
}

/** Only a predecessor can contain a legacy rating, a named replacement and a clear. */
function seedEarlierRatings(path: string, turnId: string, userId: string, requestId: string) {
  rewindSqliteDatabaseToMigration(path, {
    scope: 'workspace',
    throughTag: '0018_vault_session_fields',
  });
  const ratings = [
    { ordinal: 0, request_id: null, rating: 'good' },
    { ordinal: 1, request_id: randomUUID(), rating: 'bad' },
    { ordinal: 2, request_id: randomUUID(), rating: null },
  ];
  const db = new Database(path, { fileMustExist: true });
  try {
    for (const row of ratings) {
      db.prepare(
        `INSERT INTO turn_feedback (turn_id, ordinal, request_id, actor_kind, actor_id, submitted_at, rating)
         VALUES (?, ?, ?, 'user', ?, ?, ?)`
      ).run(turnId, row.ordinal, row.request_id, userId, new Date().toISOString(), row.rating); // write-time-exception: the retired writer alone could store these historical Turn ratings.
    }
  } finally {
    db.close();
  }
  const before = ratingEvidence(path, turnId, requestId);
  expect(before.schema).toEqual([
    'idx_turn_feedback_turn_ordinal',
    'idx_turn_feedback_turn_request',
    'turn_feedback',
  ]);
  expect(before.ratings).toEqual(ratings);
  expect(before.journal.at(-1)).toBe('workspace_0018_vault_session_fields');
  expect(before.receipt).toMatchObject({ request_id: requestId, response_id: turnId });
  return before;
}

async function sharedReview(core: Core, workspaceId: string, caller: Caller) {
  const bytes = 'Draft for review';
  const { artifactId, artifactVersion } = ok(
    await importFile(core, workspaceId, { title: 'Draft', bytes }, caller)
  );
  const requestId = randomUUID();
  const target = {
    kind: 'artifact-version',
    artifactId,
    artifactVersion,
    contentDigest: contentDigest(bytes),
  };
  const note = 'Missing references';
  const judgement = { kind: 'reject', target, choice: null, note };
  ok(
    await retryCall(
      core,
      'evaluation.judgement-add',
      { workspaceId, requestId, judgement },
      caller,
      requestId
    )
  );
  const feedback = 'Cite the sources.';
  const decision = { workspaceId, artifactId, artifactVersion, decision: 'rejected', feedback };
  ok(await retryCall(core, 'artifact.review.decide', decision, caller));
  const list = async (reader: Core, person: Caller) =>
    ok(await retryCall(reader, 'artifact.review-list', { workspaceId, artifactId }, person))
      .reviews;
  const reviews = await list(core, caller);
  expect(reviews).toMatchObject([
    { artifactId, artifactVersion, feedback, judgements: [{ requestId, note }] },
  ]);
  return { list, reviews };
}

it.each(['startup', 'confirmed restore'] as const)(
  'retires only Turn ratings on %s and keeps shared reviews and private history',
  async (route) => {
    const { dataRoot, workspaceId, owner, member, administrator } = await seedTeam();
    const start = () => startCore({ dataRoot, mode: 'server', identified: true });
    let core = await start();
    const thread = { workspaceId, name: 'Private notes', visibility: 'private' };
    const { id: threadId } = ok(await retryCall(core, 'thread.create', thread, owner.session));
    const requestId = randomUUID();
    const message = { workspaceId, threadId, text: 'Private entry' };
    const append = () =>
      retryCall(core, 'thread.message-append', message, owner.session, requestId);
    const original = ok(await append());
    const { turnId } = original;
    const audit = async (caller: Caller): Promise<AuditEvent[]> =>
      ok(await retryCall(core, 'audit.workspace-list', { workspaceId, limit: 100 }, caller))
        .auditEvents;
    const event = (await audit(owner.session)).find((e) => e.requestId === requestId);
    expect(event).toMatchObject({ threadId, turnId, action: 'thread.message-append' });
    const review = await sharedReview(core, workspaceId, owner.session);
    await core.stop();

    const source = selectedWorkspace(dataRoot, workspaceId);
    const before = seedEarlierRatings(source.path, turnId, owner.userId, requestId);
    if (route === 'confirmed restore') {
      const backupId = allocateEntityId('wsbak');
      const identity = { dataRoot, workspaceId, backupId };
      try {
        const client = getCoreStorageClient(dataRoot);
        // write-time-exception: historical 0018 backup made through the backup owners, as the 0018 build would produce it
        const sealed = await client.withWorkspaceFreeze(workspaceId, async () => {
          const selection = { ...identity, sourceGeneration: source.generation };
          const walked = walkWorkspaceSourceForBackupSync(selection);
          await publishWorkspaceBackup(
            {
              ...selection,
              capturedRevision: source.revision,
              purpose: 'backup',
              request: null,
              createdAt: new Date().toISOString(),
            },
            async (dir) => {
              const { files } = await copyWorkspaceTree(walked, dir, undefined, 'backup');
              return {
                inventory: [...files],
                directories: [...walked.directories],
                omissions: [...walked.omissions],
              };
            },
            (bundleDir) =>
              verifyReadableBackup({
                bundleDir,
                expectedWorkspaceId: workspaceId,
                expectedBackupId: backupId,
                expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
                expectedPurposes: ['backup'],
                expectedSourceGeneration: source.generation,
                expectedRequest: null,
              })
          );
          return fileWorkerVerifyWorkspaceBackup(identity);
        });
        await shutdownAllCoreStorageClients();
        const snapshot = join(sealed.bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
        expect(ratingEvidence(snapshot, turnId, requestId)).toEqual(before);
        const digest = contentDigest(readFileSync(snapshot));
        core = await start();
        const later = { workspaceId, name: 'After capture', visibility: 'workspace' };
        const { id: laterId } = ok(await retryCall(core, 'thread.create', later, owner.session));
        ok(await retryCall(core, 'workspace.archive', { workspaceId }, owner.session));
        const choice = await reviewedRestore(core, workspaceId, backupId, administrator.session);
        const restored = ok(
          await core.call('workspace.backup-restore', choice, administrator.session)
        );
        expect(restored.disposition).toBe('restored');
        const threads = ok(
          await retryCall(core, 'thread.list', { workspaceId }, owner.session)
        ).items;
        expect(threads).toContainEqual(expect.objectContaining({ id: threadId }));
        expect(threads).not.toContainEqual(expect.objectContaining({ id: laterId }));
        await core.stop();
        expect(await fileWorkerVerifyWorkspaceBackup(identity)).toEqual(sealed);
        expect(contentDigest(readFileSync(snapshot))).toBe(digest);
      } finally {
        await shutdownAllCoreStorageClients();
        await shutdownFileWorker();
      }
    } else {
      core = await start();
      await core.stop();
    }

    const selected = selectedWorkspace(dataRoot, workspaceId);
    if (route === 'confirmed restore')
      expect(selected.generation).toBeGreaterThan(source.generation);
    const after = ratingEvidence(selected.path, turnId, requestId);
    // Report storage and export failures independently even when both still expose ratings.
    expect.soft(after.schema).toEqual([]);
    expect.soft(after.journal).toEqual([...before.journal, 'workspace_0019_drop_turn_feedback']);
    expect(after.receipt).toEqual(before.receipt);

    core = await start();
    const address = { workspaceId, threadId, turnId };
    expect(ok(await retryCall(core, 'turn.read', address, owner.session)).id).toBe(turnId);
    expect(await audit(owner.session)).toContainEqual(event);
    expect(await review.list(core, member.session)).toEqual(review.reviews);
    expect([403, 404]).toContain(
      (await retryCall(core, 'turn.read', address, member.session)).status
    );
    const visible = await audit(member.session);
    expect(visible.length).toBeGreaterThan(0);
    expect(
      visible.some((e) => e.id === event?.id || e.threadId === threadId || e.turnId === turnId)
    ).toBe(false);
    expect(ok(await append())).toEqual(original);
    const { checkedFiles } = ok(
      await retryCall(core, 'workspace.export', { workspaceId }, administrator.session)
    );
    expect(checkedFiles).toContain('records/turns.jsonl');
    expect(checkedFiles).toContain('records/tables/artifact_reviews.jsonl');
    expect(checkedFiles).not.toContain('records/turn-feedback.jsonl');
    await core.stop();
  },
  120_000
);

describe('Core startup migrates archiving and archived Workspace databases (sprint-data)', () => {
  it('migrates an archived Workspace at start, leaves its database complete in the main file, and supports read, unarchive, and write', async () => {
    const { owner, administrator, dataRoot, workspaceId: healthyId } = await seedTeam();
    await placeVaultKey(dataRoot);
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Archived Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Archive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const { referenceId } = ok(
      await retryCall(
        core,
        'vault.secret-create',
        { workspaceId, secretKind: 'mcp-credential', material: 'fixture-secret-before-upgrade' },
        administrator.session
      )
    );

    ok(await retryCall(core, 'workspace.archive', { workspaceId }, owner.session));
    await core.stop();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    await checkEarlierWorkspace(dataRoot, workspaceId, healthyId, 'archived');
    const originalPolicy = rewindForStartup(dbPath, workspaceId, owner.userId);

    // Restart Core: boot preparation must migrate the archived Workspace and leave it clean at rest.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    // Copy ONLY the main .sqlite file (no sidecars) to prove the migrated archived DB is complete in its main file.
    const isolatedDir = mkdtempSync(join(tmpdir(), 'openkit-archived-mainfile-'));
    cleanupPaths.push(isolatedDir);
    const isolatedCopy = join(isolatedDir, 'archived.sqlite');
    copyFileSync(dbPath, isolatedCopy);
    expect(startupEvidence(isolatedCopy, workspaceId, owner.userId, true)).toEqual(originalPolicy);
    const afterUpgrade = readWorkspaceMigrationState(isolatedCopy);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasVaultMaterial).toBe(true);
    expect(afterUpgrade.hasMembershipId).toBe(true);

    // Read while still archived.
    const listedWhileArchived = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchived.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);

    // Unarchive back to active, then write.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const afterUnarchiveThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After Unarchive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(afterUnarchiveThreadId).toBeTruthy();

    // A-VLT-13. A secret from before the upgrade can still be withdrawn in an emergency.
    expect(
      ok(
        await retryCall(
          core,
          'vault.secret-emergency-revoke',
          { workspaceId, referenceId },
          administrator.session
        )
      )
    ).toMatchObject({
      status: 'revoked',
      stillMayHave: { turns: [], hiddenCount: 0, complete: true },
    });

    await core.stop();
  }, 120_000);

  it('migrates an archiving Workspace at start and supports read, unarchive, and write', async () => {
    const { owner, dataRoot, workspaceId: healthyId } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Archiving Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Archiving Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    await core.stop();
    // Seed a lost Sandbox blocker so workspace.archive genuinely transitions to 'archiving' and stays blocked until W9 unarchive.
    await seedLostSandboxBlocker(dataRoot, workspaceId, owner.userId);
    core = await startCore({ dataRoot, mode: 'server', identified: true });
    const blockedArchive = await retryCall(
      core,
      'workspace.archive',
      { workspaceId },
      owner.session
    );
    expect(blockedArchive.status, blockedArchive.raw).toBe(409);
    expect(blockedArchive.body?.code, blockedArchive.raw).toBe('workspace_lifecycle_conflict');
    await core.stop();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    await checkEarlierWorkspace(dataRoot, workspaceId, healthyId, 'archiving');
    const originalPolicy = rewindForStartup(dbPath, workspaceId, owner.userId);

    core = await startCore({ dataRoot, mode: 'server', identified: true });

    expect(startupEvidence(dbPath, workspaceId, owner.userId, true)).toEqual(originalPolicy);
    const afterUpgrade = readWorkspaceMigrationState(dbPath);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);

    const listedWhileArchiving = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchiving.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);

    // W9: unarchive from Archiving back to Active, then write.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const newThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After Archiving Reopen', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(newThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('keeps Core booting when an archived Workspace database is damaged, preserves a healthy sibling, and allows overwriting the damaged Workspace via backup restore', async () => {
    const { owner, administrator, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const goodReqId = randomUUID();
    const goodWorkspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Healthy Sibling Workspace', requestId: goodReqId },
        owner.session,
        goodReqId
      )
    ).id as string;

    const badReqId = randomUUID();
    const badWorkspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Damaged Archived Workspace', requestId: badReqId },
        owner.session,
        badReqId
      )
    ).id as string;

    const originalThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: badWorkspaceId, name: 'Backed Up Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const backupId = allocateEntityId('wsbak');
    expect(
      ok(
        await retryCall(
          core,
          'workspace.backup-capture',
          { workspaceId: badWorkspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      ).disposition
    ).toBe('sealed');

    ok(await retryCall(core, 'workspace.archive', { workspaceId: badWorkspaceId }, owner.session));
    await core.stop();

    // Corrupt the archived database on disk.
    const badDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', badWorkspaceId),
      badWorkspaceId,
      1
    );
    writeFileSync(badDbPath, 'corrupted-archived-database-bytes', 'utf8');

    // Core MUST still start; healthy sibling stays usable; damaged Workspace stays archived and held.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    const siblingThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: goodWorkspaceId, name: 'Healthy Sibling Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(siblingThreadId).toBeTruthy();

    // Damaged archived Workspace is held at boot (cannot be read or unarchived) and stays archived in registry.
    const refusedRead = await retryCall(
      core,
      'thread.list',
      { workspaceId: badWorkspaceId },
      administrator.session
    );
    expect(refusedRead.status).toBe(409);
    expect(refusedRead.body?.code).toBe('recovery_required');

    const refusedUnarchive = await retryCall(
      core,
      'workspace.unarchive',
      { workspaceId: badWorkspaceId },
      administrator.session
    );
    expect(refusedUnarchive.status).toBe(409);
    expect(refusedUnarchive.body?.code).toBe('recovery_required');

    const registryState = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const row = registryState
        .prepare('SELECT lifecycle_state AS state FROM workspace_registry WHERE workspace_id = ?')
        .get(badWorkspaceId) as { state: string };
      expect(row.state).toBe('archived');
    } finally {
      registryState.close();
    }

    // Overwrite-restore still works against the damaged archived Workspace.
    const selected = await restorePreview(
      core,
      { workspaceId: badWorkspaceId, backupId },
      administrator.session
    );
    expect(selected.canRestore).toBe(false);
    const { damageDigest } = selected.kept;
    expect(damageDigest).toMatch(/^sha256:/);

    const restored = ok(
      await retryCall(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, badWorkspaceId, backupId, administrator.session, damageDigest),
        administrator.session
      )
    );
    expect(restored.disposition).toBe('restored');

    // Immediately usable in the same running Core after restore replaces the damaged generation.
    const restoredThreads = ok(
      await retryCall(core, 'thread.list', { workspaceId: badWorkspaceId }, owner.session)
    );
    expect(
      (restoredThreads.items as Array<{ id: string }>).some((item) => item.id === originalThreadId)
    ).toBe(true);
    const postRestoreThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: badWorkspaceId, name: 'Post Restore Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(postRestoreThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('migrates a pre-upgrade Workspace returned by boot W2 restore reversal, leaves it clean at rest, and supports read, unarchive, and write', async () => {
    const { owner, administrator, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'W2 Reversal Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Interrupted Restore', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const backupId = allocateEntityId('wsbak');
    const captured = ok(
      await retryCall(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    expect(captured.disposition).toBe('sealed');
    const manifestDigest = (captured.capture as { readonly manifestDigest: string }).manifestDigest;

    ok(await retryCall(core, 'workspace.archive', { workspaceId }, owner.session));
    const credentials: InboundCredentialRecord[] = ok(
      await retryCall(core, 'credential.list', {}, administrator.session)
    ).items;
    const session = credentials.find(
      (item) => item.kind === 'auth-session' && item.current && item.status === 'active'
    );
    const grant = credentials.find(
      (item) =>
        item.kind === 'access-token' &&
        item.record.ownerUserId === administrator.userId &&
        item.record.scope === 'server-admin' &&
        item.record.status === 'active'
    );
    if (!session || !grant) throw new Error('Missing current administrator credentials.');
    const actor: Actor = {
      kind: 'session',
      userId: administrator.userId,
      sessionId: session.id,
      adminTokenId: grant.id,
    };
    await core.stop();

    // Enter W7 restoring and simulate a crash after the predecessor moved into the restore slot,
    // with the predecessor database still at Workspace 0014.
    const adminCaller = {
      kind: 'user' as const,
      userId: administrator.userId,
      isDeploymentAdministrator: true,
    };
    const client = getCoreStorageClient(dataRoot);
    const coreDb = coreTarget(dataRoot);
    const pre = await client.read(coreDb, workspaceStorageOperations.ops.restorePreflightRead, {
      caller: adminCaller,
      actor,
      preflight: { dataRoot, workspaceId },
    });
    const restoreReqId = randomUUID();
    const restoreCommand = {
      workspaceId,
      backupId,
      acknowledgeLostSafety: true as const,
    };
    const preservationBackupId = allocateEntityId('wsbak');
    const w7 = await client.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
      const preservation = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId,
        backupId: preservationBackupId,
        purpose: 'preservation',
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: restoreReqId,
          actorId: adminCaller.userId,
          inputHash: sha256CanonicalJson(restoreCommand),
        },
        withinFreeze,
      });
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      return client.write(coreDb, workspaceStorageOperations.ops.restoreStartCommit, {
        caller: adminCaller,
        actor,
        start: {
          ...restoreCommand,
          dataRoot,
          expectedRegistryRevision: pre.record.registryRevision,
          requestId: restoreReqId,
          sourceManifestDigest: manifestDigest,
          preservationBackupId,
          preservationManifestDigest: preservation.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
            { finite: [], writes: [] },
            { removed: [], blocked: [] }
          ),
        },
      });
    });
    const w7Rev = w7.value.registryRevision;
    const { record, serverUsers } = await client.read(
      coreDb,
      workspaceStorageOperations.ops.restoreInventoryRead,
      {
        caller: adminCaller,
        actor,
        query: { workspaceId },
      }
    );
    expect(record).toMatchObject({ registryRevision: w7Rev, ownerUserId: owner.userId });
    await fileWorkerStageWorkspaceRestoreTree({
      server: await readRestoreServerAuthority(dataRoot, adminCaller, owner.userId, serverUsers),
      accessChangesDigest: undefined,
      dataRoot,
      workspaceId,
      backupId,
      w7Revision: w7Rev,
      previousGeneration: 1,
      nextGeneration: 2,
      restoredBy: { userId: administrator.userId, requestId: restoreReqId },
      ownerUserId: owner.userId,
      channelsBlocked: false,
      failedChecks: [],
      expectedPurposes: ['backup', 'preservation'],
    });
    await shutdownAllCoreStorageClients();

    const liveWorkspaceDir = join(dataRoot, 'workspaces', workspaceId);
    const predecessorDir = workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Rev);
    renameSync(liveWorkspaceDir, predecessorDir);
    const predecessorDbPath = workspaceGenerationPath(predecessorDir, workspaceId, 1);
    const originalPolicy = rewindForStartup(predecessorDbPath, workspaceId, owner.userId);

    // Restart Core: boot recovery runs W2 and must migrate the returned archived Workspace before serving it.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    const returnedDbPath = workspaceGenerationPath(liveWorkspaceDir, workspaceId, 1);
    const isolatedDir = mkdtempSync(join(tmpdir(), 'openkit-w2-mainfile-'));
    cleanupPaths.push(isolatedDir);
    const isolatedCopy = join(isolatedDir, 'w2-returned.sqlite');
    copyFileSync(returnedDbPath, isolatedCopy);
    expect(startupEvidence(isolatedCopy, workspaceId, owner.userId, true)).toEqual(originalPolicy);
    const afterUpgrade = readWorkspaceMigrationState(isolatedCopy);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasStopRequestedAt).toBe(true);
    expect(existsSync(`${returnedDbPath}-wal`)).toBe(false);
    expect(existsSync(`${returnedDbPath}-shm`)).toBe(false);

    // Immediately readable while archived, including queries that require 0002 columns.
    const listedWhileArchived = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchived.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);
    const vaultUses = ok(await retryCall(core, 'vault.use-list', { workspaceId }, owner.session));
    expect(Array.isArray(vaultUses.vaultUseRecords)).toBe(true);

    // Unarchive back to active and write immediately in the same running Core.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const afterUnarchiveThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After W2 Unarchive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(afterUnarchiveThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('migrates a pre-upgrade staged gen-1 Workspace activated by boot first-create W1 before serving it', async () => {
    const { owner, dataRoot } = await seedTeam();
    const initialCore = await startCore({ dataRoot, mode: 'server', identified: true });
    await initialCore.stop();

    // Reserve and stage gen 1 without committing W1, then rewind gen 1 to Workspace 0014.
    const client = getCoreStorageClient(dataRoot);
    const coreDb = coreTarget(dataRoot);
    const ownerCaller = {
      kind: 'user' as const,
      userId: owner.userId,
      isDeploymentAdministrator: false,
    };
    const reserved = await client.write(
      coreDb,
      workspaceStorageOperations.ops.workspaceCreateReserve,
      {
        caller: ownerCaller,
        create: { requestId: randomUUID(), name: 'W1 Recovery Upgrade Workspace' },
      }
    );
    const workspaceId = reserved.value.workspaceId;
    await client.write(coreDb, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId,
        ownerUserId: owner.userId,
        generation: 1,
        name: 'W1 Recovery Upgrade Workspace',
        workspaceKind: 'general',
      },
    });
    await shutdownAllCoreStorageClients();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const originalPolicy = rewindForStartup(dbPath, workspaceId, owner.userId);

    // Restart Core: boot recovery activates W1 and must migrate gen 1 before serving it.
    const core = await startCore({ dataRoot, mode: 'server', identified: true });

    expect(startupEvidence(dbPath, workspaceId, owner.userId, true)).toEqual(originalPolicy);
    const afterUpgrade = readWorkspaceMigrationState(dbPath);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasStopRequestedAt).toBe(true);

    // Immediately usable for reads requiring 0002 columns and writes without a second restart.
    const vaultUses = ok(await retryCall(core, 'vault.use-list', { workspaceId }, owner.session));
    expect(Array.isArray(vaultUses.vaultUseRecords)).toBe(true);
    const createdThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After W1 Boot Upgrade Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(createdThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);
});
