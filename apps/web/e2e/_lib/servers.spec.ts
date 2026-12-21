// openkit-test-platform: posix

import childProcess, { type ChildProcess, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  promises as fsPromises,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { StartTaskModeResponseSchema } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { postWhenCaptureAllows } from './capture-fence.js';
import { readFixtureNanoHost, syntheticSchedulerEpoch } from './demo-data.js';
import { assertNanoCoreBuilt, assertRetrievalKernel, startIsolatedWebStack } from './servers.js';

const SYNTHETIC_LOCAL_EPOCH = syntheticSchedulerEpoch(1);

/**
 * Retains actual startup children when a marker or assertion fails before PID observation.
 *
 * @returns Emergency teardown for the single fixture running in this worker.
 */
function captureStartupChildren() {
  const originalSpawn = childProcess.spawn;
  const originalKill = process.kill;
  const children: { child: ChildProcess; detached: boolean }[] = [];
  let stopping = false;
  /** Kills only the captured child or its explicitly detached process group. */
  const kill = ({ child, detached }: (typeof children)[number]) => {
    if (child.pid === undefined || child.pid <= 0) return;
    try {
      if (detached) originalKill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  childProcess.spawn = ((...args: Parameters<typeof childProcess.spawn>) => {
    const child = originalSpawn(...args);
    const owned = { child, detached: args[2]?.detached === true };
    children.push(owned);
    if (stopping) kill(owned);
    return child;
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();

  return async (startup: Promise<unknown>) => {
    stopping = true;
    try {
      for (const owned of children) kill(owned);
      // A failed assertion must not wait for readiness before terminating its children.
      // Keep interception active so a concurrent late startup spawn is also terminated.
      await startup.catch(() => {});
      await Promise.all(
        children.map(({ child }) =>
          child.pid === undefined || child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => child.once('exit', () => resolve()))
        )
      );
    } finally {
      childProcess.spawn = originalSpawn;
      syncBuiltinESMExports();
    }
  };
}

test('reaps fixture children after an assertion fails before startup settles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-assertion-cleanup-'));
  const marker = join(root, 'descendant.json');
  const stopChildren = captureStartupChildren();
  const originalKill = process.kill;
  const descendantSource = `
require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid }));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`;
  const leader = childProcess.spawn(
    process.execPath,
    [
      '-e',
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: 'ignore' }
  );
  const startup = new Promise<void>((resolve) => leader.once('exit', () => resolve()));
  let descendantPid: number | undefined;
  let scenario: Promise<unknown> | undefined;
  /** Reports actual PID disappearance; permission failures remain test failures. */
  const gone = (pid: number) => {
    try {
      originalKill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
  };

  try {
    await expect
      .poll(() => {
        descendantPid = readPublishedPid(marker, 'pid');
        return descendantPid;
      })
      .toBeDefined();
    expect(leader.pid).toBeGreaterThan(0);
    scenario = (async () => {
      try {
        expect('fixture assertion sentinel').toBe('startup ready');
      } finally {
        await stopChildren(startup);
      }
    })().catch((error: unknown) => error);
    await expect
      .poll(
        () => ({
          leaderGone: gone(leader.pid!),
          descendantGone: gone(descendantPid!),
        }),
        { message: 'Emergency teardown must not wait for startup settlement.' }
      )
      .toEqual({
        leaderGone: true,
        descendantGone: true,
      });
    expect(await scenario).toBeInstanceOf(Error);
    expect(((await scenario) as Error).message).toContain('fixture assertion sentinel');
  } finally {
    // This outer guard also reaps a red run whose emergency teardown never reached its signal.
    if (leader.pid !== undefined && leader.pid > 0) {
      try {
        originalKill(-leader.pid, 'SIGKILL');
      } catch {}
    }
    await stopChildren(startup);
    await scenario;
    await expect
      .poll(() => ({
        leaderGone: gone(leader.pid!),
        descendantGone: descendantPid === undefined || gone(descendantPid),
      }))
      .toEqual({ leaderGone: true, descendantGone: true });
    rmSync(root, { force: true, recursive: true });
  }
});

/**
 * Reads only positive integer PIDs so an unpublished marker cannot become kill(0) in cleanup.
 *
 * @param path Plain PID marker or JSON lock/descendant marker path.
 * @param field PID field for JSON files; omitted for a plain decimal marker.
 * @returns Validated PID, or undefined while publication is missing, incomplete, or invalid.
 */
function readPublishedPid(path: string, field?: string): number | undefined {
  try {
    const content = readFileSync(path, 'utf8').trim();
    let candidate: unknown;
    if (field === undefined) {
      if (!/^\d+$/.test(content)) return undefined;
      candidate = Number(content);
    } else {
      const record = JSON.parse(content);
      if (record === null || typeof record !== 'object') return undefined;
      candidate = record[field];
    }
    return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0
      ? candidate
      : undefined;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
    ) {
      return undefined;
    }
    throw error;
  }
}

test('keeps polling an empty PID marker until a positive PID is published', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-pid-marker-'));
  const marker = join(root, 'web.pid');
  try {
    writeFileSync(marker, '');
    expect(readPublishedPid(marker)).toBeUndefined();
    writeFileSync(marker, '12345');
    expect(readPublishedPid(marker)).toBe(12345);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('keeps polling invalid PID markers', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-invalid-pid-'));
  const marker = join(root, 'web.pid');
  try {
    expect(readPublishedPid(marker)).toBeUndefined();
    for (const content of [
      ' ',
      '0',
      '-0',
      '-1',
      '12x',
      '1.5',
      'NaN',
      'Infinity',
      '1e3',
      '9007199254740992',
    ]) {
      writeFileSync(marker, content);
      expect(readPublishedPid(marker), content).toBeUndefined();
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('keeps polling incomplete or non-positive JSON PID fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-json-pid-'));
  const marker = join(root, 'process.json');
  try {
    for (const content of ['', '{"pid":', 'null', '{}']) {
      writeFileSync(marker, content);
      expect(readPublishedPid(marker, 'pid'), content).toBeUndefined();
    }
    for (const field of ['pid', 'descendantPid', 'leaderPid']) {
      for (const value of [0, -1, 1.5, '12345', null, 9007199254740992]) {
        writeFileSync(marker, JSON.stringify({ [field]: value }));
        expect(readPublishedPid(marker, field), `${field}: ${value}`).toBeUndefined();
      }
      writeFileSync(marker, JSON.stringify({ [field]: 12345 }));
      expect(readPublishedPid(marker, field)).toBe(12345);
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

/** Runs git inside one disposable checkout fixture. */
function gitIn(root: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=Build Identity Fixture',
      '-c',
      'user.email=build-identity@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: root, encoding: 'utf8' }
  );
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** Creates a real one-commit checkout whose HEAD is the returned commit. */
function createCheckoutWithCommit(root: string, content: string): string {
  mkdirSync(root, { recursive: true });
  gitIn(root, 'init', '--quiet');
  writeFileSync(join(root, 'file.txt'), content);
  gitIn(root, 'add', 'file.txt');
  gitIn(root, 'commit', '--quiet', '-m', content);
  return gitIn(root, 'rev-parse', 'HEAD');
}

/** Creates a disposable dist layout with the entry present and optional recorded provenance. */
function createBuiltDist(
  root: string,
  sourceCommit?: string
): { entry: string; identityPath: string } {
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  const entry = join(dist, 'index.js');
  writeFileSync(entry, '// fixture build output');
  const identityPath = join(dist, 'source-build-identity.json');
  if (sourceCommit !== undefined)
    writeFileSync(identityPath, `${JSON.stringify({ releaseTag: null, sourceCommit })}\n`);
  return { entry, identityPath };
}

test('accepts a NanoCore build recorded from the current checkout commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-match-'));
  try {
    const checkout = join(root, 'checkout');
    const commit = createCheckoutWithCommit(checkout, 'matching source');
    const { entry, identityPath } = createBuiltDist(root, commit);
    await expect(
      assertNanoCoreBuilt({ entry, identityPath, checkoutRoot: checkout })
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('rejects a NanoCore build recorded from a different source commit before stack setup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-stale-'));
  try {
    const checkout = join(root, 'checkout');
    const recorded = createCheckoutWithCommit(checkout, 'built source');
    const current = createCheckoutWithCommit(checkout, 'current source');
    expect(current).not.toBe(recorded);
    const { entry, identityPath } = createBuiltDist(root, recorded);
    const failure = await assertNanoCoreBuilt({
      entry,
      identityPath,
      checkoutRoot: checkout,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(recorded);
    expect(message).toContain(current);
    expect(message).toContain('pnpm --filter @openkit/nanocore build');
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('accepts an unidentified NanoCore build from a supported dirty build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-dirty-'));
  try {
    const checkout = join(root, 'checkout');
    createCheckoutWithCommit(checkout, 'dirty-build source');
    const { entry, identityPath } = createBuiltDist(root);
    expect(existsSync(identityPath)).toBe(false);
    await expect(
      assertNanoCoreBuilt({ entry, identityPath, checkoutRoot: checkout })
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('accepts a recorded build when the supported checkout is dirty', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-dirtytree-'));
  try {
    const checkout = join(root, 'checkout');
    const commit = createCheckoutWithCommit(checkout, 'clean-built source');
    writeFileSync(join(checkout, 'file.txt'), 'uncommitted edit');
    const { entry, identityPath } = createBuiltDist(root, commit);
    await expect(
      assertNanoCoreBuilt({ entry, identityPath, checkoutRoot: checkout })
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('accepts a recorded build in a supported Git-free run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-gitfree-'));
  try {
    const checkout = join(root, 'checkout');
    mkdirSync(checkout, { recursive: true });
    const { entry, identityPath } = createBuiltDist(
      root,
      'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3'
    );
    await expect(
      assertNanoCoreBuilt({ entry, identityPath, checkoutRoot: checkout })
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('accepts a recorded build in a Git-free copy nested inside an unrelated repository', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-nested-'));
  try {
    const enclosing = join(root, 'enclosing');
    const enclosingHead = createCheckoutWithCommit(enclosing, 'unrelated enclosing history');
    // The nested copy holds no Git metadata of its own; rev-parse climbs to the enclosing
    // repository, whose unrelated HEAD must never be compared against the recording.
    const nestedCopy = join(enclosing, 'nested-copy');
    mkdirSync(nestedCopy, { recursive: true });
    const foreignRecording = 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3';
    expect(foreignRecording).not.toBe(enclosingHead);
    const { entry, identityPath } = createBuiltDist(root, foreignRecording);
    await expect(
      assertNanoCoreBuilt({ entry, identityPath, checkoutRoot: nestedCopy })
    ).resolves.toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('uses an explicit retrieval kernel executable without starting a build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-retrieval-explicit-'));
  const previousExecutable = process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
  const previousNoBuild = process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
  try {
    const explicit = join(root, 'provided-retrieval-kernel');
    writeFileSync(explicit, '#!/bin/sh\nexit 0\n');
    chmodSync(explicit, 0o755);
    process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = explicit;
    process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = '1';
    await expect(assertRetrievalKernel({ root })).resolves.toBeUndefined();
    expect(existsSync(join(root, 'target', 'debug', 'retrieval-kernel'))).toBe(true);
  } finally {
    if (previousExecutable === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = previousExecutable;
    if (previousNoBuild === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = previousNoBuild;
    rmSync(root, { force: true, recursive: true });
  }
});

test('accepts a pre-existing retrieval kernel link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-retrieval-link-'));
  const previousExecutable = process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
  const previousNoBuild = process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
  try {
    const explicit = join(root, 'provided-retrieval-kernel');
    const linked = join(root, 'target', 'debug', 'retrieval-kernel');
    writeFileSync(explicit, '#!/bin/sh\nexit 0\n');
    chmodSync(explicit, 0o755);
    mkdirSync(join(root, 'target', 'debug'), { recursive: true });
    symlinkSync(explicit, linked);
    process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = explicit;
    process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = '1';
    await expect(assertRetrievalKernel({ root })).resolves.toBeUndefined();
    expect(existsSync(linked)).toBe(true);
  } finally {
    if (previousExecutable === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = previousExecutable;
    if (previousNoBuild === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = previousNoBuild;
    rmSync(root, { force: true, recursive: true });
  }
});

test('refuses a missing retrieval kernel in no-build mode with the path to provide', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-retrieval-nobuild-'));
  const previousExecutable = process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
  const previousNoBuild = process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
  try {
    delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
    process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = '1';
    const failure = await assertRetrievalKernel({ root }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE');
    expect((failure as Error).message).toContain('OPENKIT_RETRIEVAL_KERNEL_NO_BUILD');
    expect(existsSync(join(root, 'target', 'debug', 'retrieval-kernel'))).toBe(false);
  } finally {
    if (previousExecutable === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = previousExecutable;
    if (previousNoBuild === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD;
    else process.env.OPENKIT_RETRIEVAL_KERNEL_NO_BUILD = previousNoBuild;
    rmSync(root, { force: true, recursive: true });
  }
});

test('rejects a missing NanoCore entry with the rebuild command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-web-build-missing-'));
  try {
    const failure = await assertNanoCoreBuilt({
      entry: join(root, 'dist', 'index.js'),
      identityPath: join(root, 'dist', 'source-build-identity.json'),
      checkoutRoot: root,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('NanoCore build missing');
    expect((failure as Error).message).toContain('pnpm --filter @openkit/nanocore build');
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

/** Reproduces the Material browser handoff after the simulator ends its question-raising Turn. */
test('preserves Material delivery and delivers a durable simulator answer on the next Task Turn', async ({
  request,
}) => {
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const client = createCoreClient({ baseUrl: stack.coreUrl });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const content = '# Release revision one\n\nExact worker input.\n';
  const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;

  try {
    // Startup maintenance may still hold its capture fence; the core-client transport waits it out.
    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Material pending-question reproduction',
      visibility: 'workspace',
      requestId: randomUUID(),
    });
    const { materialId } = await client.operations['material.create']({
      workspaceId,
      title: 'Release Material',
      kind: 'markdown',
      sensitivity: 'internal',
      requestId: randomUUID(),
    });
    const { revisionId } = await client.operations['material.revision-save']({
      workspaceId,
      materialId,
      expectedRevisionId: null,
      content,
      contentDigest,
      requestId: randomUUID(),
    });
    await client.operations['material.bind']({
      workspaceId,
      threadId: thread.id,
      materialId,
      expectedBindingState: 'not_bound',
      requestId: randomUUID(),
    });
    // Material binding is explicit to this Thread; direct Task entry executes there.
    const requestId = randomUUID();
    const response = await postWhenCaptureAllows(
      request,
      `${stack.coreUrl}/api/app/operations/task.start`,
      {
        headers: { 'x-openkit-request-id': requestId },
        data: {
          workspaceId,
          threadId: thread.id,
          input: 'Create a summary from the exact first release revision.',
          requestId,
        },
      }
    );
    expect(response.status(), await response.text()).toBe(202);
    const submission = StartTaskModeResponseSchema.parse(await response.json());
    const taskThreadId = thread.id;
    expect(submission.turn).toMatchObject({
      owner: { kind: 'workspace', workspaceId },
      threadId: taskThreadId,
    });
    const selector = { workspaceId, threadId: taskThreadId, turnId: submission.turn.id };
    let completed = false;
    for await (const event of client.core.subscribeTurnEvents(selector)) {
      if (event.event === 'turn.completed') {
        expect(event.data).toMatchObject({
          type: 'turn-completed',
          stopReason: 'completed',
          turn: { id: submission.turn.id, status: 'completed' },
        });
        completed = true;
      }
    }
    expect(completed, 'The exact admitted Turn must complete through its ordinary owner.').toBe(
      true
    );
    const turn = await client.operations['turn.read'](selector);
    expect(turn.status).toBe('completed');
    expect(turn.contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
    const items = await client.operations['thread.items']({ workspaceId, threadId: taskThreadId });
    const question = items.items.find((item) => item.type === 'user-input-request');
    expect(question).toMatchObject({
      turnId: turn.id,
      status: 'completed',
      prompt: 'Which summary tone should the simulator use?',
    });
    expect(items.items.some((item) => item.type === 'user-input-response')).toBe(false);
    if (question?.type !== 'user-input-request') throw new Error('Simulator question missing.');
    const dashboard = await client.operations['thread.dashboard']({
      workspaceId,
      threadId: taskThreadId,
    });
    expect(dashboard.pendingRequests).toEqual([
      expect.objectContaining({
        requestId: question.userInputRequestId,
        state: 'pending',
        resolution: null,
        canRespond: true,
      }),
    ]);
    const { parseWorkerContextPackageTrace } = await import(
      '../../../nanocore/dist/context/worker-context-package.js'
    );
    const turnRoot = join(
      stack.dataRoot,
      'workspaces',
      workspaceId,
      'threads',
      taskThreadId,
      'turns',
      turn.id
    );
    // The compact trace omits selections; the canonical decoder hydrates them from the package manifest.
    const trace = parseWorkerContextPackageTrace(
      JSON.parse(readFileSync(join(turnRoot, 'context-package.json'), 'utf8')),
      readFileSync(join(turnRoot, 'context-package/package.json'))
    );
    expect(trace).toMatchObject({
      turnId: turn.id,
      contextPackageDigest: turn.contextPackageDigest,
      materialSelections: [{ materialId, revisionId, contentDigest }],
    });
    const projection = await client.operations['material.thread-read']({
      workspaceId,
      threadId: taskThreadId,
    });
    // S16 current-turn identity ends with the Turn; the verified worker-seen identity survives.
    expect(projection.material).toMatchObject({
      lastWorkerSeenRevisionId: revisionId,
      currentTurnRevisionId: null,
      latestQueuedRevisionId: null,
    });
    const nextContent = '# Release revision two\n\nSaved without another message.\n';
    const { revisionId: nextRevisionId } = await client.operations['material.revision-save']({
      workspaceId,
      materialId,
      expectedRevisionId: revisionId,
      content: nextContent,
      contentDigest: `sha256:${createHash('sha256').update(nextContent).digest('hex')}`,
      requestId: randomUUID(),
    });
    const queued = await client.operations['material.thread-read']({
      workspaceId,
      threadId: taskThreadId,
    });
    expect(queued.material).toMatchObject({
      currentRevision: { revisionId: nextRevisionId },
      latestQueuedRevisionId: nextRevisionId,
      lastWorkerSeenRevisionId: revisionId,
      currentTurnRevisionId: null,
    });
    await stack.restartCore();
    expect(
      await client.operations['material.thread-read']({
        workspaceId,
        threadId: taskThreadId,
      })
    ).toEqual(queued);
    expect(
      (await client.operations['thread.dashboard']({ workspaceId, threadId: taskThreadId }))
        .pendingRequests
    ).toEqual(dashboard.pendingRequests);
    await client.operations['question.answer']({
      workspaceId,
      threadId: taskThreadId,
      userInputRequestId: question.userInputRequestId,
      requestId: randomUUID(),
      answers: { tone: ['Detailed'] },
    });
    const afterAnswer = await client.operations['thread.dashboard']({
      workspaceId,
      threadId: taskThreadId,
    });
    const nextTurn = afterAnswer.turns.at(-1)!;
    expect(nextTurn.id).not.toBe(turn.id);
    let answerTurnCompleted = false;
    for await (const event of client.core.subscribeTurnEvents({
      workspaceId,
      threadId: taskThreadId,
      turnId: nextTurn.id,
    })) {
      if (event.event === 'turn.completed') {
        expect(event.data).toMatchObject({
          stopReason: 'completed',
          turn: { status: 'completed' },
        });
        answerTurnCompleted = true;
      }
    }
    expect(answerTurnCompleted).toBe(true);
    const answerTurn = await client.operations['turn.read']({
      workspaceId,
      threadId: taskThreadId,
      turnId: nextTurn.id,
    });
    expect(answerTurn.contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
    const deliveredMaterial = await client.operations['material.thread-read']({
      workspaceId,
      threadId: taskThreadId,
    });
    expect(deliveredMaterial.material).toMatchObject({
      lastWorkerSeenRevisionId: nextRevisionId,
      latestQueuedRevisionId: null,
      currentTurnRevisionId: null,
    });
    expect((await client.operations['turn.read'](selector)).status).toBe('completed');
    const answeredItems = await client.operations['thread.items']({
      workspaceId,
      threadId: taskThreadId,
    });
    expect(answeredItems.items.filter((item) => item.type === 'user-input-response')).toEqual([
      expect.objectContaining({
        turnId: nextTurn.id,
        userInputRequestId: question.userInputRequestId,
        answers: { tone: ['Detailed'] },
      }),
    ]);
    const [
      { openWorkspaceDb },
      { readPendingRequest },
      { listExportableAgentEnvironmentPackageSnapshots },
    ] = await Promise.all([
      import('../../../nanocore/dist/storage/db.js'),
      import('../../../nanocore/dist/runtime/pending-requests.js'),
      import('../../../nanocore/dist/runtime/aep-snapshot-ledger.js'),
    ]);
    const workspaceDb = openWorkspaceDb(stack.dataRoot, workspaceId);
    try {
      expect(readPendingRequest(workspaceDb.sqlite, question.userInputRequestId)).toMatchObject({
        kind: 'user-input',
        requesterKind: 'worker',
        state: 'resolved',
        resolution: 'answered',
        raisingTurnId: turn.id,
        publicationTurnId: nextTurn.id,
        deliveryTurnId: nextTurn.id,
        delivery: 'delivered',
        answerMap: { tone: ['Detailed'] },
      });
      const snapshot = listExportableAgentEnvironmentPackageSnapshots(
        workspaceDb,
        workspaceId
      ).find((record) => record.snapshot.scope.turnId === nextTurn.id);
      const workerInput = (snapshot!.snapshot.extensions.openkit as { turnInput: string })
        .turnInput;
      expect(JSON.parse(workerInput).pendingOutcomes).toEqual([
        expect.objectContaining({
          requestId: question.userInputRequestId,
          resolution: 'answered',
          answers: { tone: ['Detailed'] },
          publicationTurnId: nextTurn.id,
        }),
      ]);
    } finally {
      workspaceDb.sqlite.close();
    }
    await stack.restartCore();
    expect(
      await client.operations['material.thread-read']({
        workspaceId,
        threadId: taskThreadId,
      })
    ).toEqual(deliveredMaterial);
    expect(
      (
        await client.operations['turn.read']({
          workspaceId,
          threadId: taskThreadId,
          turnId: nextTurn.id,
        })
      ).contextPackageDigest
    ).toBe(answerTurn.contextPackageDigest);
  } finally {
    await stack.stop();
  }
});

/** Reads the authored fixture Agent defaults and `target_local` through one admitted owner opening. */
async function readFixtureNativeState(dataRoot: string) {
  const [{ AuthoredAgentConfigSchema }, { readImageEnvironment, resolvePublicNativeEnvironment }] =
    await Promise.all([
      import('../../../nanocore/dist/agents/manifest.js'),
      import('../../../nanocore/dist/runtime/native-environment.js'),
    ]);
  const manifest = AuthoredAgentConfigSchema.parse(
    JSON.parse(readFileSync(join(dataRoot, 'config', 'agents', 'codex.agent.jsonc'), 'utf8'))
  );
  return readFixtureNanoHost(dataRoot, async (readSnapshot) => {
    const [{ defaults }, target] = await Promise.all([
      readImageEnvironment(undefined, manifest, 'defaults', readSnapshot),
      readSnapshot('nanohost.runtime-target', { targetId: 'target_local' }),
    ]);
    if (target.state !== 'ready')
      throw new Error(`Web e2e NanoHost RuntimeTarget read: ${target.reason}.`);
    return {
      environment: resolvePublicNativeEnvironment(manifest, defaults),
      target: target.value,
    };
  });
}

/**
 * Reads isolated fixture `target_local` from the acknowledged NanoHost owner.
 *
 * @param dataRoot Stack-owned NanoCore data root.
 * @returns Durable target projection, or null when the row is absent.
 */
async function readFixtureLocalRuntimeTarget(dataRoot: string) {
  return readFixtureNanoHost(dataRoot, async (readSnapshot) => {
    const target = await readSnapshot('nanohost.runtime-target', { targetId: 'target_local' });
    if (target.state !== 'ready')
      throw new Error(`Web e2e NanoHost RuntimeTarget read: ${target.reason}.`);
    return target.value;
  });
}

test('restarts Core on the same port and data root before final cleanup', async () => {
  test.setTimeout(45_000);
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const coreUrl = stack.coreUrl;
  const dataRoot = stack.dataRoot;
  const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');

  try {
    let firstPid: number | undefined;
    await expect
      .poll(
        () => {
          firstPid = readPublishedPid(lockPath, 'pid');
          return firstPid;
        },
        { message: 'NanoCore did not publish a positive lock PID.' }
      )
      .toBeDefined();
    const { environment: beforeEnvironment, target: beforeTarget } =
      await readFixtureNativeState(dataRoot);
    expect(beforeEnvironment).toEqual({
      imageDigest: `sha256:${'a'.repeat(64)}`,
      defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
      values: {},
    });
    expect(beforeTarget).toMatchObject({
      freshEmpty: true,
      physicalEpoch: SYNTHETIC_LOCAL_EPOCH,
      predecessorFenced: true,
      ready: true,
      targetId: 'target_local',
    });
    await stack.restartCore();
    let secondPid: number | undefined;
    await expect
      .poll(
        () => {
          secondPid = readPublishedPid(lockPath, 'pid');
          return secondPid;
        },
        { message: 'NanoCore did not publish a positive lock PID.' }
      )
      .toBeDefined();
    const { environment: afterEnvironment, target: afterTarget } =
      await readFixtureNativeState(dataRoot);
    expect(afterEnvironment).toEqual(beforeEnvironment);

    expect(stack.coreUrl).toBe(coreUrl);
    expect(stack.dataRoot).toBe(dataRoot);
    expect(secondPid).not.toBe(firstPid);
    await expect(fetch(`${coreUrl}/api/health`)).resolves.toMatchObject({ ok: true });
    expect(afterTarget).toMatchObject({
      freshEmpty: true,
      physicalEpoch: SYNTHETIC_LOCAL_EPOCH,
      predecessorFenced: true,
      ready: true,
      targetId: 'target_local',
    });
    expect(afterTarget?.connectionGeneration).toBeGreaterThan(beforeTarget!.connectionGeneration);
  } finally {
    await stack.stop();
  }

  expect(existsSync(dataRoot)).toBe(false);
});

test('does not create a ready synthetic RuntimeTarget when the local stack disables the simulator', async () => {
  test.setTimeout(45_000);
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: false });

  try {
    const target = await readFixtureLocalRuntimeTarget(stack.dataRoot);
    expect(target).toBeNull();
  } finally {
    await stack.stop();
  }

  expect(existsSync(stack.dataRoot)).toBe(false);
});

/**
 * Runs failed Web startup while controlling the detached group's post-TERM liveness probes.
 *
 * @param scenario Which bounded liveness and permission result to inject after failed startup.
 * @returns The cleanup failure and observable probe, signal, and data-root results.
 */
async function runWebGroupPermissionProbeScenario(
  scenario: 'alive-through-kill' | 'alive-then-eperm' | 'first-eperm' | 'kill-first-eperm'
) {
  const harnessRoot = mkdtempSync(join(tmpdir(), `openkit-web-${scenario}-`));
  const fakeBin = join(harnessRoot, 'bin');
  const dataRoot = join(harnessRoot, 'data-root');
  const webPidMarker = join(harnessRoot, 'web.pid');
  const originalDateNow = Date.now;
  const originalKill = process.kill;
  const originalMarker = process.env.OPENKIT_TEST_WEB_PID_MARKER;
  const originalPath = process.env.PATH;
  let nanoCorePid: number | undefined;
  let probeCount = 0;
  let signalPhase: NodeJS.Signals | undefined;
  let sigkillDeliveries = 0;
  let sigtermDeliveries = 0;
  let virtualNow = originalDateNow() + 31_000;
  let webPid: number | undefined;
  mkdirSync(fakeBin);
  mkdirSync(dataRoot);
  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!${process.execPath}
const { writeFileSync } = require('node:fs');
${scenario === 'first-eperm' ? '' : "process.on('SIGTERM', () => {});"}
writeFileSync(process.env.OPENKIT_TEST_WEB_PID_MARKER, String(process.pid), { flag: 'wx' });
setInterval(() => {}, 1000);
`,
    { mode: 0o700 }
  );
  process.env.OPENKIT_TEST_WEB_PID_MARKER = webPidMarker;
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

  const stopChildren = captureStartupChildren();
  const failurePromise = startIsolatedWebStack({
    dataRoot,
    mode: 'local',
    useSimulator: true,
  }).then(
    () => new Error('Web stack unexpectedly started.'),
    (error: unknown) => error
  );

  try {
    const markerDeadline = originalDateNow() + 30_000;
    while (
      originalDateNow() < markerDeadline &&
      (webPid === undefined || nanoCorePid === undefined)
    ) {
      if (existsSync(webPidMarker)) {
        webPid ??= readPublishedPid(webPidMarker);
      }
      // The Web marker follows Core readiness, so the lock bytes have finished publishing.
      if (webPid !== undefined && nanoCorePid === undefined) {
        const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');
        nanoCorePid = readPublishedPid(lockPath, 'pid');
      }
      if (webPid === undefined || nanoCorePid === undefined) await delay(20);
    }

    if (webPid === undefined) {
      const startupFailure = await failurePromise;
      throw new Error(
        `Fake detached Web group did not start: ${
          startupFailure instanceof Error ? startupFailure.message : String(startupFailure)
        }`
      );
    }
    expect(nanoCorePid, 'NanoCore did not acquire the temporary data-root lock.').toBeDefined();
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === -webPid! && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
        signalPhase = signal;
        if (signal === 'SIGTERM') sigtermDeliveries += 1;
        else sigkillDeliveries += 1;
        if (scenario === 'alive-through-kill' || scenario === 'kill-first-eperm') {
          return true;
        }
      }
      if (pid === -webPid! && signal === 0) {
        probeCount += 1;
        if (scenario === 'alive-through-kill') {
          virtualNow += 2_001;
          return true;
        }
        if (scenario === 'kill-first-eperm') {
          if (signalPhase === 'SIGTERM') {
            virtualNow += 2_001;
            return true;
          }
          const error = new Error('Detached Web group is no longer addressable.');
          Object.assign(error, { code: 'EPERM' });
          throw error;
        }
        if (scenario === 'first-eperm' || probeCount > 1) {
          const error = new Error('Detached Web group is no longer addressable.');
          Object.assign(error, { code: 'EPERM' });
          throw error;
        }
      }
      return originalKill(pid, signal);
    }) as typeof process.kill;
    virtualNow = originalDateNow() + 31_000;
    Date.now = () =>
      scenario === 'alive-through-kill' || scenario === 'kill-first-eperm'
        ? virtualNow
        : originalDateNow() + 31_000;

    const failure = await failurePromise;
    return {
      dataRootExists: existsSync(dataRoot),
      failure,
      probeCount,
      sigkillDeliveries,
      sigtermDeliveries,
    };
  } finally {
    Date.now = originalDateNow;
    process.kill = originalKill;
    await stopChildren(failurePromise);
    if (originalMarker === undefined) delete process.env.OPENKIT_TEST_WEB_PID_MARKER;
    else process.env.OPENKIT_TEST_WEB_PID_MARKER = originalMarker;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(harnessRoot, { force: true, recursive: true });
  }
}

test('accepts first-probe EPERM after delivering Web-group SIGTERM', async () => {
  test.setTimeout(45_000);

  const outcome = await runWebGroupPermissionProbeScenario('first-eperm');

  expect(outcome.failure).toBeInstanceOf(Error);
  expect((outcome.failure as Error).message).toContain('Timed out waiting for');
  expect(outcome).toMatchObject({
    dataRootExists: false,
    probeCount: 1,
    sigkillDeliveries: 0,
    sigtermDeliveries: 1,
  });
});

test('accepts Web-group EPERM after a post-TERM liveness probe succeeds', async () => {
  test.setTimeout(45_000);

  const outcome = await runWebGroupPermissionProbeScenario('alive-then-eperm');

  expect(outcome.failure).toBeInstanceOf(Error);
  expect((outcome.failure as Error).message).toContain('Timed out waiting for');
  expect(outcome).toMatchObject({
    dataRootExists: false,
    probeCount: 2,
    sigtermDeliveries: 1,
  });
});

test('rejects teardown when the Web group remains addressable after TERM and KILL', async () => {
  test.setTimeout(45_000);

  const outcome = await runWebGroupPermissionProbeScenario('alive-through-kill');

  expect(outcome.failure).toBeInstanceOf(Error);
  expect(outcome).toMatchObject({
    dataRootExists: true,
    probeCount: 2,
    sigkillDeliveries: 1,
    sigtermDeliveries: 1,
  });
});

test('accepts first-probe EPERM during the Web-group SIGKILL phase', async () => {
  test.setTimeout(45_000);

  const outcome = await runWebGroupPermissionProbeScenario('kill-first-eperm');

  expect(outcome.failure).toBeInstanceOf(Error);
  expect((outcome.failure as Error).message).toContain('Timed out waiting for');
  expect(outcome).toMatchObject({
    dataRootExists: false,
    probeCount: 2,
    sigkillDeliveries: 1,
    sigtermDeliveries: 1,
  });
});

test('retries Core and Web startup on fresh ports after early exits', async () => {
  test.setTimeout(45_000);
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-port-retry-'));
  const fakeBin = join(harnessRoot, 'bin');
  const attemptsPath = join(harnessRoot, 'web-attempts.log');
  const originalPath = process.env.PATH;
  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const port = process.argv[process.argv.indexOf('--port') + 1];
fs.writeFileSync(${JSON.stringify(attemptsPath)}, port + String.fromCharCode(10), { flag: 'a' });
const attempts = fs.readFileSync(${JSON.stringify(attemptsPath)}, 'utf8').trim().split(String.fromCharCode(10)).length;
if (attempts === 1) {
  process.stderr.write('forced first Web startup failure' + String.fromCharCode(10));
  setTimeout(() => process.exit(1), 20);
} else {
  http.createServer((request, response) => {
    response.writeHead(200);
    response.end('ok');
  }).listen(Number(port), '127.0.0.1', () => {
    process.stdout.write('  ➜  Local:   http://127.0.0.1:' + port + '/' + String.fromCharCode(10));
  });
}
`,
    { mode: 0o700 }
  );
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

  const originalSpawn = childProcess.spawn;
  const corePorts: string[] = [];
  let replaceFirstCore = true;
  childProcess.spawn = ((...args: Parameters<typeof childProcess.spawn>) => {
    const [command, commandArgs] = args;
    const isCoreSpawn =
      command === process.execPath &&
      Array.isArray(commandArgs) &&
      typeof commandArgs[0] === 'string' &&
      commandArgs[0].endsWith(join('nanocore', 'dist', 'index.js'));
    if (!isCoreSpawn) return originalSpawn(...args);
    const port = args[2]?.env?.PORT;
    if (typeof port === 'string') corePorts.push(port);
    if (!replaceFirstCore) return originalSpawn(...args);
    replaceFirstCore = false;
    return originalSpawn(process.execPath, ['-e', 'process.exit(1)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();

  const startup = startIsolatedWebStack({ mode: 'local', useSimulator: true });
  let stack: Awaited<ReturnType<typeof startIsolatedWebStack>> | undefined;

  try {
    stack = await startup;
    const attempts = readFileSync(attemptsPath, 'utf8').trim().split('\n');
    expect(corePorts.length).toBeGreaterThanOrEqual(2);
    expect(corePorts.length).toBeLessThanOrEqual(3);
    expect(new Set(corePorts).size).toBe(corePorts.length);
    expect(new URL(stack.coreUrl).port).toBe(corePorts.at(-1));
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.length).toBeLessThanOrEqual(3);
    expect(new Set(attempts).size).toBe(attempts.length);
    expect(new URL(stack.webUrl).port).toBe(attempts.at(-1));
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    if (stack) await stack.stop();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});

for (const scenario of [
  {
    name: 'rejects a foreign listener before this Web instance owns the candidate port',
    core: false,
    withholdHeaders: false,
  },
  {
    name: 'aborts a pending Web probe on child exit and retries inside the test deadline',
    core: false,
    withholdHeaders: true,
  },
  {
    name: 'rejects foreign Core health in server mode before this Core instance owns the port',
    core: true,
    withholdHeaders: false,
  },
  {
    name: 'aborts a pending Core probe on child exit in server mode',
    core: true,
    withholdHeaders: true,
  },
  {
    name: 'aborts a pending Web probe at its own deadline while the child stays alive',
    core: false,
    withholdHeaders: true,
    expires: true,
  },
  {
    name: 'aborts a pending Core probe at its own deadline while the child stays alive',
    core: true,
    withholdHeaders: true,
    expires: true,
  },
]) {
  test(scenario.name, async () => {
    const expires = 'expires' in scenario && scenario.expires;
    const startupLimit = expires ? 55_000 : 40_000;
    const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-foreign-listener-'));
    const fakeBin = join(harnessRoot, 'bin');
    const attemptsPath = join(harnessRoot, 'web-attempts.log');
    const originalPath = process.env.PATH;
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, 'pnpm'),
      `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const port = process.argv[process.argv.indexOf('--port') + 1];
fs.writeFileSync(${JSON.stringify(attemptsPath)}, port + String.fromCharCode(10), { flag: 'a' });
const server = http.createServer((request, response) => {
  response.writeHead(200);
  response.end('ok');
});
server.once('error', (error) => {
  process.stderr.write('forced Web bind failure: ' + error.message + String.fromCharCode(10));
  process.exit(1);
});
const bind = () => server.listen(Number(port), '127.0.0.1', () => {
  process.stdout.write('  ➜  Local:   http://127.0.0.1:' + port + '/' + String.fromCharCode(10));
});
if (${JSON.stringify(expires)} && fs.readFileSync(${JSON.stringify(attemptsPath)}, 'utf8').trim().split(String.fromCharCode(10)).length === 1) {
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(scenario.withholdHeaders)} && !fs.existsSync(${JSON.stringify(attemptsPath)} + '.requested')) {
  const pending = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(attemptsPath)} + '.requested')) {
      clearInterval(pending);
      bind();
    }
  }, 10);
} else bind();
`,
      { mode: 0o700 }
    );
    process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

    const originalCreateServer = net.createServer;
    const probedPorts: number[] = [];
    const foreignRequests: string[] = [];
    let pendingResponseClosed = false;
    let foreignServer: http.Server | undefined;
    let foreignBindError: Error | undefined;
    net.createServer = ((...args: Parameters<typeof net.createServer>) => {
      const server = originalCreateServer(...args);
      server.once('listening', () => {
        const address = server.address();
        if (typeof address !== 'object' || address === null) return;
        probedPorts.push(address.port);
        if (probedPorts.length !== (scenario.core ? 1 : 4)) return;
        server.once('close', () => {
          const foreign = http.createServer((request, response) => {
            foreignRequests.push(request.url ?? '');
            writeFileSync(`${attemptsPath}.requested`, 'requested');
            if (scenario.withholdHeaders) {
              response.once('close', () => {
                pendingResponseClosed = true;
              });
              return;
            }
            response.writeHead(200);
            response.end('foreign listener');
          });
          foreign.once('error', (error) => {
            foreignBindError = error;
          });
          foreignServer = foreign;
          foreign.listen(address.port, '127.0.0.1');
        });
      });
      return server;
    }) as typeof net.createServer;
    syncBuiltinESMExports();

    const originalSpawn = childProcess.spawn;
    if (scenario.core && expires) {
      // Keep the losing Core child alive so only the probe deadline can cancel the request.
      childProcess.spawn = ((...args: Parameters<typeof childProcess.spawn>) => {
        if (
          args[0] === process.execPath &&
          args[1]?.[0]?.endsWith(join('nanocore', 'dist', 'index.js'))
        ) {
          return originalSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        }
        return originalSpawn(...args);
      }) as typeof childProcess.spawn;
      syncBuiltinESMExports();
    }
    const stopChildren = captureStartupChildren();
    const startedAt = Date.now();
    const startup = startIsolatedWebStack({
      mode: scenario.core ? 'server' : 'local',
      useSimulator: true,
    });
    let stack: Awaited<ReturnType<typeof startIsolatedWebStack>> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const boundedStartup = Promise.race([
        startup,
        new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(
            () => reject(new Error('Stack did not settle within the test deadline.')),
            startupLimit
          );
        }),
      ]);
      if (expires) {
        await expect(boundedStartup).rejects.toThrow('Timed out waiting for');
        expect(foreignBindError).toBeUndefined();
        expect(foreignRequests).toContain(scenario.core ? '/api/health' : '/');
        await expect.poll(() => pendingResponseClosed).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(startupLimit);
        return;
      }
      stack = await boundedStartup;
      expect(Date.now() - startedAt).toBeLessThan(startupLimit);
      expect(foreignBindError).toBeUndefined();
      const webCandidates = probedPorts.slice(3, 6).map(String);
      const attemptsDeadline = Date.now() + 1_000;
      while (!existsSync(attemptsPath) && Date.now() < attemptsDeadline) await delay(10);
      const attempts = readFileSync(attemptsPath, 'utf8').trim().split('\n');
      expect(webCandidates).toHaveLength(3);
      expect(attempts).toEqual(webCandidates.slice(0, scenario.core ? 1 : 2));
      expect(new URL(stack.webUrl).port).toBe(webCandidates[scenario.core ? 0 : 1]);
      if (scenario.core) expect(new URL(stack.coreUrl).port).toBe(String(probedPorts[1]));
      expect(foreignRequests).toContain(scenario.core ? '/api/health' : '/');
      if (scenario.withholdHeaders) await expect.poll(() => pendingResponseClosed).toBe(true);
    } finally {
      clearTimeout(deadlineTimer);
      net.createServer = originalCreateServer;
      syncBuiltinESMExports();
      if (foreignServer) {
        const server = foreignServer;
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
      await stopChildren(startup);
      childProcess.spawn = originalSpawn;
      syncBuiltinESMExports();
      if (stack) await stack.stop();
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(harnessRoot, { force: true, recursive: true });
    }
  });
}

test('cleans NanoCore and its temporary data root when Web startup fails', async () => {
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-stack-cleanup-'));
  const fakeBin = join(harnessRoot, 'bin');
  const dataRoot = join(harnessRoot, 'data-root');
  const webStartedMarker = join(harnessRoot, 'web.started');
  const originalPath = process.env.PATH;
  let nanoCorePid: number | undefined;
  mkdirSync(fakeBin);
  mkdirSync(dataRoot);
  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(webStartedMarker)}, 'ready');
process.stderr.write('fake Web stderr tail' + String.fromCharCode(10));
setTimeout(() => process.exit(23), 2000);
`,
    { mode: 0o700 }
  );
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

  const stopChildren = captureStartupChildren();
  const failurePromise = startIsolatedWebStack({
    dataRoot,
    mode: 'local',
    useSimulator: true,
  }).then(
    () => new Error('Web stack unexpectedly started.'),
    (error: unknown) => error
  );

  try {
    const lockDeadline = Date.now() + 30_000;
    while (Date.now() < lockDeadline && nanoCorePid === undefined) {
      const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');
      // The fake Web child starts only after Core readiness and complete lock publication.
      if (existsSync(webStartedMarker)) {
        nanoCorePid = readPublishedPid(lockPath, 'pid');
      }
      if (nanoCorePid === undefined) await delay(20);
    }

    if (nanoCorePid === undefined) {
      throw new Error('NanoCore did not acquire the temporary data-root lock.');
    }
    const failure = await failurePromise;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/Process exited before.*web\.reason-unavailable/);
    expect((failure as Error).message).not.toContain('fake Web stderr tail');

    let nanoCoreAlive = true;
    try {
      process.kill(nanoCorePid, 0);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
        nanoCoreAlive = false;
      } else {
        throw error;
      }
    }
    expect({
      dataRootExists: existsSync(dataRoot),
      nanoCoreAlive,
    }).toEqual({
      dataRootExists: false,
      nanoCoreAlive: false,
    });
  } finally {
    await stopChildren(failurePromise);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});

test('cleans the temporary data root when NanoCore exits before readiness', async () => {
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-core-readiness-cleanup-'));
  const dataRoot = join(harnessRoot, 'data-root');
  const lockDirectory = join(dataRoot, 'server', 'runtime');
  mkdirSync(lockDirectory, { recursive: true });
  const holder = openSync(lockDirectory, 'r');

  try {
    // A live kernel lock forces Core to exit; diagnostic JSON alone is not ownership.
    const acquired = spawnSync('flock', ['--exclusive', '--nonblock', '3'], {
      stdio: ['ignore', 'ignore', 'pipe', holder],
    });
    expect(acquired.error).toBeUndefined();
    expect(acquired.status).toBe(0);

    const failure = await startIsolatedWebStack({
      dataRoot,
      mode: 'local',
      useSimulator: true,
    }).then(
      () => new Error('Web stack unexpectedly started.'),
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('Process exited before');
    expect(existsSync(dataRoot)).toBe(false);
  } finally {
    closeSync(holder);
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});

test('cleans every stack-owned root when fixture initialization rejects before spawn', async () => {
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-pre-spawn-cleanup-'));
  const dataRoot = join(harnessRoot, 'data-root');
  const originalMkdtemp = fsPromises.mkdtemp;
  const originalWriteFile = fsPromises.writeFile;
  const sentinel = Object.assign(new Error('pre-spawn initialization sentinel'), {
    code: 'EACCES',
  });
  let stackRoot: string | undefined;
  // Inject at the surviving fixture write, and observe the actual stack-owned temporary root.
  fsPromises.mkdtemp = (async (...args: Parameters<typeof fsPromises.mkdtemp>) => {
    const root = await originalMkdtemp(...args);
    if (String(args[0]).endsWith('openkit-web-e2e-')) stackRoot = String(root);
    return root;
  }) as typeof fsPromises.mkdtemp;
  fsPromises.writeFile = async (...args) => {
    if (
      String(args[0]) === join(dataRoot, 'config', 'providers', 'agent-openrouter.provider.jsonc')
    ) {
      throw sentinel;
    }
    return originalWriteFile(...args);
  };
  syncBuiltinESMExports();

  try {
    const failure = await startIsolatedWebStack({
      dataRoot,
      mode: 'local',
      useSimulator: true,
    }).then(
      () => new Error('Web stack unexpectedly started.'),
      (error: unknown) => error
    );

    expect(stackRoot, 'Stack-owned temporary root was not created.').toBeDefined();
    expect(failure).toBe(sentinel);
    expect(failure).toMatchObject({ code: 'EACCES' });
    expect((failure as Error).message).toContain('pre-spawn initialization sentinel');
    expect({
      dataRootExists: existsSync(dataRoot),
      stackRootExists: existsSync(stackRoot!),
    }).toEqual({
      dataRootExists: false,
      stackRootExists: false,
    });
  } finally {
    fsPromises.mkdtemp = originalMkdtemp;
    fsPromises.writeFile = originalWriteFile;
    syncBuiltinESMExports();
    rmSync(dataRoot, { force: true, recursive: true });
    if (stackRoot !== undefined) rmSync(stackRoot, { force: true, recursive: true });
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});

test('kills a SIGTERM-ignoring Web child and NanoCore before removing the data root', async () => {
  // Allow Core startup, the intentional 30s Web readiness failure, and TERM/KILL cleanup.
  test.setTimeout(90_000);
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-sigterm-cleanup-'));
  const fakeBin = join(harnessRoot, 'bin');
  const dataRoot = join(harnessRoot, 'data-root');
  const webPidMarker = join(harnessRoot, 'web.pid');
  const originalPath = process.env.PATH;
  const originalMarker = process.env.OPENKIT_TEST_WEB_PID_MARKER;
  let nanoCorePid: number | undefined;
  let webPid: number | undefined;
  mkdirSync(fakeBin);
  mkdirSync(dataRoot);
  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!${process.execPath}
const { writeFileSync } = require('node:fs');
process.on('SIGTERM', () => {});
writeFileSync(process.env.OPENKIT_TEST_WEB_PID_MARKER, String(process.pid), { flag: 'wx' });
setInterval(() => {}, 1000);
`,
    { mode: 0o700 }
  );
  process.env.OPENKIT_TEST_WEB_PID_MARKER = webPidMarker;
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

  const stopChildren = captureStartupChildren();
  const failurePromise = startIsolatedWebStack({
    dataRoot,
    mode: 'local',
    useSimulator: true,
  }).then(
    () => new Error('Web stack unexpectedly started.'),
    (error: unknown) => error
  );

  try {
    const markerDeadline = Date.now() + 30_000;
    while (Date.now() < markerDeadline && (webPid === undefined || nanoCorePid === undefined)) {
      if (existsSync(webPidMarker)) {
        webPid ??= readPublishedPid(webPidMarker);
      }
      // Web startup follows Core readiness and complete lock publication.
      if (webPid !== undefined && nanoCorePid === undefined) {
        const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');
        nanoCorePid = readPublishedPid(lockPath, 'pid');
      }
      if (webPid === undefined || nanoCorePid === undefined) await delay(20);
    }

    expect(webPid, 'SIGTERM-ignoring fake Web child did not start.').toBeDefined();
    expect(nanoCorePid, 'NanoCore did not acquire the temporary data-root lock.').toBeDefined();
    const failure = await failurePromise;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('Timed out waiting for');

    let nanoCoreAlive = true;
    let webAlive = true;
    try {
      process.kill(nanoCorePid!, 0);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
        nanoCoreAlive = false;
      } else {
        throw error;
      }
    }
    try {
      process.kill(webPid!, 0);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
        webAlive = false;
      } else {
        throw error;
      }
    }
    expect({
      dataRootExists: existsSync(dataRoot),
      nanoCoreAlive,
      webAlive,
    }).toEqual({
      dataRootExists: false,
      nanoCoreAlive: false,
      webAlive: false,
    });
  } finally {
    await stopChildren(failurePromise);
    if (originalMarker === undefined) delete process.env.OPENKIT_TEST_WEB_PID_MARKER;
    else process.env.OPENKIT_TEST_WEB_PID_MARKER = originalMarker;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});

test('kills a SIGTERM-ignoring Web descendant after its leader exits during failed startup cleanup', async () => {
  // Allow Core startup before advancing the Web readiness clock and checking cleanup.
  test.setTimeout(45_000);
  const harnessRoot = mkdtempSync(join(tmpdir(), 'openkit-web-descendant-cleanup-'));
  const fakeBin = join(harnessRoot, 'bin');
  const dataRoot = join(harnessRoot, 'data-root');
  const descendantPath = join(harnessRoot, 'descendant.mjs');
  const descendantMarker = join(harnessRoot, 'descendant.json');
  const originalPath = process.env.PATH;
  const originalDescendantPath = process.env.OPENKIT_TEST_WEB_DESCENDANT_PATH;
  const originalDescendantMarker = process.env.OPENKIT_TEST_WEB_DESCENDANT_MARKER;
  const originalDateNow = Date.now;
  let descendantPid: number | undefined;
  let leaderPid: number | undefined;
  let nanoCorePid: number | undefined;
  mkdirSync(fakeBin);
  mkdirSync(dataRoot);
  writeFileSync(
    descendantPath,
    `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(
  process.env.OPENKIT_TEST_WEB_DESCENDANT_MARKER,
  JSON.stringify({ descendantPid: process.pid, leaderPid: process.ppid }),
  { flag: 'wx' },
);
setInterval(() => {}, 1000);
`
  );
  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!${process.execPath}
const { spawn } = require('node:child_process');
spawn(process.execPath, [process.env.OPENKIT_TEST_WEB_DESCENDANT_PATH], {
  env: process.env,
  stdio: 'ignore',
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 }
  );
  process.env.OPENKIT_TEST_WEB_DESCENDANT_MARKER = descendantMarker;
  process.env.OPENKIT_TEST_WEB_DESCENDANT_PATH = descendantPath;
  process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

  const stopChildren = captureStartupChildren();
  const failurePromise = startIsolatedWebStack({
    dataRoot,
    mode: 'local',
    useSimulator: true,
  }).then(
    () => new Error('Web stack unexpectedly started.'),
    (error: unknown) => error
  );

  try {
    const markerDeadline = Date.now() + 30_000;
    while (
      Date.now() < markerDeadline &&
      (descendantPid === undefined || leaderPid === undefined || nanoCorePid === undefined)
    ) {
      if (existsSync(descendantMarker)) {
        descendantPid ??= readPublishedPid(descendantMarker, 'descendantPid');
        leaderPid ??= readPublishedPid(descendantMarker, 'leaderPid');
      }
      // The descendant marker also follows the ready Core's complete lock publication.
      if (descendantPid !== undefined && nanoCorePid === undefined) {
        const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');
        nanoCorePid = readPublishedPid(lockPath, 'pid');
      }
      if (descendantPid === undefined || leaderPid === undefined || nanoCorePid === undefined) {
        await delay(20);
      }
    }

    expect(descendantPid, 'SIGTERM-ignoring Web descendant did not start.').toBeDefined();
    expect(leaderPid, 'Fake Web leader id was not observed.').toBeDefined();
    expect(nanoCorePid, 'NanoCore did not acquire the temporary data-root lock.').toBeDefined();
    Date.now = () => originalDateNow() + 31_000;
    const failure = await failurePromise;
    Date.now = originalDateNow;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('Timed out waiting for');

    let descendantAlive = true;
    let nanoCoreAlive = true;
    try {
      process.kill(descendantPid!, 0);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
        descendantAlive = false;
      } else {
        throw error;
      }
    }
    try {
      process.kill(nanoCorePid!, 0);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
        nanoCoreAlive = false;
      } else {
        throw error;
      }
    }
    expect({
      dataRootExists: existsSync(dataRoot),
      descendantAlive,
      nanoCoreAlive,
    }).toEqual({
      dataRootExists: false,
      descendantAlive: false,
      nanoCoreAlive: false,
    });
  } finally {
    Date.now = originalDateNow;
    await stopChildren(failurePromise);
    if (originalDescendantMarker === undefined) {
      delete process.env.OPENKIT_TEST_WEB_DESCENDANT_MARKER;
    } else {
      process.env.OPENKIT_TEST_WEB_DESCENDANT_MARKER = originalDescendantMarker;
    }
    if (originalDescendantPath === undefined) {
      delete process.env.OPENKIT_TEST_WEB_DESCENDANT_PATH;
    } else {
      process.env.OPENKIT_TEST_WEB_DESCENDANT_PATH = originalDescendantPath;
    }
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(harnessRoot, { force: true, recursive: true });
  }
});
