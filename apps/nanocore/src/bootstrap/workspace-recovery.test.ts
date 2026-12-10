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
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from '../runtime/nanohost-compatibility.js';
import { nanoHostBackendSessionId } from '../runtime/nanohost-effect-identity.js';
import {
  createNanoHostHarnessRuntime,
  deriveNanoHostAgentSessionCompatibilityKey,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb, openCoreReadDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from '../storage/fs-layout.js';
import { NanoHostWorkerRecoveryState } from '../storage/nanohost-recovery-codecs.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import {
  RECURRING_PORTABLE_PATHS,
  readRecurringPortableFiles,
} from '../storage/recurring-portable-history.js';
import { WORKSPACE_BACKUP_DATABASE_FORMATS } from '../storage/workspace-backup.js';
import { withVerifiedWorkspaceBackupBundle } from '../storage/workspace-backup-bundle.js';
import { archiveWorkspace } from '../storage/workspace-lifecycle.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from '../storage/workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from '../storage/workspace-recovery-error.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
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
        const originPhysicalEpoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
        const sandboxBindingRef = 'original-boot-binding';
        const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(pkg);
        const harnessCompatibilityKey = nanoHostHarnessCompatibilityKey(pkg);
        const adapterId = pkg.control.adapter.targetRuntime;
        const adapterVersion = pkg.agent.runtimeVersion;
        const harnessInstanceId = 'fixture-harness';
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
          sandboxRuntimeId: testEntityId('sbxi', 'original-boot-sandbox'),
          sandboxIntegrationBindingRef: 'original-boot-integration',
          imageDigest: `sha256:${'f'.repeat(64)}`,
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
          const owner = { sqlite };
          const layout = {
            family: 'openkit-worker',
            version: '1',
            uid: 1000,
            gid: 1000,
            workingDirectory: '/workspace',
            platform: { architecture: 'amd64', os: 'linux' },
            targets: [{ target: '/workspace' }],
          } as const;
          const common = {
            deploymentId,
            layout,
            runtimeTargetId,
            workspaceId: pkg.scope.workspaceId,
            now,
          };
          const association = createWorkerStorageBinding(owner, common);
          const reserved = reserveWorkerStorageAttachment(owner, {
            ...common,
            expectedRevision: association.revision,
            storageRef: association.storageRef,
            agentSessionId: pkg.scope.agentSessionId,
            threadId: pkg.scope.threadId,
            responsibleUserId: actor.id,
            purpose: 'work',
            authorizeContributor: (contributor) => contributor.responsibleUserId === actor.id,
          });
          activateWorkerStorageAttachment(owner, {
            attachmentGeneration: reserved.attachmentGeneration,
            expectedRevision: reserved.revision,
            storageRef: reserved.storageRef,
            sandboxBindingRef,
            targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
            now,
          });
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET backend_session_id=?, staging_directory_ref=?, backend_lineage_json=?, worker_recovery_json=? WHERE attempt_id=?'
            )
            .run(
              nanoHostBackendSessionId(
                testEntityId('sbxi', 'original-boot-sandbox'),
                pkg.snapshotId
              ),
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
            // The original reconnect window elapses. A different physical Epoch has no
            // predecessor fence, so maintenance may close the lease and must retain its hold.
            const fixtureWriter = new Database(nativePath, { fileMustExist: true });
            try {
              fixtureWriter
                .prepare(`UPDATE nanohost_runtime_targets SET
                physical_epoch=?, connection_generation=connection_generation+1,
                ready=1, fresh_empty=1, predecessor_fenced=0`)
                .run(testEntityId('hepoch', 'unfenced-boot-successor'));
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
    '%s keeps its recurring bundle exact and starts no imported occurrence on the next boot',
    async (command) => {
      const f = await recurringFixture();
      const prepared = await captureRecurring(f, command === 'restore' ? 'backup' : 'move');
      const targetRoot = join(f.commandRoot, 'target');
      cpSync(baseTemplate.demoOnlyRoot, targetRoot, { recursive: true });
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
        // The fresh target keeps its real deployment owners without a duplicate Workspace.
        rmSync(join(targetRoot, 'workspaces', DEMO_WORKSPACE_ID), { recursive: true, force: true });
      }
      const core = openCoreDb(targetRoot);
      let ownerId: string;
      try {
        ownerId = ensureLocalUser(core);
        if (command === 'restore') {
          await openAdmittedTestNanoHost(core);
          recordWorkspaceOwnerMembership({
            coreDb: core,
            workspaceId: f.badId,
            ownerUserId: ownerId,
          });
          await expect(
            archiveWorkspace(
              { coreDb: core, workspaceId: f.badId, store: new FsStore({ dataRoot: targetRoot }) },
              { kind: 'local', userId: ownerId },
              false
            )
          ).resolves.toMatchObject({ state: 'archived' });
        }
      } finally {
        core.sqlite.close();
        await shutdownControlStoreWorkerClient();
      }
      const graph = await recurringBundle(f);
      expect(graph.schedules).toContainEqual(
        expect.objectContaining({ originScheduleId: f.scheduleId })
      );
      const sealed = bytes(f.bundleRoot);
      const before = schedulingState(targetRoot, f.badId);
      const predecessor = command === 'restore' ? workspaceDbPath(targetRoot, f.badId) : undefined;
      const predecessorBytes = predecessor ? readFileSync(predecessor) : undefined;
      const requestId = randomUUID();
      const argv = [
        command,
        '--data-root',
        targetRoot,
        '--bundle-root',
        f.bundleRoot,
        '--request-id',
        requestId,
        ...(command === 'restore' ? ['--workspace-id', f.badId] : ['--target-owner-id', ownerId]),
      ];
      await expect(runCli(argv, () => {}, f)).rejects.toMatchObject(
        command === 'restore'
          ? { code: 'safety-unproved', message: expect.stringContaining('workspace.unarchive') }
          : {
              code: 'recovery-required',
              message: expect.stringContaining('openkit-restore workspace abandon'),
            }
      );
      expect(before.scheduler_admission_entries).toEqual([]);
      expect(before.scheduler_execution_attempts).toEqual([]);
      expect(schedulingState(targetRoot, f.badId)).toEqual(before);
      if (predecessor) {
        expect(workspaceDbPath(targetRoot, f.badId)).toBe(predecessor);
        expect(readFileSync(predecessor)).toEqual(predecessorBytes);
      }
      expect(
        existsSync(join(targetRoot, 'workspaces', f.badId, 'imports/recurrence-history.json'))
      ).toBe(false);
      const server = await boot(targetRoot);
      await server.stop();
      expect(schedulingState(targetRoot, f.badId)).toEqual(before);
      expect(bytes(f.bundleRoot)).toEqual(sealed);
    },
    120_000
  );
});
