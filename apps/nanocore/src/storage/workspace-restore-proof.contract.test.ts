// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Worker, WorkerOptions } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertScopeAdmitted,
  computeBootReadinessSnapshot,
  createBootId,
  isScopeAdmitted,
  scopeAuthorityFailure,
  scopeQuarantineCheck,
  withScopeAdmissionReadiness,
} from '../bootstrap/readiness.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn } from '../history/work-history-writes.js';
import { previewCascadeImpact } from '../history/work-lineage.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { removeWorkspaceBackup } from '../workspace/backup-removal.js';
import { workspaceBackupDir } from '../workspace/workspace-backup-bundle.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import {
  createWorkspaceOffMain,
  recoverRestoringWorkspaces,
} from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRecovery,
  retireQuarantinedWorkspace,
} from '../workspace/workspace-recovery-service.js';
import {
  abandonWorkspaceRestoreAttempt,
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreAttemptInventories,
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import {
  admitReturned,
  admittedServerPolicyWithHead,
  removeReplacedWorkspace,
} from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import {
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreBusyError } from './control-store-errors.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import {
  coreDbPath,
  ensureLayout,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestorePredecessorDir,
  workspaceRestoreSlotDir,
} from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  hasPendingScopedMigrations,
  listAppliedNativeMigrationIds,
} from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';
import { holdDatabase } from './test-support/held-database.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { coreTarget } from './workspace-target.js';

const roots: string[] = [];
async function stop() {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
}
afterEach(async () => {
  const activeRoots = roots.splice(0);
  const errors: unknown[] = [];
  const closedRoots = new Set<string>();
  for (const root of activeRoots) {
    try {
      await finishDeclaredShutdown(root, [() => shutdownCoreStorageClient(root, { drain: true })]);
      closedRoots.add(root);
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await shutdownAllCoreStorageClients({ drain: true });
  } catch (error) {
    errors.push(error);
  }
  let fileWorkerClosed = false;
  try {
    await shutdownFileWorker();
    fileWorkerClosed = true;
  } catch (error) {
    errors.push(error);
  }
  const keptRoots: string[] = [];
  for (const root of activeRoots) {
    if (closedRoots.has(root) && fileWorkerClosed) {
      rmSync(root, { recursive: true, force: true });
      rmSync(`${root}.backups`, { recursive: true, force: true });
    } else {
      keptRoots.push(root);
    }
  }
  if (errors.length > 0) {
    if (keptRoots.length > 0) {
      throw new AggregateError(
        errors,
        `Teardown kept unconfirmed root(s): ${keptRoots.join(', ')}`,
        { cause: errors[0] }
      );
    }
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, 'Teardown owner shutdown failed.', { cause: errors[0] });
  }
});
function stored<T>(path: string, read: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restore-proof-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);
  const userId = allocateEntityId('usr');
  const db = openCoreDb(dataRoot);
  try {
    applyNativeScopeMigrations(db.sqlite, 'core');
    controlStoreFor(db.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
    db.sqlite
      .prepare(`INSERT INTO users (id,display_name,email,email_verified,kind,status,created_at,updated_at)
      VALUES (?,'Admin','admin@example.test',1,'human','active',1734825600000,1734825600000)`)
      .run(userId);
  } finally {
    db.sqlite.close();
  }
  return workspaceFixture(dataRoot, userId);
}

async function workspaceFixture(dataRoot: string, userId: string) {
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = seedRestoreActor(dataRoot, caller);
  const other = seedRestoreActor(dataRoot, caller);
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Restore proof',
  });
  const identity = { workspaceId, caller, actor, recheck: async () => {} };
  const backupId = allocateEntityId('wsbak');
  const review = { ...identity, backupId };
  const core = coreDbPath(dataRoot);
  const generation = (n: number) =>
    workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, n);
  const backup = () =>
    captureWorkspaceBackupOffMain(dataRoot, {
      caller,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
  const archive = async () => {
    const preview = await previewCascadeImpact(
      dataRoot,
      { workspaceId, action: 'workspace.archive' },
      caller
    );
    return archiveWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      modelRole: null,
      requestId: randomUUID(),
      ...(preview.confirmationRequired ? { confirmCascadeDigest: preview.confirmationDigest } : {}),
    });
  };
  const choose = async () => {
    const compared = await inspectWorkspaceRestoreComparison(dataRoot, review);
    expect(compared.blockers).toEqual([]);
    return { ...review, requestId: randomUUID(), confirmedChoice: compared.canonicalChoice! };
  };
  const thread = () =>
    openThread(workspaceHistory(dataRoot, workspaceId, caller), {
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      visibility: 'workspace',
      requestId: randomUUID(),
      name: 'Review',
    });
  return {
    dataRoot,
    workspaceId,
    identity,
    other,
    core,
    generation,
    review,
    backup,
    archive,
    choose,
    thread,
  };
}

async function published() {
  const fx = await fixture();
  await fx.backup();
  await fx.archive();
  const command = await fx.choose();
  const done = await restoreWorkspaceWithChoice(fx.dataRoot, command);
  expect(done.attempt.state).toBe('completed');
  await stop();
  return { ...fx, command, done };
}

it.each([
  'changed input',
  'lost digest',
  'two endings',
  'lost receipt',
  'wrong original digest',
] as const)(
  'A-PRT-106, A-FLT-64: %s prevents disclosure, repeat and predecessor retirement',
  async (fault) => {
    const { dataRoot, workspaceId, identity, core, command, done } = await published();
    const { w7Revision, restoreOriginalKey } = done.attemptKey;
    const predecessor = workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Revision);
    mkdirSync(predecessor, { recursive: true });
    const marker = join(predecessor, 'preserve');
    writeFileSync(marker, 'original');
    stored(core, (db) => {
      const original = db
        .prepare(
          `SELECT original_key,intent_json,committed_at FROM lifecycle_original_commits WHERE edge_id='W1' AND request_id=?`
        )
        .get(command.requestId) as {
        original_key: string;
        intent_json: string;
        committed_at: string;
      };
      const intent = JSON.parse(original.intent_json);
      if (fault === 'wrong original digest') {
        expect(
          db
            .prepare('UPDATE lifecycle_original_commits SET receipt_digest=? WHERE original_key=?')
            .run(sha256CanonicalJson({}), original.original_key).changes
        ).toBe(1);
      } else if (fault === 'lost receipt') {
        expect(
          db.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(command.requestId)
            .changes
        ).toBe(1);
      } else if (fault === 'two endings') {
        const reversal = {
          object: 'Workspace',
          subjectId: workspaceId,
          edgeId: 'W2',
          nextState: 'Archived',
          command: 'workspace.restore-abort',
          requestId: null,
          actor: { kind: 'core', id: 'core' },
          inputHash: null,
          fromGeneration: 1,
          toGeneration: 1,
          fromRevision: w7Revision,
          toRevision: w7Revision + 1,
          restoreOriginalKey,
          w7Revision,
        };
        expect(
          db
            .prepare(`INSERT INTO lifecycle_original_commits (original_key,owner_module,object_name,edge_id,request_id,committed_state,intent_json,receipt_digest,committed_at)
        VALUES (?,'Workspace','Workspace','W2',NULL,'Archived',?,?,?)`)
            .run(
              `workspace-w2:${workspaceId}:gen2:rev${w7Revision}`,
              JSON.stringify(reversal),
              sha256CanonicalJson(reversal),
              original.committed_at
            ).changes
        ).toBe(1);
      } else {
        if (fault === 'changed input') intent.inputHash = sha256CanonicalJson({});
        else delete intent.preservationManifestDigest;
        expect(
          db
            .prepare(
              'UPDATE lifecycle_original_commits SET intent_json=?,receipt_digest=? WHERE original_key=?'
            )
            .run(JSON.stringify(intent), sha256CanonicalJson(intent), original.original_key).changes
        ).toBe(1);
      }
    });
    const uncertain = { code: 'recovery_required', status: 409 };
    await expect(
      inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector: { w7Revision } })
    ).rejects.toMatchObject(uncertain);
    await expect(
      inspectWorkspaceRestoreAttemptInventories(dataRoot, {
        ...identity,
        restoreOriginalKey,
        w7Revision,
      })
    ).rejects.toMatchObject(uncertain);
    await expect(restoreWorkspaceWithChoice(dataRoot, command)).rejects.toMatchObject(uncertain);
    await stop();
    await recoverRestoringWorkspaces(dataRoot);
    expect(readFileSync(marker, 'utf8')).toBe('original');
  }
);

