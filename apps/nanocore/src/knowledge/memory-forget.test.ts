import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { openAssistantTimeline } from '../internal-agents/assistant-timeline.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { projectApprovalEffect } from '../runtime/pending-request-disclosure.js';
import { readPendingRequest } from '../runtime/pending-requests.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openUserDb, openWorkspaceDb } from '../storage/db.js';
import { userDbPath } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  applyMemoryForget,
  checkMemoryForgetIntent,
  prepareMemoryForget,
  prepareMemoryForgetCommand,
  prepareMemoryForgetEvidence,
} from './memory-forget.js';
import { diffMemoryHistory, readMemoryHistory, restoreMemoryHistory } from './memory-history.js';
import {
  editMemoryPage,
  readMemoryPage,
  readMemoryUser,
  saveMemoryPage,
} from './memory-lifecycle.js';
import { readMemorySuppressions } from './memory-maintenance.js';
import { KnowledgeNotebook } from './notebook.js';
import { updateOkfFrontmatter } from './okf.js';
import {
  listUserKnowledgeSources,
  readUserKnowledgeSource,
  registerUserKnowledgeSource,
} from './scoped-knowledge-sources.js';
import { initializeScopedNotebook } from './scoped-notebook-owner.js';

/** Issues an actual test administrator credential without changing Memory ownership or its private audience. */
function administrativeReviewer(coreDb: CoreDb): Actor {
  const userId = 'usr_00000000-0000-7000-8000-000000000002';
  const at = new Date().toISOString();
  coreDb.sqlite
    .prepare(`INSERT INTO users
    (id, kind, display_name, email, email_verified, created_at, updated_at, status)
    VALUES (?, 'human', 'Administrative reviewer', ?, 0, ?, ?, 'active')`)
    .run(userId, ['fixture-reviewer', 'example.invalid'].join('@'), at, at);
  const token = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: userId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  return { kind: 'token', userId, tokenId: token.tokenId, tokenScope: 'server-admin' };
}

