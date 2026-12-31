// openkit-test-platform: posix
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { HOST_SILENCE_MS } from '../hosts/nanohost-calls.js';
import {
  type Core,
  configuredCorePorts,
  disposeCores,
  enableTestWebOrigin,
  MOVABLE_CLOCK,
  mergeBootConfig,
  ok,
  openSession,
  setUpAdministrator,
  startCore,
  startEmptyDeployment,
  unknownErrorOf,
} from '../test-support/core-process.js';
import { reserveHostPort } from '../test-support/host-port.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { configureNewHost, openWorkers, seedWorkers } from '../test-support/outside-host.js';

/*
 * Contracts: docs/decisions/20261225-host_signout_and_host_id.md,
 * docs/core/fault-tolerance.md (A-FLT-54).
 *
 * A Host sign-out finishes on repeat without duplicating Audit events, and
 * administrator Host operations require the Host identity they act on.
 */

const HOST = 'stand-in-host';

let provider: ModelProvider | undefined;

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function writeConfiguredHost(
  dataRoot: string,
  identityId: string
): Promise<{ readonly port: number; readonly slots: string }> {
  const port = await reserveHostPort(await configuredCorePorts(dataRoot));
  const slots = join(dirname(dataRoot), `host-slots-${identityId}`);
  await mkdir(slots, { recursive: true });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  ) as { deploymentId: string };
  await mergeBootConfig(dataRoot, {
    nanohost: {
      bind: { host: '127.0.0.1', port },
      credentialRef: `nanohost-transport:${identityId}`,
      credentialSlots: {
        A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
        B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
      },
      deploymentId,
      identityId,
      rendezvousUrl: `http://127.0.0.1:${port}`,
    },
  });
  return { port, slots };
}

async function listDecommissionAudits(core: Core, session: { readonly cookie?: string }) {
  const { auditEvents } = ok(await core.call('audit.server-list', { limit: 200 }, session));
  return auditEvents.filter(
    (event: { readonly action: string }) => event.action === 'nanohost.transport.decommission'
  );
}

async function listNanoHostTokens(
  core: Core,
  session: { readonly cookie?: string }
): Promise<Record<string, unknown>[]> {
  const { items } = ok(await core.call('credential.list', {}, session));
  return items
    .filter((item: { readonly kind: string }) => item.kind === 'nanohost-transport')
    .map((item: { readonly record: Record<string, unknown> }) => item.record);
}