it('A-PRT-103/105/109: an intact publication outlives the ordinary receipt and the source', async () => {
  const { dataRoot, workspaceId, core, command, done } = await published();
  const { caller, backupId, requestId } = command;
  await removeWorkspaceBackup(dataRoot, {
    caller,
    workspaceId,
    backupId,
    confirmation: `permanently-remove-workspace-backup:${backupId}`,
    requestId: randomUUID(),
  });
  await stop();
  stored(core, (db) => {
    const start = '2020-01-01T00:00:00.000Z';
    expect(
      db
        .prepare(
          `UPDATE lifecycle_original_commits SET committed_at=? WHERE request_id=? AND edge_id IN ('W1','W7')`
        )
        .run(start, requestId).changes
    ).toBe(2);
    expect(
      db
        .prepare('UPDATE idempotency_requests SET created_at=?,expires_at=? WHERE request_id=?')
        .run(start, '2020-01-08T00:00:00.000Z', requestId).changes
    ).toBe(1);
  });
  const repeat = () => restoreWorkspaceWithChoice(dataRoot, command);
  expect((await repeat()).attemptKey).toEqual(done.attemptKey);
  await stop();
  stored(core, (db) =>
    expect(
      db.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(requestId).changes
    ).toBe(1)
  );
  expect((await repeat()).attemptKey).toEqual(done.attemptKey);
  await expect(
    restoreWorkspaceWithChoice(dataRoot, {
      ...command,
      confirmedChoice: {
        ...command.confirmedChoice,
        resetsDigest: `sha256:${sha256CanonicalJson({})}`,
      },
    })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
  expect(
    stored(core, (db) =>
      db.prepare("SELECT count(*) FROM lifecycle_original_commits WHERE edge_id='W7'").pluck().get()
    )
  ).toBe(1);
});

it('A-POL-75: a current Thread or Workspace restriction closes each otherwise open side', async () => {
  const { dataRoot, review, workspaceId, thread, backup, archive } = await fixture();
  const { id } = await thread();
  await backup();
  await archive();
  for (const [closed, expected] of [
    [EMPTY_CLOSED_THREADS, [id]],
    [undefined, []],
    [{ threadIds: [id], restrictedThreadIds: [], workspaceIds: [] }, []],
    [{ threadIds: [], restrictedThreadIds: [], workspaceIds: [workspaceId] }, []],
  ] as const) {
    const { live, backup: copy } = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...review,
      caller: { ...review.caller, closed },
    });
    for (const side of [live, copy]) expect(side.inventory.permittedThreadIds).toEqual(expected);
  }
});

it.each(['inspection', 'admission'])(
  'A-POL-75: a withdrawn administrator credential cannot finish %s even when another remains',
  async (phase) => {
    const { dataRoot, review, backup, archive, choose, core, other, workspaceId } = await fixture();
    await backup();
    await archive();
    const command = await choose();
    let withdrew = false;
    const withdraw = async () => {
      if (withdrew) return;
      if (
        phase === 'admission' &&
        readdirSync(dirname(workspaceBackupDir(dataRoot, workspaceId, review.backupId))).filter(
          (name) => name.startsWith('wsbak_')
        ).length < 2
      )
        return;
      expect(
        stored(
          core,
          (db) =>
            db
              .prepare(
                "UPDATE openkit_access_tokens SET status='revoked',revoked_at=? WHERE token_id=?"
              )
              .run(new Date().toISOString(), review.actor.tokenId).changes
        )
      ).toBe(1);
      withdrew = true;
    };
    const outcome =
      phase === 'inspection'
        ? inspectWorkspaceRestoreComparison(dataRoot, { ...review, recheck: withdraw })
        : restoreWorkspaceWithChoice(dataRoot, { ...command, recheck: withdraw });
    await expect(outcome).rejects.toMatchObject({ status: 403 });
    expect(withdrew).toBe(true);
    expect(
      (await inspectWorkspaceRestoreComparison(dataRoot, { ...review, actor: other })).canRestore
    ).toBe(true);
    expect(
      stored(core, (db) =>
        db
          .prepare("SELECT count(*) FROM lifecycle_original_commits WHERE edge_id='W7'")
          .pluck()
          .get()
      )
    ).toBe(0);
  }
);

