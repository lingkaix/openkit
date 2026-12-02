// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { startCapabilityCall } from '../capability/usage-ledger.js';
import { AutomationStore } from '../lib/automation-store.js';
import { FsStore } from '../lib/store.js';
import { agentSessionCompatibilityKeyFromPackage } from '../runtime/aep-snapshot-ledger.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { nanoHostSandboxId } from '../runtime/nanohost-capture-anchors.js';
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from '../runtime/nanohost-compatibility.js';
import {
  createNanoHostHarnessRuntime,
  deriveNanoHostAgentSessionCompatibilityKey,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import {
  activateWorkerStorageAttachment,
  getWorkerStorageBinding,
  type WorkerStorageBinding,
  type WorkerStoragePlacementRecord,
} from '../runtime/worker-storage-binding-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb, openCoreReadDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from '../storage/fs-layout.js';
import { NanoHostWorkerRecoveryState } from '../storage/nanohost-recovery-native.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import {
  RECURRING_PORTABLE_PATHS,
  readRecurringPortableFiles,
  readRecurringPortableHistory,
} from '../storage/recurring-portable-history.js';
import { WORKSPACE_BACKUP_DATABASE_FORMATS } from '../storage/workspace-backup.js';
import { withVerifiedWorkspaceBackupBundle } from '../storage/workspace-backup-bundle.js';
import {
  finishWorkspaceMove,
  moveOutWorkspace,
  type WorkspaceMoveOutInput,
  type WorkspaceRecoveryBoundary,
  type WorkspaceRecoveryDependencies,
} from '../storage/workspace-move.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from '../storage/workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from '../storage/workspace-recovery-error.js';
import {
  admitWorkspaceBackup,
  finishWorkspaceRecovery,
  type WorkspaceTargetRecoveryInput,
} from '../storage/workspace-restore.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { reserveTestNanoHostSandbox } from '../test-support/nanohost-owner.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { recoveryJournalFact } from '../test-support/recovery-journal.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';

const disposals: (() => Promise<void> | void)[] = [];
const templateRoots: string[] = [];
const runCli: (
  argv: readonly string[],
  write?: (line: string) => void,
  deps?: { releaseIdentityPath?: string }
) => Promise<WorkspaceRecoveryCliReport> = runWorkspaceRecoveryCli;

interface BaseTemplate {
  readonly demoOnlyRoot: string;
  readonly unregisteredRoot: string;
  readonly registeredRoot: string;
  readonly badId: string;
  readonly goodId: string;
  readonly callId: string;
  readonly token: string;
  readonly ownerId: string;
}

interface RecurringTemplate {
  readonly dataRoot: string;
  readonly badId: string;
  readonly goodId: string;
  readonly callId: string;
  readonly token: string;
  readonly ownerId: string;
  readonly scheduleId: string;
  readonly turnId: string;
  readonly queueEntryId: string;
  readonly threadIds: ReadonlySet<string>;
  readonly turns: ReadonlyMap<string, string>;
}

let baseTemplate: BaseTemplate;
let recurringTemplate: RecurringTemplate;

beforeAll(async () => {
  const demoOnlyRoot = mkdtempSync(join(tmpdir(), 'd0-boot-tpl-demo-'));
  templateRoots.push(demoOnlyRoot);
  await createDemoStore({ dataRoot: demoOnlyRoot });
  await expect(
    getControlStoreWorkerClient().provisionServerOwner(demoOnlyRoot, nanoHostStoreDescriptor)
  ).resolves.toEqual({ state: 'ready', owner: 'nanohost' });
  await shutdownControlStoreWorkerClient();

  const unregisteredRoot = mkdtempSync(join(tmpdir(), 'd0-boot-tpl-unreg-'));
  templateRoots.push(unregisteredRoot);
  cpSync(demoOnlyRoot, unregisteredRoot, { recursive: true });
  const store = new FsStore({ dataRoot: unregisteredRoot });
  const badId = DEMO_WORKSPACE_ID;
  const good = await store.createWorkspace('Healthy sibling');
  const core = openCoreDb(unregisteredRoot);
  const ownerId = ensureLocalUser(core);
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId: good.id, ownerUserId: ownerId });
  const token = createOpenKitAccessTokenRecord(core, {
    ownerUserId: ownerId,
    scope: 'workspace',
    workspaceIds: [badId, good.id],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  core.sqlite.close();
  const callId = allocateEntityId('cap');
  for (const workspaceId of [badId, good.id]) {
    const db = openWorkspaceDb(unregisteredRoot, workspaceId);
    try {
      startCapabilityCall({
        workspaceDb: db,
        workspaceId,
        callId,
        authorityActor: { kind: 'user', id: ownerId },
        family: 'llm',
        operation: 'responses.create',
        capabilityId: 'llm.responses',
        requestId: randomUUID(),
        redactionClass: 'metadata-only',
      });
    } finally {
      db.sqlite.close();
    }
  }
  await shutdownControlStoreWorkerClient();

  const registeredRoot = mkdtempSync(join(tmpdir(), 'd0-boot-tpl-reg-'));
  templateRoots.push(registeredRoot);
  cpSync(unregisteredRoot, registeredRoot, { recursive: true });
  const regCore = openCoreDb(registeredRoot);
  try {
    recordWorkspaceOwnerMembership({ coreDb: regCore, workspaceId: badId, ownerUserId: ownerId });
  } finally {
    regCore.sqlite.close();
  }
  baseTemplate = {
    demoOnlyRoot,
    unregisteredRoot,
    registeredRoot,
    badId,
    goodId: good.id,
    callId,
    token: token.secret,
    ownerId,
  };

  const recurringRoot = mkdtempSync(join(tmpdir(), 'd0-recurring-tpl-'));
  templateRoots.push(recurringRoot);
  cpSync(registeredRoot, recurringRoot, { recursive: true });
  const recurringStore = new FsStore({ dataRoot: recurringRoot });
  const recCore = openCoreDb(recurringRoot);
  let instant = '2026-10-16T00:00:00.000Z';
  const schedules = new AutomationStore(recCore, () => instant);
  const schedule = await schedules.createAutomation(ownerId, {
    name: 'Retained weekly work',
    workspaceId: badId,
    threadId: DEMO_THREAD_ID,
    intervalSeconds: 60,
    prompt: 'Historical recurring work must not restart.',
  });
  await schedules.updateAutomation(ownerId, schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: instant,
  });
  const occurrence = (await schedules.collectScanCandidates(instant))[0]!;
  let turnId: string;
  let queueEntryId: string;
  try {
    await schedules.commitAttempt(occurrence.id, 2, {
      kind: 'ready',
      payload: {
        backendId: 'source-only-backend',
        requestedAgentId: 'worker',
        profileRef: 'source-profile',
        modelId: 'source-model',
        workspaceCwd: null,
        workspaceRoots: [],
      },
    });
    const accepted = schedules.getOccurrence(occurrence.id);
    const entry = requireSchedulerAdmissionEntry(recCore, accepted.queueEntryId!);
    expect(entry.status).toBe('queued');
    queueEntryId = entry.queueEntryId;
    turnId = entry.turnId;
    const originalText = readScheduledAdmissionText(recCore, entry);
    if (originalText === null) throw new Error('The recurring fixture has no original input.');
    await recurringStore.createTurn(
      entry.workspaceId,
      entry.threadId,
      originalText,
      entry.triggerActor,
      null,
      {
        turnId: entry.turnId,
        status: 'pending',
        agentId: entry.requestedAgentId,
        executorKind: 'worker',
      }
    );
    instant = '2026-10-16T01:00:00.000Z';
    await schedules.collectScanCandidates(instant);
    for (const table of [
      'recurring_schedules',
      'recurring_occurrences',
      'recurring_expired_ranges',
    ]) {
      expect(
        recCore.sqlite
          .prepare(`SELECT count(*) FROM ${table} WHERE workspace_id=?`)
          .pluck()
          .get(badId)
      ).toBeGreaterThan(0);
    }
  } finally {
    recCore.sqlite.close();
  }
  const threadIds = new Set(recurringStore.listThreads(badId).map((thread) => thread.id));
  const turns = new Map(
    recurringStore.listThreadTurns(badId, DEMO_THREAD_ID).map((turn) => [turn.id, DEMO_THREAD_ID])
  );
  await shutdownControlStoreWorkerClient();
  recurringTemplate = {
    dataRoot: recurringRoot,
    badId,
    goodId: good.id,
    callId,
    token: token.secret,
    ownerId,
    scheduleId: schedule.id,
    turnId,
    queueEntryId,
    threadIds,
    turns,
  };
}, 120_000);

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of templateRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Observes every retained byte; no mutation or repair is part of this census. */
function bytes(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          path.slice(root.length),
          createHash('sha256').update(readFileSync(path)).digest('hex'),
        ];
      })
      .sort(([left], [right]) => left!.localeCompare(right!))
  );
}

