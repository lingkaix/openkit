import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppUpdateStatusResponse } from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { BetterAuthServer } from '../auth/middleware.js';
import { PUBLIC_OPERATION_ACCESS } from '../auth/operation-access.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createApp } from '../test-support/app.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { initializeTestCore } from '../test-support/store.js';
import type { AppUpdateHostCommand } from './host-request.js';
import {
  type AppUpdateHostResult,
  type AppUpdateHostTransport,
  createAppUpdateReceiptTransport,
} from './host-transport.js';

const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const PREPARE_BODY = {
  expectedCurrentImageId: DIGEST,
  source: {
    appDigest: DIGEST,
    sourceCommit: COMMIT,
    tag: 'v0.1.0',
  },
};

/**
 * Creates an in-process helper that pins receipts without host effects.
 *
 * @param now Clock used for prepare expiry.
 * @param createRequestId Allocator for the host receipt ID.
 * @returns Host transport.
 */
function createMemoryTransport(
  now: () => number = Date.now,
  createRequestId: () => string = randomUUID
): AppUpdateHostTransport {
  const receipts = new Map<string, AppUpdateStatusResponse>();

  return {
    async invoke(command: AppUpdateHostCommand): Promise<AppUpdateHostResult> {
      if (command.op === 'prepare') {
        const requestId = createRequestId();
        const status: AppUpdateStatusResponse = {
          helperSha256: 'c'.repeat(64),
          preparedHelperSha256: 'c'.repeat(64),
          approvalSummary: {
            targetRelease: command.source,
            expectedCurrentImageId: command.expectedCurrentImageId,
            observedCurrentImageId: command.expectedCurrentImageId,
            interruptionScope: 'NanoCore and Web interruption.',
            safetyEvidence: {
              deploymentBindings: true,
              preflight: {
                observedAt: new Date(now()).toISOString(),
                workspaceCount: 1,
                state: 'idle',
                counts: {
                  runningTurns: 0,
                  pendingTurns: 0,
                  queuedAdmissions: 0,
                  openAttempts: 0,
                  closingAttempts: 0,
                  inFlightCommands: 0,
                },
              },
            },
            recoveryLimitations: ['No rollback across migrations.'],
          },
          candidateBoot: null,
          candidateImageId: null,
          completedAt: null,
          error: null,
          expectedCurrentImageId: command.expectedCurrentImageId,
          jobId: null,
          outcome: 'prepared',
          predicates: null,
          preparedAt: new Date(now()).toISOString(),
          previousAppRestored: null,
          previousBoot: null,
          previousImageId: null,
          requestId,
          source: command.source,
          stage: 'prepared',
          startedAt: null,
        };
        receipts.set(requestId, status);
        return { ok: true, status };
      }

      const receipt = receipts.get(command.requestId);
      if (!receipt) {
        return {
          ok: false,
          code: 'app_update_recovery_required',
          message: 'App-update receipt is missing.',
        };
      }
      if (command.op === 'status') {
        return { ok: true, status: receipt };
      }
      if (receipt.stage !== 'prepared') {
        return { ok: true, status: receipt };
      }
      if (now() - Date.parse(receipt.preparedAt) > 10 * 60 * 1000) {
        return {
          ok: false,
          code: 'app_update_expired',
          message: 'Prepared App-update receipt expired.',
        };
      }
      const started: AppUpdateStatusResponse = {
        ...receipt,
        jobId: `job_${receipt.requestId}`,
        outcome: 'running',
        stage: 'launching',
        startedAt: new Date(now()).toISOString(),
      };
      receipts.set(receipt.requestId, started);
      return { ok: true, status: started };
    },
  };
}

