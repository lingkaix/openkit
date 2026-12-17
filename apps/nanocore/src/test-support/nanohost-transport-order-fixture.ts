// openkit-test-platform: posix

/**
 * Admitted NanoHost plus the public user.disable and token-issue operations.
 * Callers supply their own worker hold. This module does not mock worker threads.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import type { Actor } from '../auth/identity.js';
import { createNanoHostOperationImplementations } from '../auth/nanohost-operations.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  prepareNanoHostTransportWriter,
  recordNanoHostTransportAudit,
  revokeAdmittedNanoHostInboundCredential,
} from '../auth/nanohost-transport-token-store.js';
import { FsStore } from '../lib/store.js';
import { createOperationEngine } from '../operation-invocation.js';
import type { InflightIdempotentCommand } from '../runtime/idempotent-command.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';

export const transportOrderAdministratorId = 'usr_00000000-0000-768a-8658-44c33d82c1f5';
export const transportOrderExpiresAt = '2999-01-01T00:00:00.000Z';
const identityId = 'integration_nanohost_native';

const openFixtures: Array<{
  close(): void;
  closeConnections(): Promise<void>;
  joinOperations(): Promise<void>;
  mainWrites(): number;
}> = [];

/** Joins admitted work, shuts the control client down, and drops fixture roots. */
export async function releaseNanoHostTransportOrderFixtures(): Promise<void> {
  try {
    for (const fixture of openFixtures) await fixture.joinOperations();
    for (const fixture of openFixtures) await fixture.closeConnections();
  } finally {
    await shutdownControlStoreWorkerClient();
  }
  const writes: number[] = [];
  for (const fixture of openFixtures.splice(0)) {
    writes.push(fixture.mainWrites());
    fixture.close();
  }
  for (const count of writes) expect(count).toBe(0);
}

