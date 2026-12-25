// openkit-test-platform: posix
// Faults between the Git notebook and the database, expired receipts and drafts: no public operation brings them about.
// The rules that a person meets are in user-memory-decision.contract.test.ts.
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { knowledgeProposalId, proposalVersionDigest } from '../knowledge/knowledge-records.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  createUserMemoryOperationImplementations,
  draftUserMemoryProposalAsync,
} from '../knowledge/user-memory-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { userNotebookStorageOperations } from '../storage-operations/knowledge.js';
import { CoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import * as fileWorkerClient from './file-worker-client.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { userDbPath, userMemoryRoot } from './fs-layout.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';

const RECOVERY = { code: 'recovery_required' };
const CONFLICT = { status: 409, code: 'conflict' };
const REQUEST_ID_CONFLICT = { status: 409, code: 'idempotency_key_conflict' };

function memoryPage(userId: string, title: string, body: string): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    `generated: ${JSON.stringify({ by: 'human:fixture', at: '2026-12-01T00:00:00.000Z' })}`,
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

const sha256 = (content: string) =>
  `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownFileWorker();
  while (fixtures.length > 0) await fixtures.pop()!.close();
});

/** The Memory of one person, with one published page `seed`. */
async function memoryOfOnePerson() {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  fixtures.push(fixture);
  addUserDatabase(fixture, userId);
  // Core opens and closes these files itself, and a second open connection would keep the WAL file.
  fixture.workspace.close();
  fixture.core.close();
  const { dataRoot } = fixture;
  const openMemory = () =>
    createUserMemoryOperationImplementations({
      dataRoot,
      runtimeConfig: createRuntimeConfigManager({ dataRoot }),
    });
  const context: AdmittedOperationContext = {
    kind: 'public',
    actor: { kind: 'local', userId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    scope: { kind: 'user' },
    modelRole: null,
    delivery: 'human',
    signal: new AbortController().signal,
  };
  const agent: ActorRef = { kind: 'agent', id: 'memory-agent', responsibleUserId: userId };
  const ops = openMemory();
  const seed = memoryPage(userId, 'Seed', 'Seed text.');
  const base = await ops['memory.create'](
    { requestId: randomUUID(), baseRevision: null, pageId: 'seed', content: seed, summary: 'Seed' },
    context
  );
  const draftInput = (changes: Record<string, string>, baseRevision = base.notebookRevision) => ({
    dataRoot,
    userId,
    caller: context.caller,
    requestId: randomUUID(),
    baseRevision,
    changes,
    summary: 'Draft of the agent',
    producer: agent,
  });
  return {
    userId,
    dataRoot,
    ops,
    openMemory,
    context,
    agent,
    seed,
    base,
    draftInput,
    /** An agent proposes one new page. */
    propose: (pageId: string, baseRevision = base.notebookRevision) =>
      draftUserMemoryProposalAsync(
        draftInput(
          { [`${pageId}.md`]: memoryPage(userId, pageId, `Text of ${pageId}.`) },
          baseRevision
        )
      ),
    pageText: async (pageId: string, from = ops) =>
      (await from['memory.read']({ pageId }, context)).page?.content ?? null,
    publishedRevision: async (from = ops) =>
      (await from['memory.list']({}, context)).notebookRevision,
    /** A direct connection, for arranging and inspecting rows only. */
    onRows: <T>(use: (db: Database.Database) => T): T => {
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        return use(db);
      } finally {
        db.close();
      }
    },
  };
}

type Memory = Awaited<ReturnType<typeof memoryOfOnePerson>>;
type Draft = Awaited<ReturnType<Memory['propose']>>;

function decisionOf(draft: Draft, decision: 'accepted' | 'rejected' | 'deferred') {
  return {
    proposalId: draft.proposalId,
    requestId: randomUUID(),
    decision,
    proposalDigest: draft.proposalDigest,
    baseRevision: draft.baseRevision,
    candidateRevision: draft.candidateRevision,
  };
}

/** A Memory in which the person accepted the page `cand` of an agent. */
async function memoryWithAcceptedPage() {
  const memory = await memoryOfOnePerson();
  const draft = await memory.propose('cand');
  const accept = decisionOf(draft, 'accepted');
  await memory.ops['memory.proposal.decide'](accept, memory.context);
  return { ...memory, draft, accept };
}

/** Changes a row that the database itself keeps unchangeable. */
function withoutTrigger(db: Database.Database, name: string, change: () => void) {
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?")
    .get(name) as { sql: string };
  db.exec(`DROP TRIGGER ${name}`);
  try {
    change();
  } finally {
    db.exec(sql);
  }
}

/** Makes one request look as if it was sent at `at`, more than seven days ago, with its receipt kept or pruned. */
function ageRequest(memory: Memory, requestId: string, at: string, receipt: 'kept' | 'pruned') {
  const expires = new Date(Date.parse(at) + 7 * 24 * 60 * 60 * 1000).toISOString();
  memory.onRows((db) => {
    db.prepare('UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id = ?').run(
      at,
      at,
      requestId
    );
    withoutTrigger(db, 'notebook_decisions_no_update', () => {
      db.prepare('UPDATE notebook_decisions SET decided_at = ? WHERE request_id = ?').run(
        at,
        requestId
      );
    });
    if (receipt === 'kept') {
      db.prepare(
        'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
      ).run(at, expires, requestId);
      return;
    }
    db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(requestId);
    db.prepare(
      `INSERT INTO receipt_prune_horizon (id, pruned_through_seq, pruned_through_ms, prune_generation)
       VALUES (1, 1, ?, 1)
       ON CONFLICT(id) DO UPDATE SET pruned_through_ms = MAX(pruned_through_ms, excluded.pruned_through_ms)`
    ).run(Date.parse(expires));
  });
}

describe('A decision about a Memory Proposal', () => {
  it.each([
    ['accepted', 'rejected'],
    ['rejected', 'accepted'],
  ] as const)('stands once when "%s" and "%s" arrive together', async (first, second) => {
    const memory = await memoryOfOnePerson();
    const { ops, context, onRows } = memory;
    const draft = await memory.propose('proposed');

    const answers = await Promise.allSettled([
      ops['memory.proposal.decide'](decisionOf(draft, first), context),
      ops['memory.proposal.decide'](decisionOf(draft, second), context),
    ]);
    const stood = answers.flatMap((answer) =>
      answer.status === 'fulfilled' ? [answer.value] : []
    );
    const refused = answers.flatMap((answer) =>
      answer.status === 'rejected' ? [answer.reason] : []
    );
    expect(stood).toHaveLength(1);
    expect(refused).toEqual([expect.objectContaining(CONFLICT)]);

    const { status, review } = stood[0]!;
    expect(
      onRows((db) =>
        db
          .prepare(
            `SELECT summary, created_at, occurred_at FROM audit_events
             WHERE action = 'knowledge.proposal.decide' AND resource = ?`
          )
          .all(`knowledge-proposal:${draft.proposalId}`)
      )
    ).toEqual([
      {
        summary: `User Memory Proposal ${status}.`,
        created_at: review.decidedAt,
        occurred_at: review.decidedAt,
      },
    ]);
    expect(await memory.publishedRevision()).toBe(
      status === 'accepted' ? draft.candidateRevision : memory.base.notebookRevision
    );
    expect((await memory.pageText('proposed')) !== null).toBe(status === 'accepted');
  });

  it('does not take the request id of the draft', async () => {
    const memory = await memoryOfOnePerson();
    const input = memory.draftInput({ 'p.md': memoryPage(memory.userId, 'P', 'Proposed.') });
    const draft = await draftUserMemoryProposalAsync(input);
    await expect(
      memory.ops['memory.proposal.decide'](
        { ...decisionOf(draft, 'accepted'), requestId: input.requestId },
        memory.context
      )
    ).rejects.toMatchObject(CONFLICT);
    expect(await memory.publishedRevision()).toBe(memory.base.notebookRevision);
  });

  it('changes nothing when the page changed since the draft, and the Proposal stays open', async () => {
    const memory = await memoryOfOnePerson();
    const { ops, context, userId } = memory;
    const draft = await draftUserMemoryProposalAsync(
      memory.draftInput({ 'seed.md': memoryPage(userId, 'Seed', 'Text of the agent.') })
    );
    const moved = await ops['memory.update'](
      {
        requestId: randomUUID(),
        baseRevision: memory.base.notebookRevision,
        pageId: 'seed',
        content: memoryPage(userId, 'Seed', 'Text of the person.'),
        summary: 'Edit',
      },
      context
    );
    await expect(
      ops['memory.proposal.decide'](decisionOf(draft, 'accepted'), context)
    ).rejects.toMatchObject(CONFLICT);
    expect(await memory.publishedRevision()).toBe(moved.notebookRevision);
    expect(
      (await ops['memory.proposal.decide'](decisionOf(draft, 'rejected'), context)).status
    ).toBe('rejected');
  });
});

describe('A failure while a Memory Proposal is accepted', () => {
  it('changes nothing when Git cannot be made safe on disk', async () => {
    const memory = await memoryOfOnePerson();
    const accept = decisionOf(await memory.propose('fault'), 'accepted');
    const sync = vi
      .spyOn(fileWorkerClient, 'fileWorkerSyncTree')
      .mockRejectedValueOnce(new fileWorkerClient.FileWorkerError('io_error', 'Sync fault'));
    await expect(
      memory.ops['memory.proposal.decide'](accept, memory.context)
    ).rejects.toBeDefined();
    expect(sync).toHaveBeenCalled();
    expect(await memory.publishedRevision()).toBe(memory.base.notebookRevision);
    expect(await memory.pageText('fault')).toBeNull();
    expect((await memory.ops['memory.proposal.decide'](accept, memory.context)).status).toBe(
      'accepted'
    );
  });

  it.each([
    ['the published revision', 'UPDATE ON notebook_heads'],
    ['the decision', 'INSERT ON notebook_decisions'],
    [
      'the Audit of the publication',
      "INSERT ON audit_events WHEN NEW.action = 'knowledge.notebook.admit'",
    ],
    [
      'the Audit of the decision',
      "INSERT ON audit_events WHEN NEW.action = 'knowledge.proposal.decide'",
    ],
    ['the receipt', 'INSERT ON idempotency_requests'],
  ])('changes nothing when %s cannot be written', async (_what, write) => {
    const memory = await memoryOfOnePerson();
    const { ops, context, onRows } = memory;
    const draft = await memory.propose('fault');
    const accept = decisionOf(draft, 'accepted');
    onRows((db) =>
      db.exec(`CREATE TRIGGER fault BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'fault'); END`)
    );
    await expect(ops['memory.proposal.decide'](accept, context)).rejects.toBeDefined();
    onRows((db) => db.exec('DROP TRIGGER fault'));

    expect(await memory.publishedRevision()).toBe(memory.base.notebookRevision);
    expect(await memory.pageText('fault')).toBeNull();
    expect(
      onRows((db) =>
        db.prepare('SELECT * FROM notebook_decisions WHERE proposal_id = ?').all(draft.proposalId)
      )
    ).toEqual([]);
    expect((await ops['memory.proposal.decide'](accept, context)).status).toBe('accepted');
  });

  it('keeps the decision when only its answer was lost', async () => {
    const memory = await memoryOfOnePerson();
    const { context } = memory;
    const draft = await memory.propose('fault');
    const accept = decisionOf(draft, 'accepted');
    const write = CoreStorageClient.prototype.write;
    let lost = false;
    vi.spyOn(CoreStorageClient.prototype, 'write').mockImplementation(async function (
      this: CoreStorageClient,
      target,
      operation,
      payload,
      options
    ) {
      const answer = await write.call(this, target, operation, payload, options);
      if (!lost && operation.op === userNotebookStorageOperations.ops.decideProposal.op) {
        lost = true;
        throw new Error('The answer was lost after the commit.');
      }
      return answer;
    });
    await expect(memory.ops['memory.proposal.decide'](accept, context)).rejects.toThrow(
      'The answer was lost after the commit.'
    );
    vi.restoreAllMocks();
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();

    const reopened = memory.openMemory();
    expect(await memory.pageText('fault', reopened)).toContain('Text of fault.');
    expect(await memory.publishedRevision(reopened)).toBe(draft.candidateRevision);
    const { decided_at } = memory.onRows((db) =>
      db.prepare('SELECT decided_at FROM notebook_decisions').get()
    ) as { decided_at: string };
    expect(await reopened['memory.proposal.decide'](accept, context)).toMatchObject({
      status: 'accepted',
      review: { decidedAt: decided_at },
      application: { notebookRevision: draft.candidateRevision },
    });
  });

  it('keeps the decision when the published Git reference cannot follow', async () => {
    const memory = await memoryOfOnePerson();
    const accept = decisionOf(await memory.propose('fault'), 'accepted');
    const follow = vi
      .spyOn(KnowledgeNotebook.prototype, 'syncPublishedRefAsync')
      .mockRejectedValueOnce(new Error('The reference cannot be written.'));
    const accepted = await memory.ops['memory.proposal.decide'](accept, memory.context);
    expect(follow).toHaveBeenCalled();
    expect(accepted.status).toBe('accepted');
    expect(await memory.pageText('fault')).toContain('Text of fault.');
    expect(await memory.ops['memory.proposal.decide'](accept, memory.context)).toEqual(accepted);
  });
});

describe('A Memory request that is sent again after its receipt expired', () => {
  it.each(['kept', 'pruned'] as const)(
    'gets its first answer and changes nothing, with the receipt %s',
    async (receipt) => {
      const memory = await memoryOfOnePerson();
      const { ops, context, userId } = memory;
      const taken = await memory.propose('taken');
      const defer = decisionOf(taken, 'deferred');
      const accept = decisionOf(taken, 'accepted');
      const deferred = await ops['memory.proposal.decide'](defer, context);
      const accepted = await ops['memory.proposal.decide'](accept, context);
      const reject = decisionOf(
        await memory.propose('refused', taken.candidateRevision),
        'rejected'
      );
      const rejected = await ops['memory.proposal.decide'](reject, context);
      const edit = {
        requestId: randomUUID(),
        baseRevision: taken.candidateRevision,
        pageId: 'seed',
        content: memoryPage(userId, 'Seed', 'A later edit.'),
        summary: 'Later edit',
      };
      const edited = await ops['memory.update'](edit, context);

      const [deferredAt, acceptedAt, rejectedAt, editedAt] = [20, 21, 22, 23].map(
        (day) => `2019-12-${day}T00:00:00.000Z`
      ) as [string, string, string, string];
      ageRequest(memory, defer.requestId, deferredAt, receipt);
      ageRequest(memory, accept.requestId, acceptedAt, receipt);
      ageRequest(memory, reject.requestId, rejectedAt, receipt);
      ageRequest(memory, edit.requestId, editedAt, receipt);
      const auditCount = () =>
        memory.onRows((db) => db.prepare('SELECT COUNT(*) FROM audit_events').pluck().get());
      const before = auditCount();

      for (const [request, answer, decidedAt, other] of [
        [defer, deferred, deferredAt, 'rejected'],
        [accept, accepted, acceptedAt, 'rejected'],
        [reject, rejected, rejectedAt, 'accepted'],
      ] as const) {
        expect(await ops['memory.proposal.decide'](request, context)).toEqual({
          ...answer,
          review: { ...answer.review, decidedAt },
        });
        await expect(
          ops['memory.proposal.decide']({ ...request, decision: other }, context)
        ).rejects.toMatchObject(REQUEST_ID_CONFLICT);
      }
      expect(await ops['memory.update'](edit, context)).toEqual(edited);
      await expect(
        ops['memory.update']({ ...edit, summary: 'Another summary' }, context)
      ).rejects.toMatchObject(REQUEST_ID_CONFLICT);

      expect(await memory.publishedRevision()).toBe(edited.notebookRevision);
      expect(auditCount()).toBe(before);
    }
  );
});

describe('A damaged record of an accepted Memory Proposal', () => {
  it('asks for recovery when the receipt is gone before its time, and another request does not decide again', async () => {
    const { ops, context, accept, onRows } = await memoryWithAcceptedPage();
    onRows((db) =>
      db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(accept.requestId)
    );
    await expect(ops['memory.proposal.decide'](accept, context)).rejects.toMatchObject(RECOVERY);
    await expect(
      ops['memory.proposal.decide']({ ...accept, decision: 'rejected' }, context)
    ).rejects.toMatchObject(RECOVERY);
    await expect(
      ops['memory.proposal.decide'](
        { ...accept, requestId: randomUUID(), decision: 'rejected' },
        context
      )
    ).rejects.toMatchObject(CONFLICT);
  });

  it('closes the Memory when the Audit of the published revision is gone', async () => {
    const { ops, context, accept, onRows } = await memoryWithAcceptedPage();
    onRows((db) =>
      db
        .prepare(
          "DELETE FROM audit_events WHERE request_id = ? AND action = 'knowledge.notebook.admit'"
        )
        .run(accept.requestId)
    );
    await expect(ops['memory.read']({ pageId: 'cand' }, context)).rejects.toMatchObject(RECOVERY);
    for (const request of [
      accept,
      { ...accept, decision: 'rejected' as const },
      { ...accept, requestId: randomUUID(), decision: 'rejected' as const },
    ]) {
      await expect(ops['memory.proposal.decide'](request, context)).rejects.toMatchObject(RECOVERY);
    }
  });

  it('asks for recovery when the time of the decision differs from its Audit', async () => {
    const { ops, context, accept, onRows } = await memoryWithAcceptedPage();
    onRows((db) =>
      withoutTrigger(db, 'notebook_decisions_no_update', () => {
        db.prepare('UPDATE notebook_decisions SET decided_at = ?').run('2025-01-01T00:00:00.000Z');
      })
    );
    for (const request of [
      accept,
      { ...accept, decision: 'rejected' as const },
      { ...accept, requestId: randomUUID(), decision: 'rejected' as const },
    ]) {
      await expect(ops['memory.proposal.decide'](request, context)).rejects.toMatchObject(RECOVERY);
    }
  });

  it.each(['kept', 'pruned'] as const)(
    'asks for recovery when the revision of the Proposal is damaged, also after the receipt expired (%s)',
    async (receipt) => {
      const memory = await memoryWithAcceptedPage();
      const { ops, context, draft, accept } = memory;
      memory.onRows((db) =>
        withoutTrigger(db, 'notebook_proposals_no_update', () => {
          db.prepare('UPDATE notebook_proposals SET proposed_revision = ?').run('f'.repeat(64));
        })
      );
      ageRequest(memory, accept.requestId, '2019-12-25T00:00:00.000Z', receipt);
      await expect(
        ops['memory.proposal.read']({ proposalId: draft.proposalId, offset: 0 }, context)
      ).rejects.toMatchObject(RECOVERY);
      await expect(
        ops['memory.proposal.decide']({ ...accept, decision: 'rejected' }, context)
      ).rejects.toMatchObject(RECOVERY);
    }
  );

  it('asks for recovery when the published revision went back behind the accepted one', async () => {
    const { ops, context, base, draft, accept, onRows } = await memoryWithAcceptedPage();
    onRows((db) =>
      db.prepare('UPDATE notebook_heads SET notebook_commit = ?').run(base.notebookRevision)
    );
    await expect(
      ops['memory.proposal.read']({ proposalId: draft.proposalId, offset: 0 }, context)
    ).rejects.toMatchObject(RECOVERY);
    await expect(ops['memory.proposal.decide'](accept, context)).rejects.toMatchObject(RECOVERY);
  });

  it('knows no Proposal that only Git holds', async () => {
    const { userId, dataRoot, ops, context, agent, base, onRows, pageText } =
      await memoryOfOnePerson();
    const knowledgeBaseId = onRows((db) =>
      db.prepare('SELECT knowledge_base_id FROM notebook_heads').pluck().get()
    ) as string;
    const requestId = randomUUID();
    const proposalId = knowledgeProposalId(
      { kind: 'user', userId },
      knowledgeBaseId,
      agent,
      requestId
    );
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(userMemoryRoot(dataRoot, userId), 'notebook.git'),
      selectedRevision: base.notebookRevision,
    });
    const content = memoryPage(userId, 'Orphan', 'Orphan text.');
    const proposedRevision = await notebook.prepareAsync({
      baseRevision: base.notebookRevision,
      changes: { 'orphan.md': content },
      metadata: {
        summary: 'Orphan',
        producer: agent,
        authority: { kind: 'proposal', proposalId },
        changeRequest: { requestId, inputDigest: sha256(content) },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await notebook.syncProposalRefAsync({ proposalId, versionNumber: 1, proposedRevision });

    expect(await pageText('orphan')).toBeNull();
    await expect(
      ops['memory.proposal.read']({ proposalId, offset: 0 }, context)
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      ops['memory.proposal.decide'](
        {
          proposalId,
          requestId: randomUUID(),
          decision: 'accepted',
          proposalDigest: proposalVersionDigest({
            proposalId,
            versionNumber: 1,
            baseRevision: base.notebookRevision,
            proposedRevision,
          }),
          baseRevision: base.notebookRevision,
          candidateRevision: proposedRevision,
        },
        context
      )
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('A draft of a Memory Proposal', () => {
  it('holds only the pages that differ, and is refused when none does', async () => {
    const memory = await memoryOfOnePerson();
    await expect(
      draftUserMemoryProposalAsync(memory.draftInput({ 'seed.md': memory.seed }))
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const draft = await draftUserMemoryProposalAsync(
      memory.draftInput({
        'seed.md': memory.seed,
        'added.md': memoryPage(memory.userId, 'Added', 'Added text.'),
      })
    );
    expect(
      (
        await memory.ops['memory.proposal.read'](
          { proposalId: draft.proposalId, offset: 0 },
          memory.context
        )
      ).paths
    ).toEqual(['added.md']);
  });

  it('is the same Proposal when it is sent again, and a conflict when it says something else', async () => {
    const { userId, draftInput } = await memoryOfOnePerson();
    const input = draftInput({ 'added.md': memoryPage(userId, 'Added', 'Added text.') });
    const draft = await draftUserMemoryProposalAsync(input);
    expect(await draftUserMemoryProposalAsync(input)).toEqual(draft);
    for (const changed of [
      { summary: 'Another summary' },
      { changes: { 'added.md': memoryPage(userId, 'Added', 'Another text.') } },
      { createdAt: '2020-01-01T00:00:00.000Z' },
    ]) {
      await expect(draftUserMemoryProposalAsync({ ...input, ...changed })).rejects.toMatchObject(
        REQUEST_ID_CONFLICT
      );
    }
  });

  it('is refused when a page has an unknown type', async () => {
    const { userId, draftInput } = await memoryOfOnePerson();
    const content = memoryPage(userId, 'Bad', 'Text.').replace(
      '"KnowledgePage"',
      '"UndefinedType"'
    );
    await expect(
      draftUserMemoryProposalAsync(draftInput({ 'bad.md': content }))
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
