// openkit-test-platform: posix
/**
 * Proves docs/core/fault-tolerance.md "Continue committed work without replaying unknown effects"
 * and "Disposable Processes" (a new process adopts no child of its predecessor), and decision
 * convergence_d3_restart_interrupt_hold: a NanoCore restart interrupts unfinished work and holds it.
 *
 * Expected failure if that rule were absent (V-3): turn.read would not show interrupted, the
 * effected attempt would not stay closing with cause restart-interrupted, its run token would
 * stay active, and a second boot could adopt a Sandbox or Harness (resident counts or the
 * reserved binding would change). The no-effect attempt would not close not_accepted when the
 * admitted NanoHost reader proves it never started.
 *
 * The no-effect attempt is open, not_accepted, and has no operation. The admitted NanoHost file
 * has no backend session, Worker Control evidence, or runtime binding for it. That is the
 * pre-effect proof boot requires before a not_accepted close. An attempt with an operation,
 * or one whose proof cannot be read, stays closing with cause restart-interrupted.
 *
 * W-12: boot follows src/boot/v010-g-gb-doc-a-007-quarantine-boot.test.ts (spawn src/index.ts on a
 * seeded Core data root, then the App API). Setup uses the storage owners and test-support.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { getOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempts.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  mutateAdmittedTestNanoHost,
  readStoppedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  closeFixtureCore,
  insertRestartHoldRunToken,
  readRestartInterruptHoldFacts,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createWorkerStorageBinding,
  reserveWorkerStorageAttachment,
  type WorkerStorageLayout,
} from './worker-storage-binding-records.js';

const require = createRequire(import.meta.url);
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const tsxCli = require.resolve('tsx/cli');
const BOOT_DEADLINE_MS = 90_000;
const children: ChildProcess[] = [];
const roots: string[] = [];
const layout: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/tmp/openkit-bootstrap',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

describe('convergence_d3_restart_interrupt_hold', () => {
  afterEach(async () => {
    for (const child of children.splice(0)) await stopChild(child);
    await shutdownControlStoreWorkerClient();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('interrupts an effected attempt, holds its binding, and closes a proved no-effect attempt', async () => {
    const seeded = await seedHeldRoot();
    const server = await startServer(seeded.dataRoot);
    const turn = await operation(server.baseUrl, 'turn.read', {
      workspaceId: seeded.workspaceId,
      threadId: seeded.heldThreadId,
      turnId: seeded.heldTurnId,
    });
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(turn.body).toMatchObject({ id: seeded.heldTurnId, status: 'interrupted' });
    await stopChild(server.child);

    const afterFirst = await readRestartInterruptHoldFacts(seeded);
    expect(afterFirst.effected).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
      operationId: seeded.operationId,
      bindingRef: seeded.bindingRef,
    });
    expect(afterFirst.noEffect).toMatchObject({
      phase: 'closed',
      disposition: 'not_accepted',
      operationId: null,
      terminalCause: 'restart-before-effects',
    });
    expect(afterFirst.token).toMatchObject({ status: 'revoked' });
    expect(afterFirst.token.revokedAt).toEqual(expect.any(String));
    expect(afterFirst.binding).toEqual(seeded.binding);
    expect(afterFirst.residents).toEqual(seeded.residents);

    const again = await startServer(seeded.dataRoot);
    const replay = await operation(again.baseUrl, 'turn.read', {
      workspaceId: seeded.workspaceId,
      threadId: seeded.heldThreadId,
      turnId: seeded.heldTurnId,
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ id: seeded.heldTurnId, status: 'interrupted' });
    await stopChild(again.child);
    expect(await readRestartInterruptHoldFacts(seeded)).toEqual(afterFirst);
  }, 240_000);

  it('refuses a concurrent boot on the held root and settles only across a proved exit', async () => {
    // The predecessor boots on a root with no open attempts, so its own boot recovery has
    // nothing to settle. The unfinished work is written only afterwards, inside the live
    // root: exactly the rows a crash strands. While the predecessor owns the root the
    // attempt is unfinished — proved through the retained records, not the process — and
    // only the next boot may transition it.
    const infra = await seedHeldInfrastructure();
    // The binding snapshot is taken while the root is stopped: readStoppedTestNanoHost
    // checks only the parent's owner map, so a read through it is valid only when no
    // child owns the root. Both binding reads in this case happen stopped — here before
    // the first boot, and in the final facts after the successor stops.
    const bindingBefore = bindingSnapshot(
      await readStoppedTestNanoHost({ dataRoot: infra.dataRoot }, (sqlite) =>
        getWorkerStorageBinding({ sqlite }, { storageRef: infra.storageRef })
      )
    );
    expect(bindingBefore).not.toBeNull();
    const server = await startServer(infra.dataRoot);
    await insertHeldAttemptRows(infra, { now: () => new Date().toISOString() });

    // The live read is limited to the Core facts — attempt phase and token, plain
    // retained SELECTs that no owner channel mediates.
    const coreDb = createTestCoreDb(infra.dataRoot);
    try {
      const unfinished = requireSchedulerExecutionAttempt(coreDb, infra.effectedAttemptId);
      expect(unfinished).toMatchObject({
        phase: 'open',
        terminalCause: null,
        operationId: infra.operationId,
      });
      expect(getOpenKitAccessTokenRecord(coreDb, infra.tokenId)).toMatchObject({
        status: 'active',
      });
    } finally {
      closeFixtureCore(coreDb);
      await shutdownControlStoreWorkerClient();
    }

    // A second process on the same root while the predecessor lives never serves:
    // the instance lock is the production fence that makes settlement without the
    // predecessor impossible. A signal alone would prove no exit; this probe proves
    // the fence exists before the exit proof below.
    const concurrent = await probeConcurrentBoot(infra.dataRoot);
    expect(concurrent.refused, concurrent.output).toBe(true);

    // The predecessor exit is proved, not signalled: stopChildWithProof resolves only on
    // the exit event, and the proof carries the exit code or signal.
    const proof = await stopChildWithProof(server.child);
    expect(proof.exited).toBe(true);

    // Only now may settlement happen: the successor boot is the first recovery that
    // finds these rows, and it must interrupt the turn and hold the attempt.
    const successor = await startServer(infra.dataRoot);
    const settled = await operation(successor.baseUrl, 'turn.read', {
      workspaceId: infra.workspaceId,
      threadId: infra.heldThreadId,
      turnId: infra.heldTurnId,
    });
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect(settled.body).toMatchObject({ id: infra.heldTurnId, status: 'interrupted' });
    await stopChild(successor.child);
    const facts = await readRestartInterruptHoldFacts({
      dataRoot: infra.dataRoot,
      effectedAttemptId: infra.effectedAttemptId,
      noEffectAttemptId: infra.noEffectAttemptId,
      tokenId: infra.tokenId,
      storageRef: infra.storageRef,
    });
    expect(facts.effected).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
      bindingRef: infra.bindingRef,
    });
    expect(facts.binding).toEqual(bindingBefore);
  }, 240_000);

  it('keeps the interrupted turn, closing attempt and binding unchanged across maintenance', async () => {
    const seeded = await seedHeldRoot();
    // The binding and the persisted Sandbox and Harness rows compare only
    // stopped-to-stopped: both read channels are stopped-root helpers, valid with no
    // child owning the root. Boot must not create or rewrite resident rows, so the
    // whole set — binding plus resident counts — must be invariant from the stopped
    // seed to the stopped end of the case. This snapshot is taken before the first
    // boot; the comparison after the server stops at the end.
    const stoppedBefore = await readRestartInterruptHoldFacts({
      dataRoot: seeded.dataRoot,
      effectedAttemptId: seeded.effectedAttemptId,
      noEffectAttemptId: seeded.noEffectAttemptId,
      tokenId: seeded.tokenId,
      storageRef: seeded.storageRef,
    });
    expect(stoppedBefore.binding).not.toBeNull();
    const server = await startServer(seeded.dataRoot);

    // Settlement happened at boot, before listen. The maintenance comparison for the
    // Core facts runs live-to-live: attempt phase and token are plain retained SELECTs
    // that no owner channel mediates, so a live read is valid for them.
    const factsBefore = await readLiveCoreFacts(seeded);
    expect(factsBefore.effected).toMatchObject({
      phase: 'closing',
      terminalCause: 'restart-interrupted',
    });

    // Scheduler attempt maintenance ticks every 30 seconds in the production entry point.
    // A blind wait cannot prove the pass ran: with the timer disabled the same comparison
    // would still pass. The positive observation is a control attempt injected into the
    // live root — open, preparation-expired, never effectual — which only a maintenance
    // pass can transition (scheduler-restart-recovery.ts preparation-deadline close).
    // Boot does not hold every open attempt: it closes an admitted attempt whose absence
    // of effects is proved and holds the rest — but either way it settles at boot, before
    // the control row exists, so a post-listen transition can only come from maintenance.
    // Once the control closes, the pass has happened; the held records must then be
    // byte-identical, because maintenance never inspects or cancels a held attempt.
    const control = await injectLiveControlAttempt(seeded);
    const closed = await waitForLiveAttemptClosed(seeded.dataRoot, control.attemptId, 70_000);
    expect(closed.terminalCause).toBe('preparation-deadline');

    const turn = await operation(server.baseUrl, 'turn.read', {
      workspaceId: seeded.workspaceId,
      threadId: seeded.heldThreadId,
      turnId: seeded.heldTurnId,
    });
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(turn.body).toMatchObject({ id: seeded.heldTurnId, status: 'interrupted' });
    expect(await readLiveCoreFacts(seeded)).toEqual(factsBefore);
    await stopChild(server.child);
    // Stopped-to-stopped: the binding must be byte-identical, and the resident check
    // observes exactly per-table row counts of the Sandbox and Harness tables across
    // boot and maintenance. A row appearing or vanishing fails the comparison; a
    // rewrite that keeps the counts is not detected.
    const stoppedAfter = await readRestartInterruptHoldFacts({
      dataRoot: seeded.dataRoot,
      effectedAttemptId: seeded.effectedAttemptId,
      noEffectAttemptId: seeded.noEffectAttemptId,
      tokenId: seeded.tokenId,
      storageRef: seeded.storageRef,
    });
    expect(stoppedAfter.binding).toEqual(stoppedBefore.binding);
    expect(stoppedAfter.residents).toEqual(stoppedBefore.residents);
  }, 240_000);
});

interface HeldInfra {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly heldThreadId: string;
  readonly heldTurnId: string;
  readonly quietThreadId: string;
  readonly noEffectTurnId: string;
  readonly controlThreadId: string;
  readonly controlTurnId: string;
  readonly launchId: string;
  readonly bindingRef: string;
  readonly operationId: string;
  readonly tokenId: string;
  readonly effectedAttemptId: string;
  readonly noEffectAttemptId: string;
  readonly storageRef: string;
}

/**
 * Reads the restart-hold Core facts — attempt phases and token — through plain retained
 * SELECTs. Valid on a live root: no owner channel mediates these reads. The binding is
 * deliberately absent here; it compares only through stopped-root snapshots.
 */