it('A-STO-32: work that started after review blocks replacement before W7', async () => {
  const { dataRoot, workspaceId, review, backup, archive, thread, generation, choose, core } =
    await fixture();
  const { id: threadId } = await thread();
  await backup();
  const { id } = await createTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    turn: {
      id: allocateEntityId('tu'),
      threadId,
      owner: { kind: 'workspace', workspaceId },
      triggerActor: { kind: 'user', id: review.caller.userId },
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
  const running = stored(generation(1), (db) =>
    db.prepare('SELECT status,revision,record_json FROM control_turns WHERE id=?').get(id)
  ) as { status: string; revision: number; record_json: string };
  await archive();
  const command = await choose();
  await stop();
  stored(generation(1), (db) =>
    expect(
      db
        .prepare('UPDATE control_turns SET status=?,revision=?,record_json=? WHERE id=?')
        .run(running.status, running.revision, running.record_json, id).changes
    ).toBe(1)
  );
  const changed = await inspectWorkspaceRestoreComparison(dataRoot, review);
  expect(changed.live.inventory.inFlightWork.unfinishedTurnIds).toContain(id);
  expect(changed.canonicalChoice).toBeNull();
  await expect(restoreWorkspaceWithChoice(dataRoot, command)).rejects.toMatchObject({
    code: 'conflict',
    status: 409,
    details: { reason: 'running_work_active' },
  });
  expect(
    stored(core, (db) =>
      db.prepare("SELECT count(*) FROM lifecycle_original_commits WHERE edge_id='W7'").pluck().get()
    )
  ).toBe(0);
});

it('A-STO-32: running and already unknown calls remain uncertain, terminal results do not', async () => {
  const { dataRoot, workspaceId, review, backup, archive, generation } = await fixture();
  await backup();
  await archive();
  await stop();
  const ids = new Map<string, string>();
  stored(generation(1), (db) => {
    for (const status of ['succeeded', 'denied', 'failed', 'running', 'unknown']) {
      const turnId = allocateEntityId('tu');
      ids.set(status, turnId);
      db.prepare(
        `INSERT INTO capability_calls (call_id,workspace_id,turn_id,capability_id,family,operation,status,redaction_class) VALUES (?,?,?,'llm.responses','llm','responses',?,'metadata')`
      ).run(randomUUID(), workspaceId, turnId, status);
    }
  });
  const result = await inspectWorkspaceRestoreComparison(dataRoot, review);
  expect(result.live.inventory.inFlightWork.unknownEffectTurnIds).toEqual(
    [ids.get('running'), ids.get('unknown')].sort()
  );
});

it('A-VLT-30: choose each still active grant once and do not end a prior withdrawal again', async () => {
  const { dataRoot, workspaceId, review, backup, archive, generation } = await fixture();
  const owner = { ownerScope: 'workspace' as const, workspaceId };
  const actor = { kind: 'user' as const, id: review.caller.userId };
  const references = [];
  for (let index = 0; index < 2; index++) {
    const referenceId = allocateEntityId('vault');
    references.push(referenceId);
    await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      actor,
      referenceId,
      displayName: `Item ${index}`,
      secretKind: 'api-key',
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    await createVaultGrantOffMain(dataRoot, {
      ...owner,
      grantId: allocateEntityId('grant'),
      vaultReferenceId: referenceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      subjectSummary: 'Example',
    });
  }
  await backup();
  await revokeVaultReferenceOffMain(dataRoot, {
    actor,
    owner,
    referenceId: references[0]!,
    now: new Date().toISOString(),
  });
  await archive();
  const compared = await inspectWorkspaceRestoreComparison(dataRoot, review);
  expect(compared.resets.vaultGrants.activeGrantCountToEnd).toBe(1);
  await restoreWorkspaceWithChoice(dataRoot, {
    ...review,
    requestId: randomUUID(),
    confirmedChoice: compared.canonicalChoice!,
  });
  const ended = stored(generation(2), (db) =>
    db.prepare('SELECT ended_reason FROM vault_grants').pluck().all()
  );
  expect(ended.sort()).toEqual(['item-withdrawn', 'restore']);
});

it('A-FLT-64: a failed restore slot inspection is not an empty directory', async () => {
  const { dataRoot, identity } = await fixture();
  expect((await inspectWorkspaceCurrentHolds(dataRoot, identity)).leftoverRestoreSlots).toEqual([]);
  const signal = AbortSignal.abort(new Error('Cancelled before inspection.'));
  await expect(inspectWorkspaceCurrentHolds(dataRoot, { ...identity, signal })).rejects.toBe(
    signal.reason
  );
  writeFileSync(join(dataRoot, 'workspaces', '.restore'), 'not a directory');
  await expect(inspectWorkspaceCurrentHolds(dataRoot, identity)).rejects.toMatchObject({
    code: 'recovery_required',
    status: 409,
  });
  await stop();
  await expect(recoverRestoringWorkspaces(dataRoot)).rejects.toMatchObject({
    code: 'recovery_required',
  });
});

async function stopped(setup = fixture()) {
  const fx = await setup;
  await fx.backup();
  await fx.archive();
  return startRestore(fx);
}

async function startRestore({
  dataRoot,
  identity,
  workspaceId,
  choose,
}: Awaited<ReturnType<typeof fixture>>) {
  const reviewed = await choose();
  const { caller, actor } = identity;
  const { requestId, confirmedChoice, backupId } = reviewed;
  const command = { workspaceId, backupId, acknowledgeLostSafety: true as const, confirmedChoice };
  const preservationBackupId = allocateEntityId('wsbak');
  const client = getCoreStorageClient(dataRoot);
  const { value } = await client.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
    const kept = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: CORE_CALLER,
      workspaceId,
      backupId: preservationBackupId,
      purpose: 'preservation',
      withinFreeze,
      requestBinding: {
        command: 'workspace.backup-restore',
        requestId,
        actorId: caller.userId,
        inputHash: sha256CanonicalJson(command),
      },
    });
    const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
    expect(serverPolicy.headRevisionId).not.toBeNull();
    return client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.restoreStartCommit, {
      caller,
      actor,
      start: {
        ...command,
        dataRoot,
        requestId,
        expectedRegistryRevision: confirmedChoice.targetRegistryRevision,
        sourceManifestDigest: confirmedChoice.sourceManifestDigest,
        preservationBackupId,
        preservationManifestDigest: kept.capture!.manifestDigest,
        expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
        serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
          { finite: [], writes: [] },
          { removed: [], blocked: [] }
        ),
      },
    });
  });
  const w7Revision = value.registryRevision;
  const selector = {
    restoreOriginalKey: `workspace-w7:${workspaceId}:${caller.userId}:${requestId}`,
    w7Revision,
  };
  return { dataRoot, identity, workspaceId, requestId, w7Revision, selector };
}

// A-FLT-64. Only the exact slot is inaccessible. Its name and the W7 record remain readable.
it('keeps the known slot, refuses both writes and reports unknown children until reinspection', async () => {
  const { dataRoot, identity, workspaceId, requestId, w7Revision, selector } = await stopped();
  const inspect = () => inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector });
  const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
  mkdirSync(join(slot, 'candidate'), { recursive: true });
  const marker = join(slot, 'candidate', 'keep');
  writeFileSync(marker, 'untouched');
  chmodSync(slot, 0o000);
  try {
    expect((await inspect()).outcome).toMatchObject({
      kind: 'stopped',
      hasCandidateStage: null,
      hasPredecessorStage: null,
    });
    expect(await inspectWorkspaceCurrentHolds(dataRoot, identity)).toMatchObject({
      leftoverRestoreSlots: [{ w7Revision, hasCandidate: null, hasPredecessor: null }],
      unreadableState: expect.arrayContaining(['Restore slot contents']),
    });
    expect(
      await inspectWorkspaceRecovery(dataRoot, {
        ...identity,
        selection: { kind: 'admission', requestId },
        w7Revision,
      })
    ).toMatchObject({
      disposition: 'quarantined',
      nextAction: 'inspect',
      reason: expect.stringContaining('Everything is kept'),
    });
    for (const action of [finishWorkspaceRestoreAttempt, abandonWorkspaceRestoreAttempt]) {
      await expect(
        action(dataRoot, { ...identity, ...selector, requestId: randomUUID() })
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    }
  } finally {
    chmodSync(slot, 0o700);
  }
  expect(readFileSync(marker, 'utf8')).toBe('untouched');
  expect((await inspect()).outcome).toMatchObject({
    kind: 'stopped',
    hasCandidateStage: true,
    hasPredecessorStage: false,
  });
  expect((await inspectWorkspaceCurrentHolds(dataRoot, identity)).unreadableState).not.toContain(
    'Restore slot contents'
  );
});

function recoveryBindings(dataRoot: string) {
  return stored(coreDbPath(dataRoot), (db) =>
    db
      .prepare(`SELECT request_id, response_id FROM idempotency_requests
      WHERE command_name IN ('workspace.recovery-finish','workspace.recovery-abandon')`)
      .all()
  );
}

it('A-POL-76: only a stale revision of this stopped key carries its request through the exact lookup', async () => {
  const { dataRoot, identity, requestId, selector, workspaceId } = await stopped();
  const stale = { ...selector, w7Revision: selector.w7Revision + 1 };
  const absent = {
    ...selector,
    restoreOriginalKey: selector.restoreOriginalKey.replace(requestId, randomUUID()),
  };
  for (const target of [absent, stale]) {
    const result = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      { caller: identity.caller, actor: identity.actor, query: { workspaceId, ...target } }
    );
    expect(result).toMatchObject({ w7: null, w1: null, w2: null });
    expect.soft(result.stoppedRequestId).toBe(target === stale ? requestId : null);
    for (const op of [
      () => inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector: target }),
      () =>
        finishWorkspaceRestoreAttempt(dataRoot, {
          ...identity,
          ...target,
          requestId: randomUUID(),
        }),
      () =>
        abandonWorkspaceRestoreAttempt(dataRoot, {
          ...identity,
          ...target,
          requestId: randomUUID(),
        }),
    ]) {
      const response = op();
      await expect.soft(response).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
        message:
          target === stale
            ? expect.stringContaining(requestId)
            : expect.not.stringContaining(requestId),
      });
      if (target === absent)
        await expect.soft(response).rejects.not.toThrow(/no restore of it is stopped/i);
    }
  }
  expect(recoveryBindings(dataRoot)).toEqual([]);
  expect(
    (await inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector })).outcome.kind
  ).toBe('stopped');
});