it('requires configured hostId on fresh enrollment before first connection, refuses mismatches with zero effects, and keeps rotate/abort bound to configured Host', async () => {
  const { core: initial, setupToken } = await startEmptyDeployment(false);
  const setup = ok(await setUpAdministrator(initial, setupToken));
  await enableTestWebOrigin(initial, { authorization: `Bearer ${setup.token}` });
  const dataRoot = initial.dataRoot;
  expect(await initial.stop()).toBe(0);

  const { slots } = await writeConfiguredHost(dataRoot, 'host-alpha');
  const core = await startCore({ dataRoot, mode: 'server' });
  const admin = await openSession(core, 'administrator');
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

  // Before first connection, nanohost.runtime-target returns 404; enroll still requires configured hostId.
  const preStatus = await core.call('nanohost.runtime-target', {}, admin.session);
  expect(preStatus.status).toBe(404);

  // Missing hostId is rejected (DA-1: no old form beside the new one).
  const missingEnroll = await core.call(
    'nanohost.enroll',
    { targetSlot: 'A', expiresAt },
    admin.session
  );
  expect(missingEnroll.status).toBe(400);

  // Wrong hostId refuses with 409 nanohost_host_mismatch, never leaks configured ID, and writes nothing.
  const wrongEnroll = await core.call(
    'nanohost.enroll',
    { hostId: 'wrong-host', targetSlot: 'A', expiresAt },
    admin.session
  );
  expect(wrongEnroll.status).toBe(409);
  expect(wrongEnroll.body).toMatchObject({ code: 'nanohost_host_mismatch' });
  expect(String(wrongEnroll.body.message)).not.toContain('host-alpha');
  expect(await listNanoHostTokens(core, admin.session)).toEqual([]);
  expect(await readdir(slots)).toEqual([]);

  // Exact configured hostId enrolls cleanly even before any Host connection.
  const enrolled = ok(
    await core.call(
      'nanohost.enroll',
      { hostId: 'host-alpha', targetSlot: 'A', expiresAt },
      admin.session
    )
  );
  expect(enrolled.identityId).toBe('host-alpha');
  const tokenAId = String(enrolled.record.tokenId);

  // Wrong hostId on token-issue and decommission refuses before any effect.
  const missingIssue = await core.call(
    'nanohost.token-issue',
    { targetSlot: 'B', expiresAt },
    admin.session
  );
  expect(missingIssue.status).toBe(400);

  const wrongIssue = await core.call(
    'nanohost.token-issue',
    { hostId: 'wrong-host', targetSlot: 'B', expiresAt },
    admin.session
  );
  expect(wrongIssue.status).toBe(409);
  expect(wrongIssue.body).toMatchObject({ code: 'nanohost_host_mismatch' });
  expect(await listNanoHostTokens(core, admin.session)).toHaveLength(1);
  expect((await readdir(slots)).sort()).toEqual(['A.meta', 'A.token']);

  const missingDecommission = await core.call('nanohost.decommission', {}, admin.session);
  expect(missingDecommission.status).toBe(400);

  const wrongDecommission = await core.call(
    'nanohost.decommission',
    { hostId: 'wrong-host' },
    admin.session
  );
  expect(wrongDecommission.status).toBe(409);
  expect(wrongDecommission.body).toMatchObject({ code: 'nanohost_host_mismatch' });
  expect(await listDecommissionAudits(core, admin.session)).toEqual([]);
  expect((await listNanoHostTokens(core, admin.session))[0]?.status).toBe('active');
  expect((await readdir(slots)).sort()).toEqual(['A.meta', 'A.token']);

  // Rotate tokenA -> tokenB so both an active token and an open rotation exist for host-alpha.
  const rotated = ok(
    await core.call('nanohost.token-rotate', { tokenId: tokenAId }, admin.session)
  );
  const tokenBId = String(rotated.record.tokenId);
  const slotsBeforeSwitch = (await readdir(slots)).sort();
  const tokensBeforeSwitch = await listNanoHostTokens(core, admin.session);
  const transportAuditsBeforeSwitch = ok(
    await core.call('audit.server-list', { limit: 200 }, admin.session)
  ).auditEvents.filter((event: { readonly action: string }) =>
    event.action.startsWith('nanohost.transport.')
  ).length;

  // Reconfigure Core for host-beta while keeping the same credential slot files on disk.
  expect(await core.stop()).toBe(0);
  const currentConfig = JSON.parse(
    await readFile(join(dataRoot, 'config', 'boot.jsonc'), 'utf8')
  ) as {
    nanohost: Record<string, unknown>;
  };
  await mergeBootConfig(dataRoot, {
    nanohost: { ...currentConfig.nanohost, identityId: 'host-beta' },
  });

  const switched = await startCore({ dataRoot, mode: 'server' });
  const switchedAdmin = await openSession(switched, 'administrator');

  // token-rotate and token-rotation-abort refuse the earlier Host's Token and change nothing.
  const rotateRefused = await switched.call(
    'nanohost.token-rotate',
    { tokenId: tokenBId },
    switchedAdmin.session
  );
  expect(rotateRefused.status).toBe(404);
  expect(rotateRefused.body).toMatchObject({ code: 'nanohost_transport_token_not_found' });

  const abortRefused = await switched.call(
    'nanohost.token-rotation-abort',
    { tokenId: tokenBId },
    switchedAdmin.session
  );
  expect(abortRefused.status).toBe(404);
  expect(abortRefused.body).toMatchObject({ code: 'nanohost_transport_rotation_not_found' });

  expect(await listNanoHostTokens(switched, switchedAdmin.session)).toEqual(tokensBeforeSwitch);
  expect((await readdir(slots)).sort()).toEqual(slotsBeforeSwitch);
  const transportAuditsAfterSwitch = ok(
    await switched.call('audit.server-list', { limit: 200 }, switchedAdmin.session)
  ).auditEvents.filter((event: { readonly action: string }) =>
    event.action.startsWith('nanohost.transport.')
  ).length;
  expect(transportAuditsAfterSwitch).toBe(transportAuditsBeforeSwitch);
  expect(await switched.stop()).toBe(0);
}, 180_000);