/** Real Core owner. `beforeAdmit` runs after the canonical user exists and before workers start. */
export async function openNanoHostTransportOrderFixture(options?: {
  readonly beforeAdmit?: () => void;
}) {
  const root = mkdtempSync(join(tmpdir(), 'nanohost-transport-order-'));
  const db = openCoreDb(root);
  applyMigrations(db);
  const fixtureDeploymentId = readDataRootLayoutMarker(root).deploymentId;
  const administratorId = transportOrderAdministratorId;
  db.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at)
    VALUES (?, 'Native Administrator', ?, false, NULL, ?, ?, 'human', NULL)`
    )
    .run(administratorId, `${administratorId}@example.invalid`, Date.now(), Date.now());
  const admin = createOpenKitAccessTokenRecord(db, {
    ownerUserId: administratorId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: transportOrderExpiresAt,
  });
  options?.beforeAdmit?.();
  const storage = await openAdmittedTestNanoHost(db);
  const nativePath = serverStoragePath(root, 'nanohost');
  const raw = new Database(nativePath, { fileMustExist: true });
  raw
    .prepare(
      `INSERT INTO nanohost_integration_identities
     (identity_id, deployment_id, status, created_at) VALUES (?, ?, 'active', ?)`
    )
    .run(identityId, fixtureDeploymentId, new Date('2026-08-08T00:00:00.000Z').toISOString());
  const actor: Actor = {
    kind: 'token',
    userId: administratorId,
    tokenId: admin.tokenId,
    tokenScope: 'server-admin',
    tokenWorkspaceIds: [],
  };
  const authority = createNanoHostTransportSessionAuthority();
  const slots = {
    A: { secretPath: join(root, 'A.token'), companionPath: join(root, 'A.meta') },
    B: { secretPath: join(root, 'B.token'), companionPath: join(root, 'B.meta') },
  };
  const config = {
    identityId,
    deploymentId: fixtureDeploymentId,
    credentialRef: 'nanohost-transport:primary',
    credentialSlots: slots,
    bind: { host: '127.0.0.1', port: 4318 },
    rendezvousUrl: 'http://127.0.0.1',
  };
  const store = new FsStore({ dataRoot: root });
  const inflightCommands = new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
  const implementations = {
    ...createCredentialOperationImplementations({
      coreDb: db,
      mode: 'server',
      nanoHostSessionAuthority: authority,
      listNanoHostTransportTokens: (signal) => storage.value.owner.listTransportTokens(signal),
      revokeNanoHostTransportToken: (tokenId, context) =>
        revokeAdmittedNanoHostInboundCredential(
          {
            storage,
            sessionAuthority: authority,
            commitRevoke: async ({ actor: revokeActor, expected }) => {
              const result = await storage.value.owner.administerTransport({
                kind: 'revoke',
                tokenId: expected.tokenId,
                actor: revokeActor,
              });
              if (result.kind !== 'record' || !result.record) {
                return {
                  state: 'unavailable' as const,
                  owner: 'nanohost' as const,
                  reason: 'recovery-required' as const,
                };
              }
              const record = result.record;
              return {
                state: 'ready' as const,
                value: {
                  record,
                  acknowledgeAudit: () =>
                    recordNanoHostTransportAudit(db, {
                      kind: 'lifecycle-audit',
                      action: 'nanohost.transport.revoke',
                      record,
                      actorUserId: revokeActor.userId,
                    }),
                },
              };
            },
          },
          tokenId,
          context
        ),
    }),
    ...createNanoHostOperationImplementations({
      coreDb: db,
      mode: 'server',
      nanoHostConfig: config,
      sessionAuthority: authority,
      readNanoHostTarget: storage.value.owner.readRuntimeTarget,
      afterNanoHostTransportAcknowledgement: (read, signal) =>
        storage.value.owner.afterNanoHostTransportAcknowledgement(read, signal),
      nanoHostEnrollment: { storage, commitEnroll: storage.value.enrollTransport },
      administratorTransport: {
        storage,
        async submit(input) {
          if (input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit')
            return (await prepareNanoHostTransportWriter(db)).submit(input);
          return 'actor' in input && input.actor
            ? storage.value.owner.administerTransport(input)
            : storage.value.owner.transport(input);
        },
      },
    }),
    ...createWorkspaceSharingOperationImplementations({
      coreDb: db,
      store,
      inflightCommands,
    }),
  };
  const invoke = createOperationEngine(implementations, { coreDb: db, dataRoot: root });
  const pendingOperations = new Set<Promise<void>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(
      () => undefined,
      () => undefined
    );
    pendingOperations.add(settled);
    void settled.then(() => pendingOperations.delete(settled));
    return operation;
  }
  const op = <K extends keyof typeof implementations>(
    id: K,
    value: unknown,
    currentActor: Actor = actor
  ) => track(invoke(id, value, { kind: 'public', actor: currentActor }));
  const originalPrepare = Database.prototype.prepare;
  const originalExec = Database.prototype.exec;
  let mainWrites = 0;
  const deny = (sql: string) => {
    if (
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql) &&
      /\b(?:nanohost_transport_tokens|nanohost_integration_identities|audit_events)\b/iu.test(sql)
    ) {
      mainWrites++;
      throw new Error('NanoHost credential mutation executed on Main.');
    }
  };
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalPrepare.call(this, sql);
  });
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalExec.call(this, sql);
  });
  const handle = {
    mainWrites: () => mainWrites,
    async joinOperations() {
      while (pendingOperations.size > 0) await Promise.all([...pendingOperations]);
    },
    async closeConnections() {
      await authority.closeAllPhysicalConnections();
    },
    close() {
      raw.close();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  openFixtures.push(handle);
  return {
    db,
    admin,
    op,
    track,
    nativeDb: { sqlite: raw },
    root,
    slots,
    actor,
  };
}

export function transportTokenRows(sqlite: Database.Database): unknown[] {
  return sqlite.prepare('SELECT token_id, status FROM nanohost_transport_tokens').all();
}

export function transportSlotSecretsAbsent(slots: {
  readonly A: { readonly secretPath: string };
  readonly B: { readonly secretPath: string };
}): boolean {
  return !existsSync(slots.A.secretPath) && !existsSync(slots.B.secretPath);
}