/** Composes actual self admission, canonical pending rows and Items, public decisions and Git publication. */
async function fixture(sourceBacked = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'memory-forget-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'local' as const, userId };
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId: DEMO_WORKSPACE_ID });
  const userDb = openUserDb(dataRoot, userId);
  const workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  applyScopedMigrations(userDb);
  applyScopedMigrations(workspaceDb);
  const setup = {
    coreDb,
    userDb,
    workspaceDb,
    actor,
    store,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
    inflightCommands: new WeakMap(),
  };
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(dataRoot, 'users', userId, 'memory', 'notebook.git'),
  });
  const initialized = initializeScopedNotebook({
    ...setup,
    target: { kind: 'user' },
    initialization: { requestId: randomUUID(), instructionReference: 'test:memory-forget' },
  });
  const registered = { ...setup, userDb: await readMemoryUser(dataRoot, userId) };
  const source = sourceBacked
    ? await registerUserKnowledgeSource(registered, {
        requestId: randomUUID(),
        kind: 'document',
        title: 'Personal evidence',
        content: 'Independent retained Source bytes.\r\n',
      })
    : null;
  const writer = { ...setup, userDb: await readMemoryUser(dataRoot, userId) };
  const references = source
    ? [`source:${source.id}`, `source:${source.id}@${source.contentDigest}`]
    : [];
  const base = source ? notebook.publishedRevision() : initialized;
  const content = (body: string) =>
    serializeKnowledgePageFixture(
      {
        title: 'Personal preference',
        content: body,
        sourceReferences: references,
        createdAt: '2026-10-17T00:00:00.000Z',
        updatedAt: '2026-10-17T00:00:00.000Z',
      },
      { kind: 'user', userId }
    );
  const saved = await saveMemoryPage(writer, {
    requestId: randomUUID(),
    baseRevision: base,
    pageId: 'preference',
    content: content('Private exact forgotten text.'),
    summary: 'Save my preference',
  });
  const thread = await openAssistantTimeline(store, DEMO_WORKSPACE_ID, userId, 'Private Timeline');
  const turn = await store.createTurn(
    DEMO_WORKSPACE_ID,
    thread.id,
    'Forget my preference',
    { kind: 'user', id: userId },
    null,
    { executorKind: 'person' }
  );
  const openWorkspace = () => openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  store.startPendingRequestDelivery({ coreDb, openWorkspace });
  const request = {
    requestId: randomUUID(),
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: thread.id,
    turnId: turn.id,
    pageId: 'preference',
    notebookRevision: saved.notebookRevision,
    digest: readMemoryPage(writer, 'preference')!.digest,
  };
  const handlers = createPendingRequestOperationImplementations({
    coreDb,
    store,
    inflightCommands: writer.inflightCommands,
    repositoryWorkspaceDb: openWorkspace,
    checkCommandIntent: (sqlite, record, decidingActor, memoryUser) =>
      checkMemoryForgetIntent(sqlite, record, decidingActor, coreDb, store, memoryUser),
  });
  const decide = (
    pendingRequestId: string,
    decision: 'granted' | 'denied' = 'granted',
    decidingActor: Actor = actor
  ) =>
    handlers['approval.respond'](
      {
        requestId: randomUUID(),
        workspaceId: request.workspaceId,
        threadId: request.threadId,
        turnId: request.turnId,
        approvalRequestId: pendingRequestId,
        decision,
      },
      {
        kind: 'public',
        actor: decidingActor,
        actorRef: { kind: 'user', id: decidingActor.userId },
        scope: { kind: 'workspace', workspaceId: request.workspaceId },
      }
    );
  const apply = (pendingRequestId: string) =>
    applyMemoryForget(writer, {
      requestId: request.requestId,
      pendingRequestId,
      workspaceId: request.workspaceId,
      threadId: request.threadId,
    });
  const result = {
    writer,
    userDb,
    request,
    apply,
    decide,
    content,
    saved,
    notebook,
    turn,
    thread,
    source,
  };
  onTestFinished(async () => {
    vi.restoreAllMocks();
    if (result.writer.workspaceDb.sqlite.open) result.writer.workspaceDb.sqlite.close();
    if (result.userDb.sqlite.open) result.userDb.sqlite.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return result;
}

describe('Item-confirmed self Memory forget', () => {
  it('binds actual Source retention to the human grant and retains only source-version fingerprints after exact forgetting', async () => {
    const f = await fixture(true);
    const source = f.source!;
    const unrelated = await registerUserKnowledgeSource(f.writer, {
      requestId: randomUUID(),
      kind: 'document',
      title: 'Other retained Source',
      content: 'Independent retained Source bytes.\r\n',
    });
    f.writer.userDb = await readMemoryUser(f.writer.coreDb.dataRoot, f.writer.actor.userId);
    const sourceBase = f.notebook.publishedRevision();
    f.request.notebookRevision = sourceBase;
    const prepared = await prepareMemoryForget(f.writer, f.request);
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    const preview = projectApprovalEffect({
      record,
      store: f.writer.store,
      coreDb: f.writer.coreDb,
      actor: f.writer.actor,
      memoryUser: f.writer.userDb,
    });
    expect(preview.status).toBe('available');
    if (preview.status !== 'available') throw new Error('Source retention disclosure unavailable.');
    expect(preview.detail).toContain(`source:${source.id}@${source.contentDigest}`);
    expect(preview.detail).toContain(
      'Registered Source versions and captured bytes remain independently retained'
    );
    expect(preview.detail).not.toContain('This source-free page');
    await f.decide(prepared.pendingRequestId);
    expect(f.notebook.publishedRevision()).toBe(sourceBase);
    expect(readMemoryPage(f.writer, 'preference')?.content).toContain(
      'Private exact forgotten text.'
    );
    expect((await readUserKnowledgeSource(f.writer, source.id, 'model'))?.content).toBe(
      'Independent retained Source bytes.\r\n'
    );
    const removed = await f.apply(prepared.pendingRequestId);
    expect(readMemoryPage(f.writer, 'preference')).toBeNull();
    const root = join(f.writer.coreDb.dataRoot, 'users', f.writer.actor.userId, 'memory');
    const rows = readMemorySuppressions(root, f.writer.actor.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.sourceFingerprints).toEqual([
      `source:${source.id}@${source.contentDigest}`,
    ]);
    expect(JSON.stringify(rows)).not.toContain('Private exact forgotten text.');
    expect((await readUserKnowledgeSource(f.writer, source.id))?.content).toBe(
      'Independent retained Source bytes.\r\n'
    );
    expect(await readUserKnowledgeSource(f.writer, source.id, 'model')).toBeNull();
    expect(listUserKnowledgeSources(f.writer, 'model').map(({ id }) => id)).toEqual([unrelated.id]);
    expect(
      listUserKnowledgeSources(f.writer, 'human')
        .map(({ id }) => id)
        .sort()
    ).toEqual([source.id, unrelated.id].sort());
    expect(
      projectApprovalEffect({
        record: readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!,
        store: f.writer.store,
        coreDb: f.writer.coreDb,
        actor: f.writer.actor,
        memoryUser: f.writer.userDb,
      }).status
    ).toBe('unavailable');
    expect(
      readMemoryHistory(f.writer, {}).revisions.find(
        ({ revision }) => revision === f.saved.notebookRevision
      )?.availability
    ).toBe('unavailable');
    const selection = {
      baseRevision: removed.notebookRevision,
      fromRevision: f.saved.notebookRevision,
      pageIds: ['preference'],
    };
    expect(() => diffMemoryHistory(f.writer, selection)).toThrow('Memory page unavailable.');
    await expect(
      restoreMemoryHistory(f.writer, {
        ...selection,
        requestId: randomUUID(),
        summary: 'Do not revive',
      })
    ).rejects.toThrow('Memory page unavailable.');
    await f.writer.store.updateTurn(f.turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const later = await saveMemoryPage(f.writer, {
      requestId: randomUUID(),
      baseRevision: removed.notebookRevision,
      pageId: 'new-preference',
      content: f.content('Explicit new human interpretation.'),
      summary: 'Save under a new identity',
    });
    expect(await f.apply(prepared.pendingRequestId)).toEqual(removed);
    expect(f.notebook.publishedRevision()).toBe(later.notebookRevision);
    expect(await readUserKnowledgeSource(f.writer, source.id, 'model')).toBeNull();
    rmSync(root, { recursive: true });
    await expect(readUserKnowledgeSource(f.writer, source.id, 'model')).rejects.toThrowError(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(() => listUserKnowledgeSources(f.writer, 'model')).toThrowError(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(existsSync(root)).toBe(false);
    await expect(readUserKnowledgeSource(f.writer, source.id, 'human')).rejects.toThrowError(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(existsSync(root)).toBe(false);
  }, 120_000);

  it.each(['grant', 'apply'] as const)(
    'rechecks canonical Source corruption before %s and withholds the captured preview without repair',
    async (stage) => {
      const f = await fixture(true);
      const prepared = await prepareMemoryForget(f.writer, f.request);
      if (stage === 'apply') await f.decide(prepared.pendingRequestId);
      const baseRevision = f.notebook.publishedRevision();
      const pointer = f.notebook.readSourcePointers(baseRevision)[f.source!.id]!;
      // Damage the captured Source object without making the confirmation's fixed base stale.
      const malformed = updateOkfFrontmatter({
        path: `sources/${f.source!.id}.md`,
        content: pointer,
        updates: { schema_version: 'unsupported-source-version' },
      });
      const repositoryPath = join(
        f.writer.coreDb.dataRoot,
        'users',
        f.writer.actor.userId,
        'memory',
        'notebook.git'
      );
      const objectId = execFileSync(
        'git',
        ['--git-dir', repositoryPath, 'rev-parse', `${baseRevision}:sources/${f.source!.id}.md`],
        { encoding: 'utf8' }
      ).trim();
      const objectPath = join(repositoryPath, 'objects', objectId.slice(0, 2), objectId.slice(2));
      const changed = Buffer.from(malformed);
      const corruptObject = deflateSync(
        Buffer.concat([Buffer.from(`blob ${changed.length}\0`), changed])
      );
      chmodSync(objectPath, 0o600);
      writeFileSync(objectPath, corruptObject);
      await expect(readUserKnowledgeSource(f.writer, f.source!.id, 'human')).rejects.toThrowError(
        expect.objectContaining({ code: 'recovery_required' })
      );
      const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
      expect(
        projectApprovalEffect({
          record,
          store: f.writer.store,
          coreDb: f.writer.coreDb,
          actor: f.writer.actor,
          memoryUser: f.writer.userDb,
        }).status
      ).toBe('unavailable');
      if (stage === 'grant')
        await expect(f.decide(prepared.pendingRequestId)).rejects.toMatchObject({
          code: 'approval_preview_unavailable',
        });
      else
        await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
          code: 'grant_conflict',
        });
      if (stage === 'grant') {
        expect(() =>
          checkMemoryForgetIntent(
            f.writer.workspaceDb.sqlite,
            record,
            f.writer.actor,
            f.writer.coreDb,
            f.writer.store,
            f.writer.userDb
          )
        ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));
        await expect(prepareMemoryForget(f.writer, f.request)).rejects.toThrowError(
          expect.objectContaining({ code: 'recovery_required' })
        );
      }
      expect(f.notebook.publishedRevision()).toBe(baseRevision);
      expect(readFileSync(objectPath)).toEqual(corruptObject);
      expect(
        readMemorySuppressions(
          join(f.writer.coreDb.dataRoot, 'users', f.writer.actor.userId, 'memory'),
          f.writer.actor.userId
        )
      ).toEqual([]);
    }
  );

  it('refuses corrupt Sources before preparation and never opens a replacement User database for a retained preview', async () => {
    const f = await fixture(true);
    const baseRevision = f.notebook.publishedRevision();
    const original = f.notebook.readSourcePointers(baseRevision)[f.source!.id]!;
    const candidateRevision = f.notebook.prepareSourcePointers({
      baseRevision,
      changes: {
        [f.source!.id]: updateOkfFrontmatter({
          path: `sources/${f.source!.id}.md`,
          content: original,
          updates: { type: 'UnknownSource' },
        }),
      },
      metadata: f.notebook.readRevision(baseRevision).metadata,
    });
    const sourceRevision = f.notebook.publish({ baseRevision, candidateRevision }).revision;
    await expect(prepareMemoryForget(f.writer, f.request)).rejects.toThrowError(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(readPendingRequest(f.writer.workspaceDb.sqlite, f.request.requestId)).toBeNull();
    const restored = f.notebook.prepareSourcePointers({
      baseRevision: sourceRevision,
      changes: { [f.source!.id]: original },
      metadata: f.notebook.readRevision(sourceRevision).metadata,
    });
    const restoredRevision = f.notebook.publish({
      baseRevision: sourceRevision,
      candidateRevision: restored,
    }).revision;
    f.request.notebookRevision = restoredRevision;
    const prepared = await prepareMemoryForget(f.writer, f.request);
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    f.userDb.sqlite.close();
    const database = userDbPath(f.writer.coreDb.dataRoot, f.writer.actor.userId);
    rmSync(database);
    expect(
      await prepareMemoryForgetEvidence(record, f.writer.coreDb.dataRoot, f.writer.actor)
    ).toBeNull();
    expect(
      projectApprovalEffect({
        record,
        store: f.writer.store,
        coreDb: f.writer.coreDb,
        actor: f.writer.actor,
        memoryUser: f.writer.userDb,
      }).status
    ).toBe('unavailable');
    expect(existsSync(database)).toBe(false);
    expect(f.notebook.publishedRevision()).toBe(restoredRevision);
  });

  it('keeps Source inspection unjoined for a non-self administrator confirmation', async () => {
    const f = await fixture(true);
    const prepared = await prepareMemoryForget(f.writer, f.request);
    const administrator = administrativeReviewer(f.writer.coreDb);
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    expect(
      projectApprovalEffect({
        record,
        store: f.writer.store,
        coreDb: f.writer.coreDb,
        actor: administrator,
        memoryUser: f.writer.userDb,
      }).status
    ).toBe('unavailable');
    await expect(
      f.decide(prepared.pendingRequestId, 'granted', administrator)
    ).rejects.toMatchObject({ code: 'approval_preview_unavailable' });
    expect(() =>
      checkMemoryForgetIntent(
        f.writer.workspaceDb.sqlite,
        record,
        administrator,
        f.writer.coreDb,
        f.writer.store,
        f.writer.userDb
      )
    ).toThrowError(expect.objectContaining({ code: 'workspace_access_denied' }));
    expect(f.notebook.publishedRevision()).toBe(f.saved.notebookRevision);
  });

  it('prepares an idle user command on one truthful local Turn and reuses its canonical lineage on replay', async () => {
    const f = await fixture();
    await f.writer.store.updateTurn(f.turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const { threadId: _threadId, turnId: _turnId, ...input } = f.request;
    const before = f.writer.store.listThreadTurns(input.workspaceId, f.thread.id).length;
    const result = await prepareMemoryForgetCommand(f.writer, input);
    const turn = f.writer.store.getTurnById(result.turnId);
    expect(turn).toMatchObject({
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
      threadId: f.thread.id,
      status: 'completed',
      triggerActor: { kind: 'user', id: f.writer.actor.userId },
    });
    expect(turn.agentId).toBeUndefined();
    expect(f.writer.store.getTurnLineage(turn)?.launchId).toBeNull();
    expect(f.writer.store.getTurnExecutor(turn.id)).toBe('person');
    expect(await prepareMemoryForgetCommand(f.writer, input)).toEqual(result);
    await expect(
      prepareMemoryForgetCommand(f.writer, { ...input, digest: `sha256:${'0'.repeat(64)}` })
    ).rejects.toThrow();
    expect(f.writer.store.listThreadTurns(input.workspaceId, f.thread.id)).toHaveLength(before + 1);
    expect(f.notebook.publishedRevision()).toBe(f.saved.notebookRevision);
  });

  it('withholds captured Memory prose from a usable administrator after the owning User is disabled', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    const actor = administrativeReviewer(f.writer.coreDb);
    const preview = () =>
      projectApprovalEffect({
        record,
        store: f.writer.store,
        coreDb: f.writer.coreDb,
        actor,
        memoryUser: f.writer.userDb,
      });
    expect(preview().status).toBe('available');
    f.writer.coreDb.sqlite.transaction(() =>
      disableCanonicalUser(f.writer.coreDb, f.writer.actor.userId)
    )();
    expect(preview()).toMatchObject({ status: 'unavailable' });
  });
  it('refuses an absent grant and mismatched private context without changing content', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
      code: 'approval_required',
    });
    await expect(
      prepareMemoryForget(f.writer, { ...f.request, digest: `sha256:${'0'.repeat(64)}` })
    ).rejects.toThrow();
    await expect(
      prepareMemoryForget(f.writer, {
        ...f.request,
        requestId: randomUUID(),
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      })
    ).rejects.toThrow();
    await f.decide(prepared.pendingRequestId);
    const configRoot = join(f.writer.coreDb.dataRoot, 'users', f.writer.actor.userId, 'config');
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(
      join(configRoot, 'user.jsonc'),
      JSON.stringify({
        ...JSON.parse(readFileSync(join(configRoot, 'user.jsonc'), 'utf8')),
        knowledgeMaintenance: { enabled: false, reviewRequiredPageIds: ['preference'] },
      })
    );
    expect((await f.writer.runtimeConfigManager.reload({ mode: 'safe' })).status).toBe('applied');
    await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
      code: 'review_required',
    });
    expect(f.notebook.publishedRevision()).toBe(f.saved.notebookRevision);
    expect(readMemoryPage(f.writer, 'preference')?.content).toContain(
      'Private exact forgotten text.'
    );
  });

  it('captures exact disclosure and actual human decision but executes only the later apply', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    expect(await prepareMemoryForget(f.writer, f.request)).toEqual(prepared);
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    expect(
      f.writer.store.getTurnById(f.turn.id).items.filter((item) => item.type === 'approval-request')
    ).toHaveLength(1);
    const preview = projectApprovalEffect({
      record,
      store: f.writer.store,
      coreDb: f.writer.coreDb,
      actor: f.writer.actor,
      memoryUser: f.writer.userDb,
    });
    expect(preview.status).toBe('available');
    if (preview.status !== 'available') throw new Error('Exact detail unavailable');
    expect(preview.detail).toContain('Private exact forgotten text.');
    expect(preview.detail).toContain(f.request.digest);
    expect(preview.detail).toContain('backup');
    expect(record.description).not.toContain('Private exact forgotten text.');
    const administrator = administrativeReviewer(f.writer.coreDb);
    await f.decide(prepared.pendingRequestId, 'granted', administrator);
    expect(
      readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)
    ).toMatchObject({
      state: 'resolved',
      resolution: 'granted',
      decidingActor: { kind: 'user', id: administrator.userId },
      claim: 'unclaimed',
    });
    expect(f.notebook.publishedRevision()).toBe(f.saved.notebookRevision);
    await expect(
      applyMemoryForget(
        { ...f.writer, actor: administrator },
        {
          requestId: f.request.requestId,
          pendingRequestId: prepared.pendingRequestId,
          workspaceId: f.request.workspaceId,
          threadId: f.request.threadId,
        }
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const result = await f.apply(prepared.pendingRequestId);
    expect(result.outcome).toBe('published');
    expect(readMemoryPage(f.writer, 'preference')).toBeNull();
    expect(f.notebook.readRevision(result.notebookRevision).files['preference.md']).toBeUndefined();
    expect(f.notebook.readRevision(f.saved.notebookRevision).files['preference.md']).toContain(
      'Private exact forgotten text.'
    );
  });

  it('refuses a stale target terminally and cannot use the grant after another edit', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    await f.decide(prepared.pendingRequestId);
    const edited = await editMemoryPage(f.writer, {
      requestId: randomUUID(),
      baseRevision: f.saved.notebookRevision,
      pageId: 'preference',
      content: f.content('Later human text.'),
      summary: 'Edit my preference',
    });
    await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
      code: 'grant_conflict',
    });
    expect(
      readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)?.disposition
    ).toBe('denied-not-executed');
    await expect(f.apply(prepared.pendingRequestId)).rejects.toThrow();
    expect(f.notebook.publishedRevision()).toBe(edited.notebookRevision);
    expect(readMemoryPage(f.writer, 'preference')?.content).toContain('Later human text.');
  });

  it('replays the exact outcome after decision delivery and a later new save', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    await f.decide(prepared.pendingRequestId);
    const removed = await f.apply(prepared.pendingRequestId);
    // Deliver the person decision after apply: the shared pending owner clears its held result.
    await f.writer.store.updateTurn(f.turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    expect(
      readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)?.heldResult
    ).toBeNull();
    const later = await saveMemoryPage(f.writer, {
      requestId: randomUUID(),
      baseRevision: removed.notebookRevision,
      pageId: 'new-preference',
      content: f.content('Later saved content.'),
      summary: 'Save a new preference',
    });
    f.writer.workspaceDb.sqlite.close();
    f.userDb.sqlite.close();
    f.writer.workspaceDb = openWorkspaceDb(f.writer.coreDb.dataRoot, f.request.workspaceId);
    f.userDb = openUserDb(f.writer.coreDb.dataRoot, f.writer.actor.userId);
    f.writer.userDb = await readMemoryUser(f.writer.coreDb.dataRoot, f.writer.actor.userId);
    expect(await f.apply(prepared.pendingRequestId)).toEqual(removed);
    expect(f.notebook.publishedRevision()).toBe(later.notebookRevision);
    expect(readMemoryPage(f.writer, 'new-preference')?.content).toContain('Later saved content.');
    await expect(
      applyMemoryForget(f.writer, {
        requestId: randomUUID(),
        pendingRequestId: prepared.pendingRequestId,
        workspaceId: f.request.workspaceId,
        threadId: f.request.threadId,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  });

  it('withholds confirmation prose after suppression even when Git publication fails and never repeats it', async () => {
    const f = await fixture();
    const prepared = await prepareMemoryForget(f.writer, f.request);
    await f.decide(prepared.pendingRequestId);
    const publish = vi
      .spyOn(KnowledgeNotebook.prototype, 'publishAsync')
      .mockImplementationOnce(() => {
        throw new Error('Publication outcome could not be established.');
      });
    await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await expect(f.apply(prepared.pendingRequestId)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(readMemoryPage(f.writer, 'preference')).toBeNull();
    const record = readPendingRequest(f.writer.workspaceDb.sqlite, prepared.pendingRequestId)!;
    expect(record.governedIntent).toHaveProperty('content');
    expect(
      projectApprovalEffect({
        record,
        store: f.writer.store,
        coreDb: f.writer.coreDb,
        actor: f.writer.actor,
        memoryUser: f.writer.userDb,
      })
    ).toMatchObject({ status: 'unavailable' });
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
