import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { type ActorRef, allocateEntityId, deriveEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { createThread } from '../runtime/work-history-writes.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { userDbPath, userMemoryRoot } from '../storage/fs-layout.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { userMemoryStorageOperations } from '../storage-operations/knowledge.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from '../test-support/storage-fixture.js';
import { knowledgeProposalId } from './knowledge-records.js';
import { KnowledgeNotebook } from './notebook.js';
import {
  checkMemoryForgetCommandIntent,
  createUserMemoryOperationImplementations,
} from './user-memory-service.js';

function makeUserMemoryPage(
  userId: string,
  title: string,
  body: string,
  sourceRefs: string[] = []
) {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'schema_version: "openkit-scope-knowledge-schema-v1"',
    'openkit_status: "active"',
    'status: "stable"',
    `scope: ${JSON.stringify({ kind: 'user', userId })}`,
    'required_features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    `source_refs: ${JSON.stringify(sourceRefs)}`,
    'review_state: "user-authored"',
    'sensitivity: "confidential"',
    'freshness: "current"',
    `created_at: "${authored}"`,
    `updated_at: "${authored}"`,
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeUserContext(
  userId: string,
  delivery: 'human' | 'model' = 'human'
): AdmittedOperationContext {
  const actor: Actor = { kind: 'local', userId };
  const actorRef: ActorRef = { kind: 'user', id: userId };
  return {
    kind: 'public',
    actor,
    actorRef,
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    delivery,
    requestId: randomUUID(),
    signal: new AbortController().signal,
  };
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

describe('user-memory-service (off-Main User Memory operations)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await shutdownFileWorker();
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('supports fresh create, read, list, update, source register/list/read, history/diff/restore, replay, validation, and cross-user isolation', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);
    const bobCtx = makeUserContext(bobId);

    // 1. Missing frontmatter must fail with 400 invalid_request (never 503).
    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'bad-page',
          content: 'Just plain markdown without frontmatter',
          summary: 'Bad page',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    // 2. Fresh first save (`baseRevision: null`) + exact replay + conflict refusal.
    const createReqId = randomUUID();
    const styleV1 = makeUserMemoryPage(aliceId, 'Style', 'Prefer concise notes.');
    const created = await ops['memory.create'](
      {
        requestId: createReqId,
        baseRevision: null,
        pageId: 'style',
        content: styleV1,
        summary: 'Remember my style',
      },
      aliceCtx
    );
    expect(created.outcome).toBe('published');
    expect(created.baseRevision).toBeNull();
    expect(created.changedPageIds).toEqual(['style']);
    expect(created.ownerScope).toEqual({ kind: 'user', userId: aliceId });

    // Replay returns the exact same revision.
    const replayed = await ops['memory.create'](
      {
        requestId: createReqId,
        baseRevision: null,
        pageId: 'style',
        content: styleV1,
        summary: 'Remember my style',
      },
      aliceCtx
    );
    expect(replayed).toEqual(created);

    // Reusing requestId with different content fails with 409 idempotency_key_conflict.
    await expect(
      ops['memory.create'](
        {
          requestId: createReqId,
          baseRevision: null,
          pageId: 'style',
          content: makeUserMemoryPage(aliceId, 'Style', 'Different body.'),
          summary: 'Different summary',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // 3. Read & list return the page for Alice; Bob sees empty / null (complete user isolation).
    const readAlice = await ops['memory.read']({ pageId: 'style' }, aliceCtx);
    expect(readAlice.page?.id).toBe('style');
    expect(readAlice.page?.content).toContain('Prefer concise notes.');

    const listedAlice = await ops['memory.list']({}, aliceCtx);
    expect(listedAlice.pages.map((p) => p.id)).toEqual(['style']);

    const readBob = await ops['memory.read']({ pageId: 'style' }, bobCtx);
    expect(readBob.page).toBeNull();
    const listedBob = await ops['memory.list']({}, bobCtx);
    expect(listedBob.pages).toEqual([]);

    // 4. Register a literal Source, list/read it, and reference it in an update.
    const srcReqId = randomUUID();
    const registered = await ops['memory.source.register'](
      {
        requestId: srcReqId,
        kind: 'document',
        title: 'Style Guide',
        content: 'Use active voice.',
      },
      aliceCtx
    );
    expect(registered.source.ownerScope).toEqual({ kind: 'user', userId: aliceId });
    expect(registered.source.kind).toBe('document');

    const srcList = await ops['memory.source.list']({}, aliceCtx);
    expect(srcList.items.map((item) => item.id)).toEqual([registered.source.id]);

    const srcRead = await ops['memory.source.read']({ sourceId: registered.source.id }, aliceCtx);
    expect(srcRead.source?.content).toBe('Use active voice.');

    // Source is invisible to Bob.
    expect(
      (await ops['memory.source.read']({ sourceId: registered.source.id }, bobCtx)).source
    ).toBeNull();

    // 5. Update page with source_refs, inspect history/diff, and restore prior revision.
    const headAfterSource = (await ops['memory.list']({}, aliceCtx)).notebookRevision;
    const styleV2 = makeUserMemoryPage(aliceId, 'Style', 'Prefer active voice and concise notes.', [
      `source:${registered.source.id}@${registered.source.contentDigest}`,
    ]);
    const updated = await ops['memory.update'](
      {
        requestId: randomUUID(),
        baseRevision: headAfterSource,
        pageId: 'style',
        content: styleV2,
        summary: 'Add active voice rule',
      },
      aliceCtx
    );
    expect(updated.changedPageIds).toEqual(['style']);

    const history = await ops['memory.notebook.history']({}, aliceCtx);
    expect(history.revisions.length).toBeGreaterThanOrEqual(2);
    expect(history.revisions[0]?.availability).toBe('available');

    const diff = await ops['memory.notebook.diff'](
      { baseRevision: updated.notebookRevision, fromRevision: created.notebookRevision },
      aliceCtx
    );
    expect(diff.changes.some((c) => c.path === 'style.md')).toBe(true);

    const restored = await ops['memory.notebook.restore'](
      {
        requestId: randomUUID(),
        baseRevision: updated.notebookRevision,
        fromRevision: created.notebookRevision,
        pageIds: ['style'],
        summary: 'Restore concise style',
      },
      aliceCtx
    );
    expect(restored.changedPageIds).toEqual(['style']);
    const afterRestore = await ops['memory.read']({ pageId: 'style' }, aliceCtx);
    expect(afterRestore.page?.content).toContain('Prefer concise notes.');

    // 6. Forget flow: prepare -> approval.respond (granted) -> memory.forget -> suppressed everywhere!
    const forgetReqId = randomUUID();
    const targetPage = (await ops['memory.read']({ pageId: 'style' }, aliceCtx)).page!;
    const prepared = await ops['memory.forget.prepare'](
      {
        requestId: forgetReqId,
        workspaceId: fixture.workspaceId,
        pageId: 'style',
        notebookRevision: targetPage.notebookRevision,
        digest: targetPage.digest,
      },
      aliceCtx
    );
    expect(prepared.pendingRequestId).toBe(forgetReqId);
    expect(prepared.pageId).toBe('style');

    // Memory forget before approval fails with approval_required.
    await expect(
      ops['memory.forget'](
        {
          requestId: forgetReqId,
          pendingRequestId: prepared.pendingRequestId,
          workspaceId: fixture.workspaceId,
          threadId: prepared.threadId,
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'approval_required', status: 409 });

    // Approve via real pending-request handler with our `checkMemoryForgetCommandIntent`.
    const pendingOps = createPendingRequestOperationImplementations({
      dataRoot,
      resolveWorkspaceTarget: async (workspaceId) =>
        workspaceTarget(dataRoot, workspaceId, { access: 'write' }),
      evaluateActorAuthority: async () => ({
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'test',
      }),
      checkCommandIntent: checkMemoryForgetCommandIntent({ dataRoot, runtimeConfig }),
      capturedCall: async () => {
        throw new Error('A person asked for this command, so no Agent has a call to run.');
      },
    });
    await pendingOps['approval.respond'](
      {
        requestId: randomUUID(),
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
        turnId: prepared.turnId,
        approvalRequestId: prepared.pendingRequestId,
        decision: 'granted',
      },
      aliceCtx
    );

    // Apply memory.forget + verify suppression hides the page from read, list, history, and restore!
    const forgotten = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pendingRequestId: prepared.pendingRequestId,
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
      },
      aliceCtx
    );
    expect(forgotten.outcome).toBe('published');
    expect(forgotten.changedPageIds).toEqual(['style']);

    // Replaying memory.forget returns the exact recorded publication.
    const forgottenReplay = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pendingRequestId: prepared.pendingRequestId,
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
      },
      aliceCtx
    );
    expect(forgottenReplay).toEqual(forgotten);

    expect((await ops['memory.read']({ pageId: 'style' }, aliceCtx)).page).toBeNull();
    expect((await ops['memory.list']({}, aliceCtx)).pages).toEqual([]);

    // History marks revisions touching the forgotten page as unavailable (no descriptive leak).
    const postForgetHistory = await ops['memory.notebook.history']({}, aliceCtx);
    expect(postForgetHistory.revisions.some((rev) => rev.availability === 'unavailable')).toBe(
      true
    );

    // Attempting to resurrect a suppressed pageId fails with 404 memory_unavailable.
    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: forgotten.notebookRevision,
          pageId: 'style',
          content: makeUserMemoryPage(aliceId, 'Style', 'Resurrected.'),
          summary: 'Try to resurrect',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'memory_unavailable', status: 404 });

    // Search works on the private Assistant Timeline and omits forgotten pages.
    const extraPage = makeUserMemoryPage(aliceId, 'Workflow', 'Use deterministic builds.');
    const created2 = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: forgotten.notebookRevision,
        pageId: 'workflow',
        content: extraPage,
        summary: 'Add workflow note',
      },
      aliceCtx
    );
    expect(created2.changedPageIds).toEqual(['workflow']);
    const searched = await ops['memory.search'](
      {
        workspaceId: fixture.workspaceId,
        query: 'deterministic builds',
        limit: 5,
        pinnedReferences: [],
        states: ['active'],
      },
      aliceCtx
    );
    expect(searched.selected.map((hit) => hit.reference.objectId)).toEqual(['workflow']);
    expect(searched.selected[0]?.contentDigest).toBe(sha256(extraPage));
  });

  it('refuses cross-user storage access even if caller does not match userId', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const mismatchedCtx: AdmittedOperationContext = {
      ...makeUserContext(aliceId),
      caller: { kind: 'user', userId: bobId, isDeploymentAdministrator: false },
    };
    await expect(ops['memory.list']({}, mismatchedCtx)).rejects.toThrow(OperationError);
  });

  it('A1: registers a Source as the very first operation on a fresh user database without deadlocking, followed by a page create', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);

    const firstSourceReqId = randomUUID();
    const firstSourceInput = {
      requestId: firstSourceReqId,
      kind: 'document' as const,
      title: 'First Source On Fresh User DB',
      content: 'Initial source content.',
    };
    const registered = await ops['memory.source.register'](firstSourceInput, aliceCtx);
    expect(registered.source.id).toMatch(/^ks_/);

    // Verify aged memory.source.register replay + changed input conflict after 7-day expiry.
    const userDbSrc = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbSrc
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
        )
        .run('2019-12-25T00:00:00.000Z', '2020-01-01T00:00:00.000Z', firstSourceReqId);
    } finally {
      userDbSrc.close();
    }
    expect(await ops['memory.source.register'](firstSourceInput, aliceCtx)).toEqual(registered);
    await expect(
      ops['memory.source.register']({ ...firstSourceInput, title: 'Mutated title' }, aliceCtx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    const listed = await ops['memory.list']({}, aliceCtx);
    const pageContent = makeUserMemoryPage(aliceId, 'FromSource', 'Grounded in first source.', [
      `source:${registered.source.id}@${registered.source.contentDigest}`,
    ]);
    const created = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: listed.notebookRevision,
        pageId: 'from-source',
        content: pageContent,
        summary: 'Create page after first source registration',
      },
      aliceCtx
    );
    expect(created.outcome).toBe('published');
    expect((await ops['memory.read']({ pageId: 'from-source' }, aliceCtx)).page?.content).toContain(
      'Grounded in first source.'
    );
  });

  it('A2: keeps publication governed by user.sqlite on commit failure, expired receipts, deleted Audit, and ordinary stale-base conflicts', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);

    const reqCreate = randomUUID();
    const v1 = makeUserMemoryPage(aliceId, 'Notes', 'Version one.');
    const createInput = {
      requestId: reqCreate,
      baseRevision: null,
      pageId: 'notes',
      content: v1,
      summary: 'Create notes v1',
    };
    const created = await ops['memory.create'](createInput, aliceCtx);

    // 1. Fail updateCommit once after Git candidate prep -> memory.read MUST still show v1, and exact retry MUST succeed.
    const reqV2 = randomUUID();
    const v2 = makeUserMemoryPage(aliceId, 'Notes', 'Version two.');
    const v2Input = {
      requestId: reqV2,
      baseRevision: created.notebookRevision,
      pageId: 'notes',
      content: v2,
      summary: 'Update notes to v2',
    };
    const origWrite = CoreStorageClient.prototype.write;
    let failedOnce = false;
    vi.spyOn(CoreStorageClient.prototype, 'write').mockImplementation(function (
      this: CoreStorageClient,
      target,
      operation,
      payload,
      options
    ) {
      if (!failedOnce && operation.op === 'knowledge.memory.update-commit') {
        failedOnce = true;
        return Promise.reject(new ControlStoreWorkerError('unavailable', 'not-committed'));
      }
      return origWrite.call(this, target, operation, payload, options);
    });
    await expect(ops['memory.update'](v2Input, aliceCtx)).rejects.toBeInstanceOf(OperationError);
    expect(failedOnce).toBe(true);
    expect((await ops['memory.read']({ pageId: 'notes' }, aliceCtx)).page?.content).toContain(
      'Version one.'
    );

    const updatedV2 = await ops['memory.update'](v2Input, aliceCtx);
    expect(updatedV2.outcome).toBe('published');
    expect((await ops['memory.read']({ pageId: 'notes' }, aliceCtx)).page?.content).toContain(
      'Version two.'
    );

    // 2. Move BOTH initial create (baseRevision: null) and later update receipts past the 7-day retention window.
    const userDb = new Database(userDbPath(dataRoot, aliceId));
    try {
      const pastCreated = '2019-12-25T00:00:00.000Z';
      const pastExpires = '2020-01-01T00:00:00.000Z';
      userDb
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id IN (?, ?)'
        )
        .run(pastCreated, pastExpires, reqCreate, reqV2);
    } finally {
      userDb.close();
    }

    // Exact repeat of initial memory.create (baseRevision: null) after expiry returns original revision.
    expect(await ops['memory.create'](createInput, aliceCtx)).toEqual(created);
    // Changed summary on initial memory.create (both null and current baseRevision) returns 409 idempotency_key_conflict.
    await expect(
      ops['memory.create']({ ...createInput, summary: 'Mutated create summary' }, aliceCtx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    await expect(
      ops['memory.create'](
        {
          ...createInput,
          baseRevision: updatedV2.notebookRevision,
          summary: 'Mutated create base',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // Exact repeat of later memory.update after expiry returns the exact committed result (never conflict or recovery_required).
    expect(await ops['memory.update'](v2Input, aliceCtx)).toEqual(updatedV2);

    // Reusing reqV2 with current base and changed page MUST refuse without changing memory.read!
    await expect(
      ops['memory.update'](
        {
          requestId: reqV2,
          baseRevision: updatedV2.notebookRevision,
          pageId: 'notes',
          content: makeUserMemoryPage(aliceId, 'Notes', 'Changed payload on expired key.'),
          summary: 'Mutated payload',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    expect((await ops['memory.read']({ pageId: 'notes' }, aliceCtx)).page?.content).toContain(
      'Version two.'
    );

    // Control: removing ONLY knowledge.notebook.admit for aged reqCreate fails closed with recovery_required.
    const userDbRemoveAdmit = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbRemoveAdmit
        .prepare(
          `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.notebook.admit'`
        )
        .run(reqCreate);
    } finally {
      userDbRemoveAdmit.close();
    }
    await expect(ops['memory.create'](createInput, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // 3. Distinct command (memory.create) reusing reqV2 MUST succeed without colliding with memory.update's admission Audit.
    const createdSibling = await ops['memory.create'](
      {
        requestId: reqV2,
        baseRevision: updatedV2.notebookRevision,
        pageId: 'sibling',
        content: makeUserMemoryPage(aliceId, 'Sibling', 'Created with same requestId.'),
        summary: 'Create sibling page',
      },
      aliceCtx
    );
    expect(createdSibling.outcome).toBe('published');
    expect(await ops['memory.update'](v2Input, aliceCtx)).toEqual(updatedV2);

    // 4. Ordinary stale-base conflict with a fresh requestId still returns 409 conflict.
    await expect(
      ops['memory.update'](
        {
          requestId: randomUUID(),
          baseRevision: created.notebookRevision,
          pageId: 'notes',
          content: makeUserMemoryPage(aliceId, 'Notes', 'Stale write.'),
          summary: 'Stale base',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // 5. Deleting ONLY the receipt row (missing live receipt) fails closed with recovery_required.
    const reqMissingReceipt = randomUUID();
    const missingReceiptInput = {
      requestId: reqMissingReceipt,
      baseRevision: createdSibling.notebookRevision,
      pageId: 'notes',
      content: makeUserMemoryPage(aliceId, 'Notes', 'Version missing receipt.'),
      summary: 'Update notes for missing receipt probe',
    };
    const updatedMR = await ops['memory.update'](missingReceiptInput, aliceCtx);
    const userDbMR = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbMR
        .prepare('DELETE FROM idempotency_requests WHERE request_id = ?')
        .run(reqMissingReceipt);
    } finally {
      userDbMR.close();
    }
    await expect(ops['memory.update'](missingReceiptInput, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // 6. Tampering ONLY with completion Audit notebookAdmission.inputDigest fails closed with recovery_required.
    const reqTamper = randomUUID();
    const tamperInput = {
      requestId: reqTamper,
      baseRevision: updatedMR.notebookRevision,
      pageId: 'notes',
      content: makeUserMemoryPage(aliceId, 'Notes', 'Version tamper check.'),
      summary: 'Update notes for completion Audit check',
    };
    const updatedTamper = await ops['memory.update'](tamperInput, aliceCtx);
    expect(await ops['memory.update'](tamperInput, aliceCtx)).toEqual(updatedTamper);
    const userDbTamper = new Database(userDbPath(dataRoot, aliceId));
    try {
      const row = userDbTamper
        .prepare(
          `SELECT audit_event_id, notebook_admission_json FROM audit_events
           WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.notebook.update'`
        )
        .get(reqTamper) as { audit_event_id: string; notebook_admission_json: string };
      const parsed = JSON.parse(row.notebook_admission_json) as Record<string, unknown>;
      parsed.inputDigest = `sha256:${'f'.repeat(64)}`;
      userDbTamper
        .prepare('UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?')
        .run(JSON.stringify(parsed), row.audit_event_id);
    } finally {
      userDbTamper.close();
    }
    await expect(ops['memory.update'](tamperInput, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // 7. Deleting ONLY the Audit rows of a committed update causes exact replay to fail closed with recovery_required.
    const reqV3 = randomUUID();
    const v3Input = {
      requestId: reqV3,
      baseRevision: updatedTamper.notebookRevision,
      pageId: 'notes',
      content: makeUserMemoryPage(aliceId, 'Notes', 'Version three.'),
      summary: 'Update notes to v3',
    };
    const updatedV3 = await ops['memory.update'](v3Input, aliceCtx);
    expect(await ops['memory.update'](v3Input, aliceCtx)).toEqual(updatedV3);
    const userDb2 = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDb2
        .prepare('DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ?')
        .run(reqV3);
    } finally {
      userDb2.close();
    }
    await expect(ops['memory.update'](v3Input, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
  });

  it('A3: refuses an uncommitted accepted Review file on read and decide, and commits user.sqlite before review persistence on real acceptance', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);

    const basePage = makeUserMemoryPage(aliceId, 'Base', 'Initial memory.');
    const created = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'base',
        content: basePage,
        summary: 'Seed base page',
      },
      aliceCtx
    );

    // Stage a valid Agent Proposal + retained candidate commit.
    const draftReqId = randomUUID();
    const ownerScope = { kind: 'user' as const, userId: aliceId };
    const proposalId = knowledgeProposalId(ownerScope, draftReqId);
    const proposedBytes = makeUserMemoryPage(aliceId, 'Proposed', 'Agent suggested preference.');
    const memoryRoot = userMemoryRoot(dataRoot, aliceId);
    const nb = new KnowledgeNotebook({
      repositoryPath: join(memoryRoot, 'notebook.git'),
      selectedRevision: created.notebookRevision,
    });
    const candidateRevision = await nb.prepareAsync({
      baseRevision: created.notebookRevision,
      changes: { 'proposed.md': proposedBytes },
      metadata: {
        summary: 'Propose new preference page',
        producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: aliceId },
        authority: { kind: 'proposal', proposalId },
        changeRequest: {
          requestId: draftReqId,
          inputDigest: sha256(proposedBytes),
        },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await nb.retainCandidateAsync({ proposalId, candidateRevision });
    const proposalsDir = join(memoryRoot, 'proposals');
    mkdirSync(proposalsDir, { recursive: true });
    const proposalDoc = [
      '---',
      'type: "proposal"',
      'review_required: true',
      'created_at: "2026-12-22T00:00:00.000Z"',
      '---',
      'Propose new preference page',
      '',
    ].join('\n');
    writeFileSync(join(proposalsDir, `${proposalId}.md`), proposalDoc, 'utf8');
    const preview = await ops['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx);

    // Simulate a crash/stop that left an accepted Review file WITHOUT committing user.sqlite or publishing Git.
    const decideReqId = randomUUID();
    const reviewsDir = join(memoryRoot, 'reviews');
    mkdirSync(reviewsDir, { recursive: true });
    const reviewFilePath = join(reviewsDir, `${proposalId}.json`);
    writeFileSync(
      reviewFilePath,
      JSON.stringify({
        ownerScope,
        proposalId,
        decisions: [
          {
            reviewId: deriveEntityId('kr', {
              ownerScope,
              proposalId,
              requestId: decideReqId,
            }),
            proposalId,
            ownerScope,
            requestId: decideReqId,
            decision: 'accepted',
            actor: { kind: 'user', id: aliceId },
            proposalDigest: preview.proposalDigest,
            baseRevision: preview.baseRevision,
            candidateRevision: preview.candidateRevision,
            changedPageIds: ['proposed'],
            contentDigest: sha256(
              JSON.stringify([{ path: 'proposed.md', content: proposedBytes }])
            ),
            targetAbsentAtDecision: true,
            decidedAt: '2026-12-22T00:01:00.000Z',
          },
        ],
      }),
      'utf8'
    );

    // Read path and repeat decide MUST both fail closed with recovery_required (never report applied!).
    await expect(
      ops['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx)
    ).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await expect(
      ops['memory.proposal.decide'](
        {
          proposalId,
          requestId: decideReqId,
          decision: 'accepted',
          proposalDigest: preview.proposalDigest,
          baseRevision: preview.baseRevision,
          candidateRevision: preview.candidateRevision,
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect((await ops['memory.read']({ pageId: 'proposed' }, aliceCtx)).page).toBeNull();

    // Remove the uncommitted Review file and run a real acceptance -> commits user.sqlite, publishes, replays cleanly.
    rmSync(reviewFilePath);
    const decideInput = {
      proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: preview.proposalDigest,
      baseRevision: preview.baseRevision,
      candidateRevision: preview.candidateRevision,
    };
    const accepted = await ops['memory.proposal.decide'](decideInput, aliceCtx);
    expect(accepted.status).toBe('accepted');
    expect(accepted.application?.notebookRevision).toBe(candidateRevision);
    expect((await ops['memory.read']({ pageId: 'proposed' }, aliceCtx)).page?.content).toContain(
      'Agent suggested preference.'
    );
    expect(await ops['memory.proposal.decide'](decideInput, aliceCtx)).toEqual(accepted);

    // Age accepted proposal decision receipt past 7 days -> exact repeat returns accepted, changed decision returns 409 idempotency_key_conflict.
    const userDbProp = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbProp
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
        )
        .run('2019-12-25T00:00:00.000Z', '2020-01-01T00:00:00.000Z', decideInput.requestId);
    } finally {
      userDbProp.close();
    }
    expect(await ops['memory.proposal.decide'](decideInput, aliceCtx)).toEqual(accepted);
    await expect(
      ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, aliceCtx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
  });

  it('A3-cut2 (review2-n1-e8d58675e A1): blocks contrary final decisions and refuses invented Review projections when Review file write fails after SQLite commit, including after reopen', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);

    const basePage = makeUserMemoryPage(aliceId, 'Base2', 'Initial memory two.');
    const created = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'base2',
        content: basePage,
        summary: 'Seed base2 page',
      },
      aliceCtx
    );

    const draftReqId = randomUUID();
    const ownerScope = { kind: 'user' as const, userId: aliceId };
    const proposalId = knowledgeProposalId(ownerScope, draftReqId);
    const proposedBytes = makeUserMemoryPage(aliceId, 'Proposed2', 'Agent suggested preference 2.');
    const memoryRoot = userMemoryRoot(dataRoot, aliceId);
    const nb = new KnowledgeNotebook({
      repositoryPath: join(memoryRoot, 'notebook.git'),
      selectedRevision: created.notebookRevision,
    });
    const candidateRevision = await nb.prepareAsync({
      baseRevision: created.notebookRevision,
      changes: { 'proposed2.md': proposedBytes },
      metadata: {
        summary: 'Propose second preference page',
        producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: aliceId },
        authority: { kind: 'proposal', proposalId },
        changeRequest: {
          requestId: draftReqId,
          inputDigest: sha256(proposedBytes),
        },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await nb.retainCandidateAsync({ proposalId, candidateRevision });
    const proposalsDir = join(memoryRoot, 'proposals');
    mkdirSync(proposalsDir, { recursive: true });
    writeFileSync(
      join(proposalsDir, `${proposalId}.md`),
      [
        '---',
        'type: "proposal"',
        'review_required: true',
        'created_at: "2026-12-22T00:00:00.000Z"',
        '---',
        'Propose second preference page',
        '',
      ].join('\n'),
      'utf8'
    );
    const preview = await ops['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx);

    // Fail fileWorkerWriteAtomic ONCE when persisting reviews/<proposalId>.json after SQLite commit.
    const origWriteAtomic = fileWorkerClient.fileWorkerWriteAtomic;
    let failedReviewWrite = false;
    const writeSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerWriteAtomic')
      .mockImplementation((path, bytes, options) => {
        if (!failedReviewWrite && path.endsWith(`${proposalId}.json`)) {
          failedReviewWrite = true;
          return Promise.reject(
            new fileWorkerClient.FileWorkerError('io_error', 'Simulated Review file write failure')
          );
        }
        return origWriteAtomic(path, bytes, options);
      });

    const acceptInput = {
      proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: preview.proposalDigest,
      baseRevision: preview.baseRevision,
      candidateRevision: preview.candidateRevision,
    };
    await expect(ops['memory.proposal.decide'](acceptInput, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
      status: 503,
    });
    writeSpy.mockRestore();
    expect(failedReviewWrite).toBe(true);

    // SQLite committed the acceptance, so memory.read already shows the proposed page.
    expect((await ops['memory.read']({ pageId: 'proposed2' }, aliceCtx)).page?.content).toContain(
      'Agent suggested preference 2.'
    );

    const assertBlockedAfterLostReviewWrite = async (
      currentOps: ReturnType<typeof createUserMemoryOperationImplementations>
    ) => {
      // 1. memory.proposal.read MUST report recovery_required (never pending).
      await expect(
        currentOps['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx)
      ).rejects.toMatchObject({ code: 'recovery_required', status: 503 });

      // 2. Exact retry MUST report recovery_required (never invent 1970-01-01T00:00:00.000Z).
      await expect(
        currentOps['memory.proposal.decide'](acceptInput, aliceCtx)
      ).rejects.toMatchObject({ code: 'recovery_required', status: 503 });

      // 3. Contrary decision with a fresh requestId MUST be refused and NEVER commit rejection.
      const contraryReqId = randomUUID();
      await expect(
        currentOps['memory.proposal.decide'](
          {
            ...acceptInput,
            requestId: contraryReqId,
            decision: 'rejected',
          },
          aliceCtx
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 503 });

      // 4. Direct storage write for a contrary decision MUST be refused by user.sqlite independently of the Review file!
      const directReqId = randomUUID();
      await expect(
        getCoreStorageClient(dataRoot).write(
          userTarget(dataRoot, aliceId),
          userMemoryStorageOperations.ops.proposalDecideCommit,
          {
            userId: aliceId,
            caller: aliceCtx.caller,
            requestId: directReqId,
            actor: { kind: 'user', id: aliceId },
            proposalId,
            responseId: deriveEntityId('kr', {
              ownerScope,
              proposalId,
              requestId: directReqId,
            }),
            semanticInput: {
              proposalId,
              proposalDigest: preview.proposalDigest,
              baseRevision: preview.baseRevision,
              candidateRevision: preview.candidateRevision,
              decision: 'rejected',
            },
            audits: [
              prepareAuditEvent({
                workspaceId: null,
                requestId: directReqId,
                actor: { kind: 'user', id: aliceId },
                category: 'knowledge',
                action: 'knowledge.proposal.decide',
                resource: `knowledge-proposal:${proposalId}`,
                outcome: 'succeeded',
                summary: 'User Memory Proposal rejected.',
              }),
            ],
          }
        )
      ).rejects.toMatchObject({ code: 'conflict' });

      // Accepted page remains published and ZERO rejection Audit row was written.
      expect(
        (await currentOps['memory.read']({ pageId: 'proposed2' }, aliceCtx)).page?.content
      ).toContain('Agent suggested preference 2.');
      const checkDb = new Database(userDbPath(dataRoot, aliceId));
      try {
        const rows = checkDb
          .prepare(
            `SELECT summary FROM audit_events
             WHERE workspace_id IS NULL AND action = 'knowledge.proposal.decide' AND resource = ?`
          )
          .all(`knowledge-proposal:${proposalId}`) as Array<{ summary: string }>;
        expect(rows.map((r) => r.summary)).toEqual(['User Memory Proposal accepted.']);
      } finally {
        checkDb.close();
      }
    };

    // Verify before reopen.
    await assertBlockedAfterLostReviewWrite(ops);

    // Reopen fresh storage clients and file worker on the same dataRoot and re-verify.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();
    const reopenedOps = createUserMemoryOperationImplementations({
      dataRoot,
      runtimeConfig: createRuntimeConfigManager({ dataRoot }),
    });
    await assertBlockedAfterLostReviewWrite(reopenedOps);
  });

  it('A4 + A5: searches unpinned literal queries in both Latin and non-Latin scripts and keeps Main-loop latency within budget', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);

    // Create private Assistant Timeline for memory.search.
    await createThread(
      {
        dataRoot,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        caller: aliceCtx.caller,
      },
      {
        id: allocateEntityId('th'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Private Timeline',
        preview: 'Private Timeline',
        entryPath: 'conversation',
        visibility: 'private',
        privateOwnerUserId: aliceId,
        status: 'active',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      }
    );

    const samples: number[] = [];
    const intervalMs = 5;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      samples.push(Math.max(0, now - lastTick - intervalMs));
      lastTick = now;
    }, intervalMs);

    try {
      const bilingual = makeUserMemoryPage(
        aliceId,
        'Bilingual',
        'Deploy checklist: wren checklist and 部署规范 notes.'
      );
      await ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'bilingual',
          content: bilingual,
          summary: 'Add bilingual memory page',
        },
        aliceCtx
      );

      const latinSearch = await ops['memory.search'](
        {
          workspaceId: fixture.workspaceId,
          query: 'wren',
          limit: 5,
          pinnedReferences: [],
          states: ['active'],
        },
        aliceCtx
      );
      expect(latinSearch.selected.map((hit) => hit.reference.objectId)).toEqual(['bilingual']);

      const cjkSearch = await ops['memory.search'](
        {
          workspaceId: fixture.workspaceId,
          query: '部署规范',
          limit: 5,
          pinnedReferences: [],
          states: ['active'],
        },
        aliceCtx
      );
      expect(cjkSearch.selected.map((hit) => hit.reference.objectId)).toEqual(['bilingual']);
    } finally {
      clearInterval(timer);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? 0;
    const p999 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.999))] ?? 0;
    expect(p99).toBeLessThanOrEqual(20);
    expect(p999).toBeLessThanOrEqual(50);
  });
});