async function readLiveCoreFacts(seeded: {
  readonly dataRoot: string;
  readonly effectedAttemptId: string;
  readonly noEffectAttemptId: string;
  readonly tokenId: string;
}) {
  const coreDb = createTestCoreDb(seeded.dataRoot);
  try {
    const effected = requireSchedulerExecutionAttempt(coreDb, seeded.effectedAttemptId);
    const noEffect = requireSchedulerExecutionAttempt(coreDb, seeded.noEffectAttemptId);
    const token = getOpenKitAccessTokenRecord(coreDb, seeded.tokenId);
    if (!token) throw new Error('Restart-hold run token is missing.');
    return {
      effected: {
        phase: effected.phase,
        terminalCause: effected.terminalCause,
        operationId: effected.operationId,
        bindingRef: effected.bindingRef,
      },
      noEffect: {
        phase: noEffect.phase,
        disposition: noEffect.disposition,
        operationId: noEffect.operationId,
        terminalCause: noEffect.terminalCause,
      },
      token: { status: token.status, revokedAt: token.revokedAt },
    };
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
}

/** The three binding fields the restart must not rewrite, in the helper's comparison shape. */
function bindingSnapshot(
  binding: {
    readonly state: string;
    readonly revision: number;
    readonly attachmentGeneration: number;
  } | null
) {
  return binding
    ? {
        state: binding.state,
        revision: binding.revision,
        attachmentGeneration: binding.attachmentGeneration,
      }
    : null;
}

/**
 * Seeds the root with the Workspace, Threads, Turns, storage binding and residents a held
 * restart needs — everything except the execution attempts and the run token, which
 * insertHeldAttemptRows adds either before the first boot or inside a live root.
 */
async function seedHeldInfrastructure(): Promise<HeldInfra> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restart-hold-'));
  roots.push(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const userId = ensureLocalUser(coreDb);
  const workspace = await store.createWorkspace('Held unfinished work');
  const workspaceId = workspace.id;
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  const heldThread = await store.createThread(workspaceId, 'Held unfinished work');
  const heldTurnId = allocateEntityId('tu');
  await store.createTurn(
    workspaceId,
    heldThread.id,
    'Unfinished effected work',
    { kind: 'user', id: userId },
    null,
    { turnId: heldTurnId }
  );
  const quietThread = await store.createThread(workspaceId, 'No-effect work');
  const controlThread = await store.createThread(workspaceId, 'Maintenance control work');
  const controlTurnId = allocateEntityId('tu');
  await store.createTurn(
    workspaceId,
    controlThread.id,
    'Maintenance control preparation',
    { kind: 'user', id: userId },
    null,
    { turnId: controlTurnId }
  );
  const launchId = testEntityId('launch', 'restart-hold');
  const bindingRef = `binding_${heldTurnId}`;
  const operationId = `operation_${heldTurnId}`;
  const noEffectTurnId = allocateEntityId('tu');
  const effectedAttemptId = allocateEntityId('attempt');
  const noEffectAttemptId = allocateEntityId('attempt');
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const reserved = await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    const created = createWorkerStorageBinding(
      { sqlite },
      {
        deploymentId: target.deploymentId,
        layout,
        runtimeTargetId: target.targetId,
        workspaceId,
      }
    );
    return reserveWorkerStorageAttachment(
      { sqlite },
      {
        launchId,
        authorizeContributor: () => true,
        expectedRevision: created.revision,
        layout,
        purpose: 'work',
        responsibleUserId: userId,
        runtimeTargetId: target.targetId,
        sandboxBindingRef: bindingRef,
        threadId: heldThread.id,
        workspaceId,
        storageRef: created.storageRef,
      }
    );
  });
  closeFixtureCore(coreDb);
  await shutdownControlStoreWorkerClient();
  return {
    dataRoot,
    workspaceId,
    ownerUserId: userId,
    heldThreadId: heldThread.id,
    heldTurnId,
    quietThreadId: quietThread.id,
    noEffectTurnId,
    controlThreadId: controlThread.id,
    controlTurnId,
    launchId,
    bindingRef,
    operationId,
    tokenId: testEntityId('tok', 'restart-hold'),
    effectedAttemptId,
    noEffectAttemptId,
    storageRef: reserved.storageRef,
  };
}