it.each(['Workspace file', 'Workspace link', 'revision file', 'revision link'])(
  'A-FLT-64: a malformed %s is not an absent restore slot and cannot bind a recovery request',
  async (component) => {
    const { dataRoot, identity, workspaceId, w7Revision, selector } = await stopped();
    const inspect = () => inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector });
    expect((await inspect()).outcome).toMatchObject({
      kind: 'stopped',
      hasCandidateStage: false,
      hasPredecessorStage: false,
    });
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    const path = component.startsWith('Workspace') ? dirname(slot) : slot;
    mkdirSync(dirname(path), { recursive: true });
    if (component.endsWith('file')) writeFileSync(path, 'keep');
    else symlinkSync(workspaceLiveDir(dataRoot, workspaceId), path);
    const refused = { status: 409, code: 'recovery_required' };
    await expect.soft(inspect()).resolves.toMatchObject({
      workspaceId,
      attempt: selector,
      outcome: { kind: 'stopped', hasCandidateStage: null, hasPredecessorStage: null },
    });
    await expect.soft(inspectWorkspaceCurrentHolds(dataRoot, identity)).resolves.toMatchObject({
      workspaceId,
      unreadableState: expect.arrayContaining(['Restore slot contents']),
    });
    for (const action of [finishWorkspaceRestoreAttempt, abandonWorkspaceRestoreAttempt]) {
      await expect
        .soft(action(dataRoot, { ...identity, ...selector, requestId: randomUUID() }))
        .rejects.toMatchObject(refused);
    }
    expect.soft(recoveryBindings(dataRoot)).toEqual([]);
    if (component.endsWith('file')) expect(readFileSync(path, 'utf8')).toBe('keep');
    else expect(lstatSync(path).isSymbolicLink()).toBe(true);
  }
);

it.each([true, false])(
  'A-POL-65, A-FLT-64: finish checks admission at the swap after staging (revoked=%s)',
  async (revoke) => {
    const { dataRoot, identity, workspaceId, selector, w7Revision } = await stopped();
    const live = workspaceLiveDir(dataRoot, workspaceId);
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    const candidate = join(slot, 'candidate');
    const predecessor = join(slot, 'predecessor');
    const previous = lstatSync(live).ino;
    const fileWorker = await import('./file-worker-client.js');
    const stage = fileWorker.fileWorkerStageWorkspaceRestoreTree;
    let staged: number | undefined;
    const stageSpy = vi
      .spyOn(fileWorker, 'fileWorkerStageWorkspaceRestoreTree')
      .mockImplementationOnce(async (...args) => {
        const result = await stage(...args);
        staged = lstatSync(candidate).ino;
        if (revoke) {
          expect(
            stored(
              coreDbPath(dataRoot),
              (db) =>
                db
                  .prepare(
                    "UPDATE openkit_access_tokens SET status='revoked',revoked_at=? WHERE token_id=?"
                  )
                  .run(new Date().toISOString(), identity.actor.tokenId).changes
            )
          ).toBe(1);
        }
        return result;
      });
    const requestId = randomUUID();
    const lookup = () =>
      getCoreStorageClient(dataRoot).read(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.restoreOriginalLookup,
        { caller: CORE_CALLER, query: { workspaceId, ...selector } }
      );
    try {
      const finish = finishWorkspaceRestoreAttempt(dataRoot, {
        ...identity,
        ...selector,
        requestId,
      });
      if (revoke) await expect(finish).rejects.toMatchObject({ status: 403 });
      else await expect(finish).resolves.toMatchObject({ finishedBy: { requestId } });
    } finally {
      stageSpy.mockRestore();
    }
    expect(staged).toBeDefined();
    expect(recoveryBindings(dataRoot)).toEqual([
      { request_id: requestId, response_id: selector.restoreOriginalKey },
    ]);
    expect.soft(lstatSync(live).ino).toBe(revoke ? previous : staged);
    expect.soft(existsSync(predecessor)).toBe(false);
    expect
      .soft(lstatSync(candidate, { throwIfNoEntry: false })?.ino)
      .toBe(revoke ? staged : undefined);
    const before = await lookup();
    expect(before.w7?.originalKey).toBe(selector.restoreOriginalKey);
    expect(before.w2).toBeNull();
    expect(Boolean(before.w1)).toBe(!revoke);
    await stop();
    await recoverRestoringWorkspaces(dataRoot);
    const after = await lookup();
    expect(after.w7?.originalKey).toBe(selector.restoreOriginalKey);
    expect(Boolean(after.w1)).toBe(!revoke);
    expect(Boolean(after.w2)).toBe(revoke);
    expect(after.record?.lifecycleState).toBe(revoke ? 'archived' : 'active');
    expect(after.record?.registryRevision).toBe(w7Revision + 1);
    expect(lstatSync(live).ino).toBe(revoke ? previous : staged);
    expect(existsSync(predecessor)).toBe(false);
    expect(existsSync(candidate)).toBe(false);
    expect(recoveryBindings(dataRoot)).toEqual([
      { request_id: requestId, response_id: selector.restoreOriginalKey },
    ]);
  }
);

it.each([false, true])(
  'A-FLT-64: boot cannot abandon through an invalid Workspace directory (candidate=%s)',
  async (hasCandidate) => {
    const { dataRoot, workspaceId, w7Revision } = await stopped();
    await stop();
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    mkdirSync(dirname(dirname(slot)), { recursive: true });
    const live = workspaceLiveDir(dataRoot, workspaceId);
    const before = lstatSync(live).ino;
    const other = mkdtempSync(join(dataRoot, 'other-'));
    const marker = join(other, String(w7Revision), 'candidate', 'keep');
    if (hasCandidate) {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, 'must survive');
    }
    symlinkSync(other, dirname(slot));
    const observeRoots = () =>
      [live, other].map((path) => ({
        inode: lstatSync(path).ino,
        entries: readdirSync(path, { recursive: true }).sort(),
      }));
    const rootsBefore = observeRoots();
    // A-FLT-68: a malformed Workspace path holds only its owner during recovery.
    await expect.soft(recoverRestoringWorkspaces(dataRoot)).resolves.toBeUndefined();
    expect.soft(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
    expect.soft(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toMatchObject({
      scope: 'workspace',
      id: workspaceId,
      check: 'recovery',
      cause: expect.anything(),
    });
    expect(lstatSync(live).ino).toBe(before);
    expect(observeRoots()).toEqual(rootsBefore);
    expect(lstatSync(dirname(slot)).isSymbolicLink()).toBe(true);
    if (hasCandidate) expect(readFileSync(marker, 'utf8')).toBe('must survive');
    else expect(readdirSync(other)).toEqual([]);
    expect(
      stored(coreDbPath(dataRoot), (db) =>
        db
          .prepare('SELECT lifecycle_state, revision FROM workspace_registry WHERE workspace_id=?')
          .get(workspaceId)
      )
    ).toEqual({ lifecycle_state: 'restoring', revision: w7Revision });
  }
);

function registryState(dataRoot: string, workspaceId: string) {
  return stored(coreDbPath(dataRoot), (db) =>
    db
      .prepare('SELECT lifecycle_state, revision FROM workspace_registry WHERE workspace_id=?')
      .get(workspaceId)
  );
}

it.each(['finish', 'abandon', 'boot'] as const)(
  'A-FLT-65, A-FLT-68: an unreadable Workspace without a revision cannot stop sibling %s',
  async (action) => {
    const { dataRoot, workspaceId, identity, selector, w7Revision } = await stopped();
    const { id: damaged } = await createWorkspaceOffMain(dataRoot, {
      caller: identity.caller,
      requestId: randomUUID(),
      name: 'Sibling',
    });
    const before = registryState(dataRoot, damaged);
    const path = dirname(workspaceRestoreSlotDir(dataRoot, damaged, 1));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'preserve');
    if (action !== 'boot') {
      await expect
        .soft(inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector }))
        .resolves.toMatchObject({
          outcome: { kind: 'stopped', hasCandidateStage: false, hasPredecessorStage: false },
        });
      await expect
        .soft(inspectWorkspaceCurrentHolds(dataRoot, identity))
        .resolves.toMatchObject({ leftoverRestoreSlots: [] });
      const requestId = randomUUID();
      const input = { ...identity, ...selector, requestId };
      if (action === 'finish')
        await expect
          .soft(finishWorkspaceRestoreAttempt(dataRoot, input))
          .resolves.toMatchObject({ finishedBy: { requestId } });
      else
        await expect
          .soft(abandonWorkspaceRestoreAttempt(dataRoot, input))
          .resolves.toMatchObject({ abandonedBy: { requestId } });
      expect
        .soft(recoveryBindings(dataRoot))
        .toEqual([{ request_id: requestId, response_id: selector.restoreOriginalKey }]);
    }
    await stop();
    await expect.soft(recoverRestoringWorkspaces(dataRoot)).resolves.toBeUndefined();
    expect.soft(registryState(dataRoot, workspaceId)).toEqual({
      lifecycle_state: action === 'finish' ? 'active' : 'archived',
      revision: w7Revision + 1,
    });
    expect.soft(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toBeUndefined();
    expect.soft(scopeAuthorityFailure(dataRoot, 'workspace', damaged)).toMatchObject({
      check: 'recovery',
      reasonCategory: 'unreadable',
      cause: expect.any(Error),
    });
    const readiness = withScopeAdmissionReadiness(
      computeBootReadinessSnapshot({ bootId: createBootId() }),
      dataRoot
    );
    expect.soft(readiness.acceptingProductWork).toBe(true);
    expect.soft(readiness.subsystems.storage).toMatchObject({
      state: 'degraded',
      reasons: [
        {
          code: 'storage.scope-quarantined',
          blocks: [`workspace:${damaged}`],
          message: expect.stringContaining('reason=unreadable'),
        },
      ],
    });
    expect(registryState(dataRoot, damaged)).toEqual(before);
    expect(readFileSync(path, 'utf8')).toBe('preserve');
  }
);