/** Copies the complete stopped SQLite directory before opening it, so observation cannot add source sidecars. */
function callStatus(dataRoot: string, workspaceId: string, callId: string) {
  const observer = mkdtempSync(join(tmpdir(), 'd0-boot-observer-'));
  try {
    const path = workspaceDbPath(dataRoot, workspaceId);
    cpSync(dirname(path), observer, { recursive: true });
    const db = new Database(join(observer, basename(path)), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      return db.prepare('SELECT status FROM capability_calls WHERE call_id=?').pluck().get(callId);
    } finally {
      db.close();
    }
  } finally {
    rmSync(observer, { recursive: true, force: true });
  }
}

/** Starts actual NanoCore composition and waits for its real health endpoint, with no persistence mocks. */
async function boot(dataRoot: string) {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const address = reservation.address();
  if (!address || typeof address === 'string') throw new Error('No local fixture port.');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve()))
  );
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: {
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      VITEST: 'true',
      OPENKIT_DATA_ROOT: dataRoot,
      OPENKIT_CORE_MODE: 'server',
      OPENKIT_BIND_HOST: '127.0.0.1',
      PORT: String(port),
      OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR: '1',
      BETTER_AUTH_SECRET: 'd0-isolated-boot-fixture-only-not-a-real-credential',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  const done = new Promise<void>((resolve) => {
    child.once('exit', () => {
      exited = true;
      resolve();
    });
    child.once('error', (error) => {
      output += error.message;
      exited = true;
      resolve();
    });
  });
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + String(chunk)).slice(-8192);
    });
  const stop = async () => {
    if (exited) return;
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    deadline.unref();
    child.kill('SIGTERM');
    try {
      await done;
    } finally {
      clearTimeout(deadline);
    }
  };
  disposals.push(stop);
  const base = `http://127.0.0.1:${port}`;
  await vi.waitFor(
    async () => {
      if (exited) throw new Error(`Fixture boot exited before health: ${output}`);
      expect(
        (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).status
      ).toBe(200);
    },
    { timeout: 60_000, interval: 25 }
  );
  const call = (operation: string, input: Record<string, unknown>, token: string) =>
    fetch(`${base}/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(typeof input.requestId === 'string' ? { 'x-openkit-request-id': input.requestId } : {}),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20_000),
    });
  return { stop, call };
}

/** Produces real native authority; the absent registry is the same observable placement gap as WM 438. */
async function fixture(registered: boolean) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'd0-boot-'));
  disposals.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  cpSync(registered ? baseTemplate.registeredRoot : baseTemplate.unregisteredRoot, dataRoot, {
    recursive: true,
  });
  return {
    dataRoot,
    badId: baseTemplate.badId,
    goodId: baseTemplate.goodId,
    callId: baseTemplate.callId,
    token: baseTemplate.token,
    ownerId: baseTemplate.ownerId,
  };
}

/** Cold-opens private copies, including crash-retained journals, without repairing the source. */
function crashSourceState(f: Awaited<ReturnType<typeof fixture>>, backupId: string) {
  const observer = mkdtempSync(join(tmpdir(), 'd0-crash-observer-'));
  try {
    const read = (path: string, name: string, query: (db: Database.Database) => unknown) => {
      const copy = join(observer, name);
      cpSync(dirname(path), copy, { recursive: true });
      const db = new Database(join(copy, basename(path)), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        return query(db);
      } finally {
        db.close();
      }
    };
    const workspace = read(workspaceDbPath(f.dataRoot, f.badId), 'workspace', (db) => ({
      authority: db.prepare('SELECT * FROM control_workspaces WHERE id=?').get(f.badId),
      audit: db.prepare('SELECT * FROM audit_events ORDER BY rowid').all(),
      capture: db
        .prepare('SELECT * FROM workspace_capture_records WHERE capture_id=?')
        .get(backupId),
      calls: db.prepare('SELECT * FROM capability_calls ORDER BY rowid').all(),
    })) as {
      authority: { revision: number; record_json: string };
      audit: Record<string, unknown>[];
      capture: { state: string };
      calls: Record<string, unknown>[];
    };
    const core = read(coreDbPath(f.dataRoot), 'core', (db) => ({
      admission: recoveryJournalFact(db, backupId, f.dataRoot),
      registry: db.prepare('SELECT * FROM workspace_registry WHERE workspace_id=?').all(f.badId),
      members: db
        .prepare('SELECT * FROM workspace_members WHERE workspace_id=? ORDER BY rowid')
        .all(f.badId),
    }));
    return { workspace, core };
  } finally {
    rmSync(observer, { recursive: true, force: true });
  }
}

/** Exits inside the real synchronous boundary callback; neither SQL nor publication is mocked. */
async function crashMoveOut(
  input: WorkspaceMoveOutInput,
  point: Parameters<NonNullable<WorkspaceRecoveryDependencies['atBoundary']>>[0]
) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
      import { writeSync } from 'node:fs';
      import { moveOutWorkspace } from ${JSON.stringify(new URL('../storage/workspace-move.ts', import.meta.url).href)};
      const visited = [];
      try {
        await moveOutWorkspace(${JSON.stringify(input)}, {
          atBoundary(point) {
            visited.push(point);
            if (point === ${JSON.stringify(point)}) {
              writeSync(1, JSON.stringify({ point, visited }));
              process.exit(73);
            }
          },
        });
        writeSync(1, JSON.stringify({ returnedWithoutCrash: true, visited }));
        process.exit(74);
      } catch (error) {
        writeSync(1, JSON.stringify({ code: error.code, visited }));
        process.exit(75);
      }
      `,
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), VITEST: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + String(chunk)).slice(-8192);
    });
  let exited = false;
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      exited = true;
      resolve(code);
    });
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  deadline.unref();
  disposals.push(async () => {
    if (!exited) child.kill('SIGKILL');
    await done.catch(() => undefined);
    clearTimeout(deadline);
  });
  try {
    expect(await done, output).toBe(73);
    expect(JSON.parse(output)).toEqual({
      point,
      visited: allSourceCrashPoints.slice(0, allSourceCrashPoints.indexOf(point) + 1),
    });
  } finally {
    clearTimeout(deadline);
  }
}

const allSourceCrashPoints: readonly WorkspaceRecoveryBoundary[] = [
  'before-moved-out-commit',
  'after-moved-out-commit',
  'before-seal-publication',
  'after-seal-publication',
];

const sourceCrashPoints: readonly WorkspaceRecoveryBoundary[] = [
  'before-moved-out-commit',
  'after-moved-out-commit',
  'after-seal-publication',
];

