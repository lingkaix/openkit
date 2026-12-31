// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_DIRECTORY, sameWorkspaceSnapshot } from '../files/workspace-collect-wire.js';
import { HOST_SILENCE_MS } from '../hosts/nanohost-calls.js';
import { serverStoragePath, workspaceGenerationPath } from '../storage/fs-layout.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  fixtureRoot,
  MOVABLE_CLOCK,
  ok,
  readStandingConfig,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import hostCandidates from '../test-support/host-workspace-candidates.json' with { type: 'json' };
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';
import {
  type DeclaredSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  takeSecretFromAgent,
} from '../test-support/worker-secret.js';

/*
 * After a Workspace restore, `thread.read` (and `/mcp` `thread_read`) derives `earlierDirectory`
 * once for the next Task of a Thread whose earlier directory still exists on the Host, using the
 * exact same eligibility rules as Task start:
 * - `available` with a `choice` accepted as-is by `task.start`, only for callers who may start a
 *   Task in this Thread (`turn.run`), gone once a Worker runs in the restored generation, and
 *   preserved after a failed start;
 * - `unavailable` with one reason (`secret_unavailable`, `git_after_backup`, `other_user_work`,
 *   `storage_unavailable`) and zero storage/slot references or user identities;
 * - zero secret material opened and zero Audit / Vault-use records written by reads;
 * - absent on non-restored Threads, undone restores, purged storage, read-only callers, or when
 *   the NanoHost store is lost (A-STO-25).
 * Anchors: A-RUN-21 (docs/core/runtime-model.md), A-STO-25, A-STO-44, A-STO-77
 * (docs/core/storage.md), A-VLT-3, A-VLT-15 (docs/core/vault.md).
 */

const REPOSITORY = 'https://github.com/example/widgets.git';
const COMMIT = 'a'.repeat(40);
const ATTACHED_REPO = {
  id: 'workspace-repository',
  kind: 'git',
  displayName: 'example/widgets',
  locator: { url: REPOSITORY, commit: COMMIT },
  access: 'read-write',
  sensitivity: 'public',
  allowedSlotKinds: ['worktree'],
  status: 'active',
  extensions: { 'openkit.workspace-repository': 1 },
};

const IN_FILE = 'value-in-a-secret-file-node3-9a4e';
const ASKED = 'value-behind-the-git-program-node3-7b1c';
const SECRETS: readonly DeclaredSecret[] = [
  {
    id: 'file',
    material: IN_FILE,
    way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
  },
  {
    id: 'git',
    material: JSON.stringify({ username: 'build-user', password: ASKED }),
    way: {
      visibility: 'runtime-token',
      consumer: 'credential-helper',
      helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
    },
  },
];

const HOST = 'stand-in-host';

const hostPatch = (name: string): Buffer => {
  const step = hostCandidates.find((entry) => entry.name === name);
  if (!step) throw new Error(`Missing Host fixture step: ${name}`);
  return Buffer.from(step.patch, 'utf8');
};

const simpleDiff = (path: string, line: string): Buffer =>
  Buffer.from(
    `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${'1'.repeat(40)}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`,
    'utf8'
  );

let provider: ModelProvider;
let seed: WorkerSeed;
let savedCredentials: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  savedCredentials = join(await fixtureRoot(), 'credentials');
  await cp(seed.place.slots, savedCredentials, { recursive: true });
});
afterEach(async () => {
  await closeAgents();
  await stopCores();
  await rm(seed.place.slots, { recursive: true, force: true });
  await cp(savedCredentials, seed.place.slots, { recursive: true });
});
afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function attachSources(core: Core, source: typeof ATTACHED_REPO) {
  const { workspaceId, administrator } = seed.team;
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, administrator.session, key);
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    {
      schemaVersion: 2,
      sources: [
        {
          id: source.id,
          kind: 'git',
          displayName: source.displayName,
          status: source.status,
          access: source.access,
          sensitivity: source.sensitivity,
          allowedSlotKinds: source.allowedSlotKinds,
          repository: { role: 'primary', worktreeMode: 'public-readonly' },
          locator: { kind: 'git', url: source.locator.url, commit: source.locator.commit },
        },
      ],
    },
    current,
    'Attach the Workspace repository.'
  );
}

async function sealBackup(core: Core): Promise<string> {
  const { workspaceId, administrator } = seed.team;
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  await expect
    .poll(
      async () =>
        (
          await core.call(
            'workspace.backup-capture',
            { workspaceId, backupId, purpose: 'backup' },
            administrator.session
          )
        ).body.disposition,
      PATIENCE
    )
    .toBe('sealed');
  return backupId;
}

