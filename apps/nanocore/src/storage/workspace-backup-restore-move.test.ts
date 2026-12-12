// openkit-test-platform: posix
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireDataRootLock } from '../bootstrap/lock.js';
import { startCapabilityCall } from '../capability/usage-ledger.js';
import { readReleaseIdentity } from '../diagnostics/release-identity.js';
import { raiseRecordedPendingRequest } from '../runtime/pending-request-flow.js';
import { pendingRequestItemId } from '../runtime/pending-requests.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { archiveTestWorkspaceForOfflineMove } from '../test-support/archived-workspace.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, readWorkspaceLifecycle } from './db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { parseWorkspaceBackupSeal } from './workspace-backup-bundle.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { readRecoveryExecution } from './workspace-recovery-journal.js';

const workspaceId = DEMO_WORKSPACE_ID;
const roots: string[] = [];
const runCli: (
  argv: readonly string[],
  write?: (line: string) => void,
  deps?: { releaseIdentityPath?: string }
) => Promise<WorkspaceRecoveryCliReport> = runWorkspaceRecoveryCli;
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Selects existing-only native facts; a missing database is never initialized by the observer. */
function rows(path: string, table: string): Record<string, unknown>[] {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** Detects new paths and changed bytes without opening databases or following links. */
function retainedBytes(root: string) {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [
        path.slice(root.length),
        entry.isFile()
          ? createHash('sha256').update(readFileSync(path)).digest('hex')
          : entry.isDirectory()
            ? 'directory'
            : 'nonregular',
      ];
    })
  );
}