it('A-FLT-68: a malformed shared restore root stops the recovery walk', async () => {
  const { dataRoot, workspaceId, w7Revision } = await stopped();
  const root = dirname(dirname(workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision)));
  await stop();
  writeFileSync(root, 'preserve', { flag: 'wx' });
  await expect(recoverRestoringWorkspaces(dataRoot)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  expect(registryState(dataRoot, workspaceId)).toEqual({
    lifecycle_state: 'restoring',
    revision: w7Revision,
  });
  expect(readFileSync(root, 'utf8')).toBe('preserve');
});

it('A-FLT-68: boot still inspects an orphan slot without a restoring row', async () => {
  const { dataRoot, workspaceId } = await fixture();
  await stop();
  const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, 1);
  mkdirSync(join(slot, 'candidate'), { recursive: true });
  const marker = join(slot, 'candidate', 'keep');
  writeFileSync(marker, 'preserve');
  const before = registryState(dataRoot, workspaceId);
  await recoverRestoringWorkspaces(dataRoot);
  expect(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toMatchObject({
    check: 'recovery',
    cause: expect.any(Error),
  });
  expect(registryState(dataRoot, workspaceId)).toEqual(before);
  expect(readFileSync(marker, 'utf8')).toBe('preserve');
});

it('A-FLT-68: an unidentifiable restore owner stops boot before a sibling reversal', async () => {
  const { dataRoot, workspaceId, w7Revision } = await stopped();
  await stop();
  const root = dirname(dirname(workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision)));
  const marker = join(root, 'unattributed', 'keep');
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, 'preserve');
  await expect(recoverRestoringWorkspaces(dataRoot)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  expect(registryState(dataRoot, workspaceId)).toEqual({
    lifecycle_state: 'restoring',
    revision: w7Revision,
  });
  expect(readFileSync(marker, 'utf8')).toBe('preserve');
});

/** Compare bytes without putting file contents or original payloads in assertion output. */
function restoreTreeState(root: string) {
  if (!existsSync(root)) return null;
  const entries = readdirSync(root, { recursive: true, encoding: 'utf8' });
  return ['', ...entries.sort()].map((relative) => {
    const path = join(root, relative);
    const stat = lstatSync(path);
    return {
      relative,
      inode: stat.ino,
      mode: stat.mode,
      digest: stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null,
    };
  });
}

function restoreOriginals(dataRoot: string, workspaceId: string) {
  return stored(coreDbPath(dataRoot), (db) =>
    sha256CanonicalJson(
      db
        .prepare(
          `SELECT * FROM lifecycle_original_commits WHERE object_name='Workspace'
      AND json_extract(intent_json, '$.subjectId')=? ORDER BY original_key`
        )
        .all(workspaceId)
    )
  );
}