/**
 * Writes the two execution attempts and the run token through a fresh Core connection.
 * Safe inside a live root: the connection waits out the server writer through the sqlite
 * busy timeout, and the rows are exactly what a crash leaves behind.
 */
async function insertHeldAttemptRows(
  infra: HeldInfra,
  input: { readonly now: () => string }
): Promise<void> {
  const coreDb = createTestCoreDb(infra.dataRoot);
  try {
    recordTestExecutionAttempt(coreDb, {
      entry: admission(coreDb, infra.workspaceId, 'held', infra.heldThreadId, infra.heldTurnId),
      attemptId: infra.effectedAttemptId,
      launchId: infra.launchId,
      inputRef: `aepsnap_${infra.heldTurnId}_${infra.launchId}`,
      bindingRef: infra.bindingRef,
      now: input.now,
      operationId: infra.operationId,
    });
    recordTestExecutionAttempt(coreDb, {
      entry: admission(
        coreDb,
        infra.workspaceId,
        'none',
        infra.quietThreadId,
        infra.noEffectTurnId
      ),
      attemptId: infra.noEffectAttemptId,
      launchId: testEntityId('launch', 'restart-hold-none'),
      inputRef: `aepsnap_${infra.noEffectTurnId}_none`,
      bindingRef: `binding_${infra.noEffectTurnId}`,
      now: input.now,
    });
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
  await insertRestartHoldRunToken(infra.dataRoot, {
    tokenId: infra.tokenId,
    tokenHash: `sha256:${'ab'.repeat(32)}`,
    expiresAt: '2099-01-01T00:00:00.000Z',
    issuedAt: input.now(),
    ownerUserId: infra.ownerUserId,
    scope: 'workspace',
    workspaceIds: [],
    issuerRef: { kind: 'user', id: infra.ownerUserId },
    runSubject: {
      kind: 'automation',
      id: testEntityId('auto', 'restart-hold'),
      responsibleUserId: infra.ownerUserId,
      grants: [],
      lineage: {
        workspaceId: infra.workspaceId,
        threadId: infra.heldThreadId,
        turnId: infra.heldTurnId,
        launchId: infra.launchId,
        packageSnapshotId: `aepsnap_${infra.heldTurnId}_${infra.launchId}`,
      },
      attemptId: infra.effectedAttemptId,
      planId: 'plan_restart_hold',
      grantId: 'grant_restart_hold',
      referenceId: 'reference_restart_hold',
      materialVersion: 1,
      receiptId: 'receipt_restart_hold',
    },
  });
}

async function seedHeldRoot() {
  const infra = await seedHeldInfrastructure();
  await insertHeldAttemptRows(infra, { now: () => '2026-07-05T00:00:02.000Z' });
  const persisted = await readRestartInterruptHoldFacts({
    dataRoot: infra.dataRoot,
    effectedAttemptId: infra.effectedAttemptId,
    noEffectAttemptId: infra.noEffectAttemptId,
    tokenId: infra.tokenId,
    storageRef: infra.storageRef,
  });
  return {
    ...infra,
    binding: persisted.binding,
    residents: persisted.residents,
  };
}

function admission(
  coreDb: CoreDb,
  workspaceId: string,
  suffix: string,
  threadId: string,
  turnId: string
) {
  return createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ensureLocalUser(coreDb) },
    queueEntryId: `queue_restart_hold_${suffix}`,
    requestId: `request_restart_hold_${suffix}`,
    requestedAgentId: 'agent_codex_host',
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, `Recover ${suffix}`),
    workspaceId,
    now: () => '2026-07-05T00:00:01.000Z',
  });
}