describe('app-update routes', () => {
  it('keeps a receipt on the host admitted before reload even when handoff is uncertain', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-update-reload-'));
    const dataRoot = join(root, 'data');
    try {
      mkdirSync(dataRoot);
      initializeTestCore(dataRoot);
      mkdirSync(join(dataRoot, 'config'), { recursive: true });
      const identityFile = join(root, 'identity');
      const knownHostsFile = join(root, 'hosts');
      for (const path of [identityFile, knownHostsFile])
        writeFileSync(path, 'fixture', { mode: 0o600 });
      const write = (host: string, identity = identityFile) =>
        writeFileSync(
          join(dataRoot, 'config', 'server.jsonc'),
          JSON.stringify({
            schemaVersion: 1,
            appUpdate: { host, port: 22, user: 'update', identityFile: identity, knownHostsFile },
          })
        );
      write('first');
      const manager = createRuntimeConfigManager({ dataRoot });
      const pending = Promise.withResolvers<void>();
      const hosts: string[] = [];
      const transport = createAppUpdateReceiptTransport(
        () => manager.current().openKitConfig.appUpdate,
        ({ host }) => {
          const helper = createMemoryTransport();
          return {
            async invoke(command) {
              hosts.push(host);
              if (host === 'first' && command.op === 'prepare') await pending.promise;
              if (command.op === 'start')
                return {
                  ok: false,
                  code: 'app_update_recovery_required',
                  message: 'Unknown outcome.',
                };
              return helper.invoke(command);
            },
          };
        }
      );
      const prepare = { ...PREPARE_BODY, op: 'prepare' as const };
      const admitted = transport.invoke(prepare);
      write('second', join(root, 'absent'));
      expect((await manager.reload({ mode: 'safe' })).status).toBe('failed');
      expect(manager.current().openKitConfig.appUpdate?.host).toBe('first');
      write('second');
      const switched = await manager.reload({ mode: 'strict' });
      expect(switched.status).toBe('applied');
      expect(switched.plan.applied).toContainEqual(expect.objectContaining({ path: 'appUpdate' }));
      expect((await transport.invoke(prepare)).ok).toBe(true);
      pending.resolve();
      const old = await admitted;
      if (!old.ok) throw new Error('missing receipt');
      const requestId = old.status.requestId;
      expect(
        await transport.invoke({ op: 'start', requestId, maintenanceConsent: true })
      ).toMatchObject({ ok: false, code: 'app_update_recovery_required' });
      expect(await transport.invoke({ op: 'status', requestId })).toMatchObject({
        ok: true,
        status: { requestId },
      });
      expect(hosts).toEqual(['first', 'second', 'first', 'first']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('disables prepare when deployment configuration is absent', async () => {
    const app = createApp();
    const response = await app.request(
      ...operationRequest(
        'app-update.prepare',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(PREPARE_BODY),
        }
      )
    );
    const body = (await response.json()) as { code: string };

    expect(response.status).toBe(503);
    expect(body.code).toBe('app_update_unconfigured');
  });

  it('keeps Core serving when configured App-update identity files are missing', async () => {
    const app = createApp({
      openKitConfig: {
        appUpdate: {
          host: '127.0.0.1',
          identityFile: '/no/such/openkit-app-update-identity',
          knownHostsFile: '/no/such/openkit-app-update-known-hosts',
          port: 22,
          user: 'openkit-update',
        },
      },
    });
    const response = await app.request(
      ...operationRequest(
        'app-update.prepare',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(PREPARE_BODY),
        }
      )
    );
    const body = (await response.json()) as { code: string; message: string };

    expect(response.status).toBe(503);
    expect(body.code).toBe('app_update_unavailable');
    expect(body.message).not.toMatch(/no\/such/);
  });

  it('prepares a published-digest source and starts only that receipt', async () => {
    const app = createApp({ appUpdateHostTransport: createMemoryTransport() });
    const prepared = await app.request(
      ...operationRequest(
        'app-update.prepare',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(PREPARE_BODY),
        }
      )
    );
    const review = (await prepared.json()) as {
      requestId: string;
      source: typeof PREPARE_BODY.source;
      stage: string;
    };

    expect(prepared.status).toBe(200);
    expect(review.stage).toBe('prepared');
    expect(review.source).toEqual(PREPARE_BODY.source);

    const started = await app.request(
      ...operationRequest(
        'app-update.start',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            maintenanceConsent: true,
            requestId: review.requestId,
          }),
        }
      )
    );
    const status = (await started.json()) as { jobId: string; requestId: string; stage: string };

    expect(started.status).toBe(200);
    expect(status.requestId).toBe(review.requestId);
    expect(status.stage).toBe('launching');
    expect(status.jobId).toMatch(/^job_/);
  });

  it('refuses start for a missing receipt instead of creating a new execution', async () => {
    const app = createApp({ appUpdateHostTransport: createMemoryTransport() });
    const response = await app.request(
      ...operationRequest(
        'app-update.start',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            maintenanceConsent: true,
            requestId: '11111111-1111-4111-8111-111111111111',
          }),
        }
      )
    );
    const body = (await response.json()) as { code: string };

    expect(response.status).toBe(409);
    expect(body.code).toBe('app_update_recovery_required');
  });

  it('keeps App-update operations off Worker and AEP catalogs', () => {
    for (const operationId of [
      'app-update.preflight',
      'app-update.prepare',
      'app-update.start',
      'app-update.status',
    ]) {
      expect(PUBLIC_OPERATION_ACCESS[operationId]).toMatchObject({
        authentication: 'deployment-admin',
        scope: 'server',
      });
    }
    expect(PUBLIC_OPERATION_ACCESS['POST /api/worker-control/app-update']).toBeUndefined();
    expect(PUBLIC_OPERATION_ACCESS['app-update.prepare']?.authentication).not.toBe('gateway-actor');
  });

  it('rejects a non-admin session and a workspace-scoped token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-auth-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    insertSessionUser(coreDb, 'usr_00000000-0000-73e7-9746-362a4fae6001');
    const workspaceToken = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    });
    const startBody = JSON.stringify({
      maintenanceConsent: true,
      requestId: '11111111-1111-4111-8111-111111111111',
    });
    const sessionApp = createApp({
      appUpdateHostTransport: createMemoryTransport(),
      auth: createSignedInAuthStub('usr_00000000-0000-73e7-9746-362a4fae6001'),
      coreDb,
      dataRoot,
      mode: 'server',
    });
    const tokenApp = createApp({
      appUpdateHostTransport: createMemoryTransport(),
      auth: createSignedOutAuthStub(),
      coreDb,
      dataRoot,
      mode: 'server',
    });

    try {
      const sessionPreflight = await sessionApp.request(
        '/api/app/operations/app-update.preflight',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }
      );
      const tokenPreflight = await tokenApp.request('/api/app/operations/app-update.preflight', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${workspaceToken.secret}`,
        },
        body: '{}',
      });
      expect(sessionPreflight.status).toBe(403);
      expect(tokenPreflight.status).toBe(403);
      const sessionDenied = await Promise.all([
        sessionApp.request(
          ...operationRequest(
            'app-update.prepare',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(PREPARE_BODY),
            }
          )
        ),
        sessionApp.request(
          ...operationRequest(
            'app-update.start',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: startBody,
            }
          )
        ),
        sessionApp.request(
          ...operationRequest('app-update.status', {
            requestId: '11111111-1111-4111-8111-111111111111',
          })
        ),
      ]);
      const workspaceDenied = await Promise.all([
        tokenApp.request(
          ...operationRequest(
            'app-update.prepare',
            {},
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${workspaceToken.secret}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify(PREPARE_BODY),
            }
          )
        ),
        tokenApp.request(
          ...operationRequest(
            'app-update.start',
            {},
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${workspaceToken.secret}`,
                'content-type': 'application/json',
              },
              body: startBody,
            }
          )
        ),
        tokenApp.request(
          ...operationRequest(
            'app-update.status',
            { requestId: '11111111-1111-4111-8111-111111111111' },
            {
              headers: { authorization: `Bearer ${workspaceToken.secret}` },
            }
          )
        ),
      ]);

      for (const response of [...sessionDenied, ...workspaceDenied]) {
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ code: 'deployment_admin_required' });
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records authorized start before transport and a truthful handoff after the result', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-audit-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const inner = createMemoryTransport(Date.now, () => 'aB123456-cDeF-4123-8aBc-Def012345678');
    const startRelease = Promise.withResolvers<void>();
    let receiptsMissing = false;
    const transport: AppUpdateHostTransport = {
      async invoke(command) {
        if (command.op === 'start') {
          await startRelease.promise;
        }
        if (command.op === 'status' && receiptsMissing) {
          return {
            ok: false,
            code: 'app_update_not_found',
            message: 'App-update receipt is missing.',
          };
        }
        return inner.invoke(command);
      },
    };
    const app = createApp({
      appUpdateHostTransport: transport,
      coreDb,
      dataRoot,
    });

    try {
      const prepared = await app.request(
        ...operationRequest(
          'app-update.prepare',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(PREPARE_BODY),
          }
        )
      );
      const review = (await prepared.json()) as { requestId: string };
      const startPromise = app.request(
        ...operationRequest(
          'app-update.start',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maintenanceConsent: true,
              requestId: review.requestId,
            }),
          }
        )
      );

      await expect
        .poll(() => listServerAuditEvents(coreDb).map((event) => event.action))
        .toEqual(['app.update.start']);
      expect(listServerAuditEvents(coreDb)[0]).toMatchObject({
        action: 'app.update.start',
        outcome: 'succeeded',
        requestId: review.requestId,
        summary: 'Authorized App-update start request was accepted.',
      });
      expect(listServerAuditEvents(coreDb)[0]?.summary).not.toMatch(/handed/);

      startRelease.resolve();
      const started = await startPromise;
      expect(started.status).toBe(200);
      expect(listServerAuditEvents(coreDb).map((event) => event.action)).toEqual([
        'app.update.start',
        'app.update.start.handoff',
      ]);
      expect(listServerAuditEvents(coreDb)[1]).toMatchObject({
        action: 'app.update.start.handoff',
        outcome: 'succeeded',
        requestId: review.requestId,
        summary: 'App-update start host handoff returned a receipt.',
      });

      receiptsMissing = true;
      for (const [requestId, responseStatus, code] of [
        [review.requestId, 409, 'app_update_recovery_required'],
        [review.requestId.toLowerCase(), 409, 'app_update_recovery_required'],
        [review.requestId.toUpperCase(), 409, 'app_update_recovery_required'],
        [randomUUID(), 404, 'app_update_not_found'],
      ] as const) {
        const status = await app.request(
          ...operationRequest(
            'app-update.status',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ requestId }),
            }
          )
        );
        expect(status.status).toBe(responseStatus);
        await expect(status.json()).resolves.toMatchObject({ code });
      }
      expect(listServerAuditEvents(coreDb)).toHaveLength(2);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('tells a never-issued status id apart from a removed receipt', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-absent-reason-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const inner = createMemoryTransport();
    const removed = new Set<string>();
    const transport: AppUpdateHostTransport = {
      async invoke(command) {
        if (command.op !== 'status') return inner.invoke(command);
        if (removed.has(command.requestId.toLowerCase())) {
          return {
            ok: false,
            code: 'app_update_not_found',
            message: 'App-update receipt is missing.',
          };
        }
        const result = await inner.invoke(command);
        if (!result.ok && result.code === 'app_update_recovery_required') {
          return {
            ok: false,
            code: 'app_update_not_found',
            message: 'App-update receipt is missing.',
          };
        }
        return result;
      },
    };
    const app = createApp({
      appUpdateHostTransport: transport,
      coreDb,
      dataRoot,
    });

    try {
      const neverIssued = await app.request(
        ...operationRequest('app-update.status', {
          requestId: '11111111-1111-4111-8111-111111111111',
        })
      );
      expect(neverIssued.status).toBe(404);
      await expect(neverIssued.json()).resolves.toMatchObject({
        code: 'app_update_not_found',
        message: 'No receipt was ever created for this request ID here.',
      });

      const prepared = await app.request(
        ...operationRequest(
          'app-update.prepare',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(PREPARE_BODY),
          }
        )
      );
      const review = (await prepared.json()) as { requestId: string };
      const started = await app.request(
        ...operationRequest(
          'app-update.start',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maintenanceConsent: true,
              requestId: review.requestId,
            }),
          }
        )
      );
      expect(started.status).toBe(200);
      removed.add(review.requestId.toLowerCase());
      const missing = await app.request(
        ...operationRequest('app-update.status', { requestId: review.requestId })
      );
      expect(missing.status).toBe(409);
      await expect(missing.json()).resolves.toMatchObject({
        code: 'app_update_recovery_required',
        message: 'Receipt removed or commit-only: recovery needed.',
      });
      expect(listServerAuditEvents(coreDb)).toHaveLength(2);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('requires recovery for incomplete issue history and for a not-found id with a start handoff', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-history-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const inner = createMemoryTransport();
    const incompleteId = '22222222-2222-4222-8222-222222222222';
    const forceNotFound = new Set<string>();
    const transport: AppUpdateHostTransport = {
      async invoke(command) {
        if (command.op !== 'status') return inner.invoke(command);
        const requestId = command.requestId.toLowerCase();
        if (requestId === incompleteId) {
          return {
            ok: false,
            code: 'app_update_recovery_required',
            message: 'Receipt removed or commit-only: recovery needed.',
          };
        }
        if (forceNotFound.has(requestId)) {
          return {
            ok: false,
            code: 'app_update_not_found',
            message: 'App-update receipt is missing.',
          };
        }
        const result = await inner.invoke(command);
        if (!result.ok && result.code === 'app_update_recovery_required') {
          return {
            ok: false,
            code: 'app_update_not_found',
            message: 'App-update receipt is missing.',
          };
        }
        return result;
      },
    };
    const app = createApp({
      appUpdateHostTransport: transport,
      coreDb,
      dataRoot,
    });

    try {
      const incomplete = await app.request(
        ...operationRequest('app-update.status', { requestId: incompleteId })
      );
      expect(incomplete.status).toBe(409);
      await expect(incomplete.json()).resolves.toMatchObject({
        code: 'app_update_recovery_required',
        message: 'Receipt removed or commit-only: recovery needed.',
      });
      expect(listServerAuditEvents(coreDb)).toHaveLength(0);

      const neverIssued = await app.request(
        ...operationRequest('app-update.status', {
          requestId: '33333333-3333-4333-8333-333333333333',
        })
      );
      expect(neverIssued.status).toBe(404);
      await expect(neverIssued.json()).resolves.toMatchObject({
        code: 'app_update_not_found',
        message: 'No receipt was ever created for this request ID here.',
      });

      const prepared = await app.request(
        ...operationRequest(
          'app-update.prepare',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(PREPARE_BODY),
          }
        )
      );
      const review = (await prepared.json()) as { requestId: string };
      const started = await app.request(
        ...operationRequest(
          'app-update.start',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maintenanceConsent: true,
              requestId: review.requestId,
            }),
          }
        )
      );
      expect(started.status).toBe(200);
      forceNotFound.add(review.requestId.toLowerCase());
      const handedOff = await app.request(
        ...operationRequest('app-update.status', { requestId: review.requestId })
      );
      expect(handedOff.status).toBe(409);
      await expect(handedOff.json()).resolves.toMatchObject({
        code: 'app_update_recovery_required',
        message: 'Receipt removed or commit-only: recovery needed.',
      });
      const stillNeverIssued = await app.request(
        ...operationRequest('app-update.status', {
          requestId: '44444444-4444-4444-8444-444444444444',
        })
      );
      expect(stillNeverIssued.status).toBe(404);
      await expect(stillNeverIssued.json()).resolves.toMatchObject({
        code: 'app_update_not_found',
        message: 'No receipt was ever created for this request ID here.',
      });
      expect(listServerAuditEvents(coreDb)).toHaveLength(2);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records a failed handoff after an unconfigured start instead of a succeeded host send', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-unconfigured-audit-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const app = createApp({
      appUpdateHostTransport: null,
      coreDb,
      dataRoot,
    });

    try {
      const response = await app.request(
        ...operationRequest(
          'app-update.start',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maintenanceConsent: true,
              requestId: '11111111-1111-4111-8111-111111111111',
            }),
          }
        )
      );
      // Readback order is (createdAt, id); both rows may share one millisecond, so order by action.
      const events = listServerAuditEvents(coreDb).sort((left, right) =>
        left.action.localeCompare(right.action)
      );

      expect(response.status).toBe(503);
      expect(events.map((event) => ({ action: event.action, outcome: event.outcome }))).toEqual([
        { action: 'app.update.start', outcome: 'succeeded' },
        { action: 'app.update.start.handoff', outcome: 'failed' },
      ]);
      expect(events[1]).toMatchObject({
        errorCode: 'app_update_unconfigured',
        summary: 'App-update start host handoff did not return a receipt.',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });
});

function createSignedOutAuthStub(): BetterAuthServer {
  return {
    api: {
      getSession: async () => null,
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

function createSignedInAuthStub(userId: string): BetterAuthServer {
  return {
    api: {
      getSession: async () => ({
        session: { id: `session_${userId}` },
        user: { id: userId },
      }),
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

function insertSessionUser(coreDb: CoreDb, userId: string): void {
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind
        )
        VALUES (?, 'App Update Member', ?, false, ?, ?, 'human')`
    )
    .run(userId, `${userId}@example.com`, now, now);
}
