// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn } from '../history/work-history-writes.js';
import { previewCascadeImpact } from '../history/work-lineage.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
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
import { inspectWorkspaceRecovery } from '../workspace/workspace-recovery-service.js';
import {
  abandonWorkspaceRestoreAttempt,
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreAttemptInventories,
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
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
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { coreTarget } from './workspace-target.js';

const roots: string[] = [];
async function stop() {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
}
afterEach(async () => {
  await stop();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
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
    db.sqlite
      .prepare(`INSERT INTO users (id,display_name,email,email_verified,kind,status,created_at,updated_at)
      VALUES (?,'Admin','admin@example.test',1,'human','active',1734825600000,1734825600000)`)
      .run(userId);
  } finally {
    db.sqlite.close();
  }
  const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: true };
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
  for (const closed of [
    undefined,
    { threadIds: [id], restrictedThreadIds: [], workspaceIds: [] },
    { threadIds: [], restrictedThreadIds: [], workspaceIds: [workspaceId] },
  ]) {
    const { live, backup: copy } = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...review,
      caller: { ...review.caller, closed },
    });
    for (const side of [live, copy])
      expect(side.inventory.permittedThreadIds).toEqual(closed ? [] : [id]);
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

// A-FLT-64. Only the exact slot is inaccessible. Its name and the W7 record remain readable.
it('keeps the known slot, refuses both writes and reports unknown children until reinspection', async () => {
  const { dataRoot, identity, workspaceId, backup, archive, choose } = await fixture();
  await backup();
  await archive();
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
      },
    });
  });
  const w7Revision = value.registryRevision;
  const selector = {
    restoreOriginalKey: `workspace-w7:${workspaceId}:${caller.userId}:${requestId}`,
    w7Revision,
  };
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
