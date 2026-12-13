import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fsPromises, { lstat, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { removeNanoHostStagedExport } from './worker-governance-backend.js';

it('propagates completed export cleanup failure, preserves sibling bytes and permits removal retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openkit-export-lifetime-'));
  const coreDb = createTestCoreDb(root);
  const authority = createNanoHostTransportSessionAuthority();
  // Production serves the admitted Native owner; readiness and effects join it.
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
    fileAdmission: new FileStorageAdmission(root, () => 0n),
  });
  const connected = Promise.withResolvers<object>();
  const server = createHttp2Server((request, response) => {
    connected.resolve(readNanoHostPhysicalConnectionContext(request)!);
    response.writeHead(204).end();
  });
  const abort = new AbortController();
  let client: ReturnType<typeof connectHttp2> | undefined;
  let capture: Promise<unknown> | undefined;
  try {
    const target = {
      coreDb,
      deploymentId: 'export-lifetime',
      identityId: 'export-lifetime',
      nativeStorage: nativeStorage.value,
      targetId: 'export-lifetime',
    };
    await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      deploymentId: target.deploymentId,
      identityId: target.identityId,
      targetId: target.targetId,
      observedAt: new Date().toISOString(),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
    client = connectHttp2(`http://127.0.0.1:${address.port}`);
    client
      .request({ ':method': 'POST', ':path': '/' })
      .on('data', () => {})
      .end();
    const physical = await connected.promise;
    authority.admit({
      identityId: target.identityId,
      connectionGeneration: 1,
      physicalConnection: physical,
    });
    await dispatch.readiness!(
      physical,
      Buffer.from(
        JSON.stringify(
          testNanoHostReadiness(
            'hepoch_019af584-0000-7abc-8123-456789abcdef',
            1,
            TEST_CREATE_RECEIPT_STORE_ID
          )
        )
      ),
      target
    );
    const bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
    const objectId = 'b'.repeat(64);
    const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
    const spec = {
      operation: 'export' as const,
      purpose: 'artifact-submission' as const,
      submissionRequestId: 'export-lifetime',
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
      launchId: 'launch_00000000-0000-7000-8000-000000000001',
      packageSnapshotId: 'package-lifetime',
      leaseId: 'lease-lifetime',
      backendSessionId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
      incarnationId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
      sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
      maxByteLength: bytes.length,
      presence: 'optional' as const,
      slot: 'turn-output',
      relativePath: 'result.bin',
    };
    capture = dispatch.objectExchange.runTransferObject({
      objectId,
      operation: 'file.export',
      spec,
      signal: abort.signal,
    });
    void capture.catch(() => undefined);
    let seq = 0;
    let appliedRevision = 0;
    const sync = async (objects: ReadonlyArray<Record<string, unknown>> = []) => {
      seq += 1;
      const desired = (await dispatch.objectExchange.exchange(
        physical,
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: epoch,
              connectionGeneration: 1,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            },
            seq,
            appliedRevision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects,
          })
        )
      )) as { revision: number; objects: ReadonlyArray<{ id: string; want: string }> };
      appliedRevision = desired.revision;
      return desired;
    };
    await vi.waitFor(async () => {
      const desired = await sync();
      expect(desired.objects).toContainEqual(
        expect.objectContaining({ id: objectId, want: 'run' })
      );
    });
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    await dispatch.objectExchange.receiveTransferExportBytes(
      physical,
      new Request('http://local/api/nanohost/transport/objects/bytes/export', {
        method: 'POST',
        body: bytes,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'x-openkit-object-id': objectId,
          'x-openkit-request-id': objectId,
          'x-openkit-slot': spec.slot,
          'x-openkit-relative-path': spec.relativePath,
          'x-openkit-byte-length': String(bytes.length),
          'x-openkit-sha256': sha256,
        },
      })
    );
    await sync([
      {
        id: objectId,
        kind: 'transfer',
        phase: 'succeeded',
        attempt: 1,
        result: { state: 'exported', byteLength: bytes.length, sha256 },
      },
    ]);
    const result = (await capture) as { stagingPath: string; byteLength: number };
    expect(result.byteLength).toBe(bytes.length);
    expect(await readFile(result.stagingPath)).toEqual(bytes);
    const directory = dirname(result.stagingPath);
    const sibling = join(dirname(directory), 'unselected-sibling.bin');
    const siblingBytes = Buffer.from('Unselected sibling bytes.');
    await writeFile(sibling, siblingBytes, { flag: 'wx' });

    // Storage temporary-root hygiene leaves cleanup with the caller, without claiming success.
    // Owners: File Storage And Knowledge Packages, Control-Store Integration; TEST-002 parity.
    const failure = Object.assign(new Error('Selected private export removal failed.'), {
      code: 'EIO',
    });
    const remove = fsPromises.rm;
    let attempts = 0;
    // Update native ESM bindings too, so the same fault reaches an external Storage package.
    const injected = vi.spyOn(fsPromises, 'rm').mockImplementation(async (...args) => {
      if (String(args[0]) === directory) {
        attempts += 1;
        throw failure;
      }
      return remove(...args);
    });
    syncBuiltinESMExports();
    try {
      await expect(removeNanoHostStagedExport(result.stagingPath)).rejects.toBe(failure);
      expect(attempts).toBe(1);
      expect(await readFile(result.stagingPath)).toEqual(bytes);
      expect(await readFile(sibling)).toEqual(siblingBytes);
    } finally {
      injected.mockRestore();
      syncBuiltinESMExports();
    }
    await expect(removeNanoHostStagedExport(result.stagingPath)).resolves.toBeUndefined();
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(removeNanoHostStagedExport(result.stagingPath)).resolves.toBeUndefined();
    expect(await readFile(sibling)).toEqual(siblingBytes);
  } finally {
    abort.abort();
    await capture?.catch(() => undefined);
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disposeTestStore(root, coreDb);
  }
});
