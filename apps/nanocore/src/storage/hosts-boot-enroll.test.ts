// openkit-test-platform: posix
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { type ClientHttp2Session, connect } from 'node:http2';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { HostDesiredSetSchema } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import hostContract from '../../../../docs/core/nanohost-object-contract.json' with {
  type: 'json',
};
import transportRevision from '../hosts/nanohost-transport-revision.json' with { type: 'json' };
import {
  configuredCorePorts,
  disposeCores,
  enableTestWebOrigin,
  mergeBootConfig,
  ok,
  openSession,
  setUpAdministrator,
  startCore,
  startEmptyDeployment,
} from '../test-support/core-process.js';
import { reserveHostPort } from '../test-support/host-port.js';
import { serverStoragePath } from './fs-layout.js';

afterAll(disposeCores);

function damageTablePage(path: string, table: string): void {
  const database = new Database(path);
  const page = database
    .prepare('SELECT rootpage FROM sqlite_master WHERE name = ?')
    .pluck()
    .get(table) as number;
  const size = database.pragma('page_size', { simple: true }) as number;
  database.close();
  const file = openSync(path, 'r+');
  writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
  closeSync(file);
}

async function writeNanoHostConfig(
  dataRoot: string
): Promise<{ readonly port: number; readonly slots: string }> {
  const port = await reserveHostPort(await configuredCorePorts(dataRoot));
  const slots = join(dirname(dataRoot), 'host-credentials');
  await mkdir(slots, { recursive: true });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  ) as { deploymentId: string };
  await mergeBootConfig(dataRoot, {
    nanohost: {
      bind: { host: '127.0.0.1', port },
      credentialRef: 'nanohost-transport:boot-test',
      credentialSlots: {
        A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
        B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
      },
      deploymentId,
      identityId: 'stand-in-host',
      rendezvousUrl: `http://127.0.0.1:${port}`,
    },
  });
  return { port, slots };
}

/** Sends one JSON body, or a text exactly as it is. */
async function h2Post(
  client: ClientHttp2Session,
  path: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {}
): Promise<{ readonly status: number; readonly text: string }> {
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/json',
    ...headers,
  });
  const statusPromise = new Promise<number>((resolve, reject) => {
    stream.once('response', (head) => resolve(Number(head[':status'])));
    stream.once('error', reject);
    stream.once('close', () => reject(new Error(`Core closed ${path} without a reply.`)));
  });
  stream.end(typeof body === 'string' ? body : JSON.stringify(body));
  const status = await statusPromise;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return { status, text: Buffer.concat(chunks).toString('utf8') };
}

