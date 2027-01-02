// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  mergeBootConfig,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { reserveHostPort } from '../test-support/host-port.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import {
  activateImage,
  CANCELLED,
  eventually,
  OutsideHost,
  openWorkers,
  preparationOfTheImage,
  seedWorkers,
  startTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { startWorkerEnvironmentActivateOffMain } from '../worker-environments/worker-environment-storage-ops.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openWorkspaceDb } from './db.js';
import { coreDbPath } from './fs-layout.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';

let baseTeam: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  baseTeam = await seedTeam();
}, 120_000);

afterAll(async () => {
  await disposeCores();
});

async function configureTestHost(dataRoot: string): Promise<{ port: number; slots: string }> {
  const slots = join(dirname(dataRoot), 'host-credentials');
  const port = await reserveHostPort();
  await mkdir(slots, { recursive: true });
  const slot = (name: string) => ({
    secretPath: join(slots, `${name}.token`),
    companionPath: join(slots, `${name}.meta`),
  });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  );
  await mergeBootConfig(dataRoot, {
    nanohost: {
      bind: { host: '127.0.0.1', port },
      credentialRef: 'nanohost-transport:stand-in',
      credentialSlots: { A: slot('A'), B: slot('B') },
      deploymentId,
      identityId: 'stand-in-host',
      rendezvousUrl: `http://127.0.0.1:${port}`,
    },
  });
  return { port, slots };
}

async function openSeededDeployment() {
  const dataRoot = await copyRoot(baseTeam.dataRoot);
  const place = await configureTestHost(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const host = new OutsideHost(place);
  return { ...baseTeam, dataRoot, place, core, host };
}

const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: 'agent_codex_host',
};

async function enrollTestHost(core: Core, administrator: Person): Promise<void> {
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  ok(
    await core.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'A', expiresAt },
      administrator.session
    )
  );
}

