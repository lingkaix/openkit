import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { verifyOpenKitAccessTokenRecord } from '../auth/access-token-verification.js';
import type { Actor } from '../auth/identity.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { openCoreDb, openUserDb, type UserDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { readMemoryPage, readMemoryUser, recordMemorySuppression } from './memory-lifecycle.js';
import { KnowledgeNotebook } from './notebook.js';
import type { NotebookEdit } from './notebook-publication.js';
import { registerUserKnowledgeSource } from './scoped-knowledge-sources.js';
import { initializeScopedNotebook, resolveScopedNotebookOwner } from './scoped-notebook-owner.js';
import { publishScopedNotebook, readScopedNotebookHistory } from './scoped-notebook-publication.js';

const alice = 'usr_00000000-0000-7000-8000-000000000001';
const bob = 'usr_00000000-0000-7000-8000-000000000002';

/** Real canonical identities, authenticated bearer, existing scoped SQLite and Git; no boolean grants. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'scoped-publication-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  for (const userId of [alice, bob])
    coreDb.sqlite
      .prepare(
        "INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind) VALUES (?, ?, ?, false, ?, ?, 'human')"
      )
      .run(userId, userId, `${userId}@example.invalid`, Date.now(), Date.now());
  const userDb = openUserDb(dataRoot, alice);
  applyScopedMigrations(userDb);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    userDb.sqlite.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const actor: Actor = { kind: 'session', userId: alice };
  const issued = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: bob,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const verified = await verifyOpenKitAccessTokenRecord(coreDb, issued.secret);
  if (!verified) throw new Error('Fixture bearer must authenticate.');
  const administrator: Actor = {
    kind: 'token',
    userId: verified.ownerUserId,
    tokenId: verified.tokenId,
    tokenScope: verified.scope,
  };
  const store = new FsStore({ dataRoot });
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const common = { coreDb, store, runtimeConfigManager, inflightCommands: new WeakMap() };
  const server = { ...common, actor: administrator, target: { kind: 'server' } as const };
  const initialization = () => ({
    requestId: randomUUID(),
    instructionReference: 'test:fresh-scoped-notebook',
  });
  const initialUser = initializeScopedNotebook({
    ...common,
    actor,
    target: { kind: 'user' } as const,
    userDb,
    initialization: initialization(),
  });
  const user = {
    ...common,
    actor,
    target: { kind: 'user' } as const,
    userDb: await readMemoryUser(dataRoot, alice),
  };
  const initialServer = initializeScopedNotebook({ ...server, initialization: initialization() });
  return {
    dataRoot,
    coreDb,
    userDb,
    user,
    server,
    actor,
    administrator,
    initialUser,
    initialServer,
  };
}

/** Exact governed profile; Git commit identity is supplied by publication, never by these bytes. */
function page(
  ownerScope: KnowledgeOwnerScope,
  body = 'Exact authored bytes.\r\n',
  sourceReferences: string[] = []
): string {
  return serializeKnowledgePageFixture(
    {
      title: 'Direct note',
      content: body,
      sourceReferences,
      createdAt: '2026-10-17T00:00:00.000Z',
      updatedAt: '2026-10-17T00:00:00.000Z',
    },
    ownerScope
  );
}

/** One human request uses the same common publication identity and fixed-base contract. */
function edit(baseRevision: string, ownerScope: KnowledgeOwnerScope, body?: string): NotebookEdit {
  return {
    requestId: randomUUID(),
    baseRevision,
    changes: [{ path: 'note.md', content: page(ownerScope, body) }],
    summary: 'Save exact direct note',
  };
}

/** Reads only the real existing database to check that failed commands leave no false completion evidence. */
function counts(db: Pick<UserDb, 'sqlite'>) {
  return {
    audit: (
      db.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_events').get() as { count: number }
    ).count,
    receipts: (
      db.sqlite.prepare('SELECT COUNT(*) AS count FROM idempotency_requests').get() as {
        count: number;
      }
    ).count,
  };
}

/** Same canonical root resolver as production; the fixture never accepts an arbitrary Notebook path. */
function notebook(input: Parameters<typeof resolveScopedNotebookOwner>[0]): KnowledgeNotebook {
  return new KnowledgeNotebook({
    repositoryPath: join(resolveScopedNotebookOwner(input).notebookRoot, 'notebook.git'),
  });
}