describe('Core prepares the NanoHost extension database at boot', () => {
  it('opens the NanoHost database for enrollment, preserves it across restart, and never recreates a lost one', async () => {
    const { core: initial, setupToken } = await startEmptyDeployment(false);
    const setup = ok(await setUpAdministrator(initial, setupToken));
    await enableTestWebOrigin(initial, { authorization: `Bearer ${setup.token}` });
    const dataRoot = initial.dataRoot;
    expect(await initial.stop()).toBe(0);

    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    expect(existsSync(nhPath)).toBe(true);
    await writeNanoHostConfig(dataRoot);

    const running = await startCore({ dataRoot, mode: 'server' });
    const admin = await openSession(running, 'administrator');
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

    const enrolled = await running.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'A', expiresAt },
      admin.session
    );
    expect(enrolled.status).toBe(201);
    expect(enrolled.body.identityId).toBe('stand-in-host');
    expect(enrolled.body.record.status).toBe('active');

    const runtimeTarget = await running.call('nanohost.runtime-target', {}, admin.session);
    expect(runtimeTarget.status).toBe(404);
    expect(runtimeTarget.body.code).toBe('nanohost_runtime_target_not_found');
    expect(await running.stop()).toBe(0);

    // Restart preserves the enrolled NanoHost identity.
    const restarted = await startCore({ dataRoot, mode: 'server' });
    const adminAfterRestart = await openSession(restarted, 'administrator');
    const duplicate = await restarted.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'B', expiresAt },
      adminAfterRestart.session
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('nanohost_already_enrolled');
    const runtimeTargetAfterRestart = await restarted.call(
      'nanohost.runtime-target',
      {},
      adminAfterRestart.session
    );
    expect(runtimeTargetAfterRestart.status).toBe(404);
    expect(runtimeTargetAfterRestart.body.code).toBe('nanohost_runtime_target_not_found');
    expect(await restarted.stop()).toBe(0);

    // Removing a previously created NanoHost database is a loss: restart never silently recreates it.
    await rm(nhPath, { force: true });
    await rm(`${nhPath}-wal`, { force: true });
    await rm(`${nhPath}-shm`, { force: true });
    const afterLoss = await startCore({ dataRoot, mode: 'server' });
    expect(existsSync(nhPath)).toBe(false);
    const adminAfterLoss = await openSession(afterLoss, 'administrator');
    const refused = await afterLoss.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'B', expiresAt },
      adminAfterLoss.session
    );
    expect(refused.status).toBe(503);
    const targetAfterLoss = await afterLoss.call(
      'nanohost.runtime-target',
      {},
      adminAfterLoss.session
    );
    expect(targetAfterLoss.status).toBe(503);
    expect(targetAfterLoss.body.code).toBe('nanohost_transport_storage_unavailable');
    expect(targetAfterLoss.body.message).toContain('missing');
    expect(await afterLoss.stop()).toBe(0);
  });

  it('keeps an emptied NanoHost database at zero bytes across two real Core restarts', async () => {
    const { core: initial, setupToken } = await startEmptyDeployment(false);
    const setup = ok(await setUpAdministrator(initial, setupToken));
    await enableTestWebOrigin(initial, { authorization: `Bearer ${setup.token}` });
    const dataRoot = initial.dataRoot;
    expect(await initial.stop()).toBe(0);
    await writeNanoHostConfig(dataRoot);

    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    truncateSync(nhPath, 0);
    expect(statSync(nhPath).size).toBe(0);

    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    for (const attempt of [1, 2]) {
      const restarted = await startCore({ dataRoot, mode: 'server' });
      const admin = await openSession(restarted, 'administrator');
      const enroll = await restarted.call(
        'nanohost.enroll',
        { hostId: 'stand-in-host', targetSlot: 'A', expiresAt },
        admin.session
      );
      expect(enroll.status, `restart ${attempt} enroll`).toBe(503);
      const target = await restarted.call('nanohost.runtime-target', {}, admin.session);
      expect(target.status, `restart ${attempt} runtime-target`).toBe(503);
      expect(target.body.code).toBe('nanohost_transport_storage_unavailable');
      expect(await restarted.stop()).toBe(0);
      expect(statSync(nhPath).size, `restart ${attempt} byte size`).toBe(0);
    }
  });

  it('boots independent Core services when the NanoHost database is corrupt and preserves its bytes', async () => {
    const { core: initial, setupToken } = await startEmptyDeployment(false);
    const setup = ok(await setUpAdministrator(initial, setupToken));
    await enableTestWebOrigin(initial, { authorization: `Bearer ${setup.token}` });
    const dataRoot = initial.dataRoot;
    expect(await initial.stop()).toBe(0);
    await writeNanoHostConfig(dataRoot);

    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    damageTablePage(nhPath, 'nanohost_transport_tokens');
    const before = readFileSync(nhPath);

    const degraded = await startCore({ dataRoot, mode: 'server' });
    const admin = await openSession(degraded, 'administrator');
    const caller = await degraded.call('caller.read', {}, admin.session);
    expect(caller.status).toBe(200);

    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const enroll = await degraded.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'A', expiresAt },
      admin.session
    );
    expect(enroll.status).toBe(503);
    const target = await degraded.call('nanohost.runtime-target', {}, admin.session);
    expect(target.status).toBe(503);
    expect(target.body.code).toBe('nanohost_transport_storage_unavailable');
    expect(target.body.message).toContain('corrupt');
    expect(await degraded.stop()).toBe(0);
    expect(readFileSync(nhPath).equals(before)).toBe(true);
  });

  it('admits a real HTTP/2 NanoHost transport connection, accepts readiness, and closes cleanly on disconnect', async () => {
    const { core: initial, setupToken } = await startEmptyDeployment(false);
    const setup = ok(await setUpAdministrator(initial, setupToken));
    await enableTestWebOrigin(initial, { authorization: `Bearer ${setup.token}` });
    const dataRoot = initial.dataRoot;
    expect(await initial.stop()).toBe(0);

    const { port, slots } = await writeNanoHostConfig(dataRoot);
    const running = await startCore({ dataRoot, mode: 'server' });
    const admin = await openSession(running, 'administrator');
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    ok(
      await running.call(
        'nanohost.enroll',
        { hostId: 'stand-in-host', targetSlot: 'A', expiresAt },
        admin.session
      )
    );

    const secret = (await readFile(join(slots, 'A.token'), 'utf8')).trim();
    const client = connect(`http://127.0.0.1:${port}`);
    client.on('error', () => {});
    await once(client, 'connect');
    try {
      const admitted = await h2Post(
        client,
        '/api/nanohost/transport/session/admit',
        {},
        {
          authorization: `Bearer ${secret}`,
          'x-openkit-nanohost-transport-revision': String(transportRevision),
        }
      );
      expect(admitted.status).toBe(200);
      const admittedBody = JSON.parse(admitted.text) as {
        identityId: string;
        connectionGeneration: number;
        role: string;
        mayCarryWork: boolean;
      };
      expect(admittedBody).toMatchObject({
        identityId: 'stand-in-host',
        connectionGeneration: 1,
        role: 'authoritative',
        mayCarryWork: true,
      });

      const epoch = allocateEntityId('hepoch');
      const receiptStoreId = 'a'.repeat(64);
      // The most places that the contract of Core and Host allows for one Host.
      const { maxObjects, objectsPerSandboxBudget, maxSnapshotBytes } = hostContract.bounds;
      const slotCount = maxObjects / objectsPerSandboxBudget;
      const ready = await h2Post(client, '/api/nanohost/transport/session/readiness', {
        physicalEpoch: epoch,
        receiptStoreId,
        predecessorFenced: true,
        ready: true,
        slotCount,
        machineMaxSandboxes: slotCount,
        freshEmpty: true,
        hostSequence: 1,
        liveSandboxes: [],
        liveMounts: [],
      });
      expect(ready.status).toBe(204);

      // Duplicate Ready claim on the same physical connection refuses 409.
      const duplicateReady = await h2Post(client, '/api/nanohost/transport/session/readiness', {
        physicalEpoch: epoch,
        receiptStoreId,
        predecessorFenced: true,
        ready: true,
        slotCount,
        machineMaxSandboxes: slotCount,
        freshEmpty: true,
        hostSequence: 2,
        liveSandboxes: [],
        liveMounts: [],
      });
      expect(duplicateReady.status).toBe(409);

      const targetReady = await running.call('nanohost.runtime-target', {}, admin.session);
      expect(targetReady.status).toBe(200);
      expect(targetReady.body).toMatchObject({
        identityId: 'stand-in-host',
        connectionGeneration: 1,
        physicalEpoch: epoch,
        ready: true,
      });

      // Authoritative HTTP/2 object exchange: seq 1 succeeds, exact replay succeeds, conflicting repeat & regression refuse 409.
      const sync1Body = {
        schemaVersion: 1,
        session: {
          physicalEpoch: epoch,
          connectionGeneration: 1,
          receiptStoreId,
        },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      };
      const sync1 = await h2Post(client, '/api/nanohost/transport/objects/exchange', sync1Body);
      expect(sync1.status).toBe(200);
      const parsedSync1 = HostDesiredSetSchema.parse(JSON.parse(sync1.text));
      expect(parsedSync1).toEqual({
        schemaVersion: 1,
        session: { physicalEpoch: epoch, connectionGeneration: 1 },
        revision: 0,
        objects: [],
      });

      // Exact cursor replay returns 200 idempotently.
      const replay1 = await h2Post(client, '/api/nanohost/transport/objects/exchange', sync1Body);
      expect(replay1.status).toBe(200);
      expect(HostDesiredSetSchema.parse(JSON.parse(replay1.text))).toEqual(parsedSync1);

      // Conflicting repeat at seq 1 with different body refuses 409.
      const conflict1 = await h2Post(client, '/api/nanohost/transport/objects/exchange', {
        ...sync1Body,
        health: { status: 'healthy', ownerReviewLagMs: 5 },
      });
      expect(conflict1.status).toBe(409);

      // Advancing to seq 2 succeeds; regressing back to seq 1 refuses 409.
      const sync2 = await h2Post(client, '/api/nanohost/transport/objects/exchange', {
        ...sync1Body,
        seq: 2,
      });
      expect(sync2.status).toBe(200);
      const regressed = await h2Post(client, '/api/nanohost/transport/objects/exchange', sync1Body);
      expect(regressed.status).toBe(409);

      // Wrong physicalEpoch on the active session refuses 409.
      const wrongEpoch = await h2Post(client, '/api/nanohost/transport/objects/exchange', {
        ...sync1Body,
        session: {
          physicalEpoch: allocateEntityId('hepoch'),
          connectionGeneration: 1,
          receiptStoreId,
        },
        seq: 3,
      });
      expect(wrongEpoch.status).toBe(409);

      // A report may be as long as the contract allows, and not one byte longer.
      const longest = JSON.stringify({ ...sync1Body, seq: 3 }).padEnd(maxSnapshotBytes);
      const tooLong = await h2Post(
        client,
        '/api/nanohost/transport/objects/exchange',
        `${longest} `
      );
      expect(tooLong.status).toBe(413);
      expect(JSON.parse(tooLong.text)).toMatchObject({ code: 'nanohost_object_payload_too_large' });
      const atBound = await h2Post(client, '/api/nanohost/transport/objects/exchange', longest);
      expect(atBound.status).toBe(200);
    } finally {
      client.destroy();
    }

    // Disconnecting the physical H2 session clears durable readiness off-Main.
    await expect
      .poll(async () => {
        const res = await running.call('nanohost.runtime-target', {}, admin.session);
        return res.status === 200 ? (res.body as { ready?: boolean }).ready : null;
      })
      .toBe(false);

    expect(await running.stop()).toBe(0);
  });
});
