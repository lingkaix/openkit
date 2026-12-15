import { createHash } from 'node:crypto';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import { expect } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { observeHostLeaseRenewals, transport } from './core-write-witness-transport.fixture.js';

export const objectId = '1'.repeat(64);
export const imageDigest = `sha256:${'d'.repeat(64)}`;
export const identity = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};
export async function openImageSession(
  beforeSettle?: (input: Parameters<typeof settlePreparedNanoHostImage>[2]) => Promise<void>,
  hostLeaseTtlMs = 60000
) {
  const f = await transport();
  // app.ts attaches the production publication barrier before binding the physical session.
  const barrier = f.storage.v2?.publicationBarrier ?? f.storage.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier');
  f.authority.bindPublicationBarrier!(barrier);
  const peer = await f.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  const nativeStorage = { state: 'ready' as const, value: f.storage };
  const dispatch = createNanoHostSessionDispatch({
    coreDb: f.core,
    nativeStorage,
    sessionAuthority: f.authority,
    hostLeaseTtlMs,
    fileAdmission: new FileStorageAdmission(f.core.dataRoot, () => 0n),
    settlePreparedImage: async (input) => {
      if (beforeSettle) await beforeSettle(input);
      return settlePreparedNanoHostImage(f.core, nativeStorage, input);
    },
  });
  await dispatch.readiness!(
    peer.physical,
    Buffer.from(JSON.stringify(testNanoHostReadiness(physicalEpoch, 1, receiptStoreId))),
    {
      coreDb: f.core,
      nativeStorage: f.storage,
      deploymentId: f.deploymentId,
      identityId: targetId,
      targetId,
    }
  );
  const exchange = dispatch.objectExchange!;
  const sync = (seq: number, appliedRevision: number, ...objects: unknown[]) =>
    exchange.exchange(
      peer.physical,
      Buffer.from(
        JSON.stringify(
          HostObjectInventorySchema.parse({
            ...JSON.parse(inventory(seq).toString()),
            appliedRevision,
            objects,
          })
        )
      )
    );
  const receipt = () =>
    readAdmittedTestNanoHost(f.core, (sqlite) => readWorkerImageSettlement({ sqlite }, objectId));
  return { ...f, dispatch, peer, exchange, sync, receipt };
}
type Fx = Awaited<ReturnType<typeof openImageSession>>;

export async function build({ exchange }: Fx) {
  const dockerfileBody = Buffer.from('FROM scratch\n');
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  return exchange.admitImageObject({
    objectId,
    operation: 'image.build',
    dockerfileBody,
    spec: {
      operation: 'build',
      contextRef: 'source',
      contextDigest: imageDigest,
      dockerfileDigest,
      dockerfileByteLength: dockerfileBody.length,
      arguments: {},
      argumentsDigest: imageDigest,
      egress: [],
      layerLimit: 4,
      outputLimitBytes: 1048576,
      timeLimitSeconds: 60,
    },
    settlementMeta: { ...identity, operation: 'image.build' },
  });
}

export async function acquire(f: Fx) {
  const { exchange } = f;
  const actor = { kind: 'user' as const, id: ensureLocalUser(f.core) };
  const store = await createTestServerWorkStore(f.core);
  const thread = await createTestServerThread(store, f.core, 'U4', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Original image', actor);
  const imageExecution = { actor, workId: turn.id };
  const send = () =>
    exchange.admitImageObject({
      objectId,
      operation: 'image.acquire',
      spec: { operation: 'acquire', imageReference: imageDigest },
      settlementMeta: {
        ...identity,
        operation: 'image.acquire',
        inputDigest: commandInputHash({
          kind: 'reference',
          pullPolicy: 'never',
          ref: imageDigest,
        }),
      },
      imageExecution,
    });
  const steps = () =>
    f.core.sqlite
      .prepare(
        "SELECT state, work_id AS work FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'"
      )
      .all();
  return { send, steps, imageExecution, turn };
}
export const success = (result: object) => ({
  id: objectId,
  kind: 'image',
  phase: 'succeeded',
  attempt: 1,
  result,
});

/** A9: consumer validation is atomic with the Host cursor, desired objects and lease. */
export async function openRejectedSyncSession() {
  const ttl = 79131;
  const renewals = observeHostLeaseRenewals(ttl);
  const f = await openImageSession(undefined, ttl);
  expect(renewals()).toBeGreaterThan(0);
  const snapshot = () => [
    f.core.sqlite.prepare('SELECT * FROM host_desired_revisions').all(),
    f.core.sqlite.prepare('SELECT * FROM host_desired_objects').all(),
    f.core.sqlite.prepare('SELECT * FROM host_native_handoff_outbox').all(),
    f.core.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
    f.receipt(),
    renewals(),
  ];
  async function rejectSync(seq: number, revision: number, ...objects: unknown[]) {
    const before = snapshot();
    await expect(f.sync(seq, revision, ...objects)).rejects.toMatchObject({
      status: 409,
      code: 'nanohost_object_protocol_fault',
    });
    expect(snapshot()).toEqual(before);
  }
  return { ...f, rejectSync, renewals };
}