describe('D0 RED-3 source crash boundaries / Ruling 13:07Z', () => {
  it.each(sourceCrashPoints)(
    'WM 389, 411–415 / %s: cold state, real boot refusal and exact explicit recovery',
    async (point) => {
      const f = await fixture(true);
      const commandRoot = mkdtempSync(join(tmpdir(), 'd0-source-crash-'));
      disposals.push(() => rmSync(commandRoot, { recursive: true, force: true }));
      const bundleRoot = join(commandRoot, 'bundle');
      const releaseIdentityPath = join(commandRoot, 'release-identity.json');
      writeFileSync(
        releaseIdentityPath,
        JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) })
      );
      const backupId = allocateEntityId('wsbak');
      const prepared = await runCli(
        [
          'capture',
          '--source-data-root',
          f.dataRoot,
          '--workspace-id',
          f.badId,
          '--expected-source-deployment-id',
          readDataRootLayoutMarker(f.dataRoot).deploymentId,
          '--bundle-root',
          bundleRoot,
          '--purpose',
          'move',
          '--backup-id',
          backupId,
        ],
        () => {},
        { releaseIdentityPath }
      );
      expect(prepared).toMatchObject({
        disposition: 'prepared',
        workspaceId: f.badId,
        capture: { backupId },
      });
      const digest = `sha256:${createHash('sha256')
        .update(readFileSync(join(bundleRoot, 'manifest.json')))
        .digest('hex')}`;
      expect(prepared.capture!.manifestDigest).toBe(digest);
      expect(existsSync(join(bundleRoot, 'seal.json'))).toBe(false);
      const capturedBytes = bytes(bundleRoot);
      const before = crashSourceState(f, backupId);
      expect(before.workspace.capture.state).toBe('active');
      expect(callStatus(f.dataRoot, f.badId, f.callId)).toBe('running');
      const input: WorkspaceMoveOutInput = {
        dataRoot: f.dataRoot,
        workspaceId: f.badId,
        backupId,
        bundleRoot,
        expectedRevision: prepared.capture!.capturedRevision,
      };
      await crashMoveOut(input, point);

      const committed = point !== 'before-moved-out-commit';
      const sealed = point === 'after-seal-publication';
      const cold = crashSourceState(f, backupId);
      if (!committed) {
        expect.soft(cold).toEqual(before);
      } else {
        expect.soft(cold.workspace.authority.revision).toBeGreaterThan(input.expectedRevision);
        expect.soft(JSON.parse(cold.workspace.authority.record_json)).toMatchObject({
          movedOut: { backupId, manifestDigest: digest },
        });
        expect
          .soft(
            cold.workspace.audit.filter(
              (row) =>
                JSON.stringify(row).includes(backupId) && JSON.stringify(row).includes(digest)
            )
          )
          .toHaveLength(1);
      }
      // No durable seal means no independent verified copy and no end to capture protection.
      if (!sealed) expect.soft(cold.workspace.capture).toEqual(before.workspace.capture);
      expect
        .soft(cold.workspace.calls.map((call) => call.call_id))
        .toEqual(before.workspace.calls.map((call) => call.call_id));
      expect
        .soft(['running', 'unknown'])
        .toContain(cold.workspace.calls.find((call) => call.call_id === f.callId)?.status);
      expect.soft(existsSync(join(bundleRoot, 'seal.json'))).toBe(sealed);
      const bundleAfterCrash = bytes(bundleRoot);
      const { '/seal.json': _seal, ...unsealedBytes } = bundleAfterCrash;
      // A failed publication may leave owned temporary bytes, but may not change captured content.
      expect.soft(unsealedBytes).toMatchObject(capturedBytes);
      if (sealed) {
        expect.soft(JSON.parse(readFileSync(join(bundleRoot, 'seal.json'), 'utf8'))).toMatchObject({
          format: 'openkit-workspace-backup-seal',
          version: 1,
          purpose: 'move',
          backupId,
          manifestDigest: digest,
        });
        await expect
          .soft(
            runCli(['verify', '--bundle-root', bundleRoot], () => {}, {
              releaseIdentityPath,
            })
          )
          .resolves.toMatchObject({
            disposition: 'verified',
            capture: { backupId, manifestDigest: digest },
          });
      } else {
        const output: string[] = [];
        const refusal: unknown = await runCli(
          ['verify', '--bundle-root', bundleRoot],
          (line) => output.push(line),
          { releaseIdentityPath }
        ).catch((error: unknown) => error);
        expect.soft(refusal).toBeInstanceOf(WorkspaceRecoveryError);
        expect.soft((refusal as WorkspaceRecoveryError).code).toBe('invalid-bundle');
        expect.soft(output).toEqual([]);
      }

      // Boot must preserve both unfinished capture and committed tombstone, before native recovery.
      const server = await boot(f.dataRoot);
      const healthy = await server.call(
        'thread.create',
        {
          workspaceId: f.goodId,
          name: 'Healthy beside crashed MOVE',
          requestId: randomUUID(),
        },
        f.token
      );
      expect.soft(healthy.status, await healthy.clone().text()).toBe(200);
      const refused = await server.call(
        'thread.create',
        {
          workspaceId: f.badId,
          name: 'Must not reopen partial MOVE',
          requestId: randomUUID(),
        },
        f.token
      );
      expect.soft([403, 409], await refused.clone().text()).toContain(refused.status);
      await server.stop();
      expect.soft(callStatus(f.dataRoot, f.goodId, f.callId)).toBe('unknown');
      expect.soft(crashSourceState(f, backupId)).toEqual(cold);
      expect.soft(bytes(bundleRoot)).toEqual(bundleAfterCrash);

      const selection = [
        '--data-root',
        f.dataRoot,
        '--workspace-id',
        f.badId,
        '--backup-id',
        backupId,
      ];
      await expect
        .soft(runCli(['inspect', ...selection], () => {}, { releaseIdentityPath }))
        .resolves.toMatchObject({
          disposition: committed ? 'moved-out' : 'prepared',
          currentRevision: cold.workspace.authority.revision,
          capture: { backupId, manifestDigest: digest },
        });
      // A cold retry owns recovery; boot may neither seal the bundle nor replay the source work.
      const recovered = committed
        ? finishWorkspaceMove({
            dataRoot: f.dataRoot,
            workspaceId: f.badId,
            selection: { kind: 'capture', backupId },
          })
        : moveOutWorkspace(input);
      await expect.soft(recovered).resolves.toMatchObject({
        disposition: 'moved-out',
        workspaceId: f.badId,
        capture: { backupId, manifestDigest: digest },
      });
      await expect
        .soft(
          runCli(['verify', '--bundle-root', bundleRoot], () => {}, {
            releaseIdentityPath,
          })
        )
        .resolves.toMatchObject({
          disposition: 'verified',
          capture: { backupId, manifestDigest: digest },
        });
      const finished = crashSourceState(f, backupId);
      expect.soft(finished.workspace.capture.state).toBe('finished');
      expect
        .soft(
          finished.workspace.audit.filter(
            (row) => JSON.stringify(row).includes(backupId) && JSON.stringify(row).includes(digest)
          )
        )
        .toHaveLength(1);
      expect
        .soft(finished.workspace.calls.map((call) => call.call_id))
        .toEqual(before.workspace.calls.map((call) => call.call_id));
      expect
        .soft(['running', 'unknown'])
        .toContain(finished.workspace.calls.find((call) => call.call_id === f.callId)?.status);
      await expect.soft(moveOutWorkspace(input)).resolves.toMatchObject({
        disposition: 'moved-out',
        currentRevision: finished.workspace.authority.revision,
        capture: { backupId, manifestDigest: digest },
      });
      expect.soft(crashSourceState(f, backupId)).toEqual(finished);
    },
    120_000
  );
});

/** Creates native recurring rows through their owner, including one real published queued Turn. */
async function recurringFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'd0-boot-'));
  disposals.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  cpSync(recurringTemplate.dataRoot, dataRoot, { recursive: true });
  const commandRoot = mkdtempSync(join(tmpdir(), 'd0-recurring-'));
  disposals.push(() => rmSync(commandRoot, { recursive: true, force: true }));
  const releaseIdentityPath = join(commandRoot, 'release-identity.json');
  writeFileSync(
    releaseIdentityPath,
    JSON.stringify({
      releaseTag: 'v0.1.0-rc.11',
      sourceCommit: '1'.repeat(40),
    })
  );
  const bundleRoot = join(commandRoot, 'bundle');
  const backupId = allocateEntityId('wsbak');
  return {
    ...recurringTemplate,
    dataRoot,
    commandRoot,
    releaseIdentityPath,
    bundleRoot,
    backupId,
  };
}

/** Captures through the frozen CLI; no recurring collector is replaced by a test producer. */
async function captureRecurring(
  f: Awaited<ReturnType<typeof recurringFixture>>,
  purpose: 'backup' | 'move'
) {
  const promise = runCli(
    [
      'capture',
      '--source-data-root',
      f.dataRoot,
      '--workspace-id',
      f.badId,
      '--expected-source-deployment-id',
      readDataRootLayoutMarker(f.dataRoot).deploymentId,
      '--bundle-root',
      f.bundleRoot,
      '--backup-id',
      f.backupId,
      '--purpose',
      purpose,
    ],
    () => {},
    f
  );
  await expect(promise).resolves.toMatchObject({
    command: 'capture',
    disposition: purpose === 'backup' ? 'sealed' : 'prepared',
    capture: { backupId: f.backupId },
  });
  return promise;
}