/** Real current authority with optional unfinished Turn, Pending Request and unknown-effect history. */
async function fixture(history = false, withPending = true, pendingCount = 1) {
  const root = mkdtempSync(join(tmpdir(), 'd0-lifecycle-'));
  roots.push(root);
  const dataRoot = join(root, 'source');
  const store = await createDemoStore({ dataRoot });
  await expect(
    getControlStoreWorkerClient().provisionServerOwner(dataRoot, nanoHostStoreDescriptor)
  ).resolves.toEqual({ state: 'ready', owner: 'nanohost' });
  const core = openCoreDb(dataRoot);
  const ownerId = ensureLocalUser(core);
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: ownerId });
  core.sqlite.close();
  let turnId: string | undefined;
  const pendingIds: string[] = [];
  let callId: string | undefined;
  if (history) {
    const turn = await store.createTurn(workspaceId, DEMO_THREAD_ID, 'Captured unfinished work', {
      kind: 'user',
      id: ownerId,
    });
    turnId = turn.id;
    callId = allocateEntityId('cap');
    const db = openWorkspaceDb(dataRoot, workspaceId);
    try {
      if (withPending) {
        for (let index = 0; index < pendingCount; index++) {
          const requestId = randomUUID();
          pendingIds.push(requestId);
          const admitted = await raiseRecordedPendingRequest(store, db.sqlite, {
            requestId,
            workspaceId,
            threadId: DEMO_THREAD_ID,
            raisingTurnId: turn.id,
            requestItemId: pendingRequestItemId(requestId, 'request'),
            kind: 'approval',
            requesterKind: 'person',
            responsibleUserId: ownerId,
            governedIntent: {
              operation: 'fixture.effect',
              input: `Never replay captured effect ${index + 1}`,
            },
            approval: {
              kind: 'destructive-action',
              title: 'Captured approval',
              description: 'Historical request only',
            },
            now: new Date().toISOString(),
          });
          expect(admitted.requestId).toBe(requestId);
        }
      }
      await startCapabilityCall({
        workspaceDb: db,
        workspaceId,
        threadId: DEMO_THREAD_ID,
        turnId: turn.id,
        callId,
        authorityActor: { kind: 'user', id: ownerId },
        family: 'llm',
        operation: 'responses.create',
        capabilityId: 'llm.responses',
        requestId: randomUUID(),
        redactionClass: 'metadata-only',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      db.sqlite.close();
    }
    const queueDb = openCoreDb(dataRoot);
    try {
      createSchedulerAdmissionEntry(queueDb, {
        queueEntryId: `d0-captured-queue-${randomUUID()}`,
        backendId: 'nanohost',
        workspaceId,
        threadId: DEMO_THREAD_ID,
        turnId: turn.id,
        inputRef: schedulerFixtureInput(
          workspaceId,
          turn.id,
          'Captured queue must never dispatch on the target'
        ),
        requestedAgentId: 'agent_d0_history',
        triggerActor: { kind: 'user', id: ownerId },
      });
    } finally {
      queueDb.sqlite.close();
    }
  }
  await shutdownControlStoreWorkerClient();
  const releaseIdentityPath = join(root, 'release-identity.json');
  writeFileSync(
    releaseIdentityPath,
    JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) }),
    { mode: 0o600 }
  );
  const backupId = allocateEntityId('wsbak');
  const bundleRoot = join(root, 'bundle');
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const captureArgs = [
    'capture',
    '--source-data-root',
    dataRoot,
    '--workspace-id',
    workspaceId,
    '--expected-source-deployment-id',
    deploymentId,
    '--backup-id',
    backupId,
    '--bundle-root',
    bundleRoot,
    '--purpose',
    'move',
  ];
  return {
    root,
    store,
    dataRoot,
    ownerId,
    backupId,
    bundleRoot,
    deploymentId,
    releaseIdentityPath,
    captureArgs,
    turnId,
    pendingIds,
    callId,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A source lifecycle test uses the actual preparation owner; it never forges command ownership SQL. */
async function prepare(f: Fixture) {
  const coreDb = openCoreDb(f.dataRoot);
  try {
    await openAdmittedTestNanoHost(coreDb);
    await archiveTestWorkspaceForOfflineMove({ ...f, coreDb, workspaceId });
  } finally {
    coreDb.sqlite.close();
  }
  const promise = runCli(f.captureArgs, () => {}, f);
  await expect(promise).resolves.toMatchObject({
    command: 'capture',
    disposition: 'prepared',
    workspaceId,
    capture: { backupId: f.backupId, sourceDeploymentId: f.deploymentId },
  });
  return promise;
}

/** Exact source selector for one prepared capture and its observed lifecycle revision. */
function moveArgs(f: Fixture, revision: number) {
  return [
    'move-out',
    '--data-root',
    f.dataRoot,
    '--workspace-id',
    workspaceId,
    '--backup-id',
    f.backupId,
    '--bundle-root',
    f.bundleRoot,
    '--expected-revision',
    String(revision),
  ];
}

/** An exact refusal code, never a generic thrown exception, decides each negative CLI case. */
async function refuses(f: Fixture, argv: readonly string[], code: string) {
  const output: string[] = [];
  const error: unknown = await runCli(argv, (line) => output.push(line), f).catch(
    (value: unknown) => value
  );
  expect(error).toBeInstanceOf(WorkspaceRecoveryError);
  expect((error as WorkspaceRecoveryError).code).toBe(code);
  expect(output).toEqual([]);
  expect(String(error)).not.toContain(f.root);
}

describe('W4, W5 and W8 offline MOVE', () => {
  it.each([0, 2])(
    'refuses Active MOVE with an unfinished Turn and %i Pending Requests before publication',
    async (pendingCount) => {
      const f = await fixture(true, pendingCount > 0, pendingCount);
      const path = workspaceDbPath(f.dataRoot, workspaceId);
      const observe = () => ({
        turns: rows(path, 'control_turns'),
        requests: rows(path, 'pending_requests'),
        calls: rows(path, 'capability_calls'),
        queue: rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries'),
        attempts: rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts'),
        audit: rows(path, 'audit_events'),
      });
      const before = observe();
      expect(before.requests).toHaveLength(pendingCount);
      expect(before.requests.map((row) => row.request_id).sort()).toEqual([...f.pendingIds].sort());
      expect(before.turns).toContainEqual(
        expect.objectContaining({ id: f.turnId, status: 'Running' })
      );
      expect(before.calls).toContainEqual(expect.objectContaining({ call_id: f.callId }));
      expect(before.queue).toContainEqual(expect.objectContaining({ turn_id: f.turnId }));
      await refuses(f, f.captureArgs, 'workspace-unavailable');
      expect(observe()).toEqual(before);
      expect(existsSync(join(f.bundleRoot, 'seal.json'))).toBe(false);
      const core = openCoreDb(f.dataRoot);
      try {
        expect(readWorkspaceLifecycle(core.sqlite, workspaceId)?.state).toBe('active');
        expect(readRecoveryExecution(core, f.backupId)).toBeUndefined();
      } finally {
        core.sqlite.close();
      }
    },
    120_000
  );

  it('seals one exact Archived capture for one target without retiring the source before W1', async () => {
    const f = await fixture();
    const prepared = await prepare(f);
    const selection = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--backup-id',
      f.backupId,
    ];
    const rawDigest = `sha256:${createHash('sha256')
      .update(readFileSync(join(f.bundleRoot, 'manifest.json')))
      .digest('hex')}`;
    expect(prepared.capture!.manifestDigest).toBe(rawDigest);
    expect(existsSync(join(f.bundleRoot, 'seal.json'))).toBe(false);
    const dbPath = workspaceDbPath(f.dataRoot, workspaceId);
    const state = rows(dbPath, 'control_workspaces');
    const audit = rows(dbPath, 'audit_events');
    await expect(runCli(['inspect', ...selection], () => {}, f)).resolves.toMatchObject({
      disposition: 'prepared',
      nextAction: 'finish',
      capture: { backupId: f.backupId, manifestDigest: rawDigest },
    });
    await refuses(f, ['finish', ...selection], 'invalid-arguments');
    expect(existsSync(join(f.bundleRoot, 'seal.json'))).toBe(false);
    const { publicKey } = generateKeyPairSync('ed25519');
    const keyPath = join(f.root, 'target-public.pem');
    writeFileSync(keyPath, publicKey.export({ format: 'pem', type: 'spki' }));
    const requestId = randomUUID();
    const targetId = allocateEntityId('dep');
    const finish = [
      'finish',
      ...selection,
      '--target-deployment-id',
      targetId,
      '--target-request-id',
      requestId,
      '--target-public-key',
      keyPath,
    ];
    const report = await runCli(finish, () => {}, f);
    expect(report).toMatchObject({
      disposition: 'sealed',
      nextAction: 'finish',
      capture: { backupId: f.backupId, manifestDigest: rawDigest },
    });
    expect(
      parseWorkspaceBackupSeal(JSON.parse(readFileSync(join(f.bundleRoot, 'seal.json'), 'utf8')))
    ).toEqual({
      format: 'openkit-workspace-backup-seal',
      version: 1,
      purpose: 'move',
      backupId: f.backupId,
      manifestDigest: rawDigest,
    });
    const sealed = retainedBytes(f.bundleRoot);
    await refuses(
      f,
      finish.map((value) => (value === requestId ? randomUUID() : value)),
      'request-conflict'
    );
    await expect(runCli(finish, () => {}, f)).resolves.toEqual(report);
    expect(retainedBytes(f.bundleRoot)).toEqual(sealed);
    expect(rows(dbPath, 'control_workspaces')).toEqual(state);
    expect(rows(dbPath, 'audit_events')).toEqual(audit);
    const core = openCoreDb(f.dataRoot);
    try {
      expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({
        state: 'archived',
        revision: report.currentRevision,
      });
      expect(readRecoveryExecution(core, f.backupId)).toMatchObject({
        state: 'finished',
        proof: {
          result: {
            moveTarget: { deploymentId: targetId, requestId },
            capture: { manifestDigest: rawDigest },
          },
        },
      });
    } finally {
      core.sqlite.close();
    }
  }, 120_000);

  it('refuses superseded source verbs at current and stale revisions without changing the Archived capture', async () => {
    const f = await fixture();
    const prepared = await prepare(f);
    const revision = prepared.capture!.capturedRevision;
    expect(revision).toBeGreaterThan(0);
    const dbPath = workspaceDbPath(f.dataRoot, workspaceId);
    const before = readFileSync(dbPath);
    const sealed = retainedBytes(f.bundleRoot);
    for (const value of [revision - 1, revision]) {
      await refuses(f, moveArgs(f, value), 'invalid-arguments');
      for (const omitted of [
        undefined,
        '--acknowledge-target-fenced',
        '--acknowledge-copies-retired',
      ]) {
        await expect(
          runCli(
            [
              'reactivate',
              '--data-root',
              f.dataRoot,
              '--workspace-id',
              workspaceId,
              '--backup-id',
              f.backupId,
              '--expected-revision',
              String(value),
              '--acknowledge-target-fenced',
              '--acknowledge-copies-retired',
            ].filter((value) => value !== omitted),
            () => {},
            f
          )
        ).rejects.toMatchObject({ code: 'convergence_removed' });
      }
    }
    expect(readFileSync(dbPath)).toEqual(before);
    expect(retainedBytes(f.bundleRoot)).toEqual(sealed);
    expect(existsSync(join(f.bundleRoot, 'seal.json'))).toBe(false);
  }, 120_000);

  it('WM 373, 415: explicit capture abandonment is inspectable and publishes no transferable seal', async () => {
    const f = await fixture();
    await prepare(f);
    const selection = [
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--backup-id',
      f.backupId,
    ];
    await expect(runCli(['inspect', ...selection], () => {}, f)).resolves.toMatchObject({
      disposition: 'prepared',
      selection: { kind: 'capture', backupId: f.backupId },
    });
    const before = readFileSync(workspaceDbPath(f.dataRoot, workspaceId));
    await expect.soft(runCli(['abandon', ...selection], () => {}, f)).resolves.toMatchObject({
      command: 'abandon',
      disposition: 'abandoned',
      workspaceId,
    });
    await expect.soft(runCli(['inspect', ...selection], () => {}, f)).resolves.toMatchObject({
      command: 'inspect',
      disposition: 'abandoned',
      selection: { kind: 'capture', backupId: f.backupId },
    });
    expect(readFileSync(workspaceDbPath(f.dataRoot, workspaceId))).toEqual(before);
    expect(existsSync(join(f.bundleRoot, 'seal.json'))).toBe(false);
  }, 120_000);
});