/**
 * Writes the maintenance control attempt into the live root through a second Core
 * connection: open, preparation-expired, never submitted and never effectual. Only a
 * scheduler maintenance pass can transition it — the boot recovery path runs once at
 * boot, before the row exists.
 */
async function injectLiveControlAttempt(
  seeded: Awaited<ReturnType<typeof seedHeldRoot>>
): Promise<{ readonly attemptId: string }> {
  const coreDb = createTestCoreDb(seeded.dataRoot);
  try {
    const attempt = recordTestExecutionAttempt(coreDb, {
      entry: admission(
        coreDb,
        seeded.workspaceId,
        'control',
        seeded.controlThreadId,
        seeded.controlTurnId
      ),
      attemptId: allocateEntityId('attempt'),
      launchId: testEntityId('launch', 'restart-hold-control'),
      inputRef: `aepsnap_${seeded.controlTurnId}_control`,
      bindingRef: `binding_${seeded.controlTurnId}`,
      now: () => '2026-07-05T00:00:02.000Z',
    });
    return { attemptId: attempt.attemptId };
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
}

/**
 * Polls the retained attempt row until the maintenance pass closes it or the bounded wait
 * elapses. A missing close means the pass never ran — the positive observation fails.
 */
async function waitForLiveAttemptClosed(dataRoot: string, attemptId: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last: { phase: string; terminalCause: string | null } | undefined;
  const coreDb = createTestCoreDb(dataRoot);
  try {
    while (Date.now() < deadline) {
      const record = requireSchedulerExecutionAttempt(coreDb, attemptId);
      last = { phase: record.phase, terminalCause: record.terminalCause };
      if (record.phase === 'closed') return record;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1_500);
        timer.unref?.();
      });
    }
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
  throw new Error(
    `control attempt not closed within ${timeoutMs} ms — no maintenance pass ran; last=${JSON.stringify(last)}`
  );
}

