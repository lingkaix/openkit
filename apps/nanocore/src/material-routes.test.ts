import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BindThreadMaterialResponseSchema,
  CreateWorkspaceMaterialResponseSchema,
  GetThreadMaterialResponseSchema,
  GetWorkspaceMaterialResponseSchema,
  SaveWorkspaceMaterialRevisionResponseSchema,
} from '@openkit/app-api-schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { commandInputHash } from './runtime/idempotent-command.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { createApp } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { createWorkspaceMaterial, saveWorkspaceMaterialRevision } from './workspace-materials.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

/**
 * Computes the contract digest over exact UTF-8 Material content.
 *
 * @param content Canonical Material content.
 * @returns Lowercase SHA-256 digest.
 */
function contentDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

describe('Workspace Material app API', () => {
  it('keeps opaque target misses stale after path authorization and rejects them without writes', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-material-lineage-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const localThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Authorized Material Thread'
    );
    const foreignWorkspace = await store.createWorkspace('Foreign Material Workspace');
    const foreignThread = await store.createThread(foreignWorkspace.id, 'Foreign Material Thread');
    const localDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    applyScopedMigrations(localDb);
    const localMaterial = createWorkspaceMaterial(localDb, {
      acceptedAt: '2026-07-19T00:00:00.000Z',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      kind: 'markdown',
      requestId: 'local-material-create',
      sensitivity: 'internal',
      title: 'Authorized Material',
    });
    const localContent = '# Authorized Material\n';
    saveWorkspaceMaterialRevision(localDb, {
      acceptedAt: '2026-07-19T00:00:01.000Z',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      content: localContent,
      contentDigest: contentDigest(localContent),
      expectedRevisionId: null,
      materialId: localMaterial.materialId,
      requestId: 'local-material-save',
    });
    localDb.sqlite.close();
    const foreignDb = openWorkspaceDb(dataRoot, foreignWorkspace.id);
    applyScopedMigrations(foreignDb);
    const foreignMaterial = createWorkspaceMaterial(foreignDb, {
      acceptedAt: '2026-07-19T00:00:00.000Z',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      kind: 'markdown',
      requestId: 'foreign-material-create',
      sensitivity: 'internal',
      title: 'Foreign Material',
    });
    const foreignContent = '# Foreign Material\n';
    const foreignRevision = saveWorkspaceMaterialRevision(foreignDb, {
      acceptedAt: '2026-07-19T00:00:01.000Z',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      content: foreignContent,
      contentDigest: contentDigest(foreignContent),
      expectedRevisionId: null,
      materialId: foreignMaterial.materialId,
      requestId: 'foreign-material-save',
    });
    foreignDb.sqlite.close();
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const app = createApp({ coreDb, dataRoot, store });

    try {
      const stalePaths = [
        operationRequest('material.read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          materialId: testEntityId('mat', 'material_missing'),
        }),
        operationRequest('material.read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          materialId: foreignMaterial.materialId,
        }),
        operationRequest('material.revision-read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          materialId: localMaterial.materialId,
          revisionId: testEntityId('mrev', 'revision_missing'),
        }),
        operationRequest('material.revision-read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          materialId: localMaterial.materialId,
          revisionId: foreignRevision.revisionId,
        }),
      ];
      const threadNotFoundPaths = [
        operationRequest('material.thread-read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: testEntityId('th', 'thread_missing'),
        }),
        operationRequest('material.thread-read', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: foreignThread.id,
        }),
      ];

      for (const path of stalePaths) {
        const response = await app.request(...path);
        const body = (await response.json()) as { readonly code?: unknown };
        expect.soft({ status: response.status, code: body.code }, path[0]).toEqual({
          status: 409,
          code: 'stale',
        });
      }
      for (const path of threadNotFoundPaths) {
        const response = await app.request(...path);
        const body = (await response.json()) as {
          readonly code?: unknown;
          readonly message?: unknown;
        };
        expect
          .soft({ status: response.status, code: body.code, message: body.message }, path[0])
          .toEqual({
            status: 404,
            code: 'not_found',
            message: 'Thread not found.',
          });
      }

      const deniedPath = await app.request(
        ...operationRequest(
          'material.read',
          { workspaceId: foreignWorkspace.id, materialId: foreignMaterial.materialId },
          {}
        )
      );
      expect(deniedPath.status).toBe(403);
      await expect(deniedPath.json()).resolves.toMatchObject({ code: 'workspace_access_denied' });

      for (const [requestId, materialId] of [
        ['bind-unknown-material', testEntityId('mat', 'material_missing')],
        ['bind-foreign-material', foreignMaterial.materialId],
      ] as const) {
        const response = await app.request(
          ...operationRequest(
            'material.bind',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: localThread.id,
              materialId: materialId,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ requestId, expectedBindingState: 'not_bound' }),
            }
          )
        );
        const body = (await response.json()) as { readonly code?: unknown };
        expect.soft({ status: response.status, code: body.code }, requestId).toEqual({
          status: 409,
          code: 'stale',
        });
      }

      const inspectionDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(inspectionDb);
      try {
        expect(
          inspectionDb.sqlite
            .prepare(`SELECT
              (SELECT COUNT(*) FROM workspace_materials) AS materials,
              (SELECT COUNT(*) FROM workspace_material_revisions) AS revisions,
              (SELECT COUNT(*) FROM thread_material_bindings) AS bindings,
              (SELECT COUNT(*) FROM idempotency_requests) AS receipts`)
            .get()
        ).toEqual({ materials: 1, revisions: 1, bindings: 0, receipts: 0 });
      } finally {
        inspectionDb.sqlite.close();
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps thin route behavior receipt-backed while storage owns the lifecycle', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-material-routes-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Material route thread'
    );
    const app = createApp({ coreDb, dataRoot, store });
    const createRequest = {
      requestId: 'material-create-1',
      title: 'Release notes',
      kind: 'markdown',
      sensitivity: 'internal',
    };

    try {
      const createResponse = await app.request(
        ...operationRequest(
          'material.create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(createRequest),
          }
        )
      );
      expect(createResponse.status).toBe(201);
      const created = CreateWorkspaceMaterialResponseSchema.parse(await createResponse.json());

      const exactCreateReplay = await app.request(
        ...operationRequest(
          'material.create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(createRequest),
          }
        )
      );
      expect(exactCreateReplay.status).toBe(201);
      expect(CreateWorkspaceMaterialResponseSchema.parse(await exactCreateReplay.json())).toEqual(
        created
      );

      const conflictingCreate = await app.request(
        ...operationRequest(
          'material.create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...createRequest, title: 'Changed input' }),
          }
        )
      );
      expect(conflictingCreate.status).toBe(409);
      await expect(conflictingCreate.json()).resolves.toMatchObject({
        code: 'idempotency_key_conflict',
      });

      const firstContent = '# Release notes\n';
      const firstSaveRequest = {
        requestId: 'material-save-1',
        expectedRevisionId: null,
        contentDigest: contentDigest(firstContent),
        content: firstContent,
      };
      const firstSaveResponse = await app.request(
        ...operationRequest(
          'material.revision-save',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(firstSaveRequest),
          }
        )
      );
      expect(firstSaveResponse.status).toBe(201);
      const firstSaved = SaveWorkspaceMaterialRevisionResponseSchema.parse(
        await firstSaveResponse.json()
      );

      const bindRequest = { requestId: 'material-bind-1', expectedBindingState: 'not_bound' };
      const bindResponse = await app.request(
        ...operationRequest(
          'material.bind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bindRequest),
          }
        )
      );
      expect(bindResponse.status).toBe(200);
      expect(BindThreadMaterialResponseSchema.parse(await bindResponse.json())).toEqual({
        materialId: created.materialId,
        threadId: thread.id,
        outcome: 'bound',
      });

      const bindReceiptDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(bindReceiptDb);
      try {
        expect(
          bindReceiptDb.sqlite
            .prepare(
              `SELECT input_hash FROM idempotency_requests
               WHERE command_name = 'material.bind' AND request_id = ?`
            )
            .pluck()
            .get(bindRequest.requestId)
        ).toBe(commandInputHash({ expectedBindingState: 'not_bound' }));
      } finally {
        bindReceiptDb.sqlite.close();
      }

      const peerResponse = await app.request(
        ...operationRequest(
          'material.create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...createRequest, requestId: 'material-create-peer' }),
          }
        )
      );
      expect(peerResponse.status).toBe(201);
      const peer = CreateWorkspaceMaterialResponseSchema.parse(await peerResponse.json());
      const competingBind = await app.request(
        ...operationRequest(
          'material.bind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: peer.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...bindRequest, requestId: 'material-bind-peer' }),
          }
        )
      );
      expect(competingBind.status).toBe(409);
      await expect(competingBind.json()).resolves.toMatchObject({ code: 'conflict' });
      const exactBindReplay = await app.request(
        ...operationRequest(
          'material.bind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bindRequest),
          }
        )
      );
      expect(exactBindReplay.status).toBe(200);
      expect(BindThreadMaterialResponseSchema.parse(await exactBindReplay.json())).toEqual({
        materialId: created.materialId,
        threadId: thread.id,
        outcome: 'bound',
      });

      for (const removedLiteral of ['absent', 'unbound']) {
        const removedLiteralResponse = await app.request(
          ...operationRequest(
            'material.bind',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: thread.id,
              materialId: created.materialId,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId: `material-bind-removed-${removedLiteral}`,
                expectedBindingState: removedLiteral,
              }),
            }
          )
        );
        expect(removedLiteralResponse.status).toBe(400);
        await expect(removedLiteralResponse.json()).resolves.toMatchObject({
          code: 'invalid_request',
        });
      }

      const threadResponse = await app.request(
        ...operationRequest(
          'material.thread-read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
          {}
        )
      );
      expect(threadResponse.status).toBe(200);
      expect(GetThreadMaterialResponseSchema.parse(await threadResponse.json())).toMatchObject({
        material: {
          resource: { materialId: created.materialId },
          currentRevision: {
            revisionId: firstSaved.revisionId,
            contentDigest: firstSaveRequest.contentDigest,
          },
          inclusionState: 'included',
          latestQueuedRevisionId: firstSaved.revisionId,
        },
      });

      const materialResponse = await app.request(
        ...operationRequest(
          'material.read',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            materialId: created.materialId,
          },
          {}
        )
      );
      expect(materialResponse.status).toBe(200);
      expect(GetWorkspaceMaterialResponseSchema.parse(await materialResponse.json())).toMatchObject(
        {
          material: {
            materialId: created.materialId,
            currentRevisionId: firstSaved.revisionId,
          },
        }
      );

      const secondContent = '# Updated release notes\n';
      const secondSaveResponse = await app.request(
        ...operationRequest(
          'material.revision-save',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: 'material-save-2',
              expectedRevisionId: firstSaved.revisionId,
              contentDigest: contentDigest(secondContent),
              content: secondContent,
            }),
          }
        )
      );
      expect(secondSaveResponse.status).toBe(201);
      const secondSaved = SaveWorkspaceMaterialRevisionResponseSchema.parse(
        await secondSaveResponse.json()
      );
      expect(secondSaved.revisionId).not.toBe(firstSaved.revisionId);

      const excludeResponse = await app.request(
        ...operationRequest(
          'material.exclude',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: 'material-exclude-before-rebind',
              expectedBindingState: 'bound',
              expectedInclusionState: 'included',
              expectedQueuedRevisionId: secondSaved.revisionId,
            }),
          }
        )
      );
      expect(excludeResponse.status).toBe(200);

      const unbindResponse = await app.request(
        ...operationRequest(
          'material.unbind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: 'material-unbind-before-rebind',
              expectedBindingState: 'bound',
            }),
          }
        )
      );
      expect(unbindResponse.status).toBe(200);

      const unboundThreadResponse = await app.request(
        ...operationRequest(
          'material.thread-read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
          {}
        )
      );
      expect(unboundThreadResponse.status).toBe(200);
      expect(GetThreadMaterialResponseSchema.parse(await unboundThreadResponse.json())).toEqual({
        material: null,
      });

      const rebindResponse = await app.request(
        ...operationRequest(
          'material.bind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: 'material-rebind-after-refresh',
              expectedBindingState: 'not_bound',
            }),
          }
        )
      );
      expect(rebindResponse.status).toBe(200);

      const reboundThreadResponse = await app.request(
        ...operationRequest(
          'material.thread-read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
          {}
        )
      );
      expect(reboundThreadResponse.status).toBe(200);
      expect(
        GetThreadMaterialResponseSchema.parse(await reboundThreadResponse.json())
      ).toMatchObject({
        material: {
          inclusionState: 'included',
          latestQueuedRevisionId: secondSaved.revisionId,
          resource: { materialId: created.materialId },
        },
      });

      const receiptDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(receiptDb);
      try {
        const changeReceiptTarget = receiptDb.sqlite.prepare(`UPDATE idempotency_requests
          SET response_id = ? WHERE command_name = 'material.save' AND request_id = ?`);
        expect(
          changeReceiptTarget.run(secondSaved.revisionId, firstSaveRequest.requestId).changes
        ).toBe(1);
        const corruptedReplay = await app.request(
          ...operationRequest(
            'material.revision-save',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              materialId: created.materialId,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(firstSaveRequest),
            }
          )
        );
        expect(corruptedReplay.status).toBe(409);
        await expect(corruptedReplay.json()).resolves.toMatchObject({ code: 'recovery_required' });
        expect(
          changeReceiptTarget.run(firstSaved.revisionId, firstSaveRequest.requestId).changes
        ).toBe(1);
      } finally {
        receiptDb.sqlite.close();
      }

      const historicalReplay = await app.request(
        ...operationRequest(
          'material.revision-save',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(firstSaveRequest),
          }
        )
      );
      expect(historicalReplay.status).toBe(201);
      expect(
        SaveWorkspaceMaterialRevisionResponseSchema.parse(await historicalReplay.json())
      ).toEqual(firstSaved);

      const tamperedReplay = await app.request(
        ...operationRequest(
          'material.revision-save',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...firstSaveRequest, content: 'tampered bytes' }),
          }
        )
      );
      expect(tamperedReplay.status).toBe(400);
      await expect(tamperedReplay.json()).resolves.toMatchObject({
        code: 'source_digest_mismatch',
      });

      const corruptTraceTurn = await store.createTurn(
        'ws_00000000-0000-7000-8000-000000000001',
        thread.id,
        'Create a corrupt trace candidate.',
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' }
      );
      await store.updateTurn(corruptTraceTurn.id, {
        status: 'completed',
        completedAt: '2026-07-18T00:00:00.000Z',
        durationMs: 0,
      });
      writeFileSync(
        join(
          dataRoot,
          'workspaces',
          'ws_00000000-0000-7000-8000-000000000001',
          'threads',
          thread.id,
          'turns',
          corruptTraceTurn.id,
          'context-package.json'
        ),
        '{}',
        'utf8'
      );
      const corruptProjection = await app.request(
        ...operationRequest(
          'material.thread-read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', threadId: thread.id },
          {}
        )
      );
      expect(corruptProjection.status).toBe(409);
      await expect(corruptProjection.json()).resolves.toMatchObject({ code: 'recovery_required' });

      const ownerDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(ownerDb);
      try {
        expect(
          ownerDb.sqlite
            .prepare('DELETE FROM workspace_materials WHERE workspace_id = ? AND material_id = ?')
            .run('ws_00000000-0000-7000-8000-000000000001', created.materialId).changes
        ).toBe(1);
      } finally {
        ownerDb.sqlite.close();
      }
      const ownerlessBindingReplay = await app.request(
        ...operationRequest(
          'material.bind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            materialId: created.materialId,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bindRequest),
          }
        )
      );
      expect(ownerlessBindingReplay.status).toBe(409);
      await expect(ownerlessBindingReplay.json()).resolves.toMatchObject({
        code: 'recovery_required',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