async function restoreBackup(core: Core, backupId: string): Promise<void> {
  const { workspaceId, owner, administrator } = seed.team;
  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  const restored = ok(
    await core.call(
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, administrator.session),
      administrator.session
    )
  );
  expect(restored.disposition).toBe('restored');
}

async function runAndLeave(
  core: Core,
  host: OutsideHost,
  patch: Buffer | null,
  threadId?: string,
  extra: Record<string, unknown> = {},
  person = seed.team.owner
): Promise<{ readonly task: WorkerTask; readonly end: Record<string, unknown> }> {
  const { workspaceId } = seed.team;
  host.worker = async (turn) => {
    if (patch !== null) host.leave(turn, patch);
    await completeTurn(turn);
  };
  const task =
    threadId !== undefined
      ? {
          workspaceId,
          threadId,
          turnId: ok(
            await core.call(
              'task.start',
              { workspaceId, threadId, input: 'Continue the work.', ...extra },
              person.session
            )
          ).turn.id as string,
        }
      : await startTask(core, workspaceId, person);
  const end = await endOfTask(core, host, task, person);
  await released(core, seed);
  return { task, end };
}

async function acceptTurnReview(core: Core, task: WorkerTask): Promise<void> {
  const { owner } = seed.team;
  const changes = ok(
    await core.call(
      'sync.turn-changes',
      { workspaceId: task.workspaceId, threadId: task.threadId, turnId: task.turnId },
      owner.session
    )
  );
  const reviewId = changes.review?.reviewId as string;
  expect(reviewId).toBeTruthy();
  const requestId = randomUUID();
  ok(
    await core.call(
      'sync.review-decide',
      { workspaceId: task.workspaceId, reviewId, decision: 'accepted', requestId },
      owner.session,
      requestId
    )
  );
}