it.each(
  (['W7', 'W1', 'W2', 'W1 with preparation'] as const).flatMap((scenario) =>
    (['before', 'after', 'absent'] as const).map((orphan) => ({ scenario, orphan }))
  )
)(
  'A-FLT-64, A-FLT-68: boot checks all revisions before changing $scenario (orphan $orphan)',
  async ({ scenario, orphan }) => {
    const prepare = scenario === 'W1 with preparation';
    const edge = prepare ? 'W1' : scenario;
    const a = await stopped();
    const { dataRoot, identity, workspaceId, w7Revision, selector } = a;
    const b = await stopped(workspaceFixture(dataRoot, identity.caller.userId));
    const files = await import('./file-worker-client.js');
    const request = { ...identity, ...selector, requestId: randomUUID() };
    if (edge === 'W1') {
      // Stop retirement after publication, leaving the true predecessor in place.
      const retire = files.fileWorkerRetireWorkspaceRestoreSlot;
      const spy = vi
        .spyOn(files, 'fileWorkerRetireWorkspaceRestoreSlot')
        .mockImplementation((input, signal) =>
          input.victim === 'predecessor' ? Promise.resolve() : retire(input, signal)
        );
      try {
        await finishWorkspaceRestoreAttempt(dataRoot, request);
      } finally {
        spy.mockRestore();
      }
    } else {
      const spy = vi
        .spyOn(files, 'fileWorkerSwapWorkspaceRestoreRoots')
        .mockRejectedValueOnce(
          new files.FileWorkerError('recovery_required', 'Stop after staging.')
        );
      try {
        await expect(finishWorkspaceRestoreAttempt(dataRoot, request)).rejects.toThrow(
          'Stop after staging.'
        );
      } finally {
        spy.mockRestore();
      }
      if (edge === 'W2') {
        const retire = vi
          .spyOn(files, 'fileWorkerRetireWorkspaceRestoreSlot')
          .mockResolvedValueOnce(undefined);
        try {
          await abandonWorkspaceRestoreAttempt(dataRoot, { ...request, requestId: randomUUID() });
        } finally {
          retire.mockRestore();
        }
      }
    }
    await stop();
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    const victim = join(slot, edge === 'W1' ? 'predecessor' : 'candidate');
    expect(readdirSync(victim).length).toBeGreaterThan(0);
    const live = workspaceLiveDir(dataRoot, workspaceId);
    const marker = join(
      workspaceRestoreSlotDir(dataRoot, workspaceId, orphan === 'before' ? 1 : w7Revision + 1),
      'candidate',
      'keep'
    );
    if (orphan !== 'absent') {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, 'preserve');
      expect(readdirSync(dirname(slot)).sort().indexOf(String(w7Revision))).toBe(
        orphan === 'before' ? 1 : 0
      );
    }
    const observe = () => ({
      registry: registryState(dataRoot, workspaceId),
      originals: restoreOriginals(dataRoot, workspaceId),
      live: restoreTreeState(live),
      slots: restoreTreeState(dirname(slot)),
    });
    const before = observe();
    expect(before.registry).toEqual({
      lifecycle_state: edge === 'W7' ? 'restoring' : edge === 'W1' ? 'active' : 'archived',
      revision: edge === 'W7' ? w7Revision : w7Revision + 1,
    });
    if (prepare) {
      await prepareDatabases(dataRoot, {
        freshInitialization: true,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      expect(isScopeAdmitted(dataRoot, 'workspace', b.workspaceId)).toBe(true);
      if (orphan === 'absent') {
        expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
      } else {
        expect.soft(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toMatchObject({
          check: 'recovery',
          cause: expect.anything(),
        });
        expect.soft(observe()).toEqual(before);
      }
    }
    await recoverRestoringWorkspaces(dataRoot);
    expect(registryState(dataRoot, b.workspaceId)).toEqual({
      lifecycle_state: 'archived',
      revision: b.w7Revision + 1,
    });
    expect(isScopeAdmitted(dataRoot, 'workspace', b.workspaceId)).toBe(true);
    if (orphan === 'absent') {
      expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
      expect(existsSync(victim)).toBe(false);
      expect(registryState(dataRoot, workspaceId)).toEqual({
        lifecycle_state: edge === 'W1' ? 'active' : 'archived',
        revision: w7Revision + 1,
      });
    } else {
      expect(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toMatchObject({
        check: 'recovery',
        cause: expect.anything(),
      });
      const readiness = withScopeAdmissionReadiness(
        computeBootReadinessSnapshot({ bootId: createBootId() }),
        dataRoot
      );
      expect(readiness.acceptingProductWork).toBe(true);
      expect(readiness.subsystems.storage.reasons).toMatchObject([
        { blocks: [`workspace:${workspaceId}`] },
      ]);
      expect(readFileSync(marker, 'utf8')).toBe('preserve');
      const after = observe();
      expect.soft(after.registry).toEqual(before.registry);
      expect.soft(after.originals).toBe(before.originals);
      expect.soft(after.live).toEqual(before.live);
      expect.soft(after.slots).toEqual(before.slots);
    }
  }
);

it.each(['W1', 'W2'])(
  'A-FLT-68: a previous %s leftover permits the next genuine reversal',
  async (edge) => {
    const fx = await fixture();
    const { dataRoot, workspaceId, identity, selector, w7Revision } = await stopped(
      Promise.resolve(fx)
    );
    const input = { ...identity, ...selector, requestId: randomUUID() };
    if (edge === 'W1') {
      await finishWorkspaceRestoreAttempt(dataRoot, input);
      await fx.archive();
    } else {
      await abandonWorkspaceRestoreAttempt(dataRoot, input);
    }
    const next = await startRestore(fx);
    expect(next.w7Revision).toBeGreaterThan(w7Revision);
    await stop();
    const victim = join(
      workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision),
      edge === 'W1' ? 'predecessor' : 'candidate'
    );
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, 'previous'), 'previous');
    await recoverRestoringWorkspaces(dataRoot);
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
    expect(registryState(dataRoot, workspaceId)).toEqual({
      lifecycle_state: 'archived',
      revision: next.w7Revision + 1,
    });
    expect(existsSync(victim)).toBe(false);
  }
);

it.each(['finish', 'abandon'] as const)(
  'A-FLT-64: a different orphan prevents manual %s before binding',
  async (action) => {
    const { dataRoot, workspaceId, identity, w7Revision, selector } = await stopped();
    const marker = join(
      workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision + 1),
      'candidate',
      'keep'
    );
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, 'preserve');
    const before = restoreOriginals(dataRoot, workspaceId);
    const decide =
      action === 'finish' ? finishWorkspaceRestoreAttempt : abandonWorkspaceRestoreAttempt;
    await expect
      .soft(decide(dataRoot, { ...identity, ...selector, requestId: randomUUID() }))
      .rejects.toMatchObject({
        status: 409,
        code: 'recovery_required',
      });
    expect.soft(recoveryBindings(dataRoot)).toHaveLength(0);
    expect
      .soft(registryState(dataRoot, workspaceId))
      .toEqual({ lifecycle_state: 'restoring', revision: w7Revision });
    expect.soft(restoreOriginals(dataRoot, workspaceId)).toBe(before);
    expect(readFileSync(marker, 'utf8')).toBe('preserve');
  }
);

// A-FLT-64. A read-only SQLite query can create sidecars, and a freeze can checkpoint them.
it.each(['inspect', 'finish', 'abandon', 'intact'] as const)(
  'A-FLT-64: preserve the stopped Workspace WAL on damaged slot refusal (%s)',
  async (action) => {
    const { dataRoot, workspaceId, identity, selector, w7Revision } = await stopped();
    await stop();
    const live = workspaceLiveDir(dataRoot, workspaceId);
    const dbPath = workspaceGenerationPath(live, workspaceId, 1);
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    const wal = dbPath + '-wal';
    const shm = dbPath + '-shm';
    // Like workspace-freeze.test.ts, preserve the committed WAL across a clean fixture close.
    const cold = stored(dbPath, (db) => {
      expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      if (action === 'inspect') return null;
      const version = db.pragma('user_version', { simple: true });
      db.pragma(`user_version = ${version}`);
      return { base: readFileSync(dbPath), log: readFileSync(wal) };
    });
    if (cold) {
      expect(cold.log.length).toBeGreaterThan(32);
      writeFileSync(dbPath, cold.base);
      writeFileSync(wal, cold.log);
    }
    if (action !== 'intact') {
      mkdirSync(dirname(slot), { recursive: true });
      writeFileSync(slot, 'preserve');
      await recoverRestoringWorkspaces(dataRoot);
      expect(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)?.check).toBe('recovery');
    }
    const snapshot = () => ({
      live: restoreTreeState(live),
      slots: restoreTreeState(dirname(slot)),
    });
    expect(existsSync(wal)).toBe(action !== 'inspect');
    expect(existsSync(shm)).toBe(false);
    const before = snapshot();
    const requestId = randomUUID();
    const input = { ...identity, ...selector, requestId };
    if (action === 'intact') {
      await expect(abandonWorkspaceRestoreAttempt(dataRoot, input)).resolves.toMatchObject({
        abandonedBy: { requestId },
      });
      expect(existsSync(wal)).toBe(false);
      expect(existsSync(shm)).toBe(false);
      expect(registryState(dataRoot, workspaceId)).toEqual({
        lifecycle_state: 'archived',
        revision: w7Revision + 1,
      });
      return;
    }
    if (action === 'inspect') {
      await expect(
        inspectWorkspaceRestoreAttempt(dataRoot, { ...identity, selector })
      ).resolves.toMatchObject({
        attempt: selector,
        outcome: { kind: 'stopped', hasCandidateStage: null, hasPredecessorStage: null },
      });
      expect.soft(snapshot()).toEqual(before);
      const holds = await inspectWorkspaceCurrentHolds(dataRoot, identity);
      expect.soft(snapshot()).toEqual(before);
      expect(holds).toMatchObject({
        workspaceId,
        scopeAdmitted: false,
        unreadableState: expect.arrayContaining(['Restore slot contents']),
      });
    } else {
      declareShutdownRejection(dataRoot);
      const act =
        action === 'finish' ? finishWorkspaceRestoreAttempt : abandonWorkspaceRestoreAttempt;
      await expect(act(dataRoot, input)).rejects.toMatchObject({
        status: 409,
        code: 'recovery_required',
      });
      expect.soft(snapshot()).toEqual(before);
    }
    expect(recoveryBindings(dataRoot)).toEqual([]);
    expect(registryState(dataRoot, workspaceId)).toEqual({
      lifecycle_state: 'restoring',
      revision: w7Revision,
    });
  }
);

