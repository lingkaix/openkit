import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { userNotebookStorageOperations } from '../knowledge/knowledge-storage-operations.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  createUserMemoryOperationImplementations,
  draftUserMemoryProposalAsync,
} from '../knowledge/user-memory-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { userDbPath, userMemoryRoot } from './fs-layout.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { userTarget } from './workspace-target.js';

// A check of a whole notebook parses every page. It belongs to the file worker, which this mock does not reach.
vi.mock('../knowledge/notebook-validation.js', async (original) => ({
  ...(await original<typeof import('../knowledge/notebook-validation.js')>()),
  validateNotebookCandidate: () => {
    throw new Error('A notebook was validated on the main thread.');
  },
}));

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
    'status: "stable"',
    `sources: ${JSON.stringify(sourceRefs.map((resource) => ({ resource })))}`,
    `generated: ${JSON.stringify({ by: 'human:fixture', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'user', userId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "confidential"',
    'x-openkit-freshness: "unknown"',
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
    modelRole: null,
    scope: { kind: 'server' },
    delivery,
    publicRequestId: randomUUID(),
    signal: new AbortController().signal,
  };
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
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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

    // 5. Update page with sources, inspect history/diff, and restore prior revision.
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

    // 6. Direct forget flow: first call returns cascade_confirmation_required -> confirmed call forgets and suppresses everywhere!
    const forgetReqId = randomUUID();
    const targetPage = (await ops['memory.read']({ pageId: 'style' }, aliceCtx)).page!;
    let confirmationDigest = '';
    try {
      await ops['memory.forget'](
        {
          requestId: forgetReqId,
          pageId: 'style',
          baseRevision: targetPage.notebookRevision,
        },
        aliceCtx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({ code: 'cascade_confirmation_required', status: 409 });
      confirmationDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }

    // Apply memory.forget + verify suppression hides the page from read, list, history, and restore!
    const forgotten = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pageId: 'style',
        baseRevision: targetPage.notebookRevision,
        confirmationDigest,
      },
      aliceCtx
    );
    expect(forgotten.outcome).toBe('published');
    expect(forgotten.changedPageIds).toEqual(['style']);

    // Replaying memory.forget returns the exact recorded publication.
    const forgottenReplay = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pageId: 'style',
        baseRevision: targetPage.notebookRevision,
        confirmationDigest,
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
  });

  it('refuses cross-user storage access even if caller does not match userId', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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
    const oldSrcCreated = '2019-12-25T00:00:00.000Z';
    const oldSrcExpires = '2020-01-01T00:00:00.000Z';
    const userDbSrc = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbSrc
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
        )
        .run(oldSrcCreated, oldSrcExpires, firstSourceReqId);
      userDbSrc
        .prepare('UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id = ?')
        .run(oldSrcCreated, oldSrcCreated, firstSourceReqId);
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
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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
      if (!failedOnce && operation.op === userNotebookStorageOperations.ops.publish.op) {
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

    // 2. Move BOTH initial create (baseRevision: null) and later update receipts + Audits + head timestamps past the 7-day retention window.
    const userDb = new Database(userDbPath(dataRoot, aliceId));
    try {
      const pastCreated = '2019-12-25T00:00:00.000Z';
      const pastExpires = '2020-01-01T00:00:00.000Z';
      userDb
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id IN (?, ?)'
        )
        .run(pastCreated, pastExpires, reqCreate, reqV2);
      userDb
        .prepare(
          'UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id IN (?, ?)'
        )
        .run(pastCreated, pastCreated, reqCreate, reqV2);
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

  it('A3: commits User Memory Proposal decisions in user.sqlite without writing Review files and replays aged decisions cleanly', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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

    const draftReqId = randomUUID();
    const proposedBytes = makeUserMemoryPage(aliceId, 'Proposed', 'Agent suggested preference.');
    const memoryRoot = userMemoryRoot(dataRoot, aliceId);
    const drafted = await draftUserMemoryProposalAsync({
      dataRoot,
      userId: aliceId,
      caller: aliceCtx.caller,
      requestId: draftReqId,
      baseRevision: created.notebookRevision,
      changes: { 'proposed.md': proposedBytes },
      summary: 'Propose new preference page',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: aliceId },
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    const { proposalId, candidateRevision } = drafted;
    const preview = await ops['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx);

    const decideInput = {
      proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      candidateRevision: preview.candidateRevision,
    };
    const accepted = await ops['memory.proposal.decide'](decideInput, aliceCtx);
    expect(accepted.status).toBe('accepted');
    expect(accepted.application?.notebookRevision).toBe(candidateRevision);
    expect(existsSync(join(memoryRoot, 'proposals'))).toBe(false);
    expect(existsSync(join(memoryRoot, 'reviews'))).toBe(false);
    expect((await ops['memory.read']({ pageId: 'proposed' }, aliceCtx)).page?.content).toContain(
      'Agent suggested preference.'
    );
    expect(await ops['memory.proposal.decide'](decideInput, aliceCtx)).toEqual(accepted);

    // Age the committed transaction's single ctx.now timestamp past 7 days -> exact repeat returns
    // accepted with exact decidedAt; changed decision returns 409 idempotency_key_conflict.
    const oldCreated = '2019-12-25T00:00:00.000Z';
    const oldExpires = '2020-01-01T00:00:00.000Z';
    const userDbProp = new Database(userDbPath(dataRoot, aliceId));
    try {
      userDbProp
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
        )
        .run(oldCreated, oldExpires, decideInput.requestId);
      userDbProp
        .prepare('UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id = ?')
        .run(oldCreated, oldCreated, decideInput.requestId);
      const triggerSql = (
        userDbProp
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'notebook_decisions_no_update'"
          )
          .get() as { sql: string }
      ).sql;
      userDbProp.exec('DROP TRIGGER notebook_decisions_no_update');
      userDbProp
        .prepare(
          'UPDATE notebook_decisions SET decided_at = ? WHERE proposal_id = ? AND request_id = ?'
        )
        .run(oldCreated, proposalId, decideInput.requestId);
      userDbProp.exec(triggerSql);
    } finally {
      userDbProp.close();
    }
    const agedAccepted = {
      ...accepted,
      review: { ...accepted.review, decidedAt: oldCreated },
    };
    expect(await ops['memory.proposal.decide'](decideInput, aliceCtx)).toEqual(agedAccepted);
    await expect(
      ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, aliceCtx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
  });

  it('commits final decision in user.sqlite, succeeds when post-commit refs/heads/published sync fails, returns the exact published revision on repeat, and blocks contrary decisions after reopen', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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
    const proposedBytes = makeUserMemoryPage(aliceId, 'Proposed2', 'Agent suggested preference 2.');
    const memoryRoot = userMemoryRoot(dataRoot, aliceId);
    const drafted = await draftUserMemoryProposalAsync({
      dataRoot,
      userId: aliceId,
      caller: aliceCtx.caller,
      requestId: draftReqId,
      baseRevision: created.notebookRevision,
      changes: { 'proposed2.md': proposedBytes },
      summary: 'Propose second preference page',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: aliceId },
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    const { proposalId } = drafted;
    const preview = await ops['memory.proposal.read']({ proposalId, offset: 0 }, aliceCtx);

    // Simulate a crash between SQLite commit and refs/heads/published update.
    const refSpy = vi
      .spyOn(KnowledgeNotebook.prototype, 'syncPublishedRefAsync')
      .mockRejectedValueOnce(new Error('Simulated post-SQL ref sync failure'));

    const acceptInput = {
      proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      candidateRevision: preview.candidateRevision,
    };
    const accepted = await ops['memory.proposal.decide'](acceptInput, aliceCtx);
    refSpy.mockRestore();
    expect(accepted.status).toBe('accepted');
    expect(accepted.application?.notebookRevision).toBe(preview.candidateRevision);
    expect(preview.candidateRevision).not.toBe(created.notebookRevision);
    const publishedRef = await new KnowledgeNotebook({
      repositoryPath: join(memoryRoot, 'notebook.git'),
    }).publishedRevisionAsync();
    expect(publishedRef).toBe(created.notebookRevision);
    expect(accepted.review.decidedAt).not.toBe('1970-01-01T00:00:00.000Z');
    expect(existsSync(join(memoryRoot, 'reviews'))).toBe(false);

    const assertTruthAfterLaggingRef = async (
      currentOps: ReturnType<typeof createUserMemoryOperationImplementations>
    ) => {
      // 1. memory.read shows the accepted page from SQL head even while refs/heads/published lags.
      expect(
        (await currentOps['memory.read']({ pageId: 'proposed2' }, aliceCtx)).page?.content
      ).toContain('Agent suggested preference 2.');

      // 2. memory.proposal.read returns the verified preview cleanly.
      const readBack = await currentOps['memory.proposal.read'](
        { proposalId, offset: 0 },
        aliceCtx
      );
      expect(readBack.candidateRevision).toBe(preview.candidateRevision);

      // 3. Accepting the exact same version again returns the exact same published revision once.
      expect(await currentOps['memory.proposal.decide'](acceptInput, aliceCtx)).toEqual(accepted);

      // 5. Contrary decision with a fresh requestId MUST return 409 conflict and NEVER commit rejection.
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
      ).rejects.toMatchObject({ code: 'conflict', status: 409 });

      // 6. Direct storage write for a contrary decision MUST also be refused by user.sqlite.
      const directReqId = randomUUID();
      await expect(
        getCoreStorageClient(dataRoot).write(
          userTarget(dataRoot, aliceId),
          userNotebookStorageOperations.ops.decideProposal,
          {
            userId: aliceId,
            caller: aliceCtx.caller,
            requestId: directReqId,
            actor: { kind: 'user', id: aliceId },
            proposalId,
            versionNumber: 1,
            baseRevision: preview.baseRevision,
            proposedRevision: preview.candidateRevision,
            decision: 'rejected',
            semanticInput: {
              userId: aliceId,
              proposalId,
              versionNumber: 1,
              decision: 'rejected',
            },
          }
        )
      ).rejects.toMatchObject({ code: 'conflict' });

      // Accepted page remains published and ZERO rejection Audit row was written.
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
    await assertTruthAfterLaggingRef(ops);

    // Reopen fresh storage clients and file worker on the same dataRoot and re-verify.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();
    const reopenedOps = createUserMemoryOperationImplementations({
      dataRoot,
      runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false }),
    });
    await assertTruthAfterLaggingRef(reopenedOps);
  });

  it('attributes token-authored memory.create pages, commits, and audits to the process actor and refuses verified human entries (A-KNW-6)', async () => {
    const aliceId = allocateEntityId('usr');
    const tokenId = allocateEntityId('tok');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const { dataRoot } = fixture;
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const tokenActor: ActorRef = { kind: 'integration', id: tokenId, responsibleUserId: aliceId };
    const tokenCtx: AdmittedOperationContext = {
      kind: 'public',
      actor: { kind: 'token', tokenId, userId: aliceId },
      actorRef: tokenActor,
      caller: { kind: 'user', userId: aliceId, isDeploymentAdministrator: false },
      modelRole: null,
      scope: { kind: 'user' },
      delivery: 'human',
      signal: new AbortController().signal,
    };

    const verifiedPage = makeUserMemoryPage(aliceId, 'Verified', 'Claimed as verified.').replace(
      'status: "stable"',
      `status: "stable"\nverified: ${JSON.stringify([{ by: `human:${aliceId}`, at: '2026-12-25T00:00:00.000Z' }])}`
    );
    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'bad-verified',
          content: verifiedPage,
          summary: 'Attempt verified entry from token',
        },
        tokenCtx
      )
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const firstReqId = randomUUID();
    const first = await ops['memory.create'](
      {
        requestId: firstReqId,
        baseRevision: null,
        pageId: 'first-note',
        content: makeUserMemoryPage(aliceId, 'First Note', 'Written by a token.'),
        summary: 'Add first token note',
      },
      tokenCtx
    );
    const secondReqId = randomUUID();
    const second = await ops['memory.create'](
      {
        requestId: secondReqId,
        baseRevision: first.notebookRevision,
        pageId: 'second-note',
        content: makeUserMemoryPage(aliceId, 'Second Note', 'Second token note.'),
        summary: 'Add second token note',
      },
      tokenCtx
    );

    const readFirst = (await ops['memory.read']({ pageId: 'first-note' }, tokenCtx)).page!;
    const readSecond = (await ops['memory.read']({ pageId: 'second-note' }, tokenCtx)).page!;
    expect(readFirst.content).toContain(`by: process:${tokenId}`);
    expect(readSecond.content).toContain(`by: process:${tokenId}`);
    expect(readFirst.content).not.toContain(`by: human:${aliceId}`);
    expect(readSecond.content).not.toContain(`by: human:${aliceId}`);

    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: second.notebookRevision,
          pageId: 'bad-verified-2',
          content: verifiedPage,
          summary: 'Attempt verified entry after init',
        },
        tokenCtx
      )
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const db = new Database(userDbPath(dataRoot, aliceId), { readonly: true });
    try {
      const audits = db
        .prepare(
          `SELECT request_id, action, actor_json FROM audit_events WHERE request_id IN (?, ?) ORDER BY request_id, action`
        )
        .all(firstReqId, secondReqId) as Array<{
        request_id: string;
        action: string;
        actor_json: string;
      }>;
      expect(audits).toHaveLength(4);
      for (const row of audits) {
        expect(JSON.parse(row.actor_json)).toEqual(tokenActor);
      }
    } finally {
      db.close();
    }
  });

  it('serves fresh and repeated User Memory reads and writes from notebook heads without user.jsonc, keeps one identity across restart, and fails closed without minting a second identity on missing head evidence', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const legacyUserConfigPath = join(dataRoot, 'users', aliceId, 'config', 'user.jsonc');
    const bobLegacyConfigPath = join(dataRoot, 'users', bobId, 'config', 'user.jsonc');
    const aliceCtx = makeUserContext(aliceId);
    const bobCtx = makeUserContext(bobId);

    const openOps = async () =>
      createUserMemoryOperationImplementations({
        dataRoot,
        runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false }),
      });

    const ops1 = await openOps();
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(existsSync(bobLegacyConfigPath)).toBe(false);

    // Fresh and repeated memory.list succeed without creating user.jsonc and stay stable.
    const firstList = await ops1['memory.list']({}, aliceCtx);
    const secondList = await ops1['memory.list']({}, aliceCtx);
    expect(firstList.pages).toEqual([]);
    expect(firstList.notebookRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(secondList).toEqual(firstList);
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(existsSync(join(dataRoot, 'users', aliceId, 'config'))).toBe(false);

    // First write after list creates no user.jsonc and advances the single notebook head.
    const created = await ops1['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: firstList.notebookRevision,
        pageId: 'morning-tea',
        content: makeUserMemoryPage(aliceId, 'Morning Tea', 'Sencha in the morning.'),
        summary: 'Add morning tea note',
      },
      aliceCtx
    );
    expect(created.notebookRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(existsSync(join(dataRoot, 'users', aliceId, 'config'))).toBe(false);

    // Direct first write on a separate fresh User (without prior list) also creates no user.jsonc.
    const bobCreated = await ops1['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'first-note',
        content: makeUserMemoryPage(bobId, 'First Note', 'Direct first write.'),
        summary: 'Add direct first note',
      },
      bobCtx
    );
    expect(bobCreated.notebookRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(bobLegacyConfigPath)).toBe(false);
    expect(existsSync(join(dataRoot, 'users', bobId, 'config'))).toBe(false);

    const listedAfterWrite = await ops1['memory.list']({}, aliceCtx);
    expect(listedAfterWrite.pages.map((entry) => entry.id)).toEqual(['morning-tea']);
    expect(listedAfterWrite.notebookRevision).toBe(created.notebookRevision);

    const readHead = async () => {
      const evidence = await getCoreStorageClient(dataRoot).read(
        userTarget(dataRoot, aliceId),
        userNotebookStorageOperations.ops.read,
        { userId: aliceId, caller: aliceCtx.caller }
      );
      return evidence.head;
    };

    const originalHead = await readHead();
    expect(originalHead).not.toBeNull();
    expect(originalHead!.knowledgeBaseId).toMatch(/^kb_/);
    expect(originalHead!.notebookCommit).toBe(created.notebookRevision);

    // Full storage and file worker restart keeps the exact same knowledgeBaseId and zero user.jsonc.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();

    const ops2 = await openOps();
    const afterRestartList = await ops2['memory.list']({}, aliceCtx);
    expect(afterRestartList.notebookRevision).toBe(created.notebookRevision);
    expect(afterRestartList.pages.map((entry) => entry.id)).toEqual(['morning-tea']);
    expect(
      (await ops2['memory.read']({ pageId: 'morning-tea' }, aliceCtx)).page?.content
    ).toContain('Sencha in the morning.');
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(await readHead()).toEqual(originalHead);

    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();

    // Damage-class setup: remove committed head while storage is closed; reads and writes must fail closed without minting a second ID.
    const damageDb = new Database(userDbPath(dataRoot, aliceId));
    try {
      damageDb.pragma('foreign_keys = OFF');
      damageDb.prepare('DELETE FROM notebook_heads').run(); // write-time-exception: damage-class setup removing committed User Memory head
      damageDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      damageDb.close();
    }

    const ops3 = await openOps();
    await expect(ops3['memory.list']({}, aliceCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await expect(
      ops3['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'second-tea',
          content: makeUserMemoryPage(aliceId, 'Second Tea', 'Should never mint a new ID.'),
          summary: 'Attempt write over missing head',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(await readHead()).toBeNull();

    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();

    // Restore the exact committed head and confirm recovery preserves the single original identity.
    const restoreDb = new Database(userDbPath(dataRoot, aliceId));
    try {
      restoreDb
        .prepare(
          'INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version) VALUES (?, ?, 1)'
        )
        .run(originalHead!.knowledgeBaseId, originalHead!.notebookCommit); // write-time-exception: damage-class setup restoring committed User Memory head
      restoreDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      restoreDb.close();
    }

    const ops4 = await openOps();
    const recoveredList = await ops4['memory.list']({}, aliceCtx);
    expect(recoveredList.notebookRevision).toBe(created.notebookRevision);
    expect(recoveredList.pages.map((entry) => entry.id)).toEqual(['morning-tea']);
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    expect(await readHead()).toEqual(originalHead);
  });
});
