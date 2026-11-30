import { type EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';

const provider = {
  providerGatewayRef: `sha256:${'a'.repeat(64)}`,
  providerWorkspace: 'original-workspace',
  providerMappingVersion: 1,
  createPrincipalRef: `sha256:${'b'.repeat(64)}`,
};
const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';

it.each([
  'conflicting repeat',
  'disconnect',
  'durable replacement',
  'wrong admitted Host',
  'identity read unavailable',
] as const)(
  'C1 accepted provider read retains only the exact live original authority: %s',
  async (change) => {
    const root = mkdtempSync(join(tmpdir(), 'nanohost-provider-readiness-'));
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    const { value: nativeStorage } = await openAdmittedTestNanoHost(coreDb);
    const target = {
      coreDb,
      nativeStorage,
      identityId: 'provider-readiness-host',
      deploymentId: readDataRootLayoutMarker(root).deploymentId,
      targetId: 'provider-readiness-host',
    };
    const allocation = {
      kind: 'allocate' as const,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      targetId: target.targetId,
      observedAt: '2026-08-10T00:00:00.000Z',
    };
    expect(await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation)).toMatchObject({
      state: 'ready',
      value: { connectionGeneration: 1 },
    });
    const authority = createNanoHostTransportSessionAuthority();
    const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
    const connection = Promise.withResolvers<object>();
    const server = createServer((request, response) => {
      const physical = readNanoHostPhysicalConnectionContext(request);
      if (physical) connection.resolve(physical);
      response.writeHead(204).end();
    });
    let client: ReturnType<typeof connect> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture listener.');
      client = connect(`http://127.0.0.1:${address.port}`);
      client.request({ ':method': 'POST', ':path': '/' }).end();
      const physical = await connection.promise;
      authority.admit({
        physicalConnection: physical,
        identityId: change === 'wrong admitted Host' ? 'other-admitted-host' : target.identityId,
        connectionGeneration: 1,
      });
      const selected = {
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        targetId: target.targetId,
        connectionGeneration: 1,
        physicalEpoch,
      };
      expect(() => dispatch.readAcceptedProviderReadiness(selected)).toThrowError(
        expect.objectContaining({ status: 503 })
      );
      await expect(
        dispatch.readiness!(physical, Buffer.from(JSON.stringify({ physicalEpoch })), target)
      ).rejects.toMatchObject({ status: 400 });
      const body = Buffer.from(JSON.stringify({ physicalEpoch, ...provider }));
      if (change === 'identity read unavailable') {
        Object.defineProperty(authority, 'connectionIdentityId', { value: undefined });
      }
      if (change === 'wrong admitted Host' || change === 'identity read unavailable') {
        await expect(dispatch.readiness!(physical, body, target)).rejects.toMatchObject({
          status: change === 'wrong admitted Host' ? 409 : 503,
        });
        expect(() => dispatch.readAcceptedProviderReadiness(selected)).toThrowError(
          expect.objectContaining({ status: 503 })
        );
        return;
      }
      await dispatch.readiness!(physical, body, target);
      const accepted = dispatch.readAcceptedProviderReadiness(selected);
      expect(accepted).toMatchObject(provider);
      expect(Object.isFrozen(accepted)).toBe(true);
      expect(accepted.assertCurrent()).toBeUndefined();
      await dispatch.readiness!(physical, body, target);
      expect(accepted.assertCurrent()).toBeUndefined();
      expect(() =>
        dispatch.readAcceptedProviderReadiness({ ...selected, targetId: 'another-target' })
      ).toThrowError(expect.objectContaining({ status: 409 }));
      if (change === 'conflicting repeat') {
        await expect(
          dispatch.readiness!(
            physical,
            Buffer.from(
              JSON.stringify({
                physicalEpoch,
                ...provider,
                providerWorkspace: 'replacement-workspace',
              })
            ),
            target
          )
        ).rejects.toMatchObject({ status: 409 });
      } else if (change === 'disconnect') {
        const closed = once(physical as EventEmitter, 'close');
        client.destroy();
        await closed;
      } else {
        expect(
          await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, allocation)
        ).toMatchObject({
          state: 'ready',
          value: { connectionGeneration: 2 },
        });
      }
      expect(() => accepted.assertCurrent()).toThrowError(expect.objectContaining({ status: 409 }));
      expect(() => dispatch.readAcceptedProviderReadiness(selected)).toThrowError(
        expect.objectContaining({ status: 409 })
      );
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownTestStoreWorker(coreDb);
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