describe('earlierDirectory on thread.read and /mcp thread_read', () => {
  it('offers earlierDirectory after restore on App API and /mcp, keeps it after a failed start, accepts choice as-is, and clears it after the next Task', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;

    const first = await runAndLeave(core, host, hostPatch('first'));
    expect(first.end).toMatchObject({ status: 'completed' });
    await acceptTurnReview(core, first.task);
    const threadId = first.task.threadId;

    // Non-restored Thread omits earlierDirectory on both App API and /mcp.
    const { token } = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const mcp = await connectAgent(core, token);
    const beforeApi = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
    expect(beforeApi.earlierDirectory).toBeUndefined();
    const beforeMcp = await mcp.use('thread_read', { workspaceId, threadId });
    expect(beforeMcp.refused).toBe(false);
    expect(beforeMcp.answer.earlierDirectory).toBeUndefined();

    const second = await runAndLeave(core, host, hostPatch('second'), threadId);
    expect(second.end).toMatchObject({ status: 'completed', error: null });
    await acceptTurnReview(core, second.task);

    const backup = await sealBackup(core);
    const third = await runAndLeave(core, host, hostPatch('before_now'), threadId);
    expect(third.end).toMatchObject({ status: 'completed' });
    await acceptTurnReview(core, third.task);
    await runAndLeave(core, host, hostPatch('later'), threadId);

    await restoreBackup(core, backup);

    const offeredApi = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
    expect(offeredApi.earlierDirectory).toEqual({
      status: 'available',
      choice: {
        kind: 'selected',
        storageRef: expect.stringMatching(/^wst_/),
        expectedRevision: expect.any(Number),
        purpose: 'work',
        reuseWorkSlotRef: expect.stringMatching(/^wsl_[a-f0-9]{32}$/),
      },
    });

    const offeredMcp = await mcp.use('thread_read', { workspaceId, threadId });
    expect(offeredMcp.refused).toBe(false);
    expect(offeredMcp.answer.earlierDirectory).toEqual(offeredApi.earlierDirectory);
    const threadReadTool = (await mcp.client.listTools()).tools.find(
      ({ name }) => name === 'thread_read'
    );
    expect(threadReadTool?.description).toContain('earlierDirectory');
    expect(threadReadTool?.description).toContain('workerStorageChoice');

    // A start that fails before the Worker starts must NOT consume the offer.
    let failOnce = true;
    host.answer = ({ operation }) => {
      if (operation === 'session.open' && failOnce) {
        failOnce = false;
        return { body: { reasonCode: 'missing' }, disposition: 'refused' };
      }
      return undefined;
    };
    const failedStart = await runAndLeave(core, host, null, threadId, {
      workerStorageChoice: offeredApi.earlierDirectory.choice,
    });
    expect(failedStart.end.status).toBe('failed');
    host.answer = () => undefined;

    const afterFailedStart = ok(
      await core.call('thread.read', { workspaceId, threadId }, owner.session)
    );
    expect(afterFailedStart.earlierDirectory).toEqual({
      status: 'available',
      choice: {
        kind: 'selected',
        storageRef: offeredApi.earlierDirectory.choice.storageRef,
        expectedRevision: expect.any(Number),
        purpose: 'work',
        reuseWorkSlotRef: offeredApi.earlierDirectory.choice.reuseWorkSlotRef,
      },
    });
    expect(afterFailedStart.earlierDirectory.choice.expectedRevision).toBeGreaterThan(
      offeredApi.earlierDirectory.choice.expectedRevision
    );

    // Passing earlierDirectory.choice as-is starts in the earlier directory and recovers collection.
    host.collected = (mode, spec) =>
      mode === 'capture' &&
      spec?.acceptedBase &&
      sameWorkspaceSnapshot(spec.acceptedBase as typeof EMPTY_DIRECTORY, EMPTY_DIRECTORY)
        ? hostPatch('now')
        : undefined;
    const continued = await runAndLeave(core, host, null, threadId, {
      workerStorageChoice: afterFailedStart.earlierDirectory.choice,
    });
    expect(continued.end.status).toBe('completed');
    const changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId, turnId: continued.task.turnId },
        owner.session
      )
    );
    expect(changes.comparisonScope).toBe('accepted_before_restore');

    // After the next Task runs, earlierDirectory is gone on both App API and /mcp.
    const afterNextApi = ok(
      await core.call('thread.read', { workspaceId, threadId }, owner.session)
    );
    expect(afterNextApi.earlierDirectory).toBeUndefined();
    const afterNextMcp = await mcp.use('thread_read', { workspaceId, threadId });
    expect(afterNextMcp.refused).toBe(false);
    expect(afterNextMcp.answer.earlierDirectory).toBeUndefined();
  }, 240_000);

  it('omits earlierDirectory for a caller who may only read and reports other_user_work without naming anyone for another member who may start Tasks', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;

    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Shared restored work', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const first = await runAndLeave(core, host, hostPatch('first'), threadId, {}, owner);
    expect(first.end.status).toBe('completed');
    const backup = await sealBackup(core);
    await restoreBackup(core, backup);

    // Member with turn.run on the shared Thread sees other_user_work with no choice/refs/user identity.
    const memberWithRun = ok(
      await core.call('thread.read', { workspaceId, threadId }, member.session)
    );
    expect(memberWithRun.earlierDirectory).toEqual({
      status: 'unavailable',
      reason: 'other_user_work',
      message: expect.any(String),
    });
    expect(memberWithRun.earlierDirectory.choice).toBeUndefined();
    const messageText = String(memberWithRun.earlierDirectory.message);
    expect(messageText).not.toContain('wst_');
    expect(messageText).not.toContain('wsl_');
    expect(messageText).not.toContain(owner.userId);
    expect(messageText).not.toContain(owner.email);

    // Owner still sees available, and if member attempts to use owner's choice, start refuses identically.
    const ownerRead = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
    expect(ownerRead.earlierDirectory?.status).toBe('available');
    const memberStart = await runAndLeave(
      core,
      host,
      null,
      threadId,
      { workerStorageChoice: ownerRead.earlierDirectory.choice },
      member
    );
    expect(memberStart.end).toMatchObject({
      status: 'failed',
      error: { code: 'worker_storage_unavailable' },
    });

    // Restrict Thread so member has thread.read ONLY (cannot start Tasks here): earlierDirectory is absent
    // on both App API and /mcp thread_read.
    await restrictThread(core, workspaceId, owner, {
      target: threadId,
      readers: [member],
      actions: ['thread.read'],
    });
    const memberReadOnly = ok(
      await core.call('thread.read', { workspaceId, threadId }, member.session)
    );
    expect(memberReadOnly.earlierDirectory).toBeUndefined();
    const { token: memberToken } = await issueToken(core, seed.team.administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const memberMcp = await connectAgent(core, memberToken);
    const memberMcpRead = await memberMcp.use('thread_read', { workspaceId, threadId });
    expect(memberMcpRead.refused).toBe(false);
    expect(memberMcpRead.answer.earlierDirectory).toBeUndefined();
  }, 180_000);

  it('reports secret_unavailable without opening secrets or writing Audit records, and keeps unused credential-helper directories available', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkersWithSecrets(seed, SECRETS);

    host.worker = async (turn: WorkerTurn) => {
      host.leave(turn, Buffer.from('OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:clean\n'));
      await completeTurn(turn);
    };
    const first = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    await released(core, seed);
    const threadId = first.threadId;

    const backup = await sealBackup(core);

    // Second Worker after backup gets IN_FILE secret (secret in Sandbox -> blocked after restore).
    host.worker = async (turn: WorkerTurn) => {
      await turn.start();
      host.leave(turn, Buffer.from(`OPENKIT_ARCHIVE_V1\nfile:.env\ncontent:TOKEN=${IN_FILE}\n`));
      accepted(await turn.finish());
    };
    const secondTask: WorkerTask = {
      workspaceId,
      threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId, input: 'Use file secret.' },
          owner.session
        )
      ).turn.id as string,
    };
    const secondEnd = await endOfTask(core, host, secondTask, owner);
    expect(secondEnd.error?.code).toBe('worker_files_contain_secret');
    await released(core, seed);

    await restoreBackup(core, backup);
    await host.disconnect();
    await core.stop();
    await takeSecretFromAgent(core, seed);
    const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    host.worker = completeTurn;

    const auditBefore = ok(
      await again.call('audit.workspace-list', { workspaceId, limit: 200 }, administrator.session)
    ).auditEvents as unknown[];
    const vaultUsesBefore = ok(
      await again.call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords as unknown[];

    for (const _ of [1, 2]) {
      const read = ok(await again.call('thread.read', { workspaceId, threadId }, owner.session));
      expect(read.earlierDirectory).toEqual({
        status: 'unavailable',
        reason: 'secret_unavailable',
        message: expect.any(String),
      });
      expect(read.earlierDirectory.choice).toBeUndefined();
      const text = String(read.earlierDirectory.message);
      expect(text).not.toContain(IN_FILE);
      expect(text).not.toContain('wst_');
      expect(text).not.toContain('wsl_');
      expect(text).not.toContain('grt_');
      expect(text).not.toContain('vref_');
    }

    const auditAfter = ok(
      await again.call('audit.workspace-list', { workspaceId, limit: 200 }, administrator.session)
    ).auditEvents as unknown[];
    const vaultUsesAfter = ok(
      await again.call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords as unknown[];
    expect(auditAfter).toEqual(auditBefore);
    expect(vaultUsesAfter).toEqual(vaultUsesBefore);

    // Confirm Task start refuses with the same underlying secret rule.
    const { items } = ok(
      await again.call('worker-environment.list', { workspaceId }, administrator.session)
    );
    const listedStorage = (items as { storageRef: string; revision: number }[])[0];
    expect(listedStorage).toBeDefined();
    const { storageRef, revision } = listedStorage!;
    const refused = await runAndLeave(again, host, null, threadId, {
      workerStorageChoice: {
        kind: 'selected',
        purpose: 'work',
        storageRef,
        expectedRevision: revision,
      },
    });
    expect(refused.end).toMatchObject({
      status: 'failed',
      error: { code: 'worker-secret-unavailable' },
    });
    await stopCores();

    // Companion check: an unused credential-helper secret does NOT close the earlier directory after restore.
    {
      const unused = await openWorkersWithSecrets(seed, [SECRETS[1]!]);
      unused.host.worker = async (turn: WorkerTurn) => {
        unused.host.leave(turn, Buffer.from('OPENKIT_ARCHIVE_V1\nfile:ok.md\ncontent:clean\n'));
        await completeTurn(turn);
      };
      const t1 = await startTask(unused.core, workspaceId, owner);
      expect((await endOfTask(unused.core, unused.host, t1, owner)).status).toBe('completed');
      await released(unused.core, seed);
      const b1 = await sealBackup(unused.core);
      const t2: WorkerTask = {
        workspaceId,
        threadId: t1.threadId,
        turnId: ok(
          await unused.core.call(
            'task.start',
            { workspaceId, threadId: t1.threadId, input: 'No secret asked.' },
            owner.session
          )
        ).turn.id as string,
      };
      expect((await endOfTask(unused.core, unused.host, t2, owner)).status).toBe('completed');
      await released(unused.core, seed);
      await restoreBackup(unused.core, b1);
      await unused.host.disconnect();
      await unused.core.stop();
      await takeSecretFromAgent(unused.core, seed);
      const reopened = await startCore({
        dataRoot: unused.core.dataRoot,
        mode: 'server',
        identified: true,
      });
      await unused.host.connect();
      unused.host.worker = completeTurn;

      const auditBeforeUnused = ok(
        await reopened.call(
          'audit.workspace-list',
          { workspaceId, limit: 200 },
          administrator.session
        )
      ).auditEvents as unknown[];
      const vaultBeforeUnused = ok(
        await reopened.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as unknown[];
      const readUnused = ok(
        await reopened.call('thread.read', { workspaceId, threadId: t1.threadId }, owner.session)
      );
      expect(readUnused.earlierDirectory?.status).toBe('available');
      const auditAfterUnused = ok(
        await reopened.call(
          'audit.workspace-list',
          { workspaceId, limit: 200 },
          administrator.session
        )
      ).auditEvents as unknown[];
      const vaultAfterUnused = ok(
        await reopened.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as unknown[];
      expect(auditAfterUnused).toEqual(auditBeforeUnused);
      expect(vaultAfterUnused).toEqual(vaultBeforeUnused);

      const started = await runAndLeave(reopened, unused.host, null, t1.threadId, {
        workerStorageChoice: readUnused.earlierDirectory.choice,
      });
      expect(started.end.status).toBe('completed');
    }
  }, 180_000);

  it('reports git_after_backup when the earlier directory has Git work without a cursor after restore', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await attachSources(core, ATTACHED_REPO);
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Route C Git offer', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const backup = await sealBackup(core);

    const first = await runAndLeave(core, host, simpleDiff('repo.txt', 'git edit'), threadId);
    expect(first.end.status).toBe('completed');

    await restoreBackup(core, backup);

    const read = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
    expect(read.earlierDirectory).toEqual({
      status: 'unavailable',
      reason: 'git_after_backup',
      message: expect.stringContaining(
        'already has Git work, and Core has no record of the commit with which it began'
      ),
    });
    expect(read.earlierDirectory.choice).toBeUndefined();

    // Confirm Task start refuses with the same shared source check.
    const { items } = ok(
      await core.call('worker-environment.list', { workspaceId }, administrator.session)
    );
    const listedStorage = (items as { storageRef: string; revision: number }[])[0];
    expect(listedStorage).toBeDefined();
    const { storageRef, revision } = listedStorage!;
    const refused = await runAndLeave(core, host, null, threadId, {
      workerStorageChoice: {
        kind: 'selected',
        purpose: 'work',
        storageRef,
        expectedRevision: revision,
      },
    });
    expect(refused.end).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_data_source_blocked' },
    });
  }, 180_000);

  it('reports storage_unavailable for a fenced Host, omits when purged, and keeps thread.read 200 OK when NanoHost store is lost (A-STO-25)', async () => {
    const { workspaceId, owner, administrator } = seed.team;

    // 1. Purged earlier storage omits earlierDirectory cleanly.
    {
      const { core, host } = await openWorkers(seed);
      const first = await runAndLeave(core, host, hostPatch('first'));
      expect(first.end.status).toBe('completed');
      const threadId = first.task.threadId;
      // Archive + unarchive without restore does NOT create an earlierDirectory offer.
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
      expect(
        ok(await core.call('thread.read', { workspaceId, threadId }, owner.session))
          .earlierDirectory
      ).toBeUndefined();
      const backup = await sealBackup(core);
      await restoreBackup(core, backup);

      // Archive freezes the Workspace (cannot start a Task -> earlierDirectory omitted); unarchive restores it.
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      expect(
        ok(await core.call('thread.read', { workspaceId, threadId }, owner.session))
          .earlierDirectory
      ).toBeUndefined();
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));

      const offered = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
      expect(offered.earlierDirectory?.status).toBe('available');
      const { storageRef, expectedRevision } = offered.earlierDirectory.choice;
      const requestId = randomUUID();
      ok(
        await core.call(
          'worker-environment.purge',
          {
            workspaceId,
            storageRef,
            expectedRevision,
            confirmation: workerEnvironmentPurgeConfirmation({ storageRef, expectedRevision }),
            requestId,
          },
          administrator.session,
          requestId
        )
      );
      const afterPurge = ok(
        await core.call('thread.read', { workspaceId, threadId }, owner.session)
      );
      expect(afterPurge.earlierDirectory).toBeUndefined();
      await stopCores();
    }

    // 2. Fenced Host reports storage_unavailable with a plain message naming no storage/slot refs.
    {
      const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
      await host.disconnect();
      host.canLoseNetwork = true;
      await host.connect();
      const first = await runAndLeave(core, host, hostPatch('first'));
      expect(first.end).toMatchObject({ status: 'completed' });
      const threadId = first.task.threadId;
      const backup = await sealBackup(core);
      await restoreBackup(core, backup);

      await host.loseNetwork();
      let fenceView!: { hostId: string; expectedRevision: number; refusal?: { code?: string } };
      await expect
        .poll(
          async () => {
            fenceView = ok(
              await core.call('nanohost.fence-read', { hostId: HOST }, administrator.session)
            );
            // Core can see the end of the connection only after a first jump, and it counts as a sign of the Host.
            if (fenceView.refusal) await core.passTime(HOST_SILENCE_MS);
            return fenceView.refusal?.code;
          },
          { timeout: 45_000, interval: 100 }
        )
        .toBeUndefined();
      ok(
        await core.call(
          'nanohost.fence',
          {
            hostId: fenceView.hostId,
            expectedRevision: fenceView.expectedRevision,
            machineCannotRunAgain: true,
          },
          administrator.session
        )
      );

      const fencedRead = ok(
        await core.call('thread.read', { workspaceId, threadId }, owner.session)
      );
      expect(fencedRead.earlierDirectory).toEqual({
        status: 'unavailable',
        reason: 'storage_unavailable',
        message: expect.stringMatching(/fenced/i),
      });
      expect(fencedRead.earlierDirectory.choice).toBeUndefined();
      expect(String(fencedRead.earlierDirectory.message)).not.toContain('wst_');
      expect(String(fencedRead.earlierDirectory.message)).not.toContain('wsl_');

      // 3. Lost NanoHost store keeps thread.read 200 OK with earlierDirectory omitted (A-STO-25).
      const dataRoot = core.dataRoot;
      await core.stop();
      const nhPath = serverStoragePath(dataRoot, 'nanohost');
      for (const suffix of ['', '-wal', '-shm']) {
        await rm(`${nhPath}${suffix}`, { force: true });
      }
      const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
      const withoutHostStore = await restarted.call(
        'thread.read',
        { workspaceId, threadId },
        owner.session
      );
      expect(withoutHostStore.status).toBe(200);
      expect(withoutHostStore.body.earlierDirectory).toBeUndefined();
    }
  }, 240_000);

  it('keeps thread.read open when a record behind earlierDirectory is damaged, omits available, and logs the redacted cause', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await runAndLeave(core, host, hostPatch('first'));
    expect(first.end.status).toBe('completed');
    const threadId = first.task.threadId;
    const backup = await sealBackup(core);
    await restoreBackup(core, backup);

    const healthy = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
    expect(healthy.earlierDirectory?.status).toBe('available');

    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();

    // Damage the stored snapshot pair JSON bytes on disk so reading the cursor behind earlierDirectory fails with sandbox-capture-state-invalid while control_threads stays intact.
    const wsDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      2
    );
    const marker = Buffer.from('{"tree":"', 'utf8');
    const replacement = Buffer.from('{damaged"', 'utf8');
    let replaced = 0;
    for (const candidatePath of [wsDbPath, `${wsDbPath}-wal`]) {
      let bytes: Buffer;
      try {
        bytes = await readFile(candidatePath);
      } catch {
        continue;
      }
      let fileReplaced = 0;
      let offset = 0;
      while (offset < bytes.length) {
        const idx = bytes.indexOf(marker, offset);
        if (idx === -1) break;
        replacement.copy(bytes, idx);
        fileReplaced += 1;
        offset = idx + marker.length;
      }
      if (fileReplaced > 0) {
        await writeFile(candidatePath, bytes);
        replaced += fileReplaced;
      }
    }
    expect(replaced).toBeGreaterThanOrEqual(1);

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const reply = await restarted.call('thread.read', { workspaceId, threadId }, owner.session);
    expect(reply.status).toBe(200);
    expect(reply.body.id).toBe(threadId);
    expect(reply.body.earlierDirectory).toBeUndefined();
    expect(restarted.output()).toContain('thread_earlier_directory_unavailable');
  }, 180_000);
});
