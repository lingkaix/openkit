// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  activateImage,
  eventually,
  OutsideHost,
  preparationOfTheImage,
  prepareImage,
} from '../test-support/outside-host.js';

afterAll(async () => {
  await disposeCores();
});

async function configureTestHost(dataRoot: string): Promise<{ port: number; slots: string }> {
  const slots = join(dirname(dataRoot), 'host-credentials');
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address() as { port: number };
  await new Promise((resolve) => reservation.close(resolve));
  await mkdir(slots, { recursive: true });
  const slot = (name: string) => ({
    secretPath: join(slots, `${name}.token`),
    companionPath: join(slots, `${name}.meta`),
  });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  );
  const path = join(dataRoot, 'config', 'server.jsonc');
  const authored = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(
    path,
    JSON.stringify({
      ...authored,
      nanohost: {
        bind: { host: '127.0.0.1', port },
        credentialRef: 'nanohost-transport:stand-in',
        credentialSlots: { A: slot('A'), B: slot('B') },
        deploymentId,
        identityId: 'stand-in-host',
        rendezvousUrl: `http://127.0.0.1:${port}`,
      },
    })
  );
  return { port, slots };
}

async function enrollTestHost(core: Core, administrator: Person): Promise<void> {
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  ok(await core.call('nanohost.enroll', { targetSlot: 'A', expiresAt }, administrator.session));
}

describe('off-Main worker-environment operations', () => {
  it('prepares, observes, activates, replays across restart, and enforces administrator authority', async () => {
    const team = await seedTeam();
    const { administrator, member, dataRoot, workspaceId } = team;
    const place = await configureTestHost(dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const host = new OutsideHost(place);

    try {
      await enrollTestHost(core, administrator);
      await host.connect();

      // Non-administrator cannot prepare, activate, list, or purge Worker environments.
      const deniedList = await core.call(
        'worker-environment.list',
        { workspaceId, limit: 10 },
        member.session
      );
      expect(deniedList.status).toBe(403);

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
      expect(activated.status, `${activated.raw}\n--- CORE OUTPUT ---\n${core.output()}`).toBe(200);
      expect(activated.body).toMatchObject({
        requestId: activateRequestId,
        target: activateInput.target,
        configuration: {
          fileId: activateInput.configuration.fileId,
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

  it('refuses a prepared image when Host inspection returns a different digest', async () => {
    const team = await seedTeam();
    const { administrator, dataRoot } = team;
    const place = await configureTestHost(dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const host = new OutsideHost(place);

    try {
      await enrollTestHost(core, administrator);
      await host.connect();
      host.image = { ...host.image, digest: `sha256:${'e'.repeat(64)}` };

      const preparation = await prepareImage(core, host, administrator);
      expect(['failed', 'recovery-required']).toContain(preparation.state);
      expect(preparation).not.toHaveProperty('result');
    } finally {
      await host.disconnect();
      await core.stop();
    }
  });
});