it('finishes an interrupted sign-out across a Core restart, keeps foreign slot files untouched, and records one Audit event per sign-out', async () => {
  provider ??= await startModelProvider();
  const seed = await seedWorkers(provider);
  const { administrator } = seed.team;
  const { core, host } = await openWorkers(seed);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

  // Issue a second Token in slot B so both credential slots hold active credentials.
  ok(
    await core.call(
      'nanohost.token-issue',
      { hostId: HOST, targetSlot: 'B', expiresAt },
      administrator.session
    )
  );
  expect((await readdir(seed.place.slots)).sort()).toEqual([
    'A.meta',
    'A.token',
    'B.meta',
    'B.token',
  ]);

  // Cause slot cleanup to fail after the database commit and session fence.
  await chmod(seed.place.slots, 0o500);
  try {
    const partial = await unknownErrorOf(core, () =>
      core.call('nanohost.decommission', { hostId: HOST }, administrator.session)
    );
    expect(partial.status).toBe(500);

    // Tokens are ended and Host reconnect is rejected, while slot files remain and Audit was not written.
    const tokensAfterPartial = await listNanoHostTokens(core, administrator.session);
    expect(tokensAfterPartial).toHaveLength(2);
    expect(tokensAfterPartial.every((token) => token.status === 'revoked')).toBe(true);
    await expect(host.connect()).rejects.toThrow('401');
    expect((await readdir(seed.place.slots)).sort()).toEqual([
      'A.meta',
      'A.token',
      'B.meta',
      'B.token',
    ]);
    expect(await listDecommissionAudits(core, administrator.session)).toEqual([]);
  } finally {
    await chmod(seed.place.slots, 0o700);
  }

  // Restart Core between the interrupted attempt and the retry.
  expect(await core.stop()).toBe(0);
  const restarted = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  const admin = await openSession(restarted, 'administrator');

  const finished = ok(
    await restarted.call('nanohost.decommission', { hostId: HOST }, admin.session)
  );
  expect(finished).toEqual({
    identityId: HOST,
    revokedTokenCount: 2,
    status: 'decommissioned',
  });
  expect(await readdir(seed.place.slots)).toEqual([]);
  const auditsAfterFinish = await listDecommissionAudits(restarted, admin.session);
  expect(auditsAfterFinish).toHaveLength(1);
  expect(auditsAfterFinish[0]?.summary).toContain('newly revoked 2 transport tokens');

  // Repeating after complete sign-out returns the exact same answer and writes no duplicate Audit event.
  const repeated = ok(
    await restarted.call('nanohost.decommission', { hostId: HOST }, admin.session)
  );
  expect(repeated).toEqual(finished);
  expect(await listDecommissionAudits(restarted, admin.session)).toHaveLength(1);

  // Re-enroll into slot A, put a foreign credential in slot B, and verify foreign files are never deleted.
  ok(
    await restarted.call(
      'nanohost.enroll',
      { hostId: HOST, targetSlot: 'A', expiresAt },
      admin.session
    )
  );
  const foreignSecretPath = join(seed.place.slots, 'B.token');
  const foreignMetaPath = join(seed.place.slots, 'B.meta');
  const foreignSecret = 'foreign-slot-content-must-stay-untouched';
  const foreignMeta =
    'token_id=nhtok_00000000-0000-7000-8000-000000009999\nissuance_generation=1\nidentity_id=other-host\ndeployment_id=dep_00000000-0000-7000-8000-000000009999\n';
  await writeFile(foreignSecretPath, foreignSecret, { mode: 0o600 });
  await writeFile(foreignMetaPath, foreignMeta, { mode: 0o600 });

  const foreignRefused = await unknownErrorOf(restarted, () =>
    restarted.call('nanohost.decommission', { hostId: HOST }, admin.session)
  );
  expect(foreignRefused.status).toBe(500);
  // Slot A (this Host's revoked credential) was cleared, while foreign slot B stayed intact.
  expect((await readdir(seed.place.slots)).sort()).toEqual(['B.meta', 'B.token']);
  expect(await readFile(foreignSecretPath, 'utf8')).toBe(foreignSecret);
  expect(await readFile(foreignMetaPath, 'utf8')).toBe(foreignMeta);

  // Once the foreign files are removed by hand, repeating finishes the second sign-out with its own Audit event.
  await rm(foreignSecretPath);
  await rm(foreignMetaPath);
  const secondFinished = ok(
    await restarted.call('nanohost.decommission', { hostId: HOST }, admin.session)
  );
  expect(secondFinished).toEqual({
    identityId: HOST,
    revokedTokenCount: 1,
    status: 'decommissioned',
  });
  expect(await listDecommissionAudits(restarted, admin.session)).toHaveLength(2);
  expect(
    ok(await restarted.call('nanohost.decommission', { hostId: HOST }, admin.session))
  ).toEqual(secondFinished);
  expect(await listDecommissionAudits(restarted, admin.session)).toHaveLength(2);
  expect(await restarted.stop()).toBe(0);
}, 240_000);