// A-FLT-64/68, A-STO-37. Keep the real W1 predecessor, without a prior recovery binding.
async function publishedWithPredecessor() {
  const files = await import('./file-worker-client.js');
  const retire = files.fileWorkerRetireWorkspaceRestoreSlot;
  const spy = vi
    .spyOn(files, 'fileWorkerRetireWorkspaceRestoreSlot')
    .mockImplementation((input, signal) =>
      input.victim === 'predecessor' ? Promise.resolve() : retire(input, signal)
    );
  try {
    return await published();
  } finally {
    spy.mockRestore();
  }
}

it.each(['finish', 'abandon', 'repair', 'intact'] as const)(
  'A-FLT-64, A-PRT-104: selected W1 predecessor and cold WAL with a kept copy (%s)',
  async (action) => {
    const { dataRoot, workspaceId, identity, command, done, core } =
      await publishedWithPredecessor();
    const { w7Revision, restoreOriginalKey } = done.attemptKey;
    const selector = { w7Revision, restoreOriginalKey };
    expect(done.attempt.outcome).toMatchObject({
      kind: 'completed',
      toGeneration: 2,
      toRevision: w7Revision + 1,
    });
    const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
    const predecessor = join(slot, 'predecessor');
    expect(readdirSync(slot)).toEqual(['predecessor']);
    expect(readdirSync(predecessor).length).toBeGreaterThan(0);
    const keptId = done.attempt.predecessor.preservationBackupId;
    expect(keptId).toBeTruthy();
    const kept = join(workspaceBackupDir(dataRoot, workspaceId, keptId!), 'db', 'workspace.sqlite');
    const aside = join(dataRoot, 'aside.sqlite');
    expect(lstatSync(kept).isFile()).toBe(true);
    const live = workspaceLiveDir(dataRoot, workspaceId);
    const database = workspaceGenerationPath(live, workspaceId, 2);
    const wal = `${database}-wal`;
    const shm = `${database}-shm`;
    const cold = stored(database, (db) => {
      expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      const version = db.pragma('user_version', { simple: true });
      db.pragma(`user_version = ${version}`);
      return { main: readFileSync(database), log: readFileSync(wal) };
    });
    // A complete last frame with a nonzero database size marks a committed transaction.
    const frameSize = 24 + cold.log.readUInt32BE(8);
    expect(cold.log.length).toBeGreaterThanOrEqual(32 + frameSize);
    expect((cold.log.length - 32) % frameSize).toBe(0);
    expect(cold.log.readUInt32BE(cold.log.length - frameSize + 4)).toBeGreaterThan(0);
    writeFileSync(database, cold.main);
    writeFileSync(wal, cold.log);
    if (action !== 'intact') renameSync(kept, aside);
    expect(existsSync(kept)).toBe(action === 'intact');
    const observe = () => ({
      live: restoreTreeState(live),
      slots: restoreTreeState(dirname(slot)),
      originals: restoreOriginals(dataRoot, workspaceId),
      registry: stored(core, (db) =>
        sha256CanonicalJson(
          db.prepare('SELECT * FROM workspace_registry WHERE workspace_id=?').get(workspaceId)
        )
      ),
      bindings: recoveryBindings(dataRoot).length,
    });
    const beforeBoot = observe();
    expect(beforeBoot.bindings).toBe(0);
    expect(registryState(dataRoot, workspaceId)).toEqual({
      lifecycle_state: 'active',
      revision: w7Revision + 1,
    });
    await recoverRestoringWorkspaces(dataRoot);
    const inspect = () =>
      inspectWorkspaceRecovery(dataRoot, {
        ...identity,
        selection: { kind: 'admission', requestId: command.requestId },
        w7Revision,
      });
    if (action === 'intact') {
      expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
      expect(existsSync(predecessor)).toBe(false);
    } else {
      expect(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toMatchObject({
        check: 'recovery',
        cause: expect.anything(),
      });
      expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
      expect(await inspect()).toMatchObject({ disposition: 'quarantined', nextAction: 'inspect' });
      const before = observe();
      expect(before).toEqual(beforeBoot);
      expect(readFileSync(database).equals(cold.main)).toBe(true);
      expect(readFileSync(wal).equals(cold.log)).toBe(true);
      expect(existsSync(shm)).toBe(false);
      expect(existsSync(kept)).toBe(false);
      if (action !== 'repair') {
        const act =
          action === 'finish' ? finishWorkspaceRestoreAttempt : abandonWorkspaceRestoreAttempt;
        const input = { ...identity, ...selector, requestId: randomUUID() };
        const result = await act(dataRoot, input).then(
          () => null,
          (error: unknown) => error
        );
        // Take both snapshots before any further inspection, repair or successful retry.
        const after = observe();
        expect.soft(result).toMatchObject({ status: 409 });
        expect.soft(after.live).toEqual(before.live);
        expect.soft(readFileSync(database).equals(cold.main)).toBe(true);
        expect.soft(existsSync(wal) && readFileSync(wal).equals(cold.log)).toBe(true);
        expect.soft(existsSync(shm)).toBe(false);
        expect.soft(after.slots).toEqual(before.slots);
        expect.soft(after.originals).toBe(before.originals);
        expect.soft(after.registry).toBe(before.registry);
        expect.soft(after.bindings).toBe(0);
        expect.soft(existsSync(kept)).toBe(false);
        expect.soft(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
      }
      renameSync(aside, kept);
      expect(await inspect()).toMatchObject({ nextAction: 'finish' });
    }
    const requestId = randomUUID();
    const finished = await finishWorkspaceRestoreAttempt(dataRoot, {
      ...identity,
      ...selector,
      requestId,
    });
    expect(finished.report.disposition).toBe('restored');
    expect(finished.finishedBy.requestId).toBe(requestId);
    expect(finished.attemptKey).toMatchObject(selector);
    expect(existsSync(slot)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
    expect(restoreOriginals(dataRoot, workspaceId)).toBe(beforeBoot.originals);
    expect(restoreTreeState(live)).not.toBeNull();
    expect(recoveryBindings(dataRoot)).toContainEqual({
      request_id: requestId,
      response_id: restoreOriginalKey,
    });
  }
);

const needsUpgrade = (path: string) =>
  stored(path, (db) => hasPendingScopedMigrations(db, 'workspace'));

/** Makes a stopped Workspace database one of the release before the last migration. */
function oneMigrationBehind(path: string) {
  const [before] = stored(path, (db) => listAppliedNativeMigrationIds(db, 'workspace')).slice(-2);
  rewindSqliteDatabaseToMigration(path, {
    scope: 'workspace',
    throughTag: before!.slice('workspace_'.length),
  });
  expect(needsUpgrade(path)).toBe(true);
}

/**
 * An upgrade that meets a reader: Core commits it, but cannot close the file clean. Each step that
 * upgrades translates that failure itself.
 */
function upgradeUnderReader(dataRoot: string, workspaceId: string) {
  const path = workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1);
  oneMigrationBehind(path);
  return {
    dataRoot,
    workspaceId,
    path,
    against: 'clean close' as const,
    start: () => recoverRestoringWorkspaces(dataRoot),
    kept: () =>
      stored(coreDbPath(dataRoot), (db) =>
        db
          .prepare(
            'SELECT status, active_db_generation FROM workspace_registry WHERE workspace_id=?'
          )
          .get(workspaceId)
      ),
    reached: async () => expect(needsUpgrade(path)).toBe(false),
  };
}

/** A crash left a first creation complete but unpublished. */
async function stagedCreation() {
  const { dataRoot, identity } = await fixture();
  const { caller } = identity;
  const { userId } = caller;
  const client = getCoreStorageClient(dataRoot);
  const { ops } = workspaceStorageOperations;
  const { value } = await client.write(coreTarget(dataRoot), ops.personalWorkspaceReserve, {
    caller: CORE_CALLER,
    reserve: { userId },
  });
  const { workspaceId } = value;
  await client.write(coreTarget(dataRoot), ops.generationStage, {
    caller: CORE_CALLER,
    stage: {
      dataRoot,
      workspaceId,
      ownerUserId: userId,
      generation: 1,
      name: 'Personal',
      workspaceKind: 'personal',
    },
  });
  await stop();
  return { dataRoot, workspaceId, caller };
}

/** The next release starts after that crash. */
async function unpublishedCreation() {
  const { dataRoot, workspaceId } = await stagedCreation();
  return {
    ...upgradeUnderReader(dataRoot, workspaceId),
    later: async () => {
      expect(registryState(dataRoot, workspaceId)).toMatchObject({ lifecycle_state: 'restoring' });
      await recoverRestoringWorkspaces(dataRoot);
      expect(registryState(dataRoot, workspaceId)).toMatchObject({ lifecycle_state: 'active' });
    },
  };
}

/** A restore stopped before it changed the Workspace, and the next release starts and puts it back. */
async function returnedWorkspace() {
  const { dataRoot, workspaceId } = await stopped();
  await stop();
  return {
    ...upgradeUnderReader(dataRoot, workspaceId),
    later: async () => {
      expect(registryState(dataRoot, workspaceId)).toMatchObject({ lifecycle_state: 'archived' });
      expect(await admitReturned(dataRoot, workspaceId, undefined)).toBeNull();
    },
  };
}

/** A restore is committed, and the start checks the kept copy before it removes what was replaced. */
async function replacedWorkspace(by: 'file worker' | 'main thread') {
  const { dataRoot, workspaceId, done } = await publishedWithPredecessor();
  const { w7Revision } = done.attemptKey;
  const slot = workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision);
  const copy = done.attempt.predecessor.preservationBackupId!;
  const files = await import('./file-worker-client.js');
  const inWorker = vi.spyOn(files, 'fileWorkerVerifyKeptWorkspace');
  return {
    dataRoot,
    workspaceId,
    path: join(workspaceBackupDir(dataRoot, workspaceId, copy), 'db', 'workspace.sqlite'),
    against: 'every use' as const,
    start: async () => {
      if (by === 'file worker') await recoverRestoringWorkspaces(dataRoot);
      else
        await prepareDatabases(dataRoot, {
          freshInitialization: true,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        });
    },
    kept: () => restoreTreeState(slot),
    reached: async () => {
      const answers = inWorker.mock.results.map(({ value }) => value);
      inWorker.mockRestore();
      expect(answers).toHaveLength(by === 'file worker' ? 1 : 0);
      for (const answer of answers)
        await expect(answer).rejects.toBeInstanceOf(ControlStoreBusyError);
    },
    later: async () => {
      await removeReplacedWorkspace(dataRoot, { workspaceId, w7Revision });
      expect(existsSync(slot)).toBe(false);
    },
  };
}

// A-FLT-64
it.each([
  ['the upgrade of an unpublished creation', unpublishedCreation],
  ['the upgrade of a Workspace that comes back from a stopped restore', returnedWorkspace],
  ['the check of a kept copy before the databases open', () => replacedWorkspace('main thread')],
  ['the check of a kept copy in the file worker', () => replacedWorkspace('file worker')],
])(
  'a database in use during %s keeps the Workspace unavailable, never damaged',
  async (_step, arrange) => {
    const { dataRoot, workspaceId, path, against, start, kept, reached, later } = await arrange();
    const release = holdDatabase(path, against);
    const before = kept();
    await start();
    const failure = scopeAuthorityFailure(dataRoot, 'workspace', workspaceId);
    expect(failure?.reasonCategory).toBe('unavailable');
    expect(scopeQuarantineCheck(failure)).toBeNull();
    await reached();
    expect(kept()).toEqual(before);
    release();
    await later();
  }
);

// A-FLT-64
it('withholds a Workspace whose publication got no answer, and takes that as no reason to retire it', async () => {
  const { dataRoot, workspaceId, caller } = await stagedCreation();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  vi.spyOn(client, 'write').mockImplementation(async (...args) => {
    const answer = await write(...args);
    if (args[1] === workspaceStorageOperations.ops.lifecycleActivate)
      throw new ControlStoreWorkerError('unavailable', 'unknown');
    return answer;
  });
  await recoverRestoringWorkspaces(dataRoot);

  const published = registryState(dataRoot, workspaceId) as { readonly revision: number };
  expect(published).toMatchObject({ lifecycle_state: 'active' });
  const { reasons } = withScopeAdmissionReadiness(
    computeBootReadinessSnapshot({ bootId: createBootId() }),
    dataRoot
  ).subsystems.storage;
  expect
    .soft(reasons)
    .toMatchObject([{ code: 'storage.scope-unavailable', blocks: [`workspace:${workspaceId}`] }]);
  // Nobody saw another process, so the operator must not go and look for one.
  expect.soft(reasons[0]?.message).not.toMatch(/in use|another process/i);
  await expect
    .soft(
      retireQuarantinedWorkspace(dataRoot, {
        caller,
        request: {
          workspaceId,
          requestId: randomUUID(),
          expectedRegistryRevision: published.revision,
          confirmation: `retire-quarantined-workspace:${workspaceId}:${published.revision}`,
        },
      })
    )
    .rejects.toMatchObject({ code: 'workspace_not_quarantined' });
  expect(registryState(dataRoot, workspaceId)).toEqual(published);
});

/**
 * The storage thread that starts next cannot undo a migration, because SQLite says that the database
 * is in use. Only the undo is replaced, and it leaves a line in the returned file.
 */
function undoMeetsLock(dataRoot: string) {
  const undone = join(dataRoot, 'undo-met-a-lock');
  const threads = createRequire(import.meta.url)('node:worker_threads') as {
    Worker: typeof Worker;
  };
  const Thread = threads.Worker;
  const fault = `
    import { appendFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    const Database = createRequire(${JSON.stringify(import.meta.url)})('better-sqlite3');
    const { prepare } = Database.prototype;
    Database.prototype.prepare = function (sql) {
      if (sql !== 'ROLLBACK') return prepare.call(this, sql);
      appendFileSync(${JSON.stringify(undone)}, 'ROLLBACK\\n');
      throw new Database.SqliteError('database is locked', 'SQLITE_BUSY');
    };
  `;
  threads.Worker = class extends Thread {
    constructor(file: string | URL, options?: WorkerOptions) {
      const preload = ['--import', `data:text/javascript,${encodeURIComponent(fault)}`];
      const storage = String(file).includes('storage-worker-entry');
      super(file, storage ? { ...options, execArgv: preload } : options);
    }
  };
  syncBuiltinESMExports();
  onTestFinished(() => {
    threads.Worker = Thread;
    syncBuiltinESMExports();
  });
  return undone;
}

// A-FLT-64
it.each([
  ['an unpublished creation', stagedCreation],
  [
    'a Workspace that comes back from a stopped restore',
    async () => {
      const arranged = await stopped();
      await stop();
      return arranged;
    },
  ],
])(
  'a failed upgrade of %s stays a failure when its undo meets a lock',
  async (_workspace, arrange) => {
    const { dataRoot, workspaceId } = await arrange();
    const path = workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1);
    oneMigrationBehind(path);
    // The last migration drops this index, so without it the upgrade fails by itself.
    stored(path, (db) => db.exec('DROP INDEX idx_turn_feedback_turn_request'));
    const undone = undoMeetsLock(dataRoot);
    await recoverRestoringWorkspaces(dataRoot);

    expect(readFileSync(undone, 'utf8')).toBe('ROLLBACK\n');
    expect(() => assertScopeAdmitted(dataRoot, 'workspace', workspaceId)).toThrow(
      expect.objectContaining({ code: 'recovery_required', status: 409 })
    );
    await stop();
    expect(needsUpgrade(path)).toBe(true);
  }
);
