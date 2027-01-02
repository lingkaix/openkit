// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  runningCore,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * What the people who administer a server get from its shared notebook: A-POL-56, and "Server
 * Knowledge" in docs/core/knowledge.md.
 */

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A Workspace that the administrator is a member of. */
let workspaceId: string;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

// biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
type Any = any;
const call = (operation: string, input: object, person?: Person, requestId?: string) =>
  core.call(
    operation,
    input as Readonly<Record<string, unknown>>,
    (person ?? team.administrator).session,
    requestId
  );

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  workspaceId = ok(await call('workspace.list', {})).items[0].workspace.id;
});
beforeEach(() => {
  provider.requests.length = 0;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const edit = (...changes: object[]) => use('knowledge_notebook_edit', { changes });
const finish = (summary: string) => use('knowledge_notebook_update', { summary });
/** What the model got at the start of the run that is running. */
function given(request: ModelRequest): Any {
  for (const [whole] of JSON.stringify(request).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value = JSON.parse(whole);
    if (value.startsWith('{"task":"maintenance"')) return JSON.parse(value);
  }
  throw new Error('The model got no task.');
}
/** Plays these replies one after the other. Each sees the result of the Tool call before it. */
function play(...steps: ((result: Any, request: ModelRequest) => object)[]) {
  provider.answer = (request) => steps.shift()!(lastToolResult(request), request) as Any;
}
const text = (title: string, body: string, sources?: readonly string[]) =>
  page(title, body, { kind: 'server' }, sources);
const maintain = (instruction = 'Go.', requestId?: string) =>
  call('knowledge.server.maintain', { instruction }, undefined, requestId);
/** Lets the Knowledge Manager add one page, and answers what became of it. */
async function add(path: string, title: string, body: string): Promise<Any> {
  play(
    () => edit({ path, content: text(title, body) }),
    () => finish(`Add ${title}.`)
  );
  return ok(await maintain());
}
const decisionOn = async (proposalId: string, decision: string) => {
  const proposal = ok(await call('knowledge.server.proposal.read', { proposalId }));
  const { candidateRevision } = proposal;
  return { proposalId, candidateRevision, decision };
};
const decide = (decision: object, requestId?: string, person?: Person) =>
  call('knowledge.server.proposal.decide', decision, person, requestId);
const search = (query: string, person?: Person, where = workspaceId) =>
  call('knowledge.retrieval', { workspaceId: where, query, sourceScope: 'server' }, person);
const found = async (query: string) =>
  ok(await search(query)).selected.map(({ reference }: Any) => reference.objectId);

it('Server Knowledge: is closed to everybody who does not administer the server', async () => {
  const proposalId = `kp_${'0'.repeat(64)}`;
  for (const person of [team.owner, team.member, team.outsider])
    for (const [operation, input] of [
      ['knowledge.server.tell', { content: 'Something.' }],
      ['knowledge.server.maintain', { instruction: 'Something.' }],
      ['knowledge.server.proposal.read', { proposalId }],
    ] as const)
      expect(await call(operation, input, person)).toMatchObject({ status: 403 });
  expect(await search('ferry', team.owner, team.workspaceId)).toMatchObject({ status: 403 });
  expect(provider.requests).toHaveLength(0);
  expect(existsSync(join(team.dataRoot, 'server', 'knowledge'))).toBe(false);
});

it('Server Knowledge: read-only calls on an unused deployment create no database, repository, or retrieval trace', async () => {
  const proposalId = `kp_${'0'.repeat(64)}`;
  const retrieval = ok(await search('ferry'));
  expect(retrieval.selected).toEqual([]);
  expect(retrieval.sourceScope).toBeNull();
  expect(retrieval.notebookRevision).toBeNull();
  expect(retrieval.retrievalTraceRef).toBeUndefined();
  expect(
    await call('knowledge.retrieval', {
      workspaceId,
      query: 'ferry',
      sourceScope: 'server',
      cursor: 'invalid-cursor',
    })
  ).toMatchObject({ status: 400 });
  expect(await call('knowledge.server.proposal.read', { proposalId })).toMatchObject({
    status: 404,
  });
  const auditBefore = ok(await call('audit.server-list', { limit: 20 }));
  expect(Array.isArray(auditBefore.auditEvents)).toBe(true);
  expect(existsSync(join(team.dataRoot, 'server', 'knowledge', 'knowledge.sqlite'))).toBe(false);
  expect(existsSync(join(team.dataRoot, 'server', 'knowledge', 'notebook.git'))).toBe(false);
  expect(existsSync(join(team.dataRoot, 'server', 'knowledge'))).toBe(false);
  expect(existsSync(join(team.dataRoot, 'config', 'server.jsonc'))).toBe(false);
});

// A-STO-7, A-KNW-11: prior admission distinguishes a lost notebook from first use.
it('Server Knowledge: a prior admission prevents initialization when both the head and repository are lost', async () => {
  await core.stop();
  const dataRoot = await copyRoot(team.dataRoot);
  const fresh = await startCore({ dataRoot, mode: 'server', identified: true });
  const maintainOn = (target: Core) =>
    target.call('knowledge.server.maintain', { instruction: 'Check.' }, team.administrator.session);
  provider.answer = () => finish('Nothing is missing.');
  try {
    ok(await maintainOn(fresh));
  } finally {
    await fresh.stop();
  }

  const directory = join(dataRoot, 'server', 'knowledge');
  const repository = join(directory, 'notebook.git');
  const db = new Database(join(directory, 'knowledge.sqlite'), { fileMustExist: true });
  try {
    db.exec('DELETE FROM notebook_heads'); // write-time-exception: the owner cannot lose a published head while retaining its admission Audit.
  } finally {
    db.close();
  }
  renameSync(repository, join(directory, 'notebook.git.saved'));

  const restarted = await runningCore(fresh);
  try {
    expect(await maintainOn(restarted)).toMatchObject({
      status: 503,
      body: { code: 'recovery_required' },
    });
    expect(existsSync(repository)).toBe(false);
  } finally {
    await restarted.stop();
  }
});

it('Server Knowledge: what an administrator tells waits for a decision, and is then found', async () => {
  let task: Any;
  play(
    (_, request) => {
      task = given(request);
      const { reference } = task.information;
      return edit({
        path: 'ferry.md',
        content: text('Ferry', 'The ferry leaves at noon.', [reference]),
      });
    },
    () => finish('The time of the ferry.')
  );
  const content = 'The ferry leaves at noon.';
  const told = ok(await call('knowledge.server.tell', { content }));
  expect(told).toMatchObject({ outcome: 'review-required', summary: 'The time of the ferry.' });
  expect(task.information.content).toBe(content);
  const { proposalId, threadId, turnId } = told;
  expect(await found('ferry')).toEqual([]);

  // Every administrator reads the run, and nobody else.
  const threads = ok(await call('thread.server.list', {})).items;
  expect(threads.map(({ id }: Any) => id)).toEqual([threadId]);
  const history = ok(await call('thread.server.read', { threadId }));
  expect(history.turns).toMatchObject([{ id: turnId, status: 'completed' }]);
  expect((await call('thread.server.read', { threadId }, team.owner)).status).toBe(403);

  const shown = ok(await call('knowledge.server.proposal.read', { proposalId, path: 'ferry.md' }));
  expect(JSON.stringify(shown)).toContain('The ferry leaves at noon.');
  const requestId = randomUUID();
  const decision = await decisionOn(proposalId, 'accepted');
  const other = { ...decision, candidateRevision: '0'.repeat(64) };
  expect(await decide(other)).toMatchObject({ status: 409 });
  const accepted = ok(await decide(decision, requestId));
  expect(accepted).toMatchObject({
    notebookRevision: told.candidateRevision,
    review: { decision: 'accepted', actor: { id: team.administrator.userId } },
  });
  // A repeat has the same answer, and another decision under the same request has none.
  expect(ok(await decide(decision, requestId))).toEqual(accepted);
  expect(await decide({ ...decision, decision: 'rejected' }, requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
  expect(await found('ferry')).toEqual(['ferry']);
});

it('Server Knowledge: a rejected change stays out, a disjoint older Proposal succeeds, and a same-page older Proposal is refused', async () => {
  const rejected = await add('tram.md', 'Tram', 'The tram is yellow.');
  const disjoint = await add('bus.md', 'Bus', 'The bus is green.');
  const competing = await add('boat.md', 'Boat', 'The boat is green.');
  expect(
    ok(await decide(await decisionOn(rejected.proposalId, 'rejected'))).notebookRevision
  ).toBeNull();
  expect(await decide(await decisionOn(rejected.proposalId, 'accepted'))).toMatchObject({
    status: 409,
  });
  const { proposalId } = await add('boat.md', 'Boat', 'The boat is red.');
  ok(await decide(await decisionOn(proposalId, 'accepted')));
  expect(await decide(await decisionOn(competing.proposalId, 'accepted'))).toMatchObject({
    status: 409,
  });
  ok(await decide(await decisionOn(disjoint.proposalId, 'accepted')));
  expect(await found('tram')).toEqual([]);
  expect(await found('bus')).toEqual(['bus']);
  expect(await found('boat')).toEqual(['boat']);
});

it('Server Knowledge: a request id belongs to the administrator who used it, also after its answer expired', async () => {
  // A-PRT-102, A-PRT-103, A-PRT-105
  const second = team.member;
  const tokenExpiresAt = new Date(Date.now() + 9 * 86_400_000).toISOString();
  for (const ownerUserId of [team.administrator.userId, second.userId]) {
    ok(
      await call('token.create', {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId,
        expiresAt: tokenExpiresAt,
      })
    );
  }
  const requestId = randomUUID();
  const { proposalId, candidateRevision } = await add('barge.md', 'Barge', 'The barge is blue.');
  const deferred = await decisionOn(proposalId, 'deferred');
  const accepted = { ...deferred, decision: 'accepted' };
  const first = ok(await decide(deferred, requestId));
  expect(first).toMatchObject({
    notebookRevision: null,
    review: { decision: 'deferred', actor: { id: team.administrator.userId } },
  });
  const later = ok(await decide(accepted, requestId, second));
  expect(later).toMatchObject({
    notebookRevision: candidateRevision,
    review: { decision: 'accepted', actor: { id: second.userId } },
  });
  expect(later.review.reviewId).not.toBe(first.review.reviewId);

  const elsewhere = { ...accepted, proposalId: `kp_${'0'.repeat(64)}` };
  const unchanged = async (
    targetCore: Core = core,
    admin: Person = team.administrator,
    other: Person = second
  ) => {
    const decideOn = (decision: object, id: string, person: Person) =>
      targetCore.call(
        'knowledge.server.proposal.decide',
        decision as Readonly<Record<string, unknown>>,
        person.session,
        id
      );
    expect(ok(await decideOn(deferred, requestId, admin))).toEqual(first);
    expect(ok(await decideOn(accepted, requestId, other))).toEqual(later);
    expect(await decideOn(elsewhere, requestId, other)).toMatchObject({
      status: 409,
      body: { code: 'idempotency_key_conflict' },
    });
    expect(await decideOn(elsewhere, randomUUID(), other)).toMatchObject({ status: 404 });
  };
  await unchanged();
  // The same holds when the notebook has moved on and the stored answers have expired.
  const next = await add('raft.md', 'Raft', 'The raft is brown.');
  ok(await decide(await decisionOn(next.proposalId, 'accepted')));
  await core.stop();
  const expiredCore = await startCore({
    dataRoot: await copyRoot(team.dataRoot),
    mode: 'server',
    identified: true,
    daysLater: 8,
  });
  try {
    const expiredAdmin = await openSession(expiredCore, 'administrator');
    const expiredSecond = await openSession(expiredCore, 'member');
    await unchanged(expiredCore, expiredAdmin, expiredSecond);
    const retrieval = ok(
      await expiredCore.call(
        'knowledge.retrieval',
        { workspaceId, query: 'barge', sourceScope: 'server' },
        expiredAdmin.session
      )
    );
    expect(retrieval.selected.map(({ reference }: Any) => reference.objectId)).toEqual(['barge']);
  } finally {
    await expiredCore.stop();
  }
});

it('Server Knowledge: answers a repeat with the same result and asks no model again', async () => {
  const requestId = randomUUID();
  play(() => finish('Nothing is missing.'));
  const first = ok(await maintain('Look.', requestId));
  expect(first).toMatchObject({ outcome: 'no-change' });
  expect(ok(await maintain('Look.', requestId))).toEqual(first);
  expect(provider.requests).toHaveLength(1);
  expect(await maintain('Look again.', requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });
});

it('Server Knowledge: a run ends when an administrator interrupts it, or when the server stopped', async () => {
  const running = async () => {
    await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
    const [{ id: threadId }] = ok(await call('thread.server.list', {})).items;
    return ok(await call('thread.server.read', { threadId })).turns.at(-1);
  };
  provider.answer = () => ({ text: 'Let me think.', hold: true });
  const asked = maintain();
  const { id: turnId } = await running();
  expect((await call('turn.server.interrupt', { turnId }, team.owner)).status).toBe(403);
  const elsewhere = { turnId: turnId.replace(/.$/, (last: string) => (last === '0' ? '1' : '0')) };
  expect((await call('turn.server.interrupt', elsewhere)).status).toBe(404);
  expect(ok(await call('turn.server.interrupt', { turnId }))).toEqual({
    turnId,
    interrupted: true,
  });
  expect(ok(await asked)).toMatchObject({ outcome: 'failed', turnId });
  expect(ok(await call('turn.server.interrupt', { turnId })).interrupted).toBe(false);

  const requestId = randomUUID();
  const content = 'The mill burned down in June.';
  const tell = () => call('knowledge.server.tell', { content }, undefined, requestId);
  const lost = tell().catch(() => null);
  await running();
  await core.kill();
  await lost;
  core = await start();
  expect(ok(await tell())).toMatchObject({
    outcome: 'failed',
    summary: expect.stringMatching(/server stopped.*source:ks_/),
  });
  expect(provider.requests).toHaveLength(2);
});

it('Server Knowledge: publishes on the authority that the server gave, except protected and removed pages', async () => {
  const original = await readStandingConfig(core, team.administrator.session, SERVER_RUNTIME_KEY);
  const updated = await applyStandingConfig(
    core,
    team.administrator.session,
    SERVER_RUNTIME_KEY,
    {
      ...original.document,
      knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: ['bread'] },
    },
    original,
    'Publish Server knowledge maintenance authority.'
  );
  try {
    expect(await add('plane.md', 'Plane', 'The plane is silver.')).toMatchObject({
      outcome: 'published',
    });
    expect(await found('plane')).toEqual(['plane']);
    expect(await add('bread.md', 'Bread', 'Knead the dough.')).toMatchObject({
      outcome: 'review-required',
    });
    expect(await found('bread')).toEqual([]);
    play(
      (_, request) => {
        const { pageId } = given(request).pages.find((listed: Any) => listed.path === 'plane.md');
        return use('knowledge_page_read', { pageId });
      },
      () => edit({ path: 'plane.md', remove: true }),
      () => finish('Remove the plane.')
    );
    expect(ok(await maintain())).toMatchObject({ outcome: 'review-required' });
    expect(await found('plane')).toEqual(['plane']);
  } finally {
    await applyStandingConfig(
      core,
      team.administrator.session,
      SERVER_RUNTIME_KEY,
      original.document,
      updated,
      'Restore Server knowledge maintenance authority after test.'
    );
  }
});

it('Server Knowledge: audit.server-list merges Server Knowledge Audit events with Core events across pages', async () => {
  // Produce fresh identifiable Core and Server Knowledge Audit events so this test does not depend on earlier cases.
  const issued = ok(
    await call('token.create', {
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: team.administrator.userId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
  );
  const tokenId: string = issued.record.tokenId;
  ok(await call('credential.revoke', { kind: 'access-token', id: tokenId }));
  const drafted = await add('audit-merge.md', 'Audit merge', 'Merged server audit page.');
  expect(drafted).toMatchObject({ outcome: 'review-required' });
  ok(await decide(await decisionOn(drafted.proposalId, 'accepted')));

  const seenIds = new Set<string>();
  const events: Array<{ id: string; action: string; resource: string; createdAt: string }> = [];
  let cursor: string | undefined;
  let prevKey: { createdAt: string; id: string } | undefined;
  let pageCount = 0;
  for (;;) {
    const pageResult = ok(
      await call('audit.server-list', { limit: 2, ...(cursor ? { cursor } : {}) })
    );
    pageCount += 1;
    for (const event of pageResult.auditEvents as Array<{
      id: string;
      action: string;
      resource: string;
      createdAt: string;
    }>) {
      expect(seenIds.has(event.id)).toBe(false);
      seenIds.add(event.id);
      events.push(event);
      if (prevKey) {
        const ordered =
          prevKey.createdAt > event.createdAt ||
          (prevKey.createdAt === event.createdAt && prevKey.id > event.id);
        expect(ordered).toBe(true);
      }
      prevKey = { createdAt: event.createdAt, id: event.id };
    }
    if (!pageResult.nextCursor) break;
    cursor = pageResult.nextCursor;
  }
  expect(pageCount).toBeGreaterThanOrEqual(2);
  expect(events).toContainEqual(
    expect.objectContaining({
      action: 'auth.token.issue',
      resource: expect.stringContaining(tokenId),
    })
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      action: 'auth.token.revoke',
      resource: expect.stringContaining(tokenId),
    })
  );
  const allActions = events.map((event) => event.action);
  expect(allActions).toContain('knowledge.notebook.admit');
  expect(allActions).toContain('knowledge.proposal.draft');
  expect(allActions).toContain('knowledge.proposal.decide');
});

it('Server Knowledge: a busy Server Knowledge Audit store answers unavailable rather than recovery_required', async () => {
  const dbPath = join(team.dataRoot, 'server', 'knowledge', 'knowledge.sqlite');
  if (!existsSync(dbPath)) {
    await add('busy-seed.md', 'Busy seed', 'Seed Server Knowledge before lock test.');
  }
  // Restart so Core admits the healthy store at boot without keeping a live worker handle open yet.
  await core.stop();
  core = await start();
  const locker = new Database(dbPath);
  try {
    locker.pragma('locking_mode = EXCLUSIVE');
    locker.exec('BEGIN EXCLUSIVE; CREATE TABLE _busy_probe (x INTEGER);');
    const reply = await call('audit.server-list', { limit: 10 });
    expect(reply.status, reply.raw).toBe(503);
    expect(reply.body?.code, reply.raw).toBe('operation_storage_unavailable');
  } finally {
    try {
      locker.exec('ROLLBACK');
      locker.pragma('locking_mode = NORMAL');
      locker.prepare('SELECT 1').get();
    } finally {
      locker.close();
    }
  }
  const recovered = ok(await call('audit.server-list', { limit: 10 }));
  expect(Array.isArray(recovered.auditEvents)).toBe(true);
});

it('Server Knowledge: works on a fresh root without server.jsonc, keeps one Server and User identity across real Core restart, and fails closed without minting a second identity on missing head evidence', async () => {
  const freshTeam = await seedTeam();
  await arrangeConversationPolicy(freshTeam.dataRoot, freshTeam.administrator.userId);
  const legacyServerConfigPath = join(freshTeam.dataRoot, 'config', 'server.jsonc');
  const legacyUserConfigPath = join(
    freshTeam.dataRoot,
    'users',
    freshTeam.owner.userId,
    'config',
    'user.jsonc'
  );
  const serverKnowledgeDir = join(freshTeam.dataRoot, 'server', 'knowledge');
  const serverDbPath = join(serverKnowledgeDir, 'knowledge.sqlite');
  const ownerUserDbPath = join(
    freshTeam.dataRoot,
    'users',
    freshTeam.owner.userId,
    'db',
    'user.sqlite'
  );
  expect(existsSync(legacyServerConfigPath)).toBe(false);
  expect(existsSync(legacyUserConfigPath)).toBe(false);

  let freshCore: Core | null = await startCore({
    dataRoot: freshTeam.dataRoot,
    mode: 'server',
    identified: true,
  });
  const callFresh = (operation: string, input: object, person: Person = freshTeam.administrator) =>
    freshCore!.call(operation, input as Readonly<Record<string, unknown>>, person.session);

  type HeadRow = {
    knowledge_base_id: string;
    notebook_commit: string;
    schema_version: number;
  };
  const readHeads = (dbPath = serverDbPath): HeadRow[] => {
    const tempDir = mkdtempSync(join(tmpdir(), 'openkit-head-read-'));
    try {
      const copyPath = join(tempDir, 'copy.sqlite');
      copyFileSync(dbPath, copyPath);
      const db = new Database(copyPath, { readonly: true });
      try {
        return db
          .prepare(
            'SELECT knowledge_base_id, notebook_commit, schema_version FROM notebook_heads ORDER BY knowledge_base_id'
          )
          .all() as HeadRow[];
      } finally {
        db.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  };

  try {
    await configureModelProvider(freshCore, freshTeam.administrator.session, provider);
    const freshWorkspaceId = ok(await callFresh('workspace.list', {})).items[0].workspace.id;

    // Control: read-only retrieval on a fresh root creates neither server/knowledge nor config/server.jsonc.
    const readOnly = ok(
      await callFresh('knowledge.retrieval', {
        workspaceId: freshWorkspaceId,
        query: 'harbor',
        sourceScope: 'server',
      })
    );
    expect(readOnly.selected).toEqual([]);
    expect(readOnly.notebookRevision).toBeNull();
    expect(existsSync(serverKnowledgeDir)).toBe(false);
    expect(existsSync(legacyServerConfigPath)).toBe(false);

    // User Memory through real Core HTTP operations on the same fresh root: list twice + first write without user.jsonc.
    const firstMemoryList = ok(await callFresh('memory.list', {}, freshTeam.owner));
    const secondMemoryList = ok(await callFresh('memory.list', {}, freshTeam.owner));
    expect(firstMemoryList.pages).toEqual([]);
    expect(secondMemoryList).toEqual(firstMemoryList);
    expect(existsSync(legacyUserConfigPath)).toBe(false);
    const createdMemory = ok(
      await callFresh(
        'memory.create',
        {
          baseRevision: firstMemoryList.notebookRevision,
          pageId: 'morning-tea',
          summary: 'Add morning tea note.',
          content: page('Morning Tea', 'Sencha in the morning.', {
            kind: 'user',
            userId: freshTeam.owner.userId,
          }),
        },
        freshTeam.owner
      )
    );
    expect(existsSync(legacyUserConfigPath)).toBe(false);

    // First Server write succeeds without config/server.jsonc and creates no Server config file.
    play(
      () => edit({ path: 'harbor.md', content: text('Harbor', 'The harbor bell rings at six.') }),
      () => finish('Add Harbor.')
    );
    const maintained = ok(await callFresh('knowledge.server.maintain', { instruction: 'Add.' }));
    const proposal = ok(
      await callFresh('knowledge.server.proposal.read', { proposalId: maintained.proposalId })
    );
    ok(
      await callFresh('knowledge.server.proposal.decide', {
        proposalId: maintained.proposalId,
        candidateRevision: proposal.candidateRevision,
        decision: 'accepted',
      })
    );
    expect(existsSync(legacyServerConfigPath)).toBe(false);

    // Restart Core on the same root and prove both the single Server Knowledge ID and single User Knowledge ID persist with no legacy files.
    await freshCore.stop();
    freshCore = null;
    const initialHeads = readHeads(serverDbPath);
    expect(initialHeads).toHaveLength(1);
    const originalHead = initialHeads[0]!;
    expect(originalHead.knowledge_base_id).toMatch(/^kb_/);

    const initialUserHeads = readHeads(ownerUserDbPath);
    expect(initialUserHeads).toHaveLength(1);
    const originalUserHead = initialUserHeads[0]!;
    expect(originalUserHead.knowledge_base_id).toMatch(/^kb_/);
    expect(originalUserHead.notebook_commit).toBe(createdMemory.notebookRevision);

    freshCore = await startCore({
      dataRoot: freshTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    const afterRestart = ok(
      await callFresh('knowledge.retrieval', {
        workspaceId: freshWorkspaceId,
        query: 'harbor',
        sourceScope: 'server',
      })
    );
    expect(afterRestart.selected.map(({ reference }: Any) => reference.objectId)).toEqual([
      'harbor',
    ]);
    expect(existsSync(legacyServerConfigPath)).toBe(false);

    const memoryListAfterRestart = ok(await callFresh('memory.list', {}, freshTeam.owner));
    expect(memoryListAfterRestart.notebookRevision).toBe(createdMemory.notebookRevision);
    expect(memoryListAfterRestart.pages.map((entry: Any) => entry.id)).toEqual(['morning-tea']);
    const memoryReadAfterRestart = ok(
      await callFresh('memory.read', { pageId: 'morning-tea' }, freshTeam.owner)
    );
    expect(memoryReadAfterRestart.page?.content).toContain('Sencha in the morning.');
    expect(existsSync(legacyUserConfigPath)).toBe(false);

    // Damage-class setup: remove committed head while Core is stopped; read and write must fail closed without minting a second ID.
    await freshCore.stop();
    freshCore = null;
    expect(readHeads(serverDbPath)).toEqual([originalHead]);
    expect(readHeads(ownerUserDbPath)).toEqual([originalUserHead]);

    const damageDb = new Database(serverDbPath);
    try {
      damageDb.pragma('foreign_keys = OFF');
      damageDb.prepare('DELETE FROM notebook_heads').run(); // write-time-exception: damage-class setup removing committed Server Knowledge head
      damageDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      damageDb.close();
    }

    freshCore = await startCore({
      dataRoot: freshTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    expect(
      await callFresh('knowledge.retrieval', {
        workspaceId: freshWorkspaceId,
        query: 'harbor',
        sourceScope: 'server',
      })
    ).toMatchObject({ status: 503, body: { code: 'recovery_required' } });
    expect(await callFresh('knowledge.server.maintain', { instruction: 'Retry.' })).toMatchObject({
      status: 503,
      body: { code: 'recovery_required' },
    });
    expect(existsSync(legacyServerConfigPath)).toBe(false);

    await freshCore.stop();
    freshCore = null;
    expect(readHeads()).toEqual([]);

    // Restore the exact saved head while Core is stopped and verify recovery keeps the single original ID.
    const restoreDb = new Database(serverDbPath);
    try {
      restoreDb
        .prepare(
          'INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version) VALUES (?, ?, ?)'
        )
        .run(
          originalHead.knowledge_base_id,
          originalHead.notebook_commit,
          originalHead.schema_version
        ); // write-time-exception: damage-class setup restoring committed Server Knowledge head
      restoreDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      restoreDb.close();
    }

    freshCore = await startCore({
      dataRoot: freshTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    const recoveredSearch = ok(
      await callFresh('knowledge.retrieval', {
        workspaceId: freshWorkspaceId,
        query: 'harbor',
        sourceScope: 'server',
      })
    );
    expect(recoveredSearch.selected.map(({ reference }: Any) => reference.objectId)).toEqual([
      'harbor',
    ]);
    expect(existsSync(legacyServerConfigPath)).toBe(false);

    await freshCore.stop();
    freshCore = null;
    expect(readHeads()).toEqual([originalHead]);
  } finally {
    if (freshCore) await freshCore.stop();
  }
});