/** Consumes the exact verified JSONL files with the existing history reader and real retained Turn references. */
async function recurringBundle(f: Awaited<ReturnType<typeof recurringFixture>>) {
  const stagingParent = join(f.commandRoot, 'verify');
  mkdirSync(stagingParent);
  return withVerifiedWorkspaceBackupBundle(
    {
      bundleRoot: f.bundleRoot,
      stagingParent,
      admission: new FileStorageAdmission(f.commandRoot, () => 0n),
      expectedRelease: { version: 'v0.1.0-rc.11', buildId: '1'.repeat(40) },
      supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
      supportedRequiredFeatures: ['workspace.recurring-triggers.v1'],
    },
    async (verified) => {
      expect(verified.manifest.requiredFeatures).toContain('workspace.recurring-triggers.v1');
      expect(verified.manifest.databaseFormats.map((entry) => entry.path)).toEqual([
        'db/workspace.sqlite',
      ]);
      const files = new Map<string, string>();
      for (const path of Object.values(RECURRING_PORTABLE_PATHS)) {
        expect(verified.manifest.inventory.map((entry) => entry.path)).toContain(path);
        const chunks: Uint8Array[] = [];
        for await (const chunk of verified.readFile(path)) chunks.push(chunk);
        files.set(path, Buffer.concat(chunks).toString('utf8'));
      }
      expect(
        verified.manifest.inventory.some((entry) => /scheduler|core\.sqlite/.test(entry.path))
      ).toBe(false);
      const graph = readRecurringPortableFiles(files, {
        workspaceId: f.badId,
        threadIds: f.threadIds,
        turns: f.turns,
      });
      expect(graph.schedules).toEqual([
        expect.objectContaining({ originScheduleId: f.scheduleId }),
      ]);
      expect(graph.occurrences.length).toBeGreaterThan(0);
      expect(graph.expiredRanges.length).toBeGreaterThan(0);
      return graph;
    }
  );
}