describe('internal direct User and Server Notebook publication', () => {
  it.each([
    ['okt_ token', () => `${'okt_'}${'a'.repeat(12)}`],
    ['ghp_ token', () => `${'ghp_'}${'b'.repeat(12)}`],
    [
      'PEM private key',
      () => `-----BEGIN ${'PRIVATE'} KEY-----\nABC\n-----END ${'PRIVATE'} KEY-----\n`,
    ],
  ] as const)(
    'holds a User Memory page whose markdown body contains a %s for review',
    async (_form, secret) => {
      const f = await fixture();
      const ownerScope = resolveScopedNotebookOwner(f.user).ownerScope;
      const before = counts(f.userDb);
      await expect(
        publishScopedNotebook(
          f.user,
          edit(f.initialUser, ownerScope, `Remember this.\n${secret()}\n`)
        )
      ).rejects.toMatchObject({ code: 'review_required' });
      expect(notebook(f.user).publishedRevision()).toBe(f.initialUser);
      expect(counts(f.userDb)).toEqual(before);
    }
  );

  it.each(['user', 'server'] as const)(
    'auto-admits a native %s raw embed with the same scope and immutable digest',
    async (target) => {
      const f = await fixture();
      const writer = f[target];
      const owner = resolveScopedNotebookOwner(writer);
      const raw = join(owner.notebookRoot, 'raw', 'sources');
      mkdirSync(raw, { recursive: true });
      const bytes = 'Scoped embedded original.\n';
      writeFileSync(join(raw, 'embedded.txt'), bytes);
      const request = edit(
        target === 'user' ? f.initialUser : f.initialServer,
        owner.ownerScope,
        '![Original](../raw/sources/embedded.txt)\n'
      );
      const result = await publishScopedNotebook(writer, request);
      const saved = notebook(writer);
      const pointers = Object.keys(saved.readSourcePointers(result.notebookRevision));
      expect(pointers).toHaveLength(1);
      expect(saved.readRevision(result.notebookRevision).metadata.sourceReferences).toEqual([
        `source:${pointers[0]}@sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      ]);
      expect(await publishScopedNotebook(writer, request)).toEqual(result);
    }
  );
  it.each(['user', 'server'] as const)(
    'replays both completed %s requests after the same Source advances to a new version',
    async (target) => {
      const f = await fixture();
      const writer = f[target];
      const owner = resolveScopedNotebookOwner(writer);
      const raw = join(owner.notebookRoot, 'raw', 'sources');
      mkdirSync(raw, { recursive: true });
      writeFileSync(join(raw, 'embedded.txt'), 'Version A.');
      const firstRequest = edit(
        target === 'user' ? f.initialUser : f.initialServer,
        owner.ownerScope,
        '![Original](../raw/sources/embedded.txt)\n'
      );
      const first = await publishScopedNotebook(writer, firstRequest);
      const pointers = notebook(writer).readSourcePointers(first.notebookRevision);
      const [sourceId] = Object.keys(pointers);
      expect(Object.keys(pointers)).toHaveLength(1);
      const bytes = 'Version B replaces the original at the same path.';
      writeFileSync(join(raw, 'embedded.txt'), bytes);
      const secondRequest = {
        ...firstRequest,
        requestId: randomUUID(),
        baseRevision: first.notebookRevision,
        changes: firstRequest.changes.map(({ path, content }) => ({
          path,
          content: content!.replace('Direct note', 'Updated note'),
        })),
      };
      const second = await publishScopedNotebook(writer, secondRequest);
      expect(Object.keys(notebook(writer).readSourcePointers(second.notebookRevision))).toEqual([
        sourceId,
      ]);
      expect(
        notebook(writer).readRevision(second.notebookRevision).metadata.sourceReferences
      ).toEqual([`source:${sourceId}@sha256:${createHash('sha256').update(bytes).digest('hex')}`]);
      expect(await publishScopedNotebook(writer, firstRequest)).toEqual(first);
      expect(notebook(writer).publishedRevision()).toBe(second.notebookRevision);
      expect(await publishScopedNotebook(writer, secondRequest)).toEqual(second);
      expect(notebook(writer).publishedRevision()).toBe(second.notebookRevision);
      expect(notebook(writer).readSourcePointers(first.notebookRevision)).toEqual(pointers);
    }
  );

  it('cleans only the exact confirmed suppressed page while its links stay unavailable', async () => {
    const f = await fixture();
    const ownerScope = resolveScopedNotebookOwner(f.user).ownerScope;
    const saved = await publishScopedNotebook(f.user, edit(f.initialUser, ownerScope));
    const referrer = serializeKnowledgePageFixture(
      {
        title: 'Other note',
        content: 'Keep the [unavailable reference](note.md).',
        sourceReferences: [],
        createdAt: '2026-10-17T00:00:00.000Z',
        updatedAt: '2026-10-17T00:00:00.000Z',
      },
      ownerScope
    );
    const linked = await publishScopedNotebook(f.user, {
      requestId: randomUUID(),
      baseRevision: saved.notebookRevision,
      changes: [{ path: 'other.md', content: referrer }],
      summary: 'Keep the other note',
    });
    const target = readMemoryPage(f.user, 'note')!;
    const requestId = randomUUID();
    recordMemorySuppression(f.user, {
      requestId,
      pageId: 'note',
      notebookRevision: linked.notebookRevision,
      digest: target.digest,
    });
    const removal = {
      requestId,
      baseRevision: linked.notebookRevision,
      changes: [{ path: 'note.md', content: null }],
      summary: 'Confirmed forget; history retained',
    };
    await expect(publishScopedNotebook(f.user, removal)).rejects.toThrow(
      'Memory page unavailable.'
    );
    const confirmed = {
      ...f.user,
      confirmedForget: {
        requestId,
        pageId: 'note',
        baseRevision: linked.notebookRevision,
        digest: target.digest,
        content: target.content,
      },
    };
    const forgotten = await publishScopedNotebook(confirmed, removal);
    const retained = notebook(f.user).readRevision(forgotten.notebookRevision).files;
    expect(retained['note.md']).toBeUndefined();
    expect(retained['other.md']).toBe(referrer);
    expect(readMemoryPage(f.user, 'note')).toBeNull();
    expect(await publishScopedNotebook(confirmed, removal)).toEqual(forgotten);
  });

  it('permits unrelated explicit saves when a suppressed page remains after failed cleanup', async () => {
    const f = await fixture();
    const ownerScope = resolveScopedNotebookOwner(f.user).ownerScope;
    const saved = await publishScopedNotebook(f.user, edit(f.initialUser, ownerScope));
    const target = readMemoryPage(f.user, 'note')!;
    recordMemorySuppression(f.user, {
      requestId: randomUUID(),
      pageId: 'note',
      notebookRevision: saved.notebookRevision,
      digest: target.digest,
    });
    const content = serializeKnowledgePageFixture(
      {
        title: 'Another explicit preference',
        content: 'This independent preference remains usable.',
        sourceReferences: [],
        createdAt: '2026-10-17T00:00:00.000Z',
        updatedAt: '2026-10-17T00:00:00.000Z',
      },
      ownerScope
    );
    const next = await publishScopedNotebook(f.user, {
      requestId: randomUUID(),
      baseRevision: saved.notebookRevision,
      changes: [{ path: 'unrelated.md', content }],
      summary: 'Save an independent preference',
    });
    expect(readMemoryPage(f.user, 'unrelated')?.content).toBe(content);
    expect(readMemoryPage(f.user, 'note')).toBeNull();
    expect(notebook(f.user).readRevision(next.notebookRevision).files['note.md']).toBe(
      target.content
    );
  });

  it.each(['user', 'server'] as const)(
    'honors current %s protected-page policy before effects and again after preparation',
    async (kind) => {
      const f = await fixture();
      const input = kind === 'user' ? f.user : f.server;
      const initial = kind === 'user' ? f.initialUser : f.initialServer;
      const db = kind === 'user' ? f.userDb : f.coreDb;
      const request = edit(initial, resolveScopedNotebookOwner(input).ownerScope);
      const configRoot =
        kind === 'user' ? join(f.dataRoot, 'users', alice, 'config') : join(f.dataRoot, 'config');
      const configPath = join(configRoot, kind === 'user' ? 'user.jsonc' : 'server.jsonc');
      const protect = async (pageIds: string[]) => {
        mkdirSync(configRoot, { recursive: true });
        writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(readFileSync(configPath, 'utf8')),
            knowledgeMaintenance: { enabled: false, reviewRequiredPageIds: pageIds },
          })
        );
        expect((await input.runtimeConfigManager.reload({ mode: 'safe' })).status).toBe('applied');
      };
      await protect(['note']);
      await expect(publishScopedNotebook(input, request)).rejects.toMatchObject({
        code: 'review_required',
      });
      expect(notebook(input).publishedRevision()).toBe(initial);
      expect(counts(db)).toEqual({ audit: 2, receipts: 0 });

      await protect([]);
      const prepare = KnowledgeNotebook.prototype.prepareAsync;
      const prepared = vi
        .spyOn(KnowledgeNotebook.prototype, 'prepareAsync')
        .mockImplementationOnce(async function (this: KnowledgeNotebook, input) {
          const candidate = await prepare.call(this, input);
          await protect(['note']);
          return candidate;
        });
      await expect(publishScopedNotebook(input, request)).rejects.toMatchObject({
        code: 'review_required',
      });
      expect(prepared).toHaveBeenCalledOnce();
      expect(notebook(input).publishedRevision()).toBe(initial);
      expect(counts(db)).toEqual({ audit: 2, receipts: 0 });
    }
  );

  it.each(['user', 'server'] as const)(
    'publishes and replays exact %s scope through its existing Audit/receipt owner',
    async (kind) => {
      const f = await fixture();
      const input = kind === 'user' ? f.user : f.server;
      const ownerScope = resolveScopedNotebookOwner(input).ownerScope;
      const base = kind === 'user' ? f.initialUser : f.initialServer;
      const db = kind === 'user' ? f.userDb : f.coreDb;
      const request = edit(base, ownerScope);
      const first = await publishScopedNotebook(input, request);
      expect(first).toMatchObject({
        ownerScope,
        baseRevision: base,
        receiptRef: { requestId: request.requestId, ownerScope },
      });
      const saved = notebook(input).readRevision(first.notebookRevision);
      expect(saved.files['note.md']).toBe(request.changes[0]!.content);
      expect(saved.metadata.producer).toEqual({ kind: 'user', id: input.actor.userId });
      const later = await publishScopedNotebook(
        input,
        edit(first.notebookRevision, ownerScope, 'Later exact bytes.')
      );
      expect(
        await publishScopedNotebook(
          {
            ...input,
            store: new FsStore({ dataRoot: input.coreDb.dataRoot }),
            inflightCommands: new WeakMap(),
          },
          request
        )
      ).toEqual(first);
      expect(notebook(input).publishedRevision()).toBe(later.notebookRevision);
      await expect(
        publishScopedNotebook(input, { ...request, summary: 'Changed input under same key' })
      ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
      await expect(publishScopedNotebook(input, edit(base, ownerScope))).rejects.toMatchObject({
        code: 'conflict',
        currentRevision: later.notebookRevision,
      });
      const history = readScopedNotebookHistory({ ...input, limit: 2 });
      expect(history.ownerScope).toEqual(ownerScope);
      expect(history.revisions.map(({ revision }) => revision)).toEqual([
        later.notebookRevision,
        first.notebookRevision,
      ]);
      expect(history.nextRevision).toBe(base);
      const audits = db.sqlite
        .prepare(
          'SELECT notebook_admission_json AS evidence FROM audit_events WHERE request_id = ? ORDER BY rowid'
        )
        .all(request.requestId) as { evidence: string }[];
      expect(audits).toHaveLength(2);
      expect(audits.map(({ evidence }) => JSON.parse(evidence).ownerScope)).toEqual([
        ownerScope,
        ownerScope,
      ]);
      expect(counts(db)).toEqual({ audit: 6, receipts: 2 });
      const receipt = db.sqlite
        .prepare('SELECT scope_json AS scope FROM idempotency_requests WHERE request_id = ?')
        .get(request.requestId) as { scope: string };
      expect(JSON.parse(receipt.scope)).toEqual(
        kind === 'user' ? { userId: alice, actorId: alice } : { coreId: 'server', actorId: bob }
      );
      expect(notebook(kind === 'user' ? f.server : f.user).publishedRevision()).toBe(
        kind === 'user' ? f.initialServer : f.initialUser
      );
    }
  );

  it('refuses foreign User profiles/databases and keeps administrator User inspection read-only', async () => {
    const f = await fixture();
    const foreignDb = openUserDb(f.dataRoot, bob);
    applyScopedMigrations(foreignDb);
    try {
      const request = edit(f.initialUser, { kind: 'user', userId: alice });
      const foreignMemoryUser = await readMemoryUser(f.dataRoot, bob);
      await expect(
        publishScopedNotebook({ ...f.user, userDb: foreignMemoryUser }, request)
      ).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(
        publishScopedNotebook(f.user, edit(f.initialUser, { kind: 'user', userId: bob }))
      ).rejects.toMatchObject({ code: 'invalid_request' });
      const inspection = {
        ...f.user,
        actor: f.administrator,
        target: { kind: 'user-inspection', userId: alice } as const,
      };
      expect(readScopedNotebookHistory(inspection).ownerScope).toEqual({
        kind: 'user',
        userId: alice,
      });
      await expect(
        publishScopedNotebook(
          inspection as unknown as Parameters<typeof publishScopedNotebook>[0],
          request
        )
      ).rejects.toThrow('Scoped notebook access denied.');
      await expect(
        publishScopedNotebook(
          { ...f.server, actor: f.actor },
          edit(f.initialServer, { kind: 'server' })
        )
      ).rejects.toThrow('Scoped notebook access denied.');
      expect(counts(f.userDb)).toEqual({ audit: 2, receipts: 0 });
      expect(counts(f.coreDb)).toEqual({ audit: 2, receipts: 0 });
      expect(counts(foreignDb)).toEqual({ audit: 0, receipts: 0 });
      expect(notebook(f.user).publishedRevision()).toBe(f.initialUser);
      expect(notebook(f.server).publishedRevision()).toBe(f.initialServer);
    } finally {
      foreignDb.sqlite.close();
    }
  });

  it('denies a disabled User and revoked current administrator before fresh effects or completed replay', async () => {
    const f = await fixture();
    const userRequest = edit(f.initialUser, { kind: 'user', userId: alice });
    const serverRequest = edit(f.initialServer, { kind: 'server' });
    await publishScopedNotebook(f.user, userRequest);
    await publishScopedNotebook(f.server, serverRequest);
    const beforeUser = counts(f.userDb);
    const beforeServer = counts(f.coreDb);
    f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, alice))();
    revokeOpenKitAccessTokenRecord(f.coreDb, f.administrator.tokenId!);
    for (const [input, request] of [
      [f.user, userRequest],
      [f.server, serverRequest],
    ] as const) {
      await expect(publishScopedNotebook(input, request)).rejects.toThrow(
        'Scoped notebook access denied.'
      );
      await expect(
        publishScopedNotebook(input, { ...request, requestId: randomUUID() })
      ).rejects.toThrow('Scoped notebook access denied.');
      expect(() => readScopedNotebookHistory(input)).toThrow('Scoped notebook access denied.');
    }
    expect(counts(f.userDb)).toEqual(beforeUser);
    expect(counts(f.coreDb)).toEqual(beforeServer);
  });

  it('rechecks a real administrator revocation after preparation and before Audit/ref publication', async () => {
    const f = await fixture();
    const prepare = KnowledgeNotebook.prototype.prepareAsync;
    vi.spyOn(KnowledgeNotebook.prototype, 'prepareAsync').mockImplementationOnce(async function (
      this: KnowledgeNotebook,
      input
    ) {
      const revision = await prepare.call(this, input);
      revokeOpenKitAccessTokenRecord(f.coreDb, f.administrator.tokenId!);
      return revision;
    });
    await expect(
      publishScopedNotebook(f.server, edit(f.initialServer, { kind: 'server' }))
    ).rejects.toThrow('Scoped notebook access denied.');
    expect(counts(f.coreDb)).toEqual({ audit: 2, receipts: 0 });
    expect(
      new KnowledgeNotebook({
        repositoryPath: join(f.dataRoot, 'server', 'knowledge', 'notebook.git'),
      }).publishedRevision()
    ).toBe(f.initialServer);
  });

  it('refuses an unregistered Source in an initialized Notebook and keeps generic native history source-free', async () => {
    const f = await fixture();
    const scope = { kind: 'user', userId: alice } as const;
    const request = edit(f.initialUser, scope);
    const sourceContent = page(scope, 'Source-bound bytes.', [
      'source:ks_00000000-0000-7000-8000-000000000001',
    ]);
    // The Source pointer/reference owners admit an empty Notebook, but not an unregistered identity.
    // See legacy:docs/specs/20261018-file_storage_and_knowledge_packages.md and legacy:docs/specs/20260909-personal_memory_and_knowledge_learning.md.
    await expect(
      publishScopedNotebook(f.user, {
        ...request,
        changes: [{ path: 'note.md', content: sourceContent }],
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(counts(f.userDb)).toEqual({ audit: 2, receipts: 0 });
    const retained = notebook(f.user);
    const candidate = retained.prepare({
      baseRevision: f.initialUser,
      changes: { 'note.md': sourceContent },
      metadata: retained.readRevision(f.initialUser).metadata,
    });
    retained.publish({ baseRevision: f.initialUser, candidateRevision: candidate });
    expect(() => readScopedNotebookHistory(f.user)).toThrow('Notebook invalid request.');
    await expect(
      publishScopedNotebook(f.user, { ...request, baseRevision: candidate })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(retained.publishedRevision()).toBe(candidate);
    expect(counts(f.userDb)).toEqual({ audit: 2, receipts: 0 });
  });

  it('admits self literal Sources without extending Server or administrative inspection publication', async () => {
    const f = await fixture();
    const source = await registerUserKnowledgeSource(f.user, {
      requestId: randomUUID(),
      kind: 'document',
      title: 'Self Source',
      content: 'Exact self evidence.',
    });
    f.user.userDb = await readMemoryUser(f.dataRoot, alice);
    const references = [`source:${source.id}@${source.contentDigest}`];
    const request = {
      ...edit(notebook(f.user).publishedRevision(), { kind: 'user', userId: alice }),
      changes: [
        {
          path: 'note.md',
          content: page({ kind: 'user', userId: alice }, 'My interpretation.', references),
        },
      ],
    };
    const saved = await publishScopedNotebook(f.user, request);
    expect(notebook(f.user).readRevision(saved.notebookRevision).metadata.sourceReferences).toEqual(
      references
    );
    expect(() => readScopedNotebookHistory(f.user)).toThrow('Notebook invalid request.');
    await expect(
      publishScopedNotebook(f.server, {
        ...edit(f.initialServer, { kind: 'server' }),
        changes: [
          {
            path: 'note.md',
            content: page({ kind: 'server' }, 'Do not import User Source.', references),
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      publishScopedNotebook(
        {
          ...f.user,
          actor: f.administrator,
          target: { kind: 'user-inspection', userId: alice },
        } as unknown as typeof f.user,
        request
      )
    ).rejects.toThrow('Scoped notebook access denied.');
    expect(notebook(f.server).publishedRevision()).toBe(f.initialServer);
  });

  it.each(['user', 'server'] as const)(
    'retains %s Git/Audit effects after receipt failure and refuses inferred completion',
    async (kind) => {
      const f = await fixture();
      const input = kind === 'user' ? f.user : f.server;
      const db = kind === 'user' ? f.userDb : f.coreDb;
      const initial = kind === 'user' ? f.initialUser : f.initialServer;
      const request = edit(initial, resolveScopedNotebookOwner(input).ownerScope);
      db.sqlite.exec(
        "CREATE TRIGGER refuse_admission BEFORE INSERT ON audit_events WHEN NEW.action = 'knowledge.notebook.admit' BEGIN SELECT RAISE(ABORT, 'test admission fault'); END"
      );
      const failedAdmission = publishScopedNotebook(input, request);
      await expect(failedAdmission).rejects.toBeInstanceOf(ControlStoreWorkerError);
      await expect(failedAdmission).rejects.toMatchObject({
        code: 'constraint',
        commit: 'not-committed',
        message: 'Control database writer operation failed.',
      });
      expect(notebook(input).publishedRevision()).toBe(initial);
      expect(counts(db)).toEqual({ audit: 2, receipts: 0 });
      db.sqlite.exec('DROP TRIGGER refuse_admission');
      db.sqlite.exec(
        "CREATE TRIGGER refuse_receipt BEFORE INSERT ON idempotency_requests BEGIN SELECT RAISE(ABORT, 'test receipt fault'); END"
      );
      const failedReceipt = publishScopedNotebook(input, request);
      await expect(failedReceipt).rejects.toBeInstanceOf(ControlStoreWorkerError);
      await expect(failedReceipt).rejects.toMatchObject({
        code: 'constraint',
        commit: 'not-committed',
        message: 'Control database writer operation failed.',
      });
      const published = notebook(input).publishedRevision();
      expect(published).not.toBe(initial);
      // User publication commits completion audit + receipt atomically in kind='complete'
      // (notebook-publication.ts:1114-1121), so receipt abort retains init (2) + admit (1) = 3.
      const expectedAuditsAfterReceiptFailure = kind === 'user' ? 3 : 4;
      expect(counts(db)).toEqual({ audit: expectedAuditsAfterReceiptFailure, receipts: 0 });
      db.sqlite.exec('DROP TRIGGER refuse_receipt');
      await expect(
        publishScopedNotebook(
          { ...input, store: new FsStore({ dataRoot: input.coreDb.dataRoot }) },
          request
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
      expect(notebook(input).publishedRevision()).toBe(published);
      expect(counts(db)).toEqual({ audit: expectedAuditsAfterReceiptFailure, receipts: 0 });
    }
  );
});
