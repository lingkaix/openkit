// openkit-test-platform: posix
// Internal fault-injection and draft-owner suite for CR-MEMORY-DECISION-1222 (V-9 companion to user-memory-decision.contract.test.ts).
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ActorRef,
  allocateEntityId,
  deriveEntityId,
  formatReferenceUri,
} from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { knowledgeProposalId } from '../knowledge/knowledge-records.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  createUserMemoryOperationImplementations,
  draftUserMemoryProposalAsync,
  listUserMemoryProposalsAsync,
} from '../knowledge/user-memory-service.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import {
  knowledgeStorageBundles,
  userMemoryStorageOperations,
} from '../storage-operations/knowledge.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  executeRegisteredStorageWrite,
} from './core-write-operation-table.js';
import * as fileWorkerClient from './file-worker-client.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { userDbPath, userMemoryRoot } from './fs-layout.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { userTarget } from './workspace-target.js';

function makeUserMemoryPage(userId: string, title: string, body: string): string {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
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

function makeWorkspacePage(title: string, body: string, workspaceId: string): string {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    `generated: ${JSON.stringify({ by: 'human:fixture', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeUserContext(userId: string): AdmittedOperationContext {
  const actor: Actor = { kind: 'local', userId };
  const actorRef: ActorRef = { kind: 'user', id: userId };
  return {
    kind: 'public',
    actor,
    actorRef,
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    delivery: 'human',
    requestId: randomUUID(),
    signal: new AbortController().signal,
  };
}

function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

function ageCommittedDecisionPastSevenDays(input: {
  readonly dbPath: string;
  readonly userId: string;
  readonly proposalId: string;
  readonly requestId: string;
  readonly prune: boolean;
  readonly oldCreated?: string;
  readonly oldExpires?: string;
  readonly updateHead?: boolean;
}) {
  const oldCreated = input.oldCreated ?? '2019-12-25T00:00:00.000Z';
  const oldExpires = input.oldExpires ?? '2020-01-01T00:00:00.000Z';
  const db = new Database(input.dbPath);
  try {
    db.prepare('UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id = ?').run(
      oldCreated,
      oldCreated,
      input.requestId
    );
    const propRow = db
      .prepare('SELECT reviews_json, updated_at FROM user_memory_proposals WHERE proposal_id = ?')
      .get(input.proposalId) as { reviews_json: string; updated_at: string };
    const reviews = JSON.parse(propRow.reviews_json) as Array<Record<string, unknown>>;
    let latestTime = propRow.updated_at;
    for (let i = 0; i < reviews.length; i += 1) {
      if (reviews[i]!.requestId === input.requestId) {
        reviews[i]!.decidedAt = oldCreated;
        if (i === reviews.length - 1) latestTime = oldCreated;
      }
    }
    db.prepare(
      'UPDATE user_memory_proposals SET reviews_json = ?, updated_at = ? WHERE proposal_id = ?'
    ).run(JSON.stringify(reviews), latestTime, input.proposalId);
    if (input.updateHead) {
      db.prepare('UPDATE user_memory_heads SET updated_at = ? WHERE user_id = ?').run(
        oldCreated,
        input.userId
      );
    }
    if (input.prune) {
      db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(input.requestId);
      db.prepare(
        `INSERT INTO receipt_prune_horizon (id, pruned_through_seq, pruned_through_ms, prune_generation)
         VALUES (1, 1, ?, 1)
         ON CONFLICT(id) DO UPDATE SET pruned_through_ms = MAX(pruned_through_ms, excluded.pruned_through_ms)`
      ).run(Date.parse(oldExpires));
    } else {
      db.prepare(
        'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
      ).run(oldCreated, oldExpires, input.requestId);
    }
  } finally {
    db.close();
  }
}

describe('CR-MEMORY-DECISION-1222 internal: User Memory final decision, head, draft owner and fault-injection', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await shutdownFileWorker();
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  function setupUserMemory() {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, userId);
    // Close unused direct Core/Workspace handles immediately so worker clean shutdown never contends on WAL.
    fixture.workspace.close();
    fixture.core.close();
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeUserContext(userId);
    return { userId, fixture, dataRoot, runtimeConfig, ops, ctx };
  }

  it('Row 1 (Terminal uniqueness): concurrent accept/reject in both orders yield one terminal Audit, only accept advances head, and stale/contrary/reused draft requests refuse with conflict', async () => {
    for (const first of ['accepted', 'rejected'] as const) {
      const { userId, dataRoot, ops, ctx } = setupUserMemory();
      const base = await ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'pref',
          content: makeUserMemoryPage(userId, 'Pref', 'Initial preference.'),
          summary: 'Seed preference',
        },
        ctx
      );
      const draftReqId = randomUUID();
      const drafted = await draftUserMemoryProposalAsync({
        dataRoot,
        userId,
        caller: ctx.caller,
        requestId: draftReqId,
        baseRevision: base.notebookRevision,
        changes: { 'proposed.md': makeUserMemoryPage(userId, 'Proposed', 'Candidate body.') },
        summary: 'Propose candidate',
        producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
      });

      // Reusing draftRequestId as decide requestId MUST be refused with conflict.
      await expect(
        ops['memory.proposal.decide'](
          {
            proposalId: drafted.proposalId,
            requestId: draftReqId,
            decision: first,
            proposalDigest: drafted.proposalDigest,
            baseRevision: drafted.baseRevision,
            candidateRevision: drafted.candidateRevision,
          },
          ctx
        )
      ).rejects.toMatchObject({ status: 409, code: 'conflict' });

      const second = first === 'accepted' ? 'rejected' : 'accepted';
      const reqFirst = randomUUID();
      const reqSecond = randomUUID();
      const [resA, resB] = await Promise.allSettled([
        ops['memory.proposal.decide'](
          {
            proposalId: drafted.proposalId,
            requestId: reqFirst,
            decision: first,
            proposalDigest: drafted.proposalDigest,
            baseRevision: drafted.baseRevision,
            candidateRevision: drafted.candidateRevision,
          },
          ctx
        ),
        ops['memory.proposal.decide'](
          {
            proposalId: drafted.proposalId,
            requestId: reqSecond,
            decision: second,
            proposalDigest: drafted.proposalDigest,
            baseRevision: drafted.baseRevision,
            candidateRevision: drafted.candidateRevision,
          },
          ctx
        ),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
      const rejected = [resA, resB].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ status: 409, code: 'conflict' });
      const winner = fulfilled[0]!.value;

      // Direct registered storage call after terminal decision MUST also refuse with conflict.
      await expect(
        getCoreStorageClient(dataRoot).write(
          userTarget(dataRoot, userId),
          userMemoryStorageOperations.ops.proposalDecideCommit,
          {
            userId,
            caller: ctx.caller,
            requestId: randomUUID(),
            actor: { kind: 'user', id: userId },
            proposalId: drafted.proposalId,
            decision: winner.status === 'accepted' ? 'rejected' : 'accepted',
            proposalDigest: drafted.proposalDigest,
            baseRevision: drafted.baseRevision,
            candidateRevision: drafted.candidateRevision,
          }
        )
      ).rejects.toMatchObject({ code: 'conflict' });

      // Check SQLite: exactly ONE decision Audit, and head advances ONLY when winner === accepted.
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        const decideAudits = db
          .prepare(
            `SELECT request_id, summary, created_at, occurred_at FROM audit_events
             WHERE workspace_id IS NULL AND action = 'knowledge.proposal.decide' AND resource = ?`
          )
          .all(`knowledge-proposal:${drafted.proposalId}`) as Array<{
          request_id: string;
          summary: string;
          created_at: string;
          occurred_at: string;
        }>;
        expect(decideAudits).toHaveLength(1);
        expect(decideAudits[0]!.summary).toBe(`User Memory Proposal ${winner.status}.`);
        expect(decideAudits[0]!.occurred_at).toBe(winner.review.decidedAt);
        expect(decideAudits[0]!.created_at).toBe(winner.review.decidedAt);

        const receipt = db
          .prepare('SELECT created_at FROM idempotency_requests WHERE request_id = ?')
          .get(winner.review.requestId) as { created_at: string };
        expect(receipt.created_at).toBe(winner.review.decidedAt);

        const headRow = db
          .prepare('SELECT notebook_commit FROM user_memory_heads WHERE user_id = ?')
          .get(userId) as { notebook_commit: string };
        if (winner.status === 'accepted') {
          expect(headRow.notebook_commit).toBe(drafted.candidateRevision);
          expect((await ops['memory.read']({ pageId: 'proposed' }, ctx)).page?.content).toContain(
            'Candidate body.'
          );
        } else {
          expect(headRow.notebook_commit).toBe(base.notebookRevision);
          expect((await ops['memory.read']({ pageId: 'proposed' }, ctx)).page).toBeNull();
        }
      } finally {
        db.close();
      }
    }

    // Stale base on accept with fresh key has zero effect and leaves Proposal pending.
    const { userId, dataRoot, ops, ctx } = setupUserMemory();
    const base = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'p1',
        content: makeUserMemoryPage(userId, 'P1', 'v1'),
        summary: 'Init',
      },
      ctx
    );
    const drafted = await draftUserMemoryProposalAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: base.notebookRevision,
      changes: { 'p2.md': makeUserMemoryPage(userId, 'P2', 'proposed') },
      summary: 'Draft p2',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
    });
    const moved = await ops['memory.update'](
      {
        requestId: randomUUID(),
        baseRevision: base.notebookRevision,
        pageId: 'p1',
        content: makeUserMemoryPage(userId, 'P1', 'v2'),
        summary: 'Move head',
      },
      ctx
    );
    await expect(
      ops['memory.proposal.decide'](
        {
          proposalId: drafted.proposalId,
          requestId: randomUUID(),
          decision: 'accepted',
          proposalDigest: drafted.proposalDigest,
          baseRevision: drafted.baseRevision,
          candidateRevision: drafted.candidateRevision,
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect((await ops['memory.list']({}, ctx)).notebookRevision).toBe(moved.notebookRevision);
    const listed = await listUserMemoryProposalsAsync({ dataRoot, userId, caller: ctx.caller });
    expect(listed.proposals[0]!.status).toBe('pending');
  });

  it('Row 2 (Crash points never split a decision): faults at Git sync, Proposal update, head update, admit/decide Audit, receipt, lost reply, ref update, and Review file write all recover cleanly without a Review file', async () => {
    const { userId, dataRoot, ops, ctx } = setupUserMemory();
    const base = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'base',
        content: makeUserMemoryPage(userId, 'Base', 'Base content.'),
        summary: 'Seed base',
      },
      ctx
    );
    const drafted = await draftUserMemoryProposalAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: base.notebookRevision,
      changes: { 'fault.md': makeUserMemoryPage(userId, 'Fault', 'Fault-tolerant memory.') },
      summary: 'Propose fault page',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
    });
    const decideInput = {
      proposalId: drafted.proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: drafted.proposalDigest,
      baseRevision: drafted.baseRevision,
      candidateRevision: drafted.candidateRevision,
    };

    // Cut 1: Failure at Git sync before SQLite write leaves Proposal pending & head intact.
    const origSync = fileWorkerClient.fileWorkerSyncTree;
    let trippedSync = false;
    const syncSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerSyncTree')
      .mockImplementation((targetPath, signal) => {
        if (!trippedSync) {
          trippedSync = true;
          return Promise.reject(new fileWorkerClient.FileWorkerError('io_error', 'Sync fault'));
        }
        return origSync(targetPath, signal);
      });
    await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toBeDefined();
    syncSpy.mockRestore();
    expect(trippedSync).toBe(true);
    expect((await ops['memory.read']({ pageId: 'fault' }, ctx)).page).toBeNull();
    expect(
      (await listUserMemoryProposalsAsync({ dataRoot, userId, caller: ctx.caller })).proposals[0]!
        .status
    ).toBe('pending');

    // Cuts 2-5: Fault inside SQLite transaction at each table write (user_memory_heads,
    // user_memory_proposals, audit_events admit, audit_events decide, idempotency_requests)
    // rolls back the ENTIRE transaction cleanly.
    const triggerCuts: ReadonlyArray<{ readonly name: string; readonly sql: string }> = [
      {
        name: 'abort_head_update',
        sql: `CREATE TRIGGER abort_head_update BEFORE UPDATE ON user_memory_heads
              BEGIN SELECT RAISE(ABORT, 'inject-head-fault'); END`,
      },
      {
        name: 'abort_proposal_update',
        sql: `CREATE TRIGGER abort_proposal_update BEFORE UPDATE ON user_memory_proposals
              BEGIN SELECT RAISE(ABORT, 'inject-proposal-fault'); END`,
      },
      {
        name: 'abort_admit_audit',
        sql: `CREATE TRIGGER abort_admit_audit BEFORE INSERT ON audit_events
              WHEN NEW.action = 'knowledge.notebook.admit'
              BEGIN SELECT RAISE(ABORT, 'inject-admit-audit-fault'); END`,
      },
      {
        name: 'abort_decide_audit',
        sql: `CREATE TRIGGER abort_decide_audit BEFORE INSERT ON audit_events
              WHEN NEW.action = 'knowledge.proposal.decide'
              BEGIN SELECT RAISE(ABORT, 'inject-decide-audit-fault'); END`,
      },
      {
        name: 'abort_receipt_insert',
        sql: `CREATE TRIGGER abort_receipt_insert BEFORE INSERT ON idempotency_requests
              BEGIN SELECT RAISE(ABORT, 'inject-receipt-fault'); END`,
      },
    ];
    for (const cut of triggerCuts) {
      await shutdownAllCoreStorageClients();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        db.exec(cut.sql);
      } finally {
        db.close();
      }
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toBeDefined();
      await shutdownAllCoreStorageClients();
      const cleanDb = new Database(userDbPath(dataRoot, userId));
      try {
        cleanDb.exec(`DROP TRIGGER IF EXISTS ${cut.name}`);
      } finally {
        cleanDb.close();
      }
      expect((await ops['memory.read']({ pageId: 'fault' }, ctx)).page).toBeNull();
      const listAfterAbort = await listUserMemoryProposalsAsync({
        dataRoot,
        userId,
        caller: ctx.caller,
      });
      expect(listAfterAbort.headRevision).toBe(base.notebookRevision);
      expect(listAfterAbort.proposals[0]!.status).toBe('pending');
      expect(listAfterAbort.proposals[0]!.reviews).toEqual([]);
    }

    // Cut 6: Commit succeeds in SQLite, then reply is lost before syncPublishedRefAsync and
    // before reviews/<proposalId>.json is ever written.
    const origWrite = CoreStorageClient.prototype.write;
    let lostReply = false;
    const lostReplySpy = vi
      .spyOn(CoreStorageClient.prototype, 'write')
      .mockImplementation(async function (this: CoreStorageClient, target, op, payload, options) {
        const res = await origWrite.call(this, target, op, payload, options);
        if (!lostReply && op.op === 'knowledge.memory.proposal-decide-commit') {
          lostReply = true;
          throw new Error('Simulated lost commit reply after SQLite commit');
        }
        return res;
      });
    await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toThrow(
      /Simulated lost commit reply/
    );
    lostReplySpy.mockRestore();
    expect(lostReply).toBe(true);

    const memoryRoot = userMemoryRoot(dataRoot, userId);
    const reviewFilePath = join(memoryRoot, 'reviews', `${drafted.proposalId}.json`);
    expect(existsSync(reviewFilePath)).toBe(false);

    // Reopen fresh clients & file worker: refs/heads/published is still behind AND no Review file exists.
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();
    const reopenedOps = createUserMemoryOperationImplementations({
      dataRoot,
      runtimeConfig: createRuntimeConfigManager({ dataRoot }),
    });
    expect((await reopenedOps['memory.read']({ pageId: 'fault' }, ctx)).page?.content).toContain(
      'Fault-tolerant memory.'
    );
    const previewAfterCrash = await reopenedOps['memory.proposal.read'](
      { proposalId: drafted.proposalId, offset: 0 },
      ctx
    );
    expect(previewAfterCrash.candidateRevision).toBe(drafted.candidateRevision);
    const listAfterCrash = await listUserMemoryProposalsAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
    });
    expect(listAfterCrash.headRevision).toBe(drafted.candidateRevision);
    expect(listAfterCrash.proposals[0]!.status).toBe('accepted');
    const committedReview = listAfterCrash.proposals[0]!.reviews[0]!;
    expect(committedReview.decidedAt).not.toBe('1970-01-01T00:00:00.000Z');

    // Exact resend after crash returns the exact original committed Review & application even with no Review file.
    const replayed = await reopenedOps['memory.proposal.decide'](decideInput, ctx);
    expect(replayed.status).toBe('accepted');
    expect(replayed.review).toEqual(committedReview);
    expect(replayed.application?.notebookRevision).toBe(drafted.candidateRevision);
    expect(existsSync(reviewFilePath)).toBe(false);

    // Cut 7: Failure of BOTH syncPublishedRefAsync and Review file write after SQLite commit
    // still returns 200 with exact committed facts.
    const drafted2 = await draftUserMemoryProposalAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: drafted.candidateRevision,
      changes: { 'fault2.md': makeUserMemoryPage(userId, 'Fault2', 'Second page.') },
      summary: 'Propose second page',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
    });
    const refSpy = vi
      .spyOn(KnowledgeNotebook.prototype, 'syncPublishedRefAsync')
      .mockRejectedValueOnce(new Error('Simulated ref update failure'));
    const origAtomic = fileWorkerClient.fileWorkerWriteAtomic;
    const fileSpy = vi
      .spyOn(fileWorkerClient, 'fileWorkerWriteAtomic')
      .mockImplementation((path, bytes, options) => {
        if (path.endsWith(`${drafted2.proposalId}.json`)) {
          return Promise.reject(new fileWorkerClient.FileWorkerError('io_error', 'Review IO fail'));
        }
        return origAtomic(path, bytes, options);
      });
    const accept2Input = {
      proposalId: drafted2.proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: drafted2.proposalDigest,
      baseRevision: drafted2.baseRevision,
      candidateRevision: drafted2.candidateRevision,
    };
    const accepted2 = await reopenedOps['memory.proposal.decide'](accept2Input, ctx);
    refSpy.mockRestore();
    fileSpy.mockRestore();
    expect(accepted2.status).toBe('accepted');
    expect(existsSync(join(memoryRoot, 'reviews', `${drafted2.proposalId}.json`))).toBe(false);
    expect((await reopenedOps['memory.read']({ pageId: 'fault2' }, ctx)).page?.content).toContain(
      'Second page.'
    );
    expect(await reopenedOps['memory.proposal.decide'](accept2Input, ctx)).toEqual(accepted2);
  });

  it('Row 3 (Replay past 7 days — retained AND pruned — never mutates history or rolls back head, including deferred->accepted, direct publish, real fake-timer advance, and Workspace proposalReviewCommit)', async () => {
    const { userId, dataRoot, ops, ctx } = setupUserMemory();
    const base = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'journal',
        content: makeUserMemoryPage(userId, 'Journal', 'v1'),
        summary: 'Init journal',
      },
      ctx
    );

    // 1. Deferred -> then Accepted on Proposal 1; Rejected on Proposal 2; plus later edit moving head forward.
    const prop1 = await draftUserMemoryProposalAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: base.notebookRevision,
      changes: { 'p1.md': makeUserMemoryPage(userId, 'P1', 'Accepted proposal content.') },
      summary: 'Proposal one',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
    });
    const deferInput = {
      proposalId: prop1.proposalId,
      requestId: randomUUID(),
      decision: 'deferred' as const,
      proposalDigest: prop1.proposalDigest,
      baseRevision: prop1.baseRevision,
      candidateRevision: prop1.candidateRevision,
    };
    const deferred = await ops['memory.proposal.decide'](deferInput, ctx);
    expect(deferred.status).toBe('deferred');
    expect(deferred.application).toBeNull();

    const acceptInput = {
      proposalId: prop1.proposalId,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: prop1.proposalDigest,
      baseRevision: prop1.baseRevision,
      candidateRevision: prop1.candidateRevision,
    };
    const accepted = await ops['memory.proposal.decide'](acceptInput, ctx);
    expect(accepted.status).toBe('accepted');

    // Proposal 2 rejected.
    const prop2 = await draftUserMemoryProposalAsync({
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: prop1.candidateRevision,
      changes: { 'p2.md': makeUserMemoryPage(userId, 'P2', 'Rejected content.') },
      summary: 'Proposal two',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
    });
    const rejectInput = {
      proposalId: prop2.proposalId,
      requestId: randomUUID(),
      decision: 'rejected' as const,
      proposalDigest: prop2.proposalDigest,
      baseRevision: prop2.baseRevision,
      candidateRevision: prop2.candidateRevision,
    };
    const rejected = await ops['memory.proposal.decide'](rejectInput, ctx);
    expect(rejected.status).toBe('rejected');

    // Subsequent direct update advances head BEYOND prop1.candidateRevision.
    const directInput = {
      requestId: randomUUID(),
      baseRevision: prop1.candidateRevision,
      pageId: 'journal',
      content: makeUserMemoryPage(userId, 'Journal', 'v2 after proposals'),
      summary: 'Advance head past proposal',
    };
    const directUpdated = await ops['memory.update'](directInput, ctx);
    expect(directUpdated.notebookRevision).not.toBe(prop1.candidateRevision);

    // Test BOTH retained expired AND normally pruned receipts for defer, accept, reject, and direct update.
    const dbFile = userDbPath(dataRoot, userId);
    const memoryRoot = userMemoryRoot(dataRoot, userId);
    for (const prune of [false, true]) {
      const deferOld = '2019-12-20T00:00:00.000Z';
      const acceptOld = '2019-12-21T00:00:00.000Z';
      const rejectOld = '2019-12-22T00:00:00.000Z';
      const directOld = '2019-12-23T00:00:00.000Z';
      ageCommittedDecisionPastSevenDays({
        dbPath: dbFile,
        userId,
        proposalId: prop1.proposalId,
        requestId: deferInput.requestId,
        prune,
        oldCreated: deferOld,
        oldExpires: '2019-12-27T00:00:00.000Z',
      });
      ageCommittedDecisionPastSevenDays({
        dbPath: dbFile,
        userId,
        proposalId: prop1.proposalId,
        requestId: acceptInput.requestId,
        prune,
        oldCreated: acceptOld,
        oldExpires: '2019-12-28T00:00:00.000Z',
      });
      ageCommittedDecisionPastSevenDays({
        dbPath: dbFile,
        userId,
        proposalId: prop2.proposalId,
        requestId: rejectInput.requestId,
        prune,
        oldCreated: rejectOld,
        oldExpires: '2019-12-29T00:00:00.000Z',
      });
      const db = new Database(dbFile);
      try {
        db.prepare(
          'UPDATE audit_events SET created_at = ?, occurred_at = ? WHERE request_id = ?'
        ).run(directOld, directOld, directInput.requestId);
        db.prepare('UPDATE user_memory_heads SET updated_at = ? WHERE user_id = ?').run(
          directOld,
          userId
        );
        if (prune) {
          db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(
            directInput.requestId
          );
          db.prepare(
            `INSERT INTO receipt_prune_horizon (id, pruned_through_seq, pruned_through_ms, prune_generation)
             VALUES (1, 1, ?, 1)
             ON CONFLICT(id) DO UPDATE SET pruned_through_ms = MAX(pruned_through_ms, excluded.pruned_through_ms)`
          ).run(Date.parse('2019-12-30T00:00:00.000Z'));
        } else {
          db.prepare(
            'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
          ).run(directOld, '2019-12-30T00:00:00.000Z', directInput.requestId);
        }
      } finally {
        db.close();
      }
      // Remove Review projection files so replay is proved purely from SQLite + Git.
      rmSync(join(memoryRoot, 'reviews', `${prop1.proposalId}.json`), { force: true });
      rmSync(join(memoryRoot, 'reviews', `${prop2.proposalId}.json`), { force: true });

      // Count Audits before replays so we assert ZERO new writes!
      const auditCountBefore = () => {
        const d = new Database(dbFile);
        try {
          return (d.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c;
        } finally {
          d.close();
        }
      };
      const beforeAudits = auditCountBefore();

      // Replaying earlier deferred returns ONLY that deferred Review, never alters terminal accepted or head.
      const replayedDefer = await ops['memory.proposal.decide'](deferInput, ctx);
      expect(replayedDefer).toEqual({
        ...deferred,
        review: { ...deferred.review, decidedAt: deferOld },
      });
      await expect(
        ops['memory.proposal.decide']({ ...deferInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      // Replaying accepted returns original accepted Review & candidateRevision application without rolling back head.
      const replayedAccept = await ops['memory.proposal.decide'](acceptInput, ctx);
      expect(replayedAccept).toEqual({
        ...accepted,
        review: { ...accepted.review, decidedAt: acceptOld },
      });
      await expect(
        ops['memory.proposal.decide']({ ...acceptInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      // Replaying rejected returns original rejected Review; changed decision conflicts.
      const replayedReject = await ops['memory.proposal.decide'](rejectInput, ctx);
      expect(replayedReject).toEqual({
        ...rejected,
        review: { ...rejected.review, decidedAt: rejectOld },
      });
      await expect(
        ops['memory.proposal.decide']({ ...rejectInput, decision: 'accepted' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      // Replaying direct update returns original revision; changed input conflicts.
      expect(await ops['memory.update'](directInput, ctx)).toEqual(directUpdated);
      await expect(
        ops['memory.update']({ ...directInput, summary: 'Mutated direct summary' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      // Head stayed at directUpdated, Proposal 1 stayed terminal accepted, ZERO new Audits!
      expect((await ops['memory.list']({}, ctx)).notebookRevision).toBe(
        directUpdated.notebookRevision
      );
      const listedAfter = await listUserMemoryProposalsAsync({
        dataRoot,
        userId,
        caller: ctx.caller,
      });
      expect(
        listedAfter.proposals.find((p) => p.proposal.proposalId === prop1.proposalId)?.status
      ).toBe('accepted');
      expect(auditCountBefore()).toBe(beforeAudits);
    }

    // 2. Real clock-advance test via fake timers + executeRegisteredStorageWrite across exact 7-day boundary
    //    (zero SQL mutation of timestamps on retained expiry, then normal prune with horizon).
    const clockFixture = setupUserMemory();
    const clockBase = await clockFixture.ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'clock',
        content: makeUserMemoryPage(clockFixture.userId, 'Clock', 'v1'),
        summary: 'Init clock',
      },
      clockFixture.ctx
    );
    const clockProp = await draftUserMemoryProposalAsync({
      dataRoot: clockFixture.dataRoot,
      userId: clockFixture.userId,
      caller: clockFixture.ctx.caller,
      requestId: randomUUID(),
      baseRevision: clockBase.notebookRevision,
      changes: { 'clock2.md': makeUserMemoryPage(clockFixture.userId, 'Clock2', 'c2') },
      summary: 'Clock proposal',
      producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: clockFixture.userId },
    });
    await shutdownAllCoreStorageClients();
    const registry = createStorageOperationRegistry([...knowledgeStorageBundles]);
    const clockDb = new Database(userDbPath(clockFixture.dataRoot, clockFixture.userId));
    try {
      const startMs = Date.parse('2026-12-01T00:00:00.000Z');
      vi.useFakeTimers({ toFake: ['Date'], now: startMs });
      const clockReqId = randomUUID();
      const clockPayload = {
        userId: clockFixture.userId,
        caller: clockFixture.ctx.caller,
        requestId: clockReqId,
        actor: { kind: 'user', id: clockFixture.userId },
        proposalId: clockProp.proposalId,
        decision: 'accepted' as const,
        proposalDigest: clockProp.proposalDigest,
        baseRevision: clockProp.baseRevision,
        candidateRevision: clockProp.candidateRevision,
      };
      const firstRun = executeRegisteredStorageWrite(
        registry,
        clockDb,
        `user:${clockFixture.userId}`,
        'user',
        undefined,
        userMemoryStorageOperations.ops.proposalDecideCommit.op,
        clockPayload
      );
      expect(firstRun.replayed).toBe(false);

      // Advance real fake clock past 7 days WITHOUT touching any SQLite timestamp!
      vi.setSystemTime(startMs + DEFAULT_IDEMPOTENCY_TTL_MS + 1000);
      const retainedExpiredReplay = executeRegisteredStorageWrite(
        registry,
        clockDb,
        `user:${clockFixture.userId}`,
        'user',
        undefined,
        userMemoryStorageOperations.ops.proposalDecideCommit.op,
        clockPayload
      );
      expect(retainedExpiredReplay.replayed).toBe(true);
      expect(retainedExpiredReplay.value).toEqual(firstRun.value);
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          clockDb,
          `user:${clockFixture.userId}`,
          'user',
          undefined,
          userMemoryStorageOperations.ops.proposalDecideCommit.op,
          { ...clockPayload, decision: 'rejected' }
        )
      ).toThrow(expect.objectContaining({ code: 'idempotency_key_conflict' }));

      // Now physically prune the expired receipt with matching prune horizon on a fresh admin handle -> still replays cleanly!
      const pruneDb = new Database(userDbPath(clockFixture.dataRoot, clockFixture.userId));
      try {
        pruneDb.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(clockReqId);
        pruneDb
          .prepare(
            `INSERT INTO receipt_prune_horizon (id, pruned_through_seq, pruned_through_ms, prune_generation)
             VALUES (1, 1, ?, 1)`
          )
          .run(startMs + DEFAULT_IDEMPOTENCY_TTL_MS);
      } finally {
        pruneDb.close();
      }
      const prunedReplay = executeRegisteredStorageWrite(
        registry,
        clockDb,
        `user:${clockFixture.userId}`,
        'user',
        undefined,
        userMemoryStorageOperations.ops.proposalDecideCommit.op,
        clockPayload
      );
      expect(prunedReplay.replayed).toBe(true);
      expect(prunedReplay.value).toEqual(firstRun.value);
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          clockDb,
          `user:${clockFixture.userId}`,
          'user',
          undefined,
          userMemoryStorageOperations.ops.proposalDecideCommit.op,
          { ...clockPayload, decision: 'rejected' }
        )
      ).toThrow(expect.objectContaining({ code: 'idempotency_key_conflict' }));
    } finally {
      vi.useRealTimers();
      clockDb.close();
    }

    // 3. Section 3 cross-owner check: Workspace proposalReviewCommit replays cleanly after
    //    7-day receipt pruning (and rejects early-lost live receipt with recovery_required).
    const wsOwnerId = allocateEntityId('usr');
    const wsFixture = createStorageFixture([wsOwnerId]);
    fixtures.push(wsFixture);
    const wsOps = createKnowledgeOperationImplementations({
      dataRoot: wsFixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const wsCtx = makeUserContext(wsOwnerId);
    const wsBase = await wsOps['knowledge.notebook.list'](
      { workspaceId: wsFixture.workspaceId },
      wsCtx
    );
    const guideText = makeWorkspacePage('Guide', 'v1', wsFixture.workspaceId);
    const wsCreated = await wsOps['knowledge.notebook.create'](
      {
        workspaceId: wsFixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: wsBase.notebookRevision,
        path: 'guide.md',
        content: guideText,
        summary: 'Create guide',
      },
      wsCtx
    );
    const listedPages = await wsOps['knowledge.notebook.list'](
      { workspaceId: wsFixture.workspaceId },
      wsCtx
    );
    const guidePage = listedPages.pages.find((p) => p.id === 'guide')!;
    const guideUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${wsFixture.workspaceId}/${listedPages.knowledgeBaseId}`,
        objectId: 'guide',
      },
      guidePage.contentDigest
    );
    const proposedGuideText = makeWorkspacePage('Guide', 'v2 proposed', wsFixture.workspaceId)
      .replace('x-openkit-review-state: "user-authored"', 'x-openkit-review-state: "accepted"')
      .replace('sources: []', `sources: ${JSON.stringify([{ resource: guideUri }])}`);
    const wsDraft = await wsOps['knowledge.proposal.draft'](
      {
        workspaceId: wsFixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: wsCreated.notebookRevision,
        knowledgePageId: 'guide',
        canonicalPageBytes: proposedGuideText,
        contentDigest: sha256(proposedGuideText),
        sourceReferences: [guideUri],
        rationale: 'Update guide',
        confidence: 0.9,
      },
      wsCtx
    );
    const wsPreview = await wsOps['knowledge.proposal.read'](
      { workspaceId: wsFixture.workspaceId, proposalId: wsDraft.proposal.id, offset: 0 },
      wsCtx
    );
    const wsDecideInput = {
      workspaceId: wsFixture.workspaceId,
      proposalId: wsDraft.proposal.id,
      requestId: randomUUID(),
      decision: 'accepted' as const,
      proposalDigest: wsPreview.proposalDigest,
      baseRevision: wsPreview.baseRevision,
      candidateRevision: wsPreview.candidateRevision,
    };
    const wsDecided = await wsOps['knowledge.proposal.decide'](wsDecideInput, wsCtx);
    expect(wsDecided.review.decision).toBe('accepted');

    // Early-lost live receipt on Workspace proposalReviewCommit -> recovery_required EVEN on changed input.
    wsFixture.workspace
      .prepare('DELETE FROM idempotency_requests WHERE request_id = ?')
      .run(wsDecideInput.requestId);
    await expect(wsOps['knowledge.proposal.decide'](wsDecideInput, wsCtx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    await expect(
      wsOps['knowledge.proposal.decide']({ ...wsDecideInput, decision: 'rejected' }, wsCtx)
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Now age the Workspace review past 7 days with receipt pruned + prune horizon -> exact repeat replays, changed conflicts!
    const wsOld = '2019-12-25T00:00:00.000Z';
    const wsRow = wsFixture.workspace
      .prepare('SELECT reviews_json FROM knowledge_notebook_proposals WHERE proposal_id = ?')
      .get(wsDraft.proposal.id) as { reviews_json: string };
    const wsReviews = JSON.parse(wsRow.reviews_json) as Array<Record<string, unknown>>;
    wsReviews[0]!.decidedAt = wsOld;
    wsFixture.workspace
      .prepare('UPDATE knowledge_notebook_proposals SET reviews_json = ? WHERE proposal_id = ?')
      .run(JSON.stringify(wsReviews), wsDraft.proposal.id);
    wsFixture.workspace
      .prepare(
        `INSERT INTO receipt_prune_horizon (id, pruned_through_seq, pruned_through_ms, prune_generation)
         VALUES (1, 1, ?, 1)
         ON CONFLICT(id) DO UPDATE SET pruned_through_ms = MAX(pruned_through_ms, excluded.pruned_through_ms)`
      )
      .run(Date.parse('2020-01-01T00:00:00.000Z'));
    const wsReplayed = await wsOps['knowledge.proposal.decide'](wsDecideInput, wsCtx);
    expect(wsReplayed.review.reviewId).toBe(wsDecided.review.reviewId);
    expect(wsReplayed.review.decidedAt).toBe(wsOld);
    await expect(
      wsOps['knowledge.proposal.decide']({ ...wsDecideInput, decision: 'rejected' }, wsCtx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    expect(guidePage.id).toBe('guide');
  });

  it('Row 4 (Missing/tampered evidence refuses with recovery_required): live receipt deletion, Audit deletion, missing Markdown, tampered time/digest, rolled-back head, and orphan files never allow replay or redo', async () => {
    // Helper to seed one accepted Proposal in a clean User root.
    const seedAccepted = async () => {
      const env = setupUserMemory();
      const base = await env.ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'seed',
          content: makeUserMemoryPage(env.userId, 'Seed', 'Seed text.'),
          summary: 'Seed',
        },
        env.ctx
      );
      const drafted = await draftUserMemoryProposalAsync({
        dataRoot: env.dataRoot,
        userId: env.userId,
        caller: env.ctx.caller,
        requestId: randomUUID(),
        baseRevision: base.notebookRevision,
        changes: { 'cand.md': makeUserMemoryPage(env.userId, 'Cand', 'Candidate text.') },
        summary: 'Draft candidate',
        producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: env.userId },
      });
      const decideInput = {
        proposalId: drafted.proposalId,
        requestId: randomUUID(),
        decision: 'accepted' as const,
        proposalDigest: drafted.proposalDigest,
        baseRevision: drafted.baseRevision,
        candidateRevision: drafted.candidateRevision,
      };
      const decided = await env.ops['memory.proposal.decide'](decideInput, env.ctx);
      return { ...env, base, drafted, decideInput, decided };
    };

    // 4a. Removing LIVE receipt -> exact repeat AND changed input refuse recovery_required; new ID cannot redo.
    {
      const { userId, dataRoot, ops, ctx, decideInput } = await seedAccepted();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(
          decideInput.requestId
        );
      } finally {
        db.close();
      }
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(
        ops['memory.proposal.decide'](
          { ...decideInput, requestId: randomUUID(), decision: 'rejected' },
          ctx
        )
      ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    }

    // 4b. Removing required knowledge.proposal.decide Audit while receipt is LIVE ->
    //     memory.read, subsequent write, exact repeat, changed input (BEFORE hash conflict!),
    //     AND new ID ALL return recovery_required (review2-n1-386e45297 A1).
    {
      const { userId, dataRoot, ops, ctx, drafted, decideInput } = await seedAccepted();
      await shutdownAllCoreStorageClients();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        db.prepare(
          `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.proposal.decide'`
        ).run(decideInput.requestId);
      } finally {
        db.close();
      }
      await expect(ops['memory.read']({ pageId: 'cand' }, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.update'](
          {
            requestId: randomUUID(),
            baseRevision: drafted.candidateRevision,
            pageId: 'cand',
            content: makeUserMemoryPage(userId, 'Cand', 'Edited after missing decide audit.'),
            summary: 'Subsequent write',
          },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(
        ops['memory.proposal.decide'](
          { ...decideInput, requestId: randomUUID(), decision: 'rejected' },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
    }

    // 4b-advanced. After an unrelated direct memory.create advances the head past the accepted Proposal,
    //              intact control reads cand cleanly, while removing ONLY the single knowledge.proposal.decide
    //              Audit row for that acceptance STILL refuses memory.read(cand), subsequent writes,
    //              and replay with recovery_required (review2-n1-c3c28a922 A1, A-KNW-11).
    {
      const { userId, dataRoot, ops, ctx, drafted, decideInput } = await seedAccepted();
      const other = await ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: drafted.candidateRevision,
          pageId: 'other',
          content: makeUserMemoryPage(userId, 'Other', 'Unrelated later page.'),
          summary: 'Add unrelated page after acceptance',
        },
        ctx
      );
      expect(other.outcome).toBe('published');
      // Intact control across client restart: both cand and other remain readable.
      await shutdownAllCoreStorageClients();
      expect((await ops['memory.read']({ pageId: 'cand' }, ctx)).page?.content).toContain(
        'Candidate text.'
      );
      expect((await ops['memory.read']({ pageId: 'other' }, ctx)).page?.content).toContain(
        'Unrelated later page.'
      );

      // Remove ONLY the single knowledge.proposal.decide Audit row for the accepted Proposal.
      await shutdownAllCoreStorageClients();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        const deleted = db
          .prepare(
            `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.proposal.decide'`
          )
          .run(decideInput.requestId);
        expect(deleted.changes).toBe(1);
      } finally {
        db.close();
      }

      await expect(ops['memory.read']({ pageId: 'cand' }, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(ops['memory.list']({}, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.update'](
          {
            requestId: randomUUID(),
            baseRevision: other.notebookRevision,
            pageId: 'other',
            content: makeUserMemoryPage(userId, 'Other', 'Further edit after audit loss.'),
            summary: 'Further edit',
          },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
    }

    // 4c. Removing required knowledge.notebook.admit Audit -> memory.read, repeat, changed input, new ID all refuse recovery_required.
    {
      const { userId, dataRoot, ops, ctx, decideInput } = await seedAccepted();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        db.prepare(
          `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.notebook.admit'`
        ).run(decideInput.requestId);
      } finally {
        db.close();
      }
      await expect(ops['memory.read']({ pageId: 'cand' }, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(
        ops['memory.proposal.decide'](
          { ...decideInput, requestId: randomUUID(), decision: 'rejected' },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
    }

    // 4d. Tampering with review.decidedAt -> repeat, changed input, and new ID all refuse recovery_required.
    {
      const { userId, dataRoot, ops, ctx, drafted, decideInput } = await seedAccepted();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        const row = db
          .prepare('SELECT reviews_json FROM user_memory_proposals WHERE proposal_id = ?')
          .get(drafted.proposalId) as { reviews_json: string };
        const reviews = JSON.parse(row.reviews_json) as Array<Record<string, unknown>>;
        reviews[0]!.decidedAt = '2025-01-01T00:00:00.000Z';
        db.prepare('UPDATE user_memory_proposals SET reviews_json = ? WHERE proposal_id = ?').run(
          JSON.stringify(reviews),
          drafted.proposalId
        );
      } finally {
        db.close();
      }
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(
        ops['memory.proposal.decide'](
          { ...decideInput, requestId: randomUUID(), decision: 'rejected' },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
    }

    // 4e. Removing or tampering original proposals/<id>.md -> read, list, exact repeat,
    //     AND changed resend (both live AND after expiry/pruning!) refuse recovery_required
    //     instead of masking missing evidence as idempotency_key_conflict (review2-n1-386e45297 A2).
    {
      const { userId, dataRoot, ops, ctx, drafted, decideInput } = await seedAccepted();
      // Genuine changed resend while evidence is intact still returns 409 idempotency_key_conflict.
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      const proposalFile = join(
        userMemoryRoot(dataRoot, userId),
        'proposals',
        `${drafted.proposalId}.md`
      );
      writeFileSync(
        proposalFile,
        '---\ntype: "proposal"\nreview_required: true\n---\ntampered\n',
        'utf8'
      );
      await expect(
        ops['memory.proposal.read']({ proposalId: drafted.proposalId, offset: 0 }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });

      rmSync(proposalFile);
      await expect(
        listUserMemoryProposalsAsync({ dataRoot, userId, caller: ctx.caller })
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(
        ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });

      // After 7-day expiry (retained AND pruned), missing Proposal Markdown STILL fails recovery_required on changed resend.
      for (const prune of [false, true]) {
        await shutdownAllCoreStorageClients();
        ageCommittedDecisionPastSevenDays({
          dbPath: userDbPath(dataRoot, userId),
          userId,
          proposalId: drafted.proposalId,
          requestId: decideInput.requestId,
          prune,
          updateHead: true,
        });
        await expect(
          ops['memory.proposal.decide']({ ...decideInput, decision: 'rejected' }, ctx)
        ).rejects.toMatchObject({ code: 'recovery_required' });
      }
    }

    // 4e-2. Rolling back user_memory_heads so accepted candidate is no longer in head ancestry -> recovery_required.
    {
      const { userId, dataRoot, ops, ctx, base, drafted, decideInput } = await seedAccepted();
      await shutdownAllCoreStorageClients();
      const db = new Database(userDbPath(dataRoot, userId));
      try {
        const baseAdmit = db
          .prepare(
            `SELECT created_at FROM audit_events
             WHERE workspace_id IS NULL AND action = 'knowledge.notebook.admit'
               AND json_extract(notebook_admission_json, '$.candidateRevision') = ?`
          )
          .get(base.notebookRevision) as { created_at: string };
        db.prepare(
          'UPDATE user_memory_heads SET notebook_commit = ?, updated_at = ? WHERE user_id = ?'
        ).run(base.notebookRevision, baseAdmit.created_at, userId);
      } finally {
        db.close();
      }
      await expect(
        ops['memory.proposal.read']({ proposalId: drafted.proposalId, offset: 0 }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(ops['memory.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
        code: 'recovery_required',
      });
    }

    // 4f. Isolated legacy/unregistered Proposal + Review files without user_memory_proposals row
    //     cannot prove publication and refuse with recovery_required.
    {
      const { userId, dataRoot, ops, ctx } = setupUserMemory();
      const base = await ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'seed2',
          content: makeUserMemoryPage(userId, 'Seed2', 'Seed2'),
          summary: 'Seed2',
        },
        ctx
      );
      const orphanDraftId = randomUUID();
      const orphanProposalId = knowledgeProposalId({ kind: 'user', userId }, orphanDraftId);
      const memoryRoot = userMemoryRoot(dataRoot, userId);
      const nb = new KnowledgeNotebook({
        repositoryPath: join(memoryRoot, 'notebook.git'),
        selectedRevision: base.notebookRevision,
      });
      const orphanBytes = makeUserMemoryPage(userId, 'Orphan', 'Orphan content.');
      const orphanCand = await nb.prepareAsync({
        baseRevision: base.notebookRevision,
        changes: { 'orphan.md': orphanBytes },
        metadata: {
          summary: 'Orphan',
          producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
          authority: { kind: 'proposal', proposalId: orphanProposalId },
          changeRequest: { requestId: orphanDraftId, inputDigest: sha256(orphanBytes) },
          sourceReferences: [],
          externallyInfluenced: false,
        },
      });
      await nb.retainCandidateAsync({
        proposalId: orphanProposalId,
        candidateRevision: orphanCand,
      });
      mkdirSync(join(memoryRoot, 'proposals'), { recursive: true });
      const orphanDoc =
        '---\ntype: "proposal"\nreview_required: true\ncreated_at: "2026-12-22T00:00:00.000Z"\n---\nOrphan\n';
      writeFileSync(join(memoryRoot, 'proposals', `${orphanProposalId}.md`), orphanDoc, 'utf8');
      mkdirSync(join(memoryRoot, 'reviews'), { recursive: true });
      const fakeDecideReqId = randomUUID();
      writeFileSync(
        join(memoryRoot, 'reviews', `${orphanProposalId}.json`),
        JSON.stringify({
          ownerScope: { kind: 'user', userId },
          proposalId: orphanProposalId,
          decisions: [
            {
              reviewId: deriveEntityId('kr', {
                ownerScope: { kind: 'user', userId },
                proposalId: orphanProposalId,
                requestId: fakeDecideReqId,
              }),
              proposalId: orphanProposalId,
              ownerScope: { kind: 'user', userId },
              requestId: fakeDecideReqId,
              decision: 'accepted',
              actor: { kind: 'user', id: userId },
              proposalDigest: sha256(orphanDoc),
              baseRevision: base.notebookRevision,
              candidateRevision: orphanCand,
              changedPageIds: ['orphan'],
              contentDigest: sha256(JSON.stringify([{ path: 'orphan.md', content: orphanBytes }])),
              targetAbsentAtDecision: true,
              decidedAt: '2026-12-22T00:01:00.000Z',
            },
          ],
        }),
        'utf8'
      );
      expect((await ops['memory.read']({ pageId: 'orphan' }, ctx)).page).toBeNull();
      await expect(
        ops['memory.proposal.read']({ proposalId: orphanProposalId, offset: 0 }, ctx)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      await expect(
        ops['memory.proposal.decide'](
          {
            proposalId: orphanProposalId,
            requestId: fakeDecideReqId,
            decision: 'accepted',
            proposalDigest: sha256(orphanDoc),
            baseRevision: base.notebookRevision,
            candidateRevision: orphanCand,
          },
          ctx
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
    }
  });

  it('review2-n1-386e45297 A3/B1/B2: direct no-op update matches on repeat, drafts bind to actual diff and validate schema at draft & accept, and draft repeat without createdAt preserves original identity', async () => {
    const { userId, dataRoot, ops, ctx } = setupUserMemory();
    const seedBytes = makeUserMemoryPage(userId, 'Seed', 'Initial seed content.');
    const created = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'seed',
        content: seedBytes,
        summary: 'Create seed',
      },
      ctx
    );

    // A3: memory.update with identical valid content and new summary reports identical changedPageIds ([]) on first call and immediate repeat.
    const noopReqId = randomUUID();
    const noopInput = {
      requestId: noopReqId,
      baseRevision: created.notebookRevision,
      pageId: 'seed',
      content: seedBytes,
      summary: 'New summary without content change',
    };
    const firstNoop = await ops['memory.update'](noopInput, ctx);
    const repeatNoop = await ops['memory.update'](noopInput, ctx);
    expect(firstNoop.outcome).toBe('published');
    expect(firstNoop.changedPageIds).toEqual([]);
    expect(repeatNoop).toEqual(firstNoop);
    await expect(
      ops['memory.update']({ ...noopInput, summary: 'Changed summary on same requestId' }, ctx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // B1a: Draft with ONLY unchanged seed page is refused; unchanged seed + new page binds ONLY to the actual diff and reads cleanly.
    const producer: ActorRef = { kind: 'agent', id: 'memory-agent', responsibleUserId: userId };
    await expect(
      draftUserMemoryProposalAsync({
        dataRoot,
        userId,
        caller: ctx.caller,
        requestId: randomUUID(),
        baseRevision: firstNoop.notebookRevision,
        changes: { 'seed.md': seedBytes },
        summary: 'No-op draft',
        producer,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    const newPageBytes = makeUserMemoryPage(userId, 'Added', 'Added content.');
    const draftReqId = randomUUID();
    const draftPayload = {
      dataRoot,
      userId,
      caller: ctx.caller,
      requestId: draftReqId,
      baseRevision: firstNoop.notebookRevision,
      changes: {
        'seed.md': seedBytes,
        'added.md': newPageBytes,
      },
      summary: 'Add one page alongside unchanged seed',
      producer,
    };
    const drafted1 = await draftUserMemoryProposalAsync(draftPayload);
    expect(drafted1.proposalState.proposal.changedPageIds).toEqual(['added']);
    const preview = await ops['memory.proposal.read'](
      { proposalId: drafted1.proposalId, offset: 0 },
      ctx
    );
    expect(preview.paths).toEqual(['added.md']);

    // B2: Repeating exact draft object WITHOUT createdAt after a real tick returns the exact original Proposal; changed authoring input conflicts.
    await new Promise((resolve) => setTimeout(resolve, 15));
    const drafted2 = await draftUserMemoryProposalAsync(draftPayload);
    expect(drafted2).toEqual(drafted1);
    await expect(
      draftUserMemoryProposalAsync({ ...draftPayload, summary: 'Different summary' })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    await expect(
      draftUserMemoryProposalAsync({
        ...draftPayload,
        changes: { 'added.md': makeUserMemoryPage(userId, 'Added', 'Different body.') },
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    await expect(
      draftUserMemoryProposalAsync({ ...draftPayload, createdAt: '2020-01-01T00:00:00.000Z' })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // B1b (draft-time schema check): page with type UndefinedType is refused at draft time.
    const invalidTypeBytes = makeUserMemoryPage(userId, 'BadType', 'Invalid schema type.').replace(
      'type: "KnowledgePage"',
      'type: "UndefinedType"'
    );
    await expect(
      draftUserMemoryProposalAsync({
        dataRoot,
        userId,
        caller: ctx.caller,
        requestId: randomUUID(),
        baseRevision: firstNoop.notebookRevision,
        changes: { 'badtype.md': invalidTypeBytes },
        summary: 'Draft invalid type',
        producer,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    // B1b (accept-time schema check): even if a persisted Proposal holds type UndefinedType, memory.proposal.decide (accepted) refuses without advancing head or serving it.
    const badDraftReqId = randomUUID();
    const badProposalId = knowledgeProposalId({ kind: 'user', userId }, badDraftReqId);
    const nb = new KnowledgeNotebook({
      repositoryPath: join(userMemoryRoot(dataRoot, userId), 'notebook.git'),
      selectedRevision: firstNoop.notebookRevision,
    });
    const badChanges = [{ path: 'badtype.md', content: invalidTypeBytes }];
    const badContentDigest = sha256(JSON.stringify(badChanges));
    const badCandRev = await nb.prepareAsync({
      baseRevision: firstNoop.notebookRevision,
      changes: { 'badtype.md': invalidTypeBytes },
      metadata: {
        summary: 'Persisted invalid type',
        producer,
        authority: { kind: 'proposal', proposalId: badProposalId },
        changeRequest: { requestId: badDraftReqId, inputDigest: badContentDigest },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await nb.retainCandidateAsync({ proposalId: badProposalId, candidateRevision: badCandRev });
    const badCreatedAt = '2026-12-22T12:00:00.000Z';
    const badDoc = [
      '---',
      'type: "proposal"',
      'review_required: true',
      `created_at: ${JSON.stringify(badCreatedAt)}`,
      '---',
      'Persisted invalid type',
      '',
    ].join('\n');
    const badProposalDigest = sha256(badDoc);
    mkdirSync(join(userMemoryRoot(dataRoot, userId), 'proposals'), { recursive: true });
    writeFileSync(
      join(userMemoryRoot(dataRoot, userId), 'proposals', `${badProposalId}.md`),
      badDoc,
      'utf8'
    );
    await getCoreStorageClient(dataRoot).write(
      userTarget(dataRoot, userId),
      userMemoryStorageOperations.ops.proposalDraftCommit,
      {
        userId,
        caller: ctx.caller,
        requestId: badDraftReqId,
        actor: { kind: 'user', id: userId },
        proposalId: badProposalId,
        proposal: {
          userId,
          proposalId: badProposalId,
          draftRequestId: badDraftReqId,
          proposalDigest: badProposalDigest,
          baseRevision: firstNoop.notebookRevision,
          candidateRevision: badCandRev,
          contentDigest: badContentDigest,
          changedPageIds: ['badtype'],
          targetAbsentAtDecision: true,
          producer,
          sourceReferences: [],
          rationale: 'Persisted invalid type',
          createdAt: badCreatedAt,
        },
        semanticInput: {
          userId,
          proposalId: badProposalId,
          proposalDigest: badProposalDigest,
          baseRevision: firstNoop.notebookRevision,
          candidateRevision: badCandRev,
          contentDigest: badContentDigest,
          producer,
          sourceReferences: [],
          rationale: 'Persisted invalid type',
        },
      }
    );
    await expect(
      ops['memory.proposal.decide'](
        {
          proposalId: badProposalId,
          requestId: randomUUID(),
          decision: 'accepted',
          proposalDigest: badProposalDigest,
          baseRevision: firstNoop.notebookRevision,
          candidateRevision: badCandRev,
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect((await ops['memory.read']({ pageId: 'badtype' }, ctx)).page).toBeNull();
  });
});