/** Reads current scheduler authority after commands or server shutdown without creating absent storage. */
function schedulingState(dataRoot: string, workspaceId: string) {
  const db = new Database(coreDbPath(dataRoot), { readonly: true, fileMustExist: true });
  try {
    return Object.fromEntries(
      [
        'recurring_schedules',
        'recurring_occurrences',
        'recurring_expired_ranges',
        'scheduler_admission_entries',
        'scheduler_execution_attempts',
      ].map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} WHERE workspace_id=? ORDER BY rowid`).all(workspaceId),
      ])
    );
  } finally {
    db.close();
  }
}

/** Promotes a reserved original so Harness admission sees a ready Sandbox. */
function admittingSandboxActivation(
  original: WorkerStoragePlacementRecord,
  binding: WorkerStorageBinding,
  connectionGeneration: number,
  sandboxBindingRef: string,
  now: string
) {
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((storageTarget) => ({ ...storageTarget, initialized: true }));
  return {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef,
    targets,
    now,
    createSuccess: {
      original,
      connectionGeneration,
      result: {
        sandboxId: original.providerAddress,
        state: original.providerAddress,
        providerNativeId: `native:${original.sandboxRuntimeId}`,
        storage: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
  };
}

describe('D0-3 actual next-boot admission', () => {
  it('WM 377, 389, 438–441: next real boot excludes unregistered and missing-authority Workspaces and refuses offline restore under the root lock while a healthy sibling serves writes', async () => {
    const f = await fixture(false);
    const badRoot = join(f.dataRoot, 'workspaces', f.badId);
    const before = bytes(badRoot);
    expect(callStatus(f.dataRoot, f.badId, f.callId)).toBe('running');
    const missingId = allocateEntityId('ws');
    const missingPath = workspaceDbPath(f.dataRoot, missingId);
    const core = openCoreDb(f.dataRoot);
    try {
      recordWorkspaceOwnerMembership({
        coreDb: core,
        workspaceId: missingId,
        ownerUserId: f.ownerId,
      });
    } finally {
      core.sqlite.close();
    }
    expect(existsSync(missingPath)).toBe(false);
    const server = await boot(f.dataRoot);
    const healthy = await server.call(
      'thread.create',
      {
        workspaceId: f.goodId,
        name: 'Healthy real boot',
        requestId: randomUUID(),
      },
      f.token
    );
    expect(healthy.status, await healthy.clone().text()).toBe(200);
    const output: string[] = [];
    const releaseIdentityPath = join(f.dataRoot, 'fixture-release.json');
    writeFileSync(
      releaseIdentityPath,
      JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) })
    );
    const error: unknown = await runCli(
      [
        'restore',
        '--data-root',
        f.dataRoot,
        '--bundle-root',
        join(f.dataRoot, 'absent-bundle'),
        '--workspace-id',
        f.badId,
        '--request-id',
        randomUUID(),
      ],
      (line) => output.push(line),
      { releaseIdentityPath }
    ).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(WorkspaceRecoveryError);
    expect((error as WorkspaceRecoveryError).code).toBe('root-locked');
    expect(output).toEqual([]);
    await server.stop();
    // The active sibling proves ordinary startup recovery actually ran in this process.
    expect(callStatus(f.dataRoot, f.goodId, f.callId)).toBe('unknown');
    expect(callStatus(f.dataRoot, f.badId, f.callId)).toBe('running');
    expect(bytes(badRoot)).toEqual(before);
    expect(existsSync(missingPath)).toBe(false);
  }, 120_000);

  it.each(['admitted', 'missing'] as const)(
    'recovers only the original submitted Native lease on real boot with an %s owner',
    async (selection) => {
      const f = await fixture(true);
      const core = openCoreDb(f.dataRoot);
      const workspace = openWorkspaceDb(f.dataRoot, f.badId);
      const actor = { kind: 'user' as const, id: f.ownerId };
      const now = new Date().toISOString();
      const { deploymentId } = readDataRootLayoutMarker(f.dataRoot);
      const nativePath = serverStoragePath(f.dataRoot, 'nanohost');
      const proof = (sqlite: Database.Database, attemptId: string) =>
        NanoHostWorkerRecoveryState.parse(
          JSON.parse(
            sqlite
              .prepare(
                'SELECT worker_recovery_json FROM worker_backend_sessions WHERE attempt_id=?'
              )
              .pluck()
              .get(attemptId) as string
          )
        );
      let attemptId: string;
      try {
        const { value: native } = await openAdmittedTestNanoHost(core);
        const pkg = await recordTestAgentEnvironmentPackage(workspace, {
          suffix: 'actual-boot-nanohost',
          triggerActor: actor,
          threadId: DEMO_THREAD_ID,
          workspaceInputIds: [],
        });
        const entry = await createTestQueueEntry(core, {
          backendId: 'nanohost',
          now: () => now,
          queueEntryId: 'queue-actual-boot-nanohost',
          requestId: pkg.scope.requestId ?? null,
          requestedAgentId: pkg.agent.agentId,
          threadId: pkg.scope.threadId,
          turnId: pkg.scope.turnId,
          workspaceId: f.badId,
          triggerActor: actor,
          text: 'Recover the original submitted Worker.',
        });
        ({ attemptId } = submitTestNanoHostWorkerLease(
          core,
          entry,
          'original-boot-binding',
          {
            agentSessionId: pkg.scope.agentSessionId,
            packageSnapshotId: pkg.snapshotId,
            workerControlTokenHash: '1'.repeat(64),
            workerInferenceTokenHash: '2'.repeat(64),
            workerCapabilityTokenHash: '3'.repeat(64),
          },
          { observedAt: now, placementDeploymentId: deploymentId }
        ));
        const runtimeTargetId = `test-target-${pkg.scope.turnId}`;
        const retainedTarget = native.owner.readRuntimeTarget(runtimeTargetId);
        if (retainedTarget.state !== 'ready' || !retainedTarget.value?.physicalEpoch)
          throw new Error('Boot fixture has no acknowledged RuntimeTarget.');
        const originPhysicalEpoch = retainedTarget.value.physicalEpoch;
        const sandboxBindingRef = 'original-boot-binding';
        const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(pkg);
        const harnessCompatibilityKey = nanoHostHarnessCompatibilityKey(pkg);
        const adapterId = pkg.control.adapter.targetRuntime;
        const adapterVersion = pkg.agent.runtimeVersion;
        const harnessInstanceId = 'fixture-harness';
        const imageDigest = `sha256:${'f'.repeat(64)}`;
        const sandboxRuntimeId = mutateAdmittedTestNanoHost(core, (sqlite) => {
          const admitted = getNanoHostRuntimeTarget({ sqlite }, runtimeTargetId);
          if (!admitted?.physicalEpoch)
            throw new Error('Boot fixture has no admitted RuntimeTarget placement.');
          const placement = reserveTestNanoHostSandbox(sqlite, {
            target: admitted,
            attemptId,
            workspaceId: pkg.scope.workspaceId,
            threadId: pkg.scope.threadId,
            agentSessionId: pkg.scope.agentSessionId,
            now,
            projection: {
              sandboxBindingRef,
              sandboxIntegrationBindingRef: 'original-boot-integration',
              sandboxCompatibilityKey,
              imageDigest,
              environmentClass: 'fixture',
              maxOpenSessions: 2,
              maxHarnesses: 2,
              maxActiveTurns: 1,
            },
          });
          const stored = getWorkerStorageBinding({ sqlite }, { storageRef: placement.storageRef });
          if (!stored) throw new Error('Boot fixture reservation has no storage binding.');
          activateWorkerStorageAttachment(
            { sqlite },
            admittingSandboxActivation(
              placement,
              stored,
              admitted.connectionGeneration,
              sandboxBindingRef,
              now
            )
          );
          return placement.sandboxRuntimeId;
        });
        await createNanoHostHarnessRuntime(native.owner, {
          adapterId,
          adapterVersion,
          sandboxBindingRef,
          sandboxCompatibilityKey,
          harnessCompatibilityKey,
          harnessInstanceId,
          runtimeTargetId,
          originPhysicalEpoch,
          harnessBindingRef: 'original-boot-harness-binding',
          sandboxRuntimeId,
          sandboxIntegrationBindingRef: 'original-boot-integration',
          imageDigest,
          timestamp: now,
        });
        await openNanoHostAgentSessionBinding(native.owner, {
          agentSessionCompatibilityKey: deriveNanoHostAgentSessionCompatibilityKey({
            adapterId,
            adapterVersion,
            harnessCompatibilityKey,
            sessionCompatibilityKey: agentSessionCompatibilityKeyFromPackage(pkg),
            threadId: pkg.scope.threadId,
          }),
          agentSessionId: pkg.scope.agentSessionId,
          agentSessionRuntimeBindingId: 'original-boot-agent-session-binding',
          effectiveSetupGeneration: 1,
          harnessInstanceId,
          threadId: pkg.scope.threadId,
          workspaceId: pkg.scope.workspaceId,
          timestamp: now,
        });
        if (pkg.runtime.image.kind !== 'reference')
          throw new Error('Boot fixture requires an exact reference image.');
        const imageRef = pkg.runtime.image.ref;
        mutateAdmittedTestNanoHost(core, (sqlite) => {
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET backend_session_id=?, staging_directory_ref=?, backend_lineage_json=?, worker_recovery_json=? WHERE attempt_id=?'
            )
            .run(
              nanoHostSandboxId(sandboxCompatibilityKey) +
                '-' +
                createHash('sha256').update(pkg.snapshotId).digest('hex').slice(0, 16),
              `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
              JSON.stringify({ imageRef }),
              canonicalJsonText({
                ...proof(sqlite, attemptId),
                lastAcceptedHeartbeatAt: now,
                lastWorkerSequence: 1,
                workerProcessKeyHash: 'b'.repeat(43),
              }),
              attemptId
            );
        });
      } finally {
        await shutdownControlStoreWorkerClient();
        workspace.sqlite.close();
        core.sqlite.close();
      }
      if (selection === 'missing') rmSync(nativePath);
      const server = await boot(f.dataRoot);
      const readCore = openCoreReadDb(f.dataRoot);
      try {
        const current = () => requireSchedulerExecutionAttempt(readCore, attemptId);
        const original = current();
        expect(original.phase).toBe('open');
        if (selection === 'admitted') {
          const native = new Database(nativePath, { readonly: true, fileMustExist: true });
          try {
            expect(proof(native, attemptId)).toMatchObject({
              recoveryState: 'awaiting-reconnect',
              lastWorkerSequence: 1,
            });
            expect(
              native.prepare('SELECT ready, physical_epoch FROM nanohost_runtime_targets').get()
            ).toEqual({ ready: 0, physical_epoch: null });
            // The original reconnect window elapses. A different canonical physical Epoch
            // has no predecessor fence, so maintenance may close the lease and must retain its hold.
            const fixtureWriter = new Database(nativePath, { fileMustExist: true });
            try {
              fixtureWriter
                .prepare(`UPDATE nanohost_runtime_targets SET
                physical_epoch=?, connection_generation=connection_generation+1,
                ready=1, fresh_empty=1, predecessor_fenced=0`)
                .run(allocateEntityId('hepoch'));
              fixtureWriter
                .prepare(
                  'UPDATE worker_backend_sessions SET worker_recovery_json=? WHERE attempt_id=?'
                )
                .run(
                  canonicalJsonText({
                    ...proof(native, attemptId),
                    heartbeatDeadline: now,
                    recoveryDeadline: now,
                  }),
                  attemptId
                );
            } finally {
              fixtureWriter.close();
            }
            await vi.waitFor(
              () => {
                expect(current()).toMatchObject({
                  phase: 'closing',
                  terminalCause: 'native-liveness-expired',
                  operationId: original.operationId,
                  deadline: original.deadline,
                  fenceRef: null,
                });
              },
              { interval: 250, timeout: 40_000 }
            );
            expect(
              native
                .prepare(
                  'SELECT state, physical_cleaned_at FROM worker_backend_sessions WHERE attempt_id=?'
                )
                .get(attemptId)
            ).toEqual({ state: 'launching', physical_cleaned_at: null });
          } finally {
            native.close();
          }
        } else {
          const healthy = await server.call(
            'thread.create',
            {
              workspaceId: f.goodId,
              name: 'Healthy with missing NanoHost owner',
              requestId: randomUUID(),
            },
            f.token
          );
          expect(healthy.status, await healthy.clone().text()).toBe(200);
          expect(current()).toMatchObject({
            phase: 'open',
            operationId: original.operationId,
            deadline: original.deadline,
            fenceRef: null,
          });
          expect(existsSync(nativePath)).toBe(false);
        }
      } finally {
        readCore.sqlite.close();
        await server.stop();
      }
    },
    120_000
  );

  it('WM 411–415: process exit after the move-out report leaves a read-only, inspectable tombstone on the next real boot', async () => {
    const f = await fixture(true);
    const commandRoot = mkdtempSync(join(tmpdir(), 'd0-command-exit-'));
    disposals.push(() => rmSync(commandRoot, { recursive: true, force: true }));
    const bundleRoot = join(commandRoot, 'bundle');
    const releaseIdentityPath = join(commandRoot, 'release-identity.json');
    writeFileSync(
      releaseIdentityPath,
      JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) })
    );
    const backupId = allocateEntityId('wsbak');
    const prepared = runCli(
      [
        'capture',
        '--source-data-root',
        f.dataRoot,
        '--workspace-id',
        f.badId,
        '--expected-source-deployment-id',
        readDataRootLayoutMarker(f.dataRoot).deploymentId,
        '--bundle-root',
        bundleRoot,
        '--purpose',
        'move',
        '--backup-id',
        backupId,
      ],
      () => {},
      { releaseIdentityPath }
    );
    await expect(prepared).resolves.toMatchObject({
      disposition: 'prepared',
      capture: { backupId },
    });
    const revision = (await prepared).capture!.capturedRevision;
    const argv = [
      'move-out',
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      f.badId,
      '--backup-id',
      backupId,
      '--bundle-root',
      bundleRoot,
      '--expected-revision',
      String(revision),
    ];
    // The output callback follows the command's durable result. This tests only that known boundary,
    // not an invented stop between SQL COMMIT and seal publication.
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import { writeSync } from 'node:fs';
      import { runWorkspaceRecoveryCli } from ${JSON.stringify(new URL('../storage/workspace-recovery-cli.ts', import.meta.url).href)};
      try {
        await runWorkspaceRecoveryCli(${JSON.stringify(argv)}, line => {
          writeSync(1, line); process.exit(73);
        }, ${JSON.stringify({ releaseIdentityPath })});
        process.exit(74);
      } catch (error) {
        writeSync(1, JSON.stringify({code: error.code})); process.exit(75);
      }
    `,
      ],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), VITEST: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let response = '';
    child.stdout.on('data', (chunk) => {
      response += String(chunk);
    });
    let exited = false;
    const done = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => {
        exited = true;
        resolve(code);
      });
    });
    disposals.push(async () => {
      if (!exited) child.kill('SIGKILL');
      await done.catch(() => undefined);
    });
    const code = await done;
    expect(code, response).toBe(73);
    const committed = JSON.parse(response) as WorkspaceRecoveryCliReport;
    expect(committed).toMatchObject({ disposition: 'moved-out', capture: { backupId } });
    const before = bytes(join(f.dataRoot, 'workspaces', f.badId));
    const server = await boot(f.dataRoot);
    const healthy = await server.call(
      'thread.create',
      {
        workspaceId: f.goodId,
        name: 'Healthy beside tombstone',
        requestId: randomUUID(),
      },
      f.token
    );
    expect(healthy.status, await healthy.clone().text()).toBe(200);
    const refused = await server.call(
      'thread.create',
      {
        workspaceId: f.badId,
        name: 'Cannot reopen moved source',
        requestId: randomUUID(),
      },
      f.token
    );
    expect([403, 409]).toContain(refused.status);
    await server.stop();
    expect(bytes(join(f.dataRoot, 'workspaces', f.badId))).toEqual(before);
    await expect(
      runCli(
        ['inspect', '--data-root', f.dataRoot, '--workspace-id', f.badId, '--backup-id', backupId],
        () => {},
        { releaseIdentityPath }
      )
    ).resolves.toMatchObject({
      disposition: 'moved-out',
      currentRevision: committed.currentRevision,
      capture: { backupId, manifestDigest: committed.capture!.manifestDigest },
    });
  }, 120_000);
});

describe('D0 12:49Z recurring-history ruling / WM 182–188, 382, 431–432', () => {
  it('captures beside a pending scheduler admission without carrying its execution authority', async () => {
    const f = await recurringFixture();
    const report = await captureRecurring(f, 'backup');
    expect([
      ...report.capture!.interruptedTurnIds,
      ...report.capture!.unknownEffectTurnIds,
    ]).toContain(f.turnId);
    const graph = await recurringBundle(f);
    expect(graph.occurrences).toContainEqual(
      expect.objectContaining({
        originQueueEntryId: f.queueEntryId,
        originTurnId: f.turnId,
      })
    );
    expect(
      graph.occurrences.every((row) => !('queueEntryId' in row) && !('resolvedPayload' in row))
    ).toBe(true);
  }, 120_000);

  it.each(['restore', 'move-in'] as const)(
    '%s retains recurring history inert across the next real boot without starting an occurrence',
    async (command) => {
      const f = await recurringFixture();
      const prepared = await captureRecurring(f, command === 'restore' ? 'backup' : 'move');
      let targetRoot = f.dataRoot;
      let ownerId = f.ownerId;
      if (command === 'move-in') {
        await expect(
          runCli(
            [
              'move-out',
              '--data-root',
              f.dataRoot,
              '--workspace-id',
              f.badId,
              '--backup-id',
              f.backupId,
              '--bundle-root',
              f.bundleRoot,
              '--expected-revision',
              String(prepared.capture!.capturedRevision),
            ],
            () => {},
            f
          )
        ).resolves.toMatchObject({ disposition: 'moved-out' });
        targetRoot = join(f.commandRoot, 'target');
        cpSync(baseTemplate.demoOnlyRoot, targetRoot, { recursive: true });
        // The target is otherwise native and configured; its demo Workspace is an unrelated identity collision.
        // Remove only that fixture authority before admission and keep the real server/configuration owners.
        rmSync(join(targetRoot, 'workspaces', DEMO_WORKSPACE_ID), { recursive: true, force: true });
        const targetCore = openCoreDb(targetRoot);
        ownerId = ensureLocalUser(targetCore);
        targetCore.sqlite.close();
      }
      const argv =
        command === 'restore'
          ? [
              command,
              '--data-root',
              targetRoot,
              '--bundle-root',
              f.bundleRoot,
              '--workspace-id',
              f.badId,
              '--request-id',
              randomUUID(),
            ]
          : [
              command,
              '--data-root',
              targetRoot,
              '--bundle-root',
              f.bundleRoot,
              '--target-owner-id',
              ownerId,
              '--request-id',
              randomUUID(),
            ];
      await expect(runCli(argv, () => {}, f)).resolves.toMatchObject({
        disposition: command === 'restore' ? 'restored' : 'imported',
        workspaceId: f.badId,
      });
      const historyPath = join(
        targetRoot,
        'workspaces',
        f.badId,
        'imports/recurrence-history.json'
      );
      const history = readFileSync(historyPath, 'utf8');
      const graph = readRecurringPortableHistory(JSON.parse(history));
      expect(graph.schedules).toContainEqual(
        expect.objectContaining({ originScheduleId: f.scheduleId })
      );
      expect(graph.occurrences.length).toBeGreaterThan(0);
      expect(graph.expiredRanges.length).toBeGreaterThan(0);
      const before = schedulingState(targetRoot, f.badId);
      if (command === 'move-in') expect(before.scheduler_admission_entries).toEqual([]);
      else {
        // Existing source queue history may remain, but it cannot retain dispatch authority.
        const entries = before.scheduler_admission_entries as { status: string }[];
        expect(
          entries.every((entry) => ['cancelled', 'expired', 'denied'].includes(entry.status))
        ).toBe(true);
      }
      expect(before.scheduler_execution_attempts).toEqual([]);
      const core = openCoreDb(targetRoot);
      try {
        const schedules = new AutomationStore(core);
        expect(await schedules.collectScanCandidates(new Date().toISOString())).toEqual([]);
      } finally {
        core.sqlite.close();
      }
      const server = await boot(targetRoot);
      await server.stop();
      expect(schedulingState(targetRoot, f.badId)).toEqual(before);
      expect(readFileSync(historyPath, 'utf8')).toBe(history);
    },
    120_000
  );
});

/** Copies each retained SQLite directory before observing the target's crash transaction. */
function crashTargetState(dataRoot: string, workspaceId: string, requestId: string) {
  const observer = mkdtempSync(join(tmpdir(), 'd0-target-observer-'));
  try {
    const read = (path: string, name: string, query: (db: Database.Database) => unknown) => {
      const copy = join(observer, name);
      cpSync(dirname(path), copy, { recursive: true });
      const db = new Database(join(copy, basename(path)), { readonly: true, fileMustExist: true });
      try {
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        return query(db);
      } finally {
        db.close();
      }
    };
    const core = read(coreDbPath(dataRoot), 'core', (db) => ({
      admission: recoveryJournalFact(db, requestId, dataRoot),
      registry: db
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id=?')
        .all(workspaceId),
      members: db
        .prepare('SELECT * FROM workspace_members WHERE workspace_id=? ORDER BY user_id')
        .all(workspaceId),
      queued: db
        .prepare('SELECT * FROM scheduler_admission_entries WHERE workspace_id=?')
        .all(workspaceId),
      attempts: db
        .prepare('SELECT * FROM scheduler_execution_attempts WHERE workspace_id=?')
        .all(workspaceId),
    })) as {
      admission: { state: string; backup_id: string; candidate_ref: string; proof_json: string };
      registry: Record<string, unknown>[];
      members: Record<string, unknown>[];
      queued: unknown[];
      attempts: unknown[];
    };
    const final = join(dataRoot, 'workspaces', workspaceId);
    const placed = existsSync(final);
    const candidatePresent = existsSync(core.admission.candidate_ref);
    const workspaceRoot = placed ? final : core.admission.candidate_ref;
    const workspace = read(join(workspaceRoot, 'db/workspace.sqlite'), 'workspace', (db) => ({
      authority: db.prepare('SELECT * FROM control_workspaces WHERE id=?').get(workspaceId),
      turns: db.prepare('SELECT * FROM control_turns ORDER BY id').all(),
      calls: db.prepare('SELECT * FROM capability_calls ORDER BY call_id').all(),
      pending: db.prepare('SELECT * FROM pending_requests ORDER BY request_id').all(),
      audit: db.prepare('SELECT * FROM audit_events ORDER BY rowid').all(),
    })) as {
      authority: { record_json: string };
      turns: unknown[];
      calls: Record<string, unknown>[];
      pending: unknown[];
      audit: unknown[];
    };
    return { core, workspace, placed, candidatePresent };
  } finally {
    rmSync(observer, { recursive: true, force: true });
  }
}

const allTargetCrashPoints: readonly WorkspaceRecoveryBoundary[] = [
  'before-target-rename',
  'after-target-rename',
  'before-registration-commit',
  'after-registration-commit',
];

const targetCrashPoints: readonly WorkspaceRecoveryBoundary[] = [
  'before-target-rename',
  'before-registration-commit',
  'after-registration-commit',
];

/** Crashes the real admission call without running its catch/finally or an injected storage double. */
async function crashTargetAdmission(
  input: WorkspaceTargetRecoveryInput,
  workspaceId: string,
  point: WorkspaceRecoveryBoundary
) {
  // Observe the real transaction before and after its outer COMMIT. The process,
  // not a rejected publication promise, is lost while that native host is held.
  const nativePrelude = `
    const recoveryJournalFact = ${recoveryJournalFact.toString()};
    const { workerData } = require('node:worker_threads');
    const Database = require(workerData.databaseModule);
    const execute = Database.prototype.exec;
    const gate = workerData.registrationGate;
    Database.prototype.exec = function(sql) {
      if (!/^COMMIT$/i.test(sql) || this.name !== workerData.corePath ||
          Atomics.load(gate, 0) !== 1 || Atomics.load(gate, 1) !== 0)
        return execute.call(this, sql);
      const admission = recoveryJournalFact(this, workerData.admissionId, require('node:path').resolve(this.name,'../../..'), require('node:fs').readFileSync, require('node:crypto').createHash);
      // A posted request can wait behind another transaction. Only the actual
      // terminal tuple on this connection can identify its covering COMMIT.
      if (!admission || admission.state !== 'finished' ||
          admission.workspace_id !== workerData.workspaceId)
        return execute.call(this, sql);
      const result = JSON.parse(admission.proof_json).result;
      const registry = this.prepare(
        'SELECT owner_user_id, status FROM workspace_registry WHERE workspace_id=?'
      ).get(workerData.workspaceId);
      const members = this.prepare(
        "SELECT user_id FROM workspace_members WHERE workspace_id=? AND status='active' ORDER BY user_id"
      ).all(workerData.workspaceId).map(row => row.user_id);
      if (!this.inTransaction || this.pragma('synchronous', { simple: true }) !== 2 ||
          result.disposition !== 'imported' || result.workspaceId !== workerData.workspaceId ||
          registry?.owner_user_id !== workerData.ownerId || registry.status !== 'active' ||
          JSON.stringify(members) !== JSON.stringify(workerData.memberIds))
        throw new Error('Native registration COMMIT did not contain the complete MOVE tuple.');
      Atomics.store(gate, 1, 1);
      Atomics.wait(gate, 2, 0);
      const committed = execute.call(this, sql);
      if (this.inTransaction) throw new Error('Native registration COMMIT did not finish.');
      Atomics.store(gate, 3, 1);
      Atomics.wait(gate, 4, 0);
      return committed;
    };
  `;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import { writeSync } from 'node:fs';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { setImmediate as nextTurn } from 'node:timers/promises';
    const require = createRequire(import.meta.url);
    const threads = require('node:worker_threads');
    const RealWorker = threads.Worker;
    const input = ${JSON.stringify(input)};
    const workspaceId = ${JSON.stringify(workspaceId)};
    const corePath = ${JSON.stringify(coreDbPath(input.dataRoot))};
    const database = 'core:' + corePath;
    const point = ${JSON.stringify(point)};
    const visited = [];
    const workerErrors = [];
    const observeWorkerError = error => workerErrors.push({
      name: error.name, message: error.message, stack: error.stack,
    });
    let selectedWorker;
    let selectedId;
    let replied = false;
    threads.Worker = class extends RealWorker {
      constructor(filename, options) {
        const gate = new Int32Array(new SharedArrayBuffer(20));
        const entry = options?.eval ? String(filename) : 'import(' + JSON.stringify(String(filename)) + ');';
        // The source child passes --input-type=module to its real eval Worker.
        // A lexical require keeps this prelude valid with either entry mode.
        const wrapped = 'import("node:module").then(({ createRequire }) => { const require = createRequire(' +
          JSON.stringify(${JSON.stringify(import.meta.url)}) + ');' + ${JSON.stringify(nativePrelude)} + entry + '});';
        try {
          super(wrapped, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: require.resolve('better-sqlite3'),
            registrationGate: gate,
            corePath,
            admissionId: input.requestId,
            workspaceId,
            ownerId: input.targetOwnerId,
            memberIds: [...new Set([input.targetOwnerId,
              ...(input.memberMappings ?? []).map(pair => pair.targetAccountId)])].sort(),
          },
          });
        } catch (error) {
          observeWorkerError(error);
          throw error;
        }
        this.registrationGate = gate;
        this.unanswered = new Map();
        this.on('error', observeWorkerError);
        this.on('message', reply => {
          this.unanswered.delete(reply.id);
          if (this === selectedWorker && reply.id === selectedId) replied = true;
        });
      }
      postMessage(message, ...args) {
        if (message.operation === 'recovery-target-registration' &&
            message.database === database && message.input?.admissionId === input.requestId &&
            message.input?.workspaceId === workspaceId) {
          if (selectedWorker || [...this.unanswered.values()].some(value => value.database === database))
            throw new Error('Ambiguous native target registration request.');
          selectedWorker = this;
          selectedId = message.id;
          Atomics.store(this.registrationGate, 0, 1);
        }
        this.unanswered.set(message.id, message);
        return super.postMessage(message, ...args);
      }
    };
    syncBuiltinESMExports();
    const crash = boundary => {
      visited.push(boundary);
      if (boundary === point) {
        writeSync(1, JSON.stringify({ point, visited }));
        process.exit(73);
      }
    };
    try {
      const { admitWorkspaceBackup } = await import(${JSON.stringify(new URL('../storage/workspace-restore.ts', import.meta.url).href)});
      let outcome;
      const admission = admitWorkspaceBackup(input, {
        atBoundary(boundary) {
          if (boundary === 'before-target-rename' || boundary === 'after-target-rename') crash(boundary);
        },
      }).then(() => { outcome = { returnedWithoutCrash: true }; },
        error => { outcome = { code: error.code }; });
      let beforeObserved = false;
      while (!outcome) {
        const gate = selectedWorker?.registrationGate;
        if (replied) throw new Error('Native registration replied before its crash boundary.');
        if (gate && Atomics.load(gate, 1) === 1 && !beforeObserved) {
          beforeObserved = true;
          crash('before-registration-commit');
          Atomics.store(gate, 2, 1);
          Atomics.notify(gate, 2);
        }
        if (gate && Atomics.load(gate, 3) === 1) crash('after-registration-commit');
        await nextTurn();
      }
      await admission;
      writeSync(1, JSON.stringify({ ...outcome, visited, nativeRegistrationReached: beforeObserved, workerErrors }));
      process.exit(outcome.returnedWithoutCrash ? 74 : 75);
    } catch (error) {
      writeSync(1, JSON.stringify({ code: error.code, visited, workerErrors,
        instrumentError: { name: error.name, message: error.message, stack: error.stack } }));
      process.exit(75);
    }
  `,
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), VITEST: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + String(chunk)).slice(-8192);
    });
  let exited = false;
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      exited = true;
      resolve(code);
    });
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  deadline.unref();
  disposals.push(async () => {
    if (!exited) child.kill('SIGKILL');
    await done.catch(() => undefined);
    clearTimeout(deadline);
  });
  try {
    expect(await done, output).toBe(73);
    expect(JSON.parse(output)).toEqual({
      point,
      visited: allTargetCrashPoints.slice(0, allTargetCrashPoints.indexOf(point) + 1),
    });
  } finally {
    clearTimeout(deadline);
  }
}