async function startServer(dataRoot: string): Promise<{
  baseUrl: string;
  child: ChildProcess;
}> {
  const port = await findOpenPort();
  const child = spawnServer(dataRoot, port);
  const output = capture(child);
  try {
    await waitFor(child, output, /App server is running on http:\/\//);
  } catch (error) {
    throw new Error(
      `Expected the server to boot.\n${output()}\n${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  return { baseUrl: `http://127.0.0.1:${port}`, child };
}

function spawnServer(dataRoot: string, port: number): ChildProcess {
  const env = { ...process.env };
  delete env.VITEST;
  delete env.BETTER_AUTH_SECRET;
  env.OPENKIT_CORE_MODE = 'local';
  env.OPENKIT_BIND_HOST = '127.0.0.1';
  env.OPENKIT_DATA_ROOT = dataRoot;
  env.PORT = String(port);
  const child = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
    cwd: appRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function capture(child: ChildProcess): () => string {
  let text = '';
  const append = (chunk: Buffer | string) => {
    text = `${text}${chunk}`.slice(-24_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => text;
}

function waitFor(child: ChildProcess, output: () => string, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(BOOT_DEADLINE_MS);
    const finish = (error?: Error) => {
      deadline.removeEventListener('abort', onAbort);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onData = () => {
      if (pattern.test(output())) finish();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`server exited code=${code ?? 'null'} signal=${signal ?? 'null'}`));
    };
    const onAbort = () => {
      finish(new Error('boot deadline elapsed before the server reported its listener'));
    };
    deadline.addEventListener('abort', onAbort);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', onExit);
    onData();
  });
}

function findOpenPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('expected a TCP port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function operation(
  baseUrl: string,
  id: string,
  body: Record<string, unknown>
): Promise<{ body: unknown; status: number }> {
  const response = await fetch(`${baseUrl}/api/app/operations/${id}`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = { raw: text };
  }
  return { body: parsed, status: response.status };
}

async function probeConcurrentBoot(dataRoot: string): Promise<{
  output: string;
  refused: boolean;
}> {
  const port = await findOpenPort();
  const child = spawnServer(dataRoot, port);
  const output = capture(child);
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      const deadline = AbortSignal.timeout(45_000);
      deadline.addEventListener('abort', () => resolve({ code: null, signal: null }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    }
  );
  if (exit.code === null && exit.signal === null) {
    // The probe never exited: it may be serving or hung — either way the fence failed.
    await stopChild(child);
    return { output: output(), refused: false };
  }
  const served = /App server is running on http:\/\//.test(output());
  return { output: output(), refused: !served };
}

async function stopChildWithProof(child: ChildProcess): Promise<{ exited: boolean }> {
  if (child.exitCode !== null || child.signalCode !== null) return { exited: true };
  await stopChild(child);
  return { exited: child.exitCode !== null || child.signalCode !== null };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      AbortSignal.timeout(5_000).addEventListener('abort', () => resolve(false));
    }),
  ]);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}