describe('D0-2 closed operator preconditions', () => {
  it.each(['restore', 'move-in', 'finish', 'abandon'] as const)(
    'D0 root exclusion: a second command holder makes %s refuse root-locked',
    async (command) => {
      const f = await fixture();
      const source = command === 'move-in' ? await fixture() : f;
      if (command === 'move-in') await prepare(source);
      const base = ['--data-root', f.dataRoot];
      const selection = ['--workspace-id', workspaceId, '--backup-id', f.backupId];
      const argv =
        command === 'restore'
          ? [
              command,
              ...base,
              '--workspace-id',
              workspaceId,
              '--bundle-root',
              f.bundleRoot,
              '--request-id',
              randomUUID(),
            ]
          : command === 'move-in'
            ? [
                command,
                ...base,
                '--bundle-root',
                source.bundleRoot,
                '--request-id',
                randomUUID(),
                '--target-owner-id',
                f.ownerId,
              ]
            : [command, ...base, ...selection];
      if (command === 'restore')
        await runCli(
          f.captureArgs.map((value) => (value === 'move' ? 'backup' : value)),
          () => {},
          f
        );
      const lock = acquireDataRootLock(f.dataRoot, { bootId: 'second-offline-command' });
      try {
        await refuses(f, argv, 'root-locked');
      } finally {
        lock.release();
      }
    },
    120_000
  );

  it.each(['verify', 'restore', 'move-in'] as const)(
    'D0 release ruling: %s without an installed identity refuses release-mismatch, never a source-build fallback',
    async (command) => {
      const f = await fixture();
      rmSync(f.releaseIdentityPath);
      const before = retainedBytes(f.root);
      const argv =
        command === 'verify'
          ? ['verify', '--bundle-root', f.bundleRoot]
          : command === 'restore'
            ? [
                'restore',
                '--data-root',
                f.dataRoot,
                '--workspace-id',
                workspaceId,
                '--bundle-root',
                f.bundleRoot,
                '--request-id',
                randomUUID(),
              ]
            : [
                'move-in',
                '--data-root',
                f.dataRoot,
                '--bundle-root',
                f.bundleRoot,
                '--request-id',
                randomUUID(),
                '--target-owner-id',
                f.ownerId,
              ];
      await refuses(f, argv, 'release-mismatch');
      expect(existsSync(f.bundleRoot)).toBe(false);
      expect(retainedBytes(f.root)).toEqual(before);
    },
    120_000
  );

  it('D0 release ruling: the existing identity parser refuses a malformed private file', () => {
    const root = mkdtempSync(join(tmpdir(), 'd0-malformed-release-'));
    roots.push(root);
    const path = join(root, 'release-identity.json');
    writeFileSync(path, JSON.stringify({ releaseTag: 'v0.1.0', sourceCommit: 'not-a-commit' }));
    expect(() => readReleaseIdentity(path)).toThrowError(
      expect.objectContaining({ code: 'invalid_release_identity' })
    );
    expect(readFileSync(path, 'utf8')).toBe(
      JSON.stringify({ releaseTag: 'v0.1.0', sourceCommit: 'not-a-commit' })
    );
  });
});