describe('D0 RED-3 target crash boundaries / WM 434–441', () => {
  const expectedRelease = { version: 'v0.1.0-rc.11', buildId: '1'.repeat(40) };
  let source: Awaited<ReturnType<typeof fixture>>;
  let workspaceId: string;
  let backupId: string;
  let sharedBundleRoot: string;
  let releaseIdentityPath: string;
  let capture: WorkspaceRecoveryCliReport;
  let sealedBytes: Record<string, string>;
  let sourceState: ReturnType<typeof crashSourceState>;
  let targetTemplateRoot: string;
  let ownerId: string;
  let memberId: string;
  let credentialSecret: string;
  let siblingCall: string;

  beforeAll(async () => {
    const sourceRoot = mkdtempSync(join(tmpdir(), 'd0-target-crash-src-'));
    templateRoots.push(sourceRoot);
    cpSync(baseTemplate.registeredRoot, sourceRoot, { recursive: true });
    source = {
      dataRoot: sourceRoot,
      badId: baseTemplate.badId,
      goodId: baseTemplate.goodId,
      callId: baseTemplate.callId,
      token: baseTemplate.token,
      ownerId: baseTemplate.ownerId,
    };
    workspaceId = source.goodId;
    const sharedCommandRoot = mkdtempSync(join(tmpdir(), 'd0-target-crash-tpl-'));
    templateRoots.push(sharedCommandRoot);
    sharedBundleRoot = join(sharedCommandRoot, 'bundle');
    releaseIdentityPath = join(sharedCommandRoot, 'release-identity.json');
    writeFileSync(
      releaseIdentityPath,
      JSON.stringify({ releaseTag: expectedRelease.version, sourceCommit: expectedRelease.buildId })
    );
    backupId = allocateEntityId('wsbak');
    capture = await runCli(
      [
        'capture',
        '--source-data-root',
        source.dataRoot,
        '--workspace-id',
        workspaceId,
        '--expected-source-deployment-id',
        readDataRootLayoutMarker(source.dataRoot).deploymentId,
        '--bundle-root',
        sharedBundleRoot,
        '--purpose',
        'move',
        '--backup-id',
        backupId,
      ],
      () => {},
      { releaseIdentityPath }
    );
    await expect(
      moveOutWorkspace({
        dataRoot: source.dataRoot,
        workspaceId,
        backupId,
        bundleRoot: sharedBundleRoot,
        expectedRelease,
        expectedRevision: capture.capture!.capturedRevision,
      })
    ).resolves.toMatchObject({ disposition: 'moved-out' });
    sealedBytes = bytes(sharedBundleRoot);
    sourceState = crashSourceState({ ...source, badId: workspaceId }, backupId);

    targetTemplateRoot = join(sharedCommandRoot, 'target-template');
    cpSync(baseTemplate.demoOnlyRoot, targetTemplateRoot, { recursive: true });
    const core = openCoreDb(targetTemplateRoot);
    ownerId = ensureLocalUser(core);
    memberId = allocateEntityId('usr');
    core.sqlite
      .prepare(
        "INSERT INTO users (id,kind,display_name,email,email_verified,created_at,updated_at,status) VALUES (?,'human','Crash probe member',?,0,?,?,'active')"
      )
      .run(memberId, `${memberId}@example.invalid`, Date.now(), Date.now());
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId: DEMO_WORKSPACE_ID,
      ownerUserId: ownerId,
    });
    const credential = createOpenKitAccessTokenRecord(core, {
      ownerUserId: ownerId,
      scope: 'workspace',
      workspaceIds: [DEMO_WORKSPACE_ID, workspaceId],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    credentialSecret = credential.secret;
    core.sqlite.close();
    const sibling = openWorkspaceDb(targetTemplateRoot, DEMO_WORKSPACE_ID);
    siblingCall = allocateEntityId('cap');
    startCapabilityCall({
      workspaceDb: sibling,
      workspaceId: DEMO_WORKSPACE_ID,
      callId: siblingCall,
      authorityActor: { kind: 'user', id: ownerId },
      family: 'llm',
      operation: 'responses.create',
      capabilityId: 'llm.responses',
      requestId: randomUUID(),
      redactionClass: 'metadata-only',
    });
    sibling.sqlite.close();
    await shutdownControlStoreWorkerClient();
  }, 120_000);

  it.each(targetCrashPoints)(
    '%s: cold publication, isolated boot and explicit same-request finish',
    async (point) => {
      const commandRoot = mkdtempSync(join(tmpdir(), 'd0-target-crash-'));
      disposals.push(() => rmSync(commandRoot, { recursive: true, force: true }));
      const bundleRoot = join(commandRoot, 'bundle');
      cpSync(sharedBundleRoot, bundleRoot, { recursive: true });
      const targetRoot = join(commandRoot, 'target');
      cpSync(targetTemplateRoot, targetRoot, { recursive: true });
      const requestId = randomUUID();
      const input: WorkspaceTargetRecoveryInput = {
        command: 'move-in',
        dataRoot: targetRoot,
        bundleRoot,
        requestId,
        targetOwnerId: ownerId,
        memberMappings: [{ sourceAccountId: source.ownerId, targetAccountId: memberId }],
        expectedRelease,
      };
      await crashTargetAdmission(input, workspaceId, point);
      const placed = point !== 'before-target-rename';
      const committed = point === 'after-registration-commit';
      const cold = crashTargetState(targetRoot, workspaceId, requestId);
      expect.soft(cold.placed).toBe(placed);
      expect.soft(cold.candidatePresent).toBe(!placed);
      expect.soft(cold.core.admission).toMatchObject({
        state: committed ? 'finished' : 'prepared',
        backup_id: backupId,
      });
      const proof = JSON.parse(cold.core.admission.proof_json);
      expect
        .soft(proof.capture)
        .toMatchObject({ backupId, workspaceId, manifestDigest: capture.capture!.manifestDigest });
      expect
        .soft(proof.result)
        .toMatchObject({ disposition: committed ? 'imported' : 'quarantined', workspaceId });
      const expectedRegistry = [
        expect.objectContaining({
          workspace_id: workspaceId,
          owner_user_id: ownerId,
          status: 'active',
        }),
      ];
      const expectedMembers = [ownerId, memberId]
        .sort()
        .map((user_id) =>
          expect.objectContaining({ workspace_id: workspaceId, user_id, status: 'active' })
        );
      expect.soft(cold.core.registry).toEqual(committed ? expectedRegistry : []);
      expect.soft(cold.core.members).toEqual(committed ? expectedMembers : []);
      expect.soft(JSON.parse(cold.workspace.authority.record_json)).toMatchObject({
        id: workspaceId,
        importedFrom: {
          sourceWorkspaceId: workspaceId,
          sourceDeploymentId: capture.capture!.sourceDeploymentId,
          manifestDigest: capture.capture!.manifestDigest,
        },
      });
      expect
        .soft(cold.workspace.calls)
        .toEqual([expect.objectContaining({ call_id: source.callId, status: 'unknown' })]);
      expect.soft(cold.workspace.pending).toEqual([]);
      expect.soft(cold.core.queued).toEqual([]);
      expect.soft(cold.core.attempts).toEqual([]);
      expect.soft(bytes(bundleRoot)).toEqual(sealedBytes);

      const starting = boot(targetRoot);
      await expect.soft(starting).resolves.toMatchObject({ call: expect.any(Function) });
      const server = await starting.catch(() => undefined);
      if (server) {
        const healthy = await server.call(
          'thread.create',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            name: 'Healthy beside target crash',
            requestId: randomUUID(),
          },
          credentialSecret
        );
        expect.soft(healthy.status, await healthy.clone().text()).toBe(200);
        const affected = committed
          ? await server.call('thread.list', { workspaceId }, credentialSecret)
          : await server.call(
              'thread.create',
              { workspaceId, name: 'Must not publish unfinished target', requestId: randomUUID() },
              credentialSecret
            );
        expect
          .soft(committed ? [200] : [403, 409], await affected.clone().text())
          .toContain(affected.status);
        await server.stop();
        expect.soft(callStatus(targetRoot, DEMO_WORKSPACE_ID, siblingCall)).toBe('unknown');
      }
      expect.soft(crashTargetState(targetRoot, workspaceId, requestId)).toEqual(cold);
      expect.soft(bytes(bundleRoot)).toEqual(sealedBytes);
      expect
        .soft(crashSourceState({ ...source, badId: workspaceId }, backupId))
        .toEqual(sourceState);

      const selection = { kind: 'admission' as const, requestId };
      await expect
        .soft(
          runCli(
            [
              'inspect',
              '--data-root',
              targetRoot,
              '--workspace-id',
              workspaceId,
              '--request-id',
              requestId,
            ],
            () => {},
            { releaseIdentityPath }
          )
        )
        .resolves.toMatchObject({
          disposition: committed ? 'imported' : 'quarantined',
          workspaceId,
          selection,
          capture: { backupId, manifestDigest: capture.capture!.manifestDigest },
        });
      const recovering = finishWorkspaceRecovery({ dataRoot: targetRoot, workspaceId, selection });
      await expect.soft(recovering).resolves.toMatchObject({
        command: 'finish',
        disposition: 'imported',
        workspaceId,
        selection,
        nextAction: 'none',
        capture: { backupId, manifestDigest: capture.capture!.manifestDigest },
      });
      const recovered = await recovering.catch(() => undefined);
      // The required result assertion already failed; do not mask it with dependent retry errors.
      if (!recovered) return;
      const finished = crashTargetState(targetRoot, workspaceId, requestId);
      expect.soft(finished.core.admission.state).toBe('finished');
      expect.soft(finished.placed).toBe(true);
      expect.soft(finished.candidatePresent).toBe(false);
      expect.soft(finished.core.registry).toEqual(expectedRegistry);
      expect.soft(finished.core.members).toEqual(expectedMembers);
      expect.soft(finished.workspace).toEqual(cold.workspace);
      expect.soft(finished.core.queued).toEqual([]);
      expect.soft(finished.core.attempts).toEqual([]);
      const retry = await admitWorkspaceBackup(input);
      expect.soft(retry).toEqual(JSON.parse(finished.core.admission.proof_json).result);
      await expect
        .soft(finishWorkspaceRecovery({ dataRoot: targetRoot, workspaceId, selection }))
        .resolves.toEqual(recovered);
      expect.soft(crashTargetState(targetRoot, workspaceId, requestId)).toEqual(finished);
      expect.soft(bytes(bundleRoot)).toEqual(sealedBytes);
    },
    120_000
  );
});
