import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createMaterialOperationImplementations } from '../files/material-operation-implementations.js';
import * as workspaceMaterials from '../files/workspace-materials.js';
import {
  executeControlMaterialCommand,
  getThreadMaterialAsync,
  getWorkspaceMaterialRevisionAsync,
  listWorkspaceMaterialsAsync,
  saveWorkspaceMaterialRevision,
} from '../files/workspace-materials.js';
import { OperationError } from '../operation-error.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';

const tempRoots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function createMaterialFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-material-shared-'));
  tempRoots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const ownerId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const outsiderId = allocateEntityId('usr');
  const threadId = allocateEntityId('th');
  const privateThreadId = allocateEntityId('th');
  const now = '2026-12-22T08:00:00.000Z';

  const coreDb = openCoreDb(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  try {
    applyMigrations(coreDb);
    coreDb.sqlite
      .prepare(`INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)`)
      .run(ownerId, 'Owner', 'owner@example.test');
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_registry (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision, created_at, updated_at)
         VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now);
  } finally {
    coreDb.sqlite.close();
  }

  const wsDb = openWorkspaceDb(dataRoot, workspaceId);
  try {
    applyScopedMigrations(wsDb);
    wsDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now, now);
    wsDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(workspaceId, memberId, now, now, now);
    wsDb.sqlite
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
         VALUES (?, 1, 1, ?)`
      )
      .run(
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: workspaceId,
            title: 'Material Workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );
    wsDb.sqlite
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        threadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            title: 'Material thread',
            status: 'active',
            visibility: 'shared',
            privateOwnerUserId: null,
            createdAt: now,
            updatedAt: now,
          })
        )
      );
    wsDb.sqlite
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        privateThreadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: privateThreadId,
            owner: { kind: 'workspace', workspaceId },
            title: 'Private Material thread',
            status: 'active',
            visibility: 'private',
            privateOwnerUserId: ownerId,
            createdAt: now,
            updatedAt: now,
          })
        )
      );
  } finally {
    wsDb.sqlite.close();
  }

  return { dataRoot, workspaceId, ownerId, memberId, outsiderId, threadId, privateThreadId, now };
}

describe('Files Material off-Main storage operations', () => {
  it('executes create, idempotent replay, save, bind, read, private-thread denial, and denies unauthorized callers off-Main', async () => {
    const { dataRoot, workspaceId, ownerId, memberId, outsiderId, threadId, privateThreadId, now } =
      createMaterialFixture();
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const memberCaller = {
      kind: 'user' as const,
      userId: memberId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const outsiderCaller = {
      kind: 'user' as const,
      userId: outsiderId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const expiresAt = '2026-12-29T08:00:00.000Z';
    const createRequestId = '11111111-1111-4111-8111-111111111111';

    const createCmd = {
      mode: 'create' as const,
      input: {
        requestId: createRequestId,
        title: 'Spec Notes',
        kind: 'markdown' as const,
        sensitivity: 'internal' as const,
        acceptedAt: now,
        actor: { kind: 'user' as const, id: ownerId },
      },
      receipt: {
        command: 'material.create' as const,
        requestId: createRequestId,
        scope: { workspaceId },
        responseKind: 'material' as const,
        createdAt: now,
        expiresAt,
      },
    };

    // Outsider cannot create or list Materials.
    await expect(
      executeControlMaterialCommand({ dataRoot, workspaceId }, createCmd, outsiderCaller)
    ).rejects.toThrow(OperationError);
    await expect(
      listWorkspaceMaterialsAsync(dataRoot, workspaceId, outsiderCaller)
    ).rejects.toThrow(OperationError);

    // Owner creates Material and replays idempotently.
    const created = await executeControlMaterialCommand(
      { dataRoot, workspaceId },
      createCmd,
      ownerCaller
    );
    expect(created.replayed).toBe(false);
    expect(created.value.materialId).toBe(
      deriveEntityId('mat', [
        'material.create',
        { kind: 'user', id: ownerId },
        workspaceId,
        createRequestId,
      ])
    );

    const replayed = await executeControlMaterialCommand(
      { dataRoot, workspaceId },
      createCmd,
      ownerCaller
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.value.materialId).toBe(created.value.materialId);

    // Save revision & bind to Thread.
    const content = '# Design\nSingle off-Main path.\n';
    const contentDigest = `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
    const saveRequestId = '22222222-2222-4222-8222-222222222222';
    const saved = await executeControlMaterialCommand(
      { dataRoot, workspaceId },
      {
        mode: 'save',
        input: {
          requestId: saveRequestId,
          materialId: created.value.materialId,
          expectedRevisionId: null,
          content,
          contentDigest,
          acceptedAt: now,
          actor: { kind: 'user', id: ownerId },
        },
        receipt: {
          command: 'material.save',
          requestId: saveRequestId,
          scope: { workspaceId, materialId: created.value.materialId },
          responseKind: 'material_revision',
          createdAt: now,
          expiresAt,
        },
      },
      ownerCaller
    );
    expect(saved.replayed).toBe(false);

    const bindRequestId = '33333333-3333-4333-8333-333333333333';
    const bound = await executeControlMaterialCommand(
      { dataRoot, workspaceId },
      {
        mode: 'bind',
        input: {
          requestId: bindRequestId,
          threadId,
          materialId: created.value.materialId,
          expectedBindingState: 'not_bound',
          acceptedAt: now,
        },
        receipt: {
          command: 'material.bind',
          requestId: bindRequestId,
          scope: { workspaceId, threadId, materialId: created.value.materialId },
          responseKind: 'thread_material_binding',
          createdAt: now,
          expiresAt,
        },
      },
      ownerCaller
    );
    expect(bound.value.outcome).toBe('bound');

    // Verify off-Main reads.
    const materials = await listWorkspaceMaterialsAsync(dataRoot, workspaceId, ownerCaller);
    expect(materials).toHaveLength(1);
    expect(materials[0]!.currentRevisionId).toBe(saved.value.revisionId);

    const revision = await getWorkspaceMaterialRevisionAsync(
      dataRoot,
      workspaceId,
      created.value.materialId,
      saved.value.revisionId,
      ownerCaller
    );
    expect(revision.content).toBe(content);

    const threadMat = await getThreadMaterialAsync(dataRoot, workspaceId, threadId, ownerCaller);
    expect(threadMat?.resource.materialId).toBe(created.value.materialId);
    expect(threadMat?.latestQueuedRevisionId).toBe(saved.value.revisionId);

    // Verify off-Main material.range-correct apply, exact replay, and reject through public implementation.
    const materialOps = createMaterialOperationImplementations({ dataRoot });
    const opCtx = {
      kind: 'public' as const,
      actor: { userId: ownerId, displayName: 'Owner', authMethod: 'session' as const },
      actorRef: { kind: 'user' as const, id: ownerId },
      caller: ownerCaller,
      scope: { kind: 'workspace' as const },
    };
    const rangeCorrectReqId = '44444444-4444-4444-8444-444444444444';
    const corrected = await materialOps['material.range-correct'](
      {
        workspaceId,
        requestId: rangeCorrectReqId,
        decision: 'apply',
        replacementText: 'Updated',
        note: 'Fix heading word',
        extensions: {},
        target: {
          kind: 'material-range',
          materialId: created.value.materialId,
          revisionId: saved.value.revisionId,
          contentDigest,
          start: 2,
          end: 8,
          originalText: 'Design',
        },
      },
      opCtx as never
    );
    expect(corrected.judgement.kind).toBe('correct');
    expect(corrected.judgement.choice).toMatchObject({ outcome: 'apply' });
    const replayedCorrection = await materialOps['material.range-correct'](
      {
        workspaceId,
        requestId: rangeCorrectReqId,
        decision: 'apply',
        replacementText: 'Updated',
        note: 'Fix heading word',
        extensions: {},
        target: {
          kind: 'material-range',
          materialId: created.value.materialId,
          revisionId: saved.value.revisionId,
          contentDigest,
          start: 2,
          end: 8,
          originalText: 'Design',
        },
      },
      opCtx as never
    );
    expect(replayedCorrection).toEqual(corrected);

    // Another active member cannot read or bind a private Thread owned by someone else.
    await expect(
      getThreadMaterialAsync(dataRoot, workspaceId, privateThreadId, memberCaller)
    ).rejects.toThrow(OperationError);
    expect(
      await getThreadMaterialAsync(dataRoot, workspaceId, privateThreadId, ownerCaller)
    ).toBeNull();
  });

  it('A-PRT-105: makes no second change when a request comes again after its receipt is gone', async () => {
    const { dataRoot, workspaceId, ownerId, threadId } = createMaterialFixture();
    const operations = createMaterialOperationImplementations({ dataRoot });
    const caller = {
      kind: 'user',
      userId: ownerId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    } as const;
    const context = {
      kind: 'public',
      actor: { userId: ownerId, displayName: 'Owner', authMethod: 'session' },
      actorRef: { kind: 'user', id: ownerId },
      caller,
      scope: { kind: 'workspace' },
    } as never;
    const forgetReceipts = async () => {
      await shutdownAllCoreStorageClients();
      const db = openWorkspaceDb(dataRoot, workspaceId);
      db.sqlite.prepare('DELETE FROM idempotency_requests').run();
      db.sqlite.close();
    };
    const digest = (text: string) =>
      `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

    const create = {
      workspaceId,
      requestId: randomUUID(),
      title: 'Source',
      kind: 'text',
      sensitivity: 'internal',
    } as const;
    const { materialId } = await operations['material.create'](create, context);
    const content = '\uFEFFA😀\r\nB';
    const save = {
      workspaceId,
      materialId,
      requestId: randomUUID(),
      expectedRevisionId: null,
      content,
      contentDigest: digest(content),
    };
    const { revisionId } = await operations['material.revision-save'](save, context);
    const thread = { workspaceId, threadId, materialId };
    const unbind = { ...thread, requestId: randomUUID(), expectedBindingState: 'bound' } as const;
    const bind = () =>
      operations['material.bind'](
        { ...thread, requestId: randomUUID(), expectedBindingState: 'not_bound' },
        context
      );
    await bind();
    await operations['material.unbind'](unbind, context);
    await bind();
    await forgetReceipts();

    expect(await operations['material.create'](create, context)).toEqual({ materialId });
    expect(await operations['material.revision-save'](save, context)).toEqual({
      materialId,
      revisionId,
    });
    expect(await operations['material.unbind'](unbind, context)).toMatchObject({
      outcome: 'unbound',
    });
    // Another person bound the Material again, and the late request does not undo that.
    expect(
      (await getThreadMaterialAsync(dataRoot, workspaceId, threadId, caller))?.resource.materialId
    ).toBe(materialId);
    for (const changed of [
      () => operations['material.create']({ ...create, title: 'Other' }, context),
      () =>
        operations['material.revision-save'](
          { ...save, content: 'Other', contentDigest: digest('Other') },
          context
        ),
    ])
      await expect(changed()).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // A range counts UTF-16 units, and a request never carries half of a character.
    const correct = (start: number, end: number, originalText: string) =>
      operations['material.range-correct'](
        {
          workspaceId,
          requestId: randomUUID(),
          decision: 'apply',
          replacementText: 'C',
          note: null,
          extensions: {},
          target: {
            kind: 'material-range',
            materialId,
            revisionId,
            contentDigest: digest(content),
            start,
            end,
            originalText,
          },
        },
        context
      );
    await expect(correct(2, 3, '\ud83d')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(correct(2, 3, '😀')).rejects.toMatchObject({ code: 'stale' });
    expect((await correct(2, 4, '😀')).judgement.choice).toMatchObject({ outcome: 'apply' });
  });

  it('confines Material mutations strictly to registered storage worker transactions (A2)', () => {
    expect('createWorkspaceMaterial' in workspaceMaterials).toBe(false);
    expect('bindThreadMaterial' in workspaceMaterials).toBe(false);
    expect('unbindThreadMaterial' in workspaceMaterials).toBe(false);
    expect('excludeThreadMaterial' in workspaceMaterials).toBe(false);
    expect('restoreThreadMaterial' in workspaceMaterials).toBe(false);
    expect('consumeQueuedThreadMaterialRevision' in workspaceMaterials).toBe(false);

    const { dataRoot, workspaceId, ownerId, now } = createMaterialFixture();
    const rawWsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      expect(() =>
        saveWorkspaceMaterialRevision(rawWsDb as unknown as workspaceMaterials.MaterialWriteDb, {
          requestId: '99999999-9999-4999-8999-999999999999',
          materialId: allocateEntityId('mat'),
          expectedRevisionId: null,
          content: 'direct write attempt',
          contentDigest: `sha256:${createHash('sha256').update('direct write attempt', 'utf8').digest('hex')}`,
          acceptedAt: now,
          actor: { kind: 'user', id: ownerId },
        })
      ).toThrow('registered storage worker transaction');
    } finally {
      rawWsDb.sqlite.close();
    }
  });
});