it('refuses nanohost.decommission on a fenced Host with nanohost_fenced and writes no sign-out Audit event', async () => {
  provider ??= await startModelProvider();
  const seed = await seedWorkers(provider);
  const { administrator } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
  await host.disconnect();

  let view: {
    readonly hostId: string;
    readonly expectedRevision: number;
    readonly refusal: { readonly code: string } | null;
  };
  await expect
    .poll(
      async () => {
        view = ok(await core.call('nanohost.fence-read', { hostId: HOST }, administrator.session));
        // Core can see the end of the connection only after a first jump, and it counts as a sign of the Host.
        if (view.refusal) await core.passTime(HOST_SILENCE_MS);
        return view.refusal?.code;
      },
      { timeout: 45_000, interval: 100 }
    )
    .toBeUndefined();

  ok(
    await core.call(
      'nanohost.fence',
      {
        hostId: view!.hostId,
        expectedRevision: view!.expectedRevision,
        machineCannotRunAgain: true,
      },
      administrator.session
    )
  );

  const decommissionFenced = await core.call(
    'nanohost.decommission',
    { hostId: HOST },
    administrator.session
  );
  expect(decommissionFenced.status).toBe(409);
  expect(decommissionFenced.body).toMatchObject({ code: 'nanohost_fenced' });
  expect(await listDecommissionAudits(core, administrator.session)).toEqual([]);

  // Confirm a second configured Host can still be named cleanly after the fenced one.
  const { core: next } = await configureNewHost(core, 'next-host');
  const wrongOnNext = await next.call(
    'nanohost.decommission',
    { hostId: HOST },
    administrator.session
  );
  expect(wrongOnNext.status).toBe(409);
  expect(wrongOnNext.body).toMatchObject({ code: 'nanohost_host_mismatch' });
  expect(await next.stop()).toBe(0);
}, 240_000);