describe('off-Main worker-environment operations', () => {
  it('prepares, observes, activates, replays across restart, and enforces administrator authority', async () => {
    const { administrator, member, dataRoot, workspaceId, core, host } =
      await openSeededDeployment();

    try {
      await enrollTestHost(core, administrator);
      await host.connect();

      // Non-administrator cannot list, purge, prepare, or activate Worker environments.
      const deniedList = await core.call(
        'worker-environment.list',
        { workspaceId, limit: 10 },
        member.session
      );
      expect(deniedList.status).toBe(403);

      const purgeStorageRef = allocateEntityId('wst');
      const deniedPurge = await core.call(
        'worker-environment.purge',
        {
          workspaceId,
          storageRef: purgeStorageRef,
          expectedRevision: 1,
          confirmation: workerEnvironmentPurgeConfirmation({
            storageRef: purgeStorageRef,
            expectedRevision: 1,
          }),
          requestId: randomUUID(),
        },
        member.session
      );
      expect(deniedPurge.status).toBe(403);

      const adminList = ok(
        await core.call(
          'worker-environment.list',
          { workspaceId, limit: 10 },
          administrator.session
        )
      );
      expect(adminList).toEqual({ items: [], nextCursor: null });

      const missingStatus = await core.call(
        'worker-environment.status',
        { workspaceId, storageRef: allocateEntityId('wst') },
        administrator.session
      );
      expect(missingStatus.status).toBe(404);

      // Prepare image via worker-environment.prepare + turn.read.preparation.
      const prepareInput = await preparationOfTheImage(core, administrator);
      const deniedPrepare = await core.call(
        'worker-environment.prepare',
        prepareInput,
        member.session,
        randomUUID()
      );
      expect(deniedPrepare.status).toBe(403);

      const prepareRequestId = randomUUID();
      const accepted = ok(
        await core.call(
          'worker-environment.prepare',
          prepareInput,
          administrator.session,
          prepareRequestId
        )
      );
      expect(accepted.workspaceId).toBeTruthy();
      expect(accepted.turnId).toBeTruthy();

      const turnRef = {
        workspaceId: accepted.workspaceId,
        threadId: prepareInput.administrationThreadId,
        turnId: accepted.turnId,
      };

      const resolved = await eventually(
        'prepared Worker image',
        async () => {
          const read = ok(await core.call('turn.read', turnRef, administrator.session));
          return read.preparation?.state && read.preparation.state !== 'pending'
            ? read.preparation
            : undefined;
        },
        host
      );
      expect(resolved.state).toBe('resolved');
      expect(resolved.result?.image?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

      // Non-administrator cannot activate the candidate.
      const deniedActivate = await activateImage(core, member, resolved.result);
      expect(deniedActivate.status).toBe(403);

      // Administrator activates the exact confirmed candidate.
      const activateRequestId = randomUUID();
      const activateInput = {
        affectedStorage: resolved.result.affectedStorage,
        configuration: resolved.result.configuration,
        confirmation: resolved.result.activationConfirmation,
        replaceNow: resolved.result.replaceNow,
        resolvedCandidate: resolved.result.resolvedCandidate,
        target: resolved.result.target,
      };
      const activated = await core.call(
        'worker-environment.activate',
        activateInput,
        administrator.session,
        activateRequestId
      );
      expect(activated.status, activated.raw).toBe(200);
      expect(activated.body).toMatchObject({
        requestId: activateRequestId,
        target: activateInput.target,
        configuration: {
          revision: expect.any(String),
        },
      });

      // Exact repeat of prepare and activate replay identically after Core restart.
      await host.disconnect();
      await core.stop();

      const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
      const replayedPrepare = ok(
        await restarted.call(
          'worker-environment.prepare',
          prepareInput,
          administrator.session,
          prepareRequestId
        )
      );
      expect(replayedPrepare).toEqual(accepted);

      const replayedRead = ok(await restarted.call('turn.read', turnRef, administrator.session));
      expect(replayedRead.preparation).toEqual(resolved);

      const replayedActivate = ok(
        await restarted.call(
          'worker-environment.activate',
          activateInput,
          administrator.session,
          activateRequestId
        )
      );
      expect(replayedActivate).toEqual(activated.body);

      // Reusing a requestId with different input refuses with 409 idempotency_key_conflict.
      const conflictPrepare = await restarted.call(
        'worker-environment.prepare',
        { ...prepareInput, target: { kind: 'agent', agentId: 'different-agent' } },
        administrator.session,
        prepareRequestId
      );
      expect(conflictPrepare.status).toBe(409);

      await restarted.stop();
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });

  it('keeps an uncertain closeout generic when the resolved Artifact already exists (A-PRT-115)', async () => {
    const { dataRoot, administrator, core, host } = await openSeededDeployment();
    const { session } = administrator;
    await enrollTestHost(core, administrator);
    await host.connect();
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    const turn = { ...accepted, threadId: input.administrationThreadId };
    await expect
      .poll(async () => ok(await core.call('turn.read', turn, session)).preparation.state, {
        timeout: 30_000,
      })
      .toBe('resolved');
    await host.disconnect();
    await core.stop();

    // Publication and Turn completion commit together. No public operation can leave a resolved
    // Artifact without the terminal Turn status and its ending receipt.
    const { sqlite: db } = openWorkspaceDb(dataRoot, turn.workspaceId);
    try {
      const changed = db
        .prepare(`UPDATE control_turns SET status = 'Running',
          record_json = json_set(json_remove(record_json, '$.terminalReason'), '$.completedAt', null)
          WHERE id = ?`)
        .run(turn.turnId);
      expect(changed.changes).toBe(1);
      const ending = db
        .prepare('DELETE FROM lifecycle_original_commits WHERE original_key = ?')
        .run(`turn-end:${turn.turnId}`);
      expect(ending.changes).toBe(1);
    } finally {
      db.close();
    }
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    await expect
      .poll(async () => ok(await restarted.call('turn.read', turn, session)), { timeout: 10_000 })
      .toMatchObject({
        status: 'failed',
        preparation: { state: 'recovery-required' },
        error: {
          code: 'recovery_required',
          message: expect.stringMatching(/inspect.*original.*preparation/i),
          presentation: {
            class: 'unknown-outcome',
            summary: expect.stringMatching(/could not confirm.*outcome/i),
          },
        },
      });
    const finalRead = ok(await restarted.call('turn.read', turn, session));
    expect(finalRead.error.message).not.toMatch(/start the preparation again/i);
    expect(finalRead.error.presentation.summary).toMatch(/inspect recorded effects/i);
    expect(finalRead.error.presentation.summary).not.toMatch(/start the preparation again/i);
    await restarted.stop();
  }, 120_000);

  it('refuses a prepared image when Host inspection returns a different digest', async () => {
    const { administrator, core, host } = await openSeededDeployment();

    try {
      await enrollTestHost(core, administrator);
      await host.connect();
      const expectedDigest = `sha256:${'a'.repeat(64)}`;
      const mismatchedDigest = `sha256:${'e'.repeat(64)}`;
      host.imagesByReference.set(expectedDigest, { ...host.image, digest: expectedDigest });
      host.images.set(expectedDigest, { ...host.image, digest: mismatchedDigest });

      const baseInput = await preparationOfTheImage(core, administrator);
      const prepareInput = {
        ...baseInput,
        declaration: {
          kind: 'reference' as const,
          pullPolicy: 'never' as const,
          ref: expectedDigest,
        },
      };
      const accepted = ok(
        await core.call('worker-environment.prepare', prepareInput, administrator.session)
      );
      const turnRef = {
        workspaceId: accepted.workspaceId,
        threadId: prepareInput.administrationThreadId,
        turnId: accepted.turnId,
      };
      const terminal = await eventually(
        'mismatched digest preparation refusal',
        async () => {
          const read = ok(await core.call('turn.read', turnRef, administrator.session));
          return read.preparation?.state && read.preparation.state !== 'pending' ? read : undefined;
        },
        host
      );
      expect(terminal.preparation.state).toBe('failed');
      expect(terminal.preparation).not.toHaveProperty('result');
      expect(terminal.status).toBe('failed');
      expect(terminal.error?.message).toContain('The Worker environment was not changed.');
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });

  it('A1 & A6: ended initiating session cannot admit/publish across restart even when another admin session observes, and result-only recovery binds fresh requestId for already-resolved candidates', async () => {
    const { administrator, dataRoot, core, host } = await openSeededDeployment();

    try {
      await enrollTestHost(core, administrator);
      // Open a second independent admin session that stays active throughout.
      const sessionB = await openSession(core, 'administrator');

      // Keep Host offline while Session A accepts a preparation.
      const prepareInputA = await preparationOfTheImage(core, administrator);
      const reqA = randomUUID();
      const acceptedA = ok(
        await core.call('worker-environment.prepare', prepareInputA, administrator.session, reqA)
      );
      const turnRefA = {
        workspaceId: acceptedA.workspaceId,
        threadId: prepareInputA.administrationThreadId,
        turnId: acceptedA.turnId,
      };
      await core.stop();

      // End Session A in core.sqlite while keeping Session B (newest session) and admin token alive.
      const db = new Database(coreDbPath(dataRoot));
      try {
        const sessions = db
          .prepare('SELECT id FROM session WHERE user_id = ? ORDER BY created_at ASC, id ASC')
          .all(administrator.userId) as Array<{ id: string }>;
        expect(sessions.length).toBeGreaterThanOrEqual(2);
        db.prepare('DELETE FROM session WHERE id = ?').run(sessions[0]!.id);
      } finally {
        db.close();
      }

      // Restart Core with Host online and let Session B observe the Turn.
      const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
      try {
        await host.connect();
        const observedA = await eventually(
          'ended-session preparation refusal',
          async () => {
            const read = ok(await restarted.call('turn.read', turnRefA, sessionB.session));
            return read.preparation?.state && read.preparation.state !== 'pending'
              ? read.preparation
              : undefined;
          },
          host
        );
        expect(observedA.state).toBe('recovery-required');
        expect(observedA).not.toHaveProperty('result');

        // Confirm ZERO image desired objects were admitted for Session A's preparation.
        const inspectDb = new Database(coreDbPath(dataRoot), { readonly: true });
        try {
          const admittedImages = inspectDb
            .prepare(`SELECT COUNT(*) AS count FROM host_desired_objects WHERE kind = 'image'`)
            .get() as { count: number };
          expect(admittedImages.count).toBe(0);
        } finally {
          inspectDb.close();
        }

        // --- A6: Result-only recovery binds fresh recovery requestId even when resolved Artifact already exists ---
        const adminThreadId = prepareInputA.administrationThreadId;
        const prep1Input = { ...prepareInputA, administrationThreadId: adminThreadId };
        const accepted1 = ok(
          await restarted.call(
            'worker-environment.prepare',
            prep1Input,
            sessionB.session,
            randomUUID()
          )
        );
        const resolved1 = await eventually(
          'candidate 1 resolved',
          async () => {
            const read = ok(
              await restarted.call(
                'turn.read',
                {
                  workspaceId: accepted1.workspaceId,
                  threadId: adminThreadId,
                  turnId: accepted1.turnId,
                },
                sessionB.session
              )
            );
            return read.preparation?.state && read.preparation.state !== 'pending'
              ? read.preparation
              : undefined;
          },
          host
        );
        expect(resolved1.state).toBe('resolved');

        const accepted2 = ok(
          await restarted.call(
            'worker-environment.prepare',
            prep1Input,
            sessionB.session,
            randomUUID()
          )
        );
        const resolved2 = await eventually(
          'candidate 2 resolved',
          async () => {
            const read = ok(
              await restarted.call(
                'turn.read',
                {
                  workspaceId: accepted2.workspaceId,
                  threadId: adminThreadId,
                  turnId: accepted2.turnId,
                },
                sessionB.session
              )
            );
            return read.preparation?.state && read.preparation.state !== 'pending'
              ? read.preparation
              : undefined;
          },
          host
        );
        expect(resolved2.state).toBe('resolved');
        expect(resolved1.result.authoredCandidate.artifactId).not.toBe(
          resolved2.result.authoredCandidate.artifactId
        );

        const recoverReqId = randomUUID();
        const recovered1 = ok(
          await restarted.call(
            'worker-environment.recover',
            {
              administrationThreadId: adminThreadId,
              recoverFrom: resolved1.result.authoredCandidate,
            },
            sessionB.session,
            recoverReqId
          )
        );
        expect(recovered1.resolvedCandidate).toEqual(resolved1.result.resolvedCandidate);

        // Exact repeat replays cleanly.
        const replayedRecover1 = ok(
          await restarted.call(
            'worker-environment.recover',
            {
              administrationThreadId: adminThreadId,
              recoverFrom: resolved1.result.authoredCandidate,
            },
            sessionB.session,
            recoverReqId
          )
        );
        expect(replayedRecover1).toEqual(recovered1);

        // Reusing the SAME recovery requestId for a second already-resolved candidate MUST refuse 409!
        const conflictRecover2 = await restarted.call(
          'worker-environment.recover',
          {
            administrationThreadId: adminThreadId,
            recoverFrom: resolved2.result.authoredCandidate,
          },
          sessionB.session,
          recoverReqId
        );
        expect(conflictRecover2.status).toBe(409);
        expect(conflictRecover2.body?.code).toBe('idempotency_key_conflict');
      } finally {
        await host.disconnect();
        await restarted.stop();
      }
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });

  it('A4: closes an interrupted Running activation Turn on boot without repeating config effects and unblocks fresh activations', async () => {
    const { administrator, dataRoot, core, host } = await openSeededDeployment();

    try {
      await enrollTestHost(core, administrator);
      await host.connect();
      const prepareInput = await preparationOfTheImage(core, administrator);
      const accepted = ok(
        await core.call(
          'worker-environment.prepare',
          prepareInput,
          administrator.session,
          randomUUID()
        )
      );
      const resolved = await eventually(
        'resolved candidate for A4',
        async () => {
          const read = ok(
            await core.call(
              'turn.read',
              {
                workspaceId: accepted.workspaceId,
                threadId: prepareInput.administrationThreadId,
                turnId: accepted.turnId,
              },
              administrator.session
            )
          );
          return read.preparation?.state && read.preparation.state !== 'pending'
            ? read.preparation
            : undefined;
        },
        host
      );
      expect(resolved.state).toBe('resolved');
      const configBeforeBoot = await readStandingConfig(core, administrator.session, AGENT_KEY);
      await host.disconnect();
      await core.stop();

      // Simulate a crash right after startActivate left a Running administration Turn.
      const interruptedReqId = randomUUID();
      const activateInput = {
        affectedStorage: resolved.result.affectedStorage,
        configuration: resolved.result.configuration,
        confirmation: resolved.result.activationConfirmation,
        replaceNow: resolved.result.replaceNow,
        resolvedCandidate: resolved.result.resolvedCandidate,
        target: resolved.result.target,
      };
      const started = await startWorkerEnvironmentActivateOffMain(dataRoot, {
        workspaceId: accepted.workspaceId,
        caller: {
          kind: 'user',
          userId: administrator.userId,
          isDeploymentAdministrator: true,
          closed: EMPTY_CLOSED_THREADS,
        },
        threadId: prepareInput.administrationThreadId,
        request: { ...activateInput, requestId: interruptedReqId },
      });
      await shutdownAllCoreStorageClients();

      // Restart Core: boot recovery closes the Running activation Turn (T11) before listeners open.
      const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
      try {
        await host.connect();
        // Agent standing configuration was NOT mutated by boot recovery.
        const configAfterBoot = await readStandingConfig(
          restarted,
          administrator.session,
          AGENT_KEY
        );
        expect(configAfterBoot.currentRevisionId).toBe(configBeforeBoot.currentRevisionId);
        expect(configAfterBoot.document).toEqual(configBeforeBoot.document);

        // Original interrupted activation Turn is now terminal (interrupted).
        const interruptedTurn = ok(
          await restarted.call(
            'turn.read',
            {
              workspaceId: accepted.workspaceId,
              threadId: prepareInput.administrationThreadId,
              turnId: started.turnId,
            },
            administrator.session
          )
        );
        expect(interruptedTurn.status).toBe('interrupted');
        expect(interruptedTurn.error?.code).toBe('worker_environment_activation_interrupted');

        // Retrying the same activation requestId returns 409 recovery_required.
        const sameRetry = await restarted.call(
          'worker-environment.activate',
          activateInput,
          administrator.session,
          interruptedReqId
        );
        expect(sameRetry.status).toBe(409);
        expect(sameRetry.body?.code).toBe('recovery_required');

        // A fresh activation requestId succeeds cleanly (NO thread_busy!).
        const freshActivate = await restarted.call(
          'worker-environment.activate',
          activateInput,
          administrator.session,
          randomUUID()
        );
        expect(freshActivate.status, freshActivate.raw).toBe(200);
      } finally {
        await host.disconnect();
        await restarted.stop();
      }
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });

  it('immediate replaceNow activation fences the live resident Worker and starts its successor Turn', async () => {
    const provider = await startModelProvider();
    try {
      const seed = await seedWorkers(provider);
      const { core, host } = await openWorkers(seed);
      const { administrator } = seed.team;
      let releaseWorker: (() => void) | undefined;
      const workerReleased = new Promise<void>((resolve) => {
        releaseWorker = resolve;
      });
      try {
        const adminWorkspaceId = ok(
          await core.call('workspace.create', { name: 'Admin ReplaceNow' }, administrator.session)
        ).id as string;
        // Hold the first Worker Turn open until Core delivers turn.interrupt to the Harness.
        let finishInterruptedWorker: (() => void) | undefined;
        host.worker = async (turn) => {
          await turn.start();
          finishInterruptedWorker = () => {
            void turn.finish(CANCELLED);
          };
          await workerReleased;
        };
        const firstTask = await startTask(core, adminWorkspaceId, administrator);
        await workerTurn(host, firstTask);

        // Prepare with replaceNow targeting the live resident Thread.
        const basePrepare = await preparationOfTheImage(core, administrator);
        const replaceNow = {
          workspaceId: adminWorkspaceId,
          threadId: firstTask.threadId,
          prompt: 'Continue on the updated Worker environment.',
        };
        const prepAccepted = ok(
          await core.call(
            'worker-environment.prepare',
            { ...basePrepare, replaceNow },
            administrator.session,
            randomUUID()
          )
        );
        const resolved = await eventually(
          'replaceNow candidate resolved',
          async () => {
            const read = ok(
              await core.call(
                'turn.read',
                {
                  workspaceId: prepAccepted.workspaceId,
                  threadId: basePrepare.administrationThreadId,
                  turnId: prepAccepted.turnId,
                },
                administrator.session
              )
            );
            return read.preparation?.state && read.preparation.state !== 'pending'
              ? read.preparation
              : undefined;
          },
          host
        );
        expect(resolved.state).toBe('resolved');
        expect(resolved.result.affectedStorage).toHaveLength(1);

        // When the writer fence sends turn.interrupt, the first Worker exits cancelled; the successor completes normally.
        host.answer = async (command) => {
          if (command.operation === 'turn.interrupt') {
            finishInterruptedWorker?.();
            releaseWorker?.();
          }
          return undefined;
        };
        host.worker = async (turn) => {
          await turn.start();
          turn.say('Running on updated environment.');
          await turn.finish();
        };

        // Activate with replaceNow: fences the first Worker and admits the successor Turn.
        const activated = ok(await activateImage(core, administrator, resolved.result));
        expect(activated.affected).toHaveLength(1);
        expect(
          ['fenced', 'reattached'],
          `affected=${JSON.stringify(activated.affected)}`
        ).toContain(activated.affected[0]?.disposition);

        // Original Turn was interrupted by the writer fence, and successor Turn started on the updated environment.
        const originalTurn = ok(
          await core.call('turn.read', { ...firstTask }, administrator.session)
        );
        expect(['interrupted', 'cancelled']).toContain(originalTurn.status);
        const successorWorker = await eventually(
          'successor Worker started',
          async () =>
            host.turns.find(
              (turn) =>
                turn.lineage.threadId === firstTask.threadId &&
                turn.lineage.turnId !== firstTask.turnId
            ),
          host
        );
        expect(successorWorker.lineage.threadId).toBe(firstTask.threadId);
        expect(successorWorker.package.runtime.image).toMatchObject({
          kind: 'reference',
          ref: resolved.result.image.digest,
        });
        expect(successorWorker.input).toContain('Continue on the updated Worker environment.');
      } finally {
        releaseWorker?.();
        await host.disconnect();
        await core.stop();
      }
    } finally {
      await provider.close();
    }
  });

  it('reuses a pinned offline image (pullPolicy: never), coalesces repeated prepare requests, and rolls back activation cleanly across restart (A-PRT-101..109, A-PRT-113..115)', async () => {
    const { administrator, dataRoot, core, host } = await openSeededDeployment();
    const digestV1 = `sha256:${'1'.repeat(64)}`;
    const digestV2 = `sha256:${'2'.repeat(64)}`;
    const readPinnedImage = async (running: Core = core) =>
      (await readStandingConfig(running, administrator.session, AGENT_KEY)).document.runtime
        .image as {
        kind: string;
        pullPolicy: string;
        ref: string;
      };

    try {
      await enrollTestHost(core, administrator);
      host.images.set(digestV1, { ...host.image, digest: digestV1 });
      host.images.set(digestV2, { ...host.image, digest: digestV2 });
      host.imagesByReference.set(digestV1, { ...host.image, digest: digestV1 });
      host.imagesByReference.set(digestV2, { ...host.image, digest: digestV2 });
      await host.connect();

      const waitResolved = (threadId: string, workspaceId: string, turnId: string) =>
        eventually(
          'offline pinned image preparation resolved',
          async () => {
            const read = ok(
              await core.call('turn.read', { workspaceId, threadId, turnId }, administrator.session)
            );
            return read.preparation?.state && read.preparation.state !== 'pending'
              ? read.preparation
              : undefined;
          },
          host
        );

      // 1. Offline pinned image reuse (`pullPolicy: 'never'`) with concurrent coalesced replay under one requestId.
      const baseV1 = await preparationOfTheImage(core, administrator);
      const offlineV1Input = {
        ...baseV1,
        declaration: { kind: 'reference' as const, pullPolicy: 'never' as const, ref: digestV1 },
      };
      const reqV1 = randomUUID();
      const [firstAccept, secondAccept] = await Promise.all([
        core.call('worker-environment.prepare', offlineV1Input, administrator.session, reqV1),
        core.call('worker-environment.prepare', offlineV1Input, administrator.session, reqV1),
      ]);
      expect(firstAccept.status).toBe(202);
      expect(secondAccept.status).toBe(202);
      expect(ok(secondAccept)).toEqual(ok(firstAccept));

      const resolvedV1 = await waitResolved(
        offlineV1Input.administrationThreadId,
        ok(firstAccept).workspaceId,
        ok(firstAccept).turnId
      );
      expect(resolvedV1.state).toBe('resolved');
      expect(resolvedV1.result.image.digest).toBe(digestV1);
      // Concurrent replay coalesced to a single Host preparation (1 inspect + 2 acquire/lookup objects, not 2x).
      const v1HostRequests = host.imageRequests.filter((req) => req.digest === digestV1);
      expect(v1HostRequests.filter((req) => req.operation === 'inspect')).toHaveLength(1);
      expect(v1HostRequests.filter((req) => req.operation === 'acquire')).toHaveLength(2);

      ok(await activateImage(core, administrator, resolvedV1.result));
      expect(await readPinnedImage()).toEqual({
        kind: 'reference',
        pullPolicy: 'never',
        ref: digestV1,
      });

      // 2. Activate a second pinned offline image (digestV2).
      const baseV2 = await preparationOfTheImage(core, administrator);
      const offlineV2Input = {
        ...baseV2,
        declaration: { kind: 'reference' as const, pullPolicy: 'never' as const, ref: digestV2 },
      };
      const acceptV2 = ok(
        await core.call('worker-environment.prepare', offlineV2Input, administrator.session)
      );
      const resolvedV2 = await waitResolved(
        offlineV2Input.administrationThreadId,
        acceptV2.workspaceId,
        acceptV2.turnId
      );
      expect(resolvedV2.state).toBe('resolved');
      expect(resolvedV2.result.image.digest).toBe(digestV2);
      ok(await activateImage(core, administrator, resolvedV2.result));
      expect(await readPinnedImage()).toEqual({
        kind: 'reference',
        pullPolicy: 'never',
        ref: digestV2,
      });

      // 3. Roll back activation to digestV1 offline (`pullPolicy: 'never'`) and verify exact replay across restart.
      const v1InspectBeforeRollback = host.imageRequests.filter(
        (req) => req.digest === digestV1 && req.operation === 'inspect'
      ).length;
      const baseRollback = await preparationOfTheImage(core, administrator);
      const rollbackInput = {
        ...baseRollback,
        declaration: { kind: 'reference' as const, pullPolicy: 'never' as const, ref: digestV1 },
      };
      const acceptRollback = ok(
        await core.call('worker-environment.prepare', rollbackInput, administrator.session)
      );
      const resolvedRollback = await waitResolved(
        rollbackInput.administrationThreadId,
        acceptRollback.workspaceId,
        acceptRollback.turnId
      );
      expect(resolvedRollback.state).toBe('resolved');
      expect(resolvedRollback.result.image.digest).toBe(digestV1);
      expect(
        host.imageRequests.filter((req) => req.digest === digestV1 && req.operation === 'inspect')
      ).toHaveLength(v1InspectBeforeRollback + 1);

      const rollbackActivateRequestId = randomUUID();
      const rollbackActivateInput = {
        affectedStorage: resolvedRollback.result.affectedStorage,
        configuration: resolvedRollback.result.configuration,
        confirmation: resolvedRollback.result.activationConfirmation,
        replaceNow: resolvedRollback.result.replaceNow,
        resolvedCandidate: resolvedRollback.result.resolvedCandidate,
        target: resolvedRollback.result.target,
      };
      const rolledBack = ok(
        await core.call(
          'worker-environment.activate',
          rollbackActivateInput,
          administrator.session,
          rollbackActivateRequestId
        )
      );
      expect(await readPinnedImage()).toEqual({
        kind: 'reference',
        pullPolicy: 'never',
        ref: digestV1,
      });

      await host.disconnect();
      await core.stop();
      const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
      try {
        expect(
          ok(
            await restarted.call(
              'worker-environment.activate',
              rollbackActivateInput,
              administrator.session,
              rollbackActivateRequestId
            )
          )
        ).toEqual(rolledBack);
        expect(await readPinnedImage(restarted)).toEqual({
          kind: 'reference',
          pullPolicy: 'never',
          ref: digestV1,
        });
      } finally {
        await restarted.stop();
      }
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });
});
