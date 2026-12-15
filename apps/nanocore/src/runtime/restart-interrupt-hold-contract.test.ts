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
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { mutateAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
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
});

async function seedHeldRoot() {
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
  const launchId = testEntityId('launch', 'restart-hold');
  const bindingRef = `binding_${heldTurnId}`;
  const operationId = `operation_${heldTurnId}`;
  const now = () => '2026-07-05T00:00:02.000Z';
  const effected = recordTestExecutionAttempt(coreDb, {
    entry: admission(coreDb, workspaceId, 'held', heldThread.id, heldTurnId),
    attemptId: allocateEntityId('attempt'),
    launchId,
    inputRef: `aepsnap_${heldTurnId}_${launchId}`,
    bindingRef,
    now,
    operationId,
  });
  const noEffectTurnId = allocateEntityId('tu');
  const noEffect = recordTestExecutionAttempt(coreDb, {
    entry: admission(coreDb, workspaceId, 'none', quietThread.id, noEffectTurnId),
    attemptId: allocateEntityId('attempt'),
    launchId: testEntityId('launch', 'restart-hold-none'),
    inputRef: `aepsnap_${noEffectTurnId}_none`,
    bindingRef: `binding_${noEffectTurnId}`,
    now,
  });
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
  const tokenId = testEntityId('tok', 'restart-hold');
  closeFixtureCore(coreDb);
  await shutdownControlStoreWorkerClient();
  await insertRestartHoldRunToken(dataRoot, {
    tokenId,
    tokenHash: `sha256:${'ab'.repeat(32)}`,
    expiresAt: '2099-01-01T00:00:00.000Z',
    issuedAt: '2026-07-05T00:00:00.000Z',
    ownerUserId: userId,
    scope: 'workspace',
    workspaceIds: [],
    issuerRef: { kind: 'user', id: userId },
    runSubject: {
      kind: 'automation',
      id: testEntityId('auto', 'restart-hold'),
      responsibleUserId: userId,
      grants: [],
      lineage: {
        workspaceId,
        threadId: heldThread.id,
        turnId: heldTurnId,
        launchId,
        packageSnapshotId: effected.inputRef!,
      },
      attemptId: effected.attemptId,
      planId: 'plan_restart_hold',
      grantId: 'grant_restart_hold',
      referenceId: 'reference_restart_hold',
      materialVersion: 1,
      receiptId: 'receipt_restart_hold',
    },
  });
  const persisted = await readRestartInterruptHoldFacts({
    dataRoot,
    effectedAttemptId: effected.attemptId,
    noEffectAttemptId: noEffect.attemptId,
    tokenId,
    storageRef: reserved.storageRef,
  });
  return {
    dataRoot,
    heldThreadId: heldThread.id,
    heldTurnId,
    operationId,
    bindingRef,
    workspaceId,
    effectedAttemptId: effected.attemptId,
    noEffectAttemptId: noEffect.attemptId,
    tokenId,
    storageRef: reserved.storageRef,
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
