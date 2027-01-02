// openkit-test-platform: posix
// Public-seam contract suite for CR-MEMORY-DECISION-1222 (V-9):
// one case for each fact; the cases share one deployment and one Core, and each fact owns one
// person, because a start of a real Core costs seconds and the memory of a person is their own.
// observes ONLY through compiled Core HTTP operations and persisted user.sqlite / disk records.
// Anchors: A-PRT-103, A-PRT-104, A-PRT-105, A-PRT-106, A-PRT-109, A-STO-7, A-KNW-4, A-KNW-11.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { knowledgeProposalId } from '../knowledge/knowledge-records.js';
import { draftUserMemoryProposalAsync } from '../knowledge/user-memory-service.js';
import {
  type Core,
  disposeCores,
  ok,
  openSession,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';

function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

function runGit(repoPath: string, args: readonly string[], input?: string): string {
  return execFileSync('git', ['--git-dir', repoPath, ...args], {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'OpenKit Contract',
      GIT_AUTHOR_EMAIL: 'contract@openkit.invalid',
      GIT_AUTHOR_DATE: '2026-12-22T00:00:00Z',
      GIT_COMMITTER_NAME: 'OpenKit Contract',
      GIT_COMMITTER_EMAIL: 'contract@openkit.invalid',
      GIT_COMMITTER_DATE: '2026-12-22T00:00:00Z',
    },
  }).trim();
}

/** Seeds a deliberately schema-invalid retained User Memory Proposal directly in persisted storage for fault-injection testing where the owner draft path (`draftUserMemoryProposalAsync`) refuses invalid content. */
function seedInvalidPersistedUserProposal(input: {
  readonly dataRoot: string;
  readonly userId: string;
  readonly baseRevision: string;
  readonly pageId: string;
  readonly pageBytes: string;
  readonly rationale: string;
}): {
  readonly proposalId: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
} {
  const { dataRoot, userId, baseRevision, pageId, pageBytes, rationale } = input;
  const memoryRoot = join(dataRoot, 'users', userId, 'memory');
  const repoPath = join(memoryRoot, 'notebook.git');
  const dbPath = join(dataRoot, 'users', userId, 'db', 'user.sqlite');

  const db = new Database(dbPath);
  try {
    const headRow = db.prepare('SELECT knowledge_base_id FROM notebook_heads').get() as {
      knowledge_base_id: string;
    };
    const knowledgeBaseId = headRow.knowledge_base_id;
    const draftRequestId = randomUUID();
    const producer = { kind: 'agent' as const, id: 'memory-agent', responsibleUserId: userId };
    const proposalId = knowledgeProposalId(
      { kind: 'user', userId },
      knowledgeBaseId,
      producer,
      draftRequestId
    );
    const path = `${pageId}.md`;
    const contentDigest = sha256(JSON.stringify([{ path, content: pageBytes }]));

    const blobHash = runGit(repoPath, ['hash-object', '-w', '--stdin'], pageBytes);
    const pagesLines = runGit(repoPath, ['ls-tree', `${baseRevision}:pages`])
      .split('\n')
      .filter((line) => line.length > 0 && !line.endsWith(`\t${path}`));
    pagesLines.push(`100644 blob ${blobHash}\t${path}`);
    const pagesTreeHash = runGit(repoPath, ['mktree'], `${pagesLines.join('\n')}\n`);
    const rootLines = runGit(repoPath, ['ls-tree', baseRevision])
      .split('\n')
      .filter((line) => line.length > 0 && !line.endsWith('\tpages'));
    rootLines.push(`040000 tree ${pagesTreeHash}\tpages`);
    const treeHash = runGit(repoPath, ['mktree'], `${rootLines.join('\n')}\n`);
    const commitMessage = `${JSON.stringify({
      schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
      summary: rationale,
      changeRequest: { requestId: draftRequestId, inputDigest: contentDigest },
      producer,
      authority: { kind: 'proposal', proposalId },
      sourceReferences: [],
      externallyInfluenced: false,
    })}\n`;
    const candidateRevision = runGit(
      repoPath,
      ['commit-tree', treeHash, '-p', baseRevision],
      commitMessage
    );
    runGit(repoPath, [
      'update-ref',
      `refs/proposals/${proposalId}/v1`,
      candidateRevision,
      '0'.repeat(candidateRevision.length),
    ]);

    const createdAt = '2026-12-22T12:00:00.000Z';
    db.prepare(
      `INSERT INTO notebook_proposals
         (proposal_id, version_number, knowledge_base_id, actor_json, request_id,
          base_revision, proposed_revision, kind, schema_version, created_at)
       VALUES (?, 1, ?, ?, ?, ?, ?, 'edit', 1, ?)`
    ).run(
      proposalId,
      knowledgeBaseId,
      JSON.stringify(producer),
      draftRequestId,
      baseRevision,
      candidateRevision,
      createdAt
    );
    db.prepare(
      `INSERT INTO audit_events
         (audit_event_id, workspace_id, request_id, actor_json, category, action, resource,
          resource_revision, outcome, severity, summary, notebook_admission_json, schema_version,
          created_at, occurred_at)
       VALUES (?, NULL, ?, ?, 'knowledge', 'knowledge.proposal.draft', ?,
               1, 'succeeded', 'info', 'User Memory Proposal drafted.', NULL, 1, ?, ?)`
    ).run(
      `ae_${randomUUID()}`,
      draftRequestId,
      JSON.stringify(producer),
      `knowledge-proposal:${proposalId}`,
      createdAt,
      createdAt
    );

    return { proposalId, baseRevision, candidateRevision };
  } finally {
    db.close();
  }
}

describe('User Memory decisions over public HTTP operations and persisted records (CR-MEMORY-DECISION-1222)', () => {
  let core: Core;
  beforeEach(async () => {
    core = await runningCore(core);
  });
  let team: Awaited<ReturnType<typeof seedTeam>>;
  let extra1: Person;
  let extra2: Person;
  const draftedProposals = new Map<
    string,
    {
      readonly proposalId: string;
      readonly baseRevision: string;
      readonly candidateRevision: string;
    }
  >();

  beforeAll(async () => {
    team = await seedTeam();
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    extra1 = await openSession(core, 'extra1', 'sign-up');
    extra2 = await openSession(core, 'extra2', 'sign-up');

    const validOwners = [team.owner, team.outsider, extra1, team.member];
    const baseRevisions = new Map<string, string>();
    for (const person of validOwners) {
      const scope = { kind: 'user', userId: person.userId } as const;
      const base = ok(
        await core.call(
          'memory.create',
          {
            baseRevision: null,
            pageId: 'seed',
            content: page('Seed', 'Initial memory.', scope),
            summary: 'Seed memory',
          },
          person.session
        )
      );
      baseRevisions.set(person.userId, base.notebookRevision);
    }

    // Stop Core once so the owner draft helper writes cleanly with no concurrent storage worker on the same Data Root.
    await core.stop();
    try {
      for (const person of validOwners) {
        const userId = person.userId;
        const scope = { kind: 'user', userId } as const;
        const drafted = await draftUserMemoryProposalAsync({
          dataRoot: team.dataRoot,
          userId,
          caller: { kind: 'user', userId, isDeploymentAdministrator: false },
          requestId: randomUUID(),
          baseRevision: baseRevisions.get(userId)!,
          changes: { 'cand.md': page('Candidate', 'Accepted memory.', scope) },
          summary: 'Add accepted candidate',
          producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
        });
        draftedProposals.set(userId, {
          proposalId: drafted.proposalId,
          baseRevision: drafted.baseRevision,
          candidateRevision: drafted.candidateRevision,
        });
      }
    } finally {
      await shutdownFileWorker();
      await shutdownCoreStorageClient(team.dataRoot);
    }
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  }, 180_000);
  afterAll(disposeCores);

  /** Returns the owner-drafted Proposal seeded in beforeAll for this person. */
  function draftedProposalFor(person: Person): {
    readonly proposalId: string;
    readonly baseRevision: string;
    readonly candidateRevision: string;
  } {
    const proposal = draftedProposals.get(person.userId);
    if (!proposal) throw new Error(`Missing drafted proposal for ${person.userId}`);
    return proposal;
  }

  /** Seeds the memory of one person with a base page and one invalid Proposal for fault injection. */
  async function arrangeInvalidProposal(
    person: Person,
    pageId: string,
    bytes: string,
    rationale: string
  ): Promise<{
    readonly proposalId: string;
    readonly baseRevision: string;
    readonly candidateRevision: string;
  }> {
    const userId = person.userId;
    const scope = { kind: 'user', userId } as const;
    const base = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'seed',
          content: page('Seed', 'Initial memory.', scope),
          summary: 'Seed memory',
        },
        person.session
      )
    );
    return seedInvalidPersistedUserProposal({
      dataRoot: team.dataRoot,
      userId,
      baseRevision: base.notebookRevision,
      pageId,
      pageBytes: bytes,
      rationale,
    });
  }

  function decideBodyOf(
    proposal: Readonly<{
      proposalId: string;
      baseRevision: string;
      candidateRevision: string;
    }>,
    requestId: string
  ) {
    return {
      proposalId: proposal.proposalId,
      requestId,
      decision: 'accepted' as const,
      candidateRevision: proposal.candidateRevision,
    };
  }

  it('keeps direct no-op memory.update answers identical on repeat and conflicts on changed resend (A-PRT-105)', async () => {
    const person = extra2;
    const scope = { kind: 'user', userId: person.userId } as const;
    const content = page('Preferences', 'Prefers concise diffs.', scope);

    const created = ok(
      await core.call(
        'memory.create',
        { baseRevision: null, pageId: 'pref', content, summary: 'Seed preference' },
        person.session
      )
    );
    expect(created.changedPageIds).toEqual(['pref']);

    const updateRequestId = randomUUID();
    const updateBody = {
      baseRevision: created.notebookRevision,
      pageId: 'pref',
      content,
      summary: 'Re-save identical content with new summary',
    };
    const first = ok(await core.call('memory.update', updateBody, person.session, updateRequestId));
    const repeat = ok(
      await core.call('memory.update', updateBody, person.session, updateRequestId)
    );
    expect(first.outcome).toBe('published');
    expect(first.changedPageIds).toEqual([]);
    expect(repeat).toEqual(first);

    const changed = await core.call(
      'memory.update',
      { ...updateBody, summary: 'Mutated summary under same key' },
      person.session,
      updateRequestId
    );
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('idempotency_key_conflict');
  });

  it('refuses a candidate of an unknown type on accept, and nothing is published (A-PRT-103)', async () => {
    const person = team.administrator;
    const userId = person.userId;
    const scope = { kind: 'user', userId } as const;
    const proposal = await arrangeInvalidProposal(
      person,
      'badtype',
      page('BadType', 'Invalid type.', scope).replace(
        'type: "KnowledgePage"',
        'type: "UndefinedType"'
      ),
      'Add invalid schema type'
    );

    const requestId = randomUUID();
    const reply = await core.call(
      'memory.proposal.decide',
      decideBodyOf(proposal, requestId),
      person.session,
      requestId
    );
    expect(reply).toMatchObject({
      status: 400,
      body: { code: 'invalid_request' },
    });
    const listed = ok(await core.call('memory.list', {}, person.session));
    expect(listed.notebookRevision).toBe(proposal.baseRevision);
    expect(listed.pages.map((entry: { id: string }) => entry.id)).toEqual(['seed']);
    const history = ok(await core.call('memory.notebook.history', {}, person.session));
    expect(history.notebookRevision).toBe(proposal.baseRevision);
    expect(history.revisions[0]?.revision).toBe(proposal.baseRevision);
    expect(
      ok(await core.call('memory.read', { pageId: 'badtype' }, person.session)).page
    ).toBeNull();
    const stillAtBase = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: proposal.baseRevision,
          pageId: 'after',
          content: page('After', 'Written on the unmoved head.', scope),
          summary: 'Write after the refusal',
        },
        person.session
      )
    );
    expect(stillAtBase.outcome).toBe('published');
  });

  it('publishes an accepted candidate once, and a repeat, a changed repeat and a contrary decision answer rightly (A-PRT-103..105)', async () => {
    const person = team.owner;
    const proposal = draftedProposalFor(person);

    const preview = ok(
      await core.call(
        'memory.proposal.read',
        { proposalId: proposal.proposalId, offset: 0 },
        person.session
      )
    );
    expect(preview.paths).toEqual(['cand.md']);

    const decideRequestId = randomUUID();
    const decideBody = decideBodyOf(proposal, decideRequestId);
    const accepted = ok(
      await core.call('memory.proposal.decide', decideBody, person.session, decideRequestId)
    );
    expect(accepted.status).toBe('accepted');
    expect(accepted.application?.notebookRevision).toBe(proposal.candidateRevision);
    expect(
      ok(await core.call('memory.read', { pageId: 'cand' }, person.session)).page?.content
    ).toContain('Accepted memory.');

    const replayed = ok(
      await core.call('memory.proposal.decide', decideBody, person.session, decideRequestId)
    );
    expect(replayed).toEqual(accepted);
    const changed = await core.call(
      'memory.proposal.decide',
      { ...decideBody, decision: 'rejected' },
      person.session,
      decideRequestId
    );
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('idempotency_key_conflict');
    const contraryReq = randomUUID();
    const contrary = await core.call(
      'memory.proposal.decide',
      { ...decideBody, requestId: contraryReq, decision: 'rejected' },
      person.session,
      contraryReq
    );
    expect(contrary.status).toBe(409);
    expect(contrary.body.code).toBe('conflict');
  });

  it('asks for recovery of one Proposal without the Audit of its decision, and the pages stay in use (A-STO-7, A-KNW-11)', async () => {
    const person = team.outsider;
    const userId = person.userId;
    const scope = { kind: 'user', userId } as const;
    const proposal = draftedProposalFor(person);
    const decideRequestId = randomUUID();
    const decideBody = decideBodyOf(proposal, decideRequestId);
    const accepted = ok(
      await core.call('memory.proposal.decide', decideBody, person.session, decideRequestId)
    );
    expect(accepted.status).toBe('accepted');

    const db = new Database(join(team.dataRoot, 'users', userId, 'db', 'user.sqlite'));
    try {
      const deleted = db
        .prepare(
          `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.proposal.decide'`
        )
        .run(decideRequestId);
      expect(deleted.changes).toBe(1);
    } finally {
      db.close();
    }

    const askForThisProposal = async () => {
      const newRequestId = randomUUID();
      const replies = [
        await core.call(
          'memory.proposal.read',
          { proposalId: proposal.proposalId, offset: 0 },
          person.session
        ),
        await core.call('memory.proposal.decide', decideBody, person.session, decideRequestId),
        await core.call(
          'memory.proposal.decide',
          { ...decideBody, decision: 'rejected' },
          person.session,
          decideRequestId
        ),
        await core.call(
          'memory.proposal.decide',
          { ...decideBody, requestId: newRequestId, decision: 'rejected' },
          person.session,
          newRequestId
        ),
      ];
      return replies.map((reply) => reply.body.code);
    };
    const recovery = Array(4).fill('recovery_required');
    expect(await askForThisProposal()).toEqual(recovery);
    expect(
      ok(await core.call('memory.read', { pageId: 'cand' }, person.session)).page?.content
    ).toContain('Accepted memory.');

    // The published revision moves past the candidate: the evidence of the Proposal must agree even then.
    const other = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: proposal.candidateRevision,
          pageId: 'other',
          content: page('Other', 'Unrelated page.', scope),
          summary: 'Add unrelated page',
        },
        person.session
      )
    );
    expect(other.outcome).toBe('published');
    expect(await askForThisProposal()).toEqual(recovery);
  });

  it('asks for recovery when the stored Proposal commit is damaged, also for a changed resend (A-STO-7)', async () => {
    const person = extra1;
    const userId = person.userId;
    const scope = { kind: 'user', userId } as const;
    const proposal = draftedProposalFor(person);
    const decideRequestId = randomUUID();
    const decideBody = decideBodyOf(proposal, decideRequestId);
    const accepted = ok(
      await core.call('memory.proposal.decide', decideBody, person.session, decideRequestId)
    );
    expect(accepted.status).toBe('accepted');

    const other = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: proposal.candidateRevision,
          pageId: 'other',
          content: page('Other', 'Unrelated page.', scope),
          summary: 'Add unrelated page',
        },
        person.session
      )
    );
    expect(other.outcome).toBe('published');

    const dbPath = join(team.dataRoot, 'users', userId, 'db', 'user.sqlite');
    {
      const db = new Database(dbPath);
      try {
        const triggerSql = (
          db
            .prepare(
              "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'notebook_proposals_no_update'"
            )
            .get() as { sql: string }
        ).sql;
        db.exec('DROP TRIGGER notebook_proposals_no_update');
        db.prepare('UPDATE notebook_proposals SET proposed_revision = ? WHERE proposal_id = ?').run(
          'f'.repeat(64),
          proposal.proposalId
        );
        db.exec(triggerSql);
      } finally {
        db.close();
      }
    }
    const exactMissingCommit = await core.call(
      'memory.proposal.decide',
      decideBody,
      person.session,
      decideRequestId
    );
    expect(exactMissingCommit.body.code).toBe('recovery_required');
    const changedMissingCommit = await core.call(
      'memory.proposal.decide',
      { ...decideBody, decision: 'rejected' },
      person.session,
      decideRequestId
    );
    expect(changedMissingCommit.body.code).toBe('recovery_required');
  });
  it('keeps the page of an accepted candidate readable after a later change and a restart (A-PRT-106)', async () => {
    const person = team.member;
    const userId = person.userId;
    const scope = { kind: 'user', userId } as const;
    const proposal = draftedProposalFor(person);
    const decideRequestId = randomUUID();
    const accepted = ok(
      await core.call(
        'memory.proposal.decide',
        decideBodyOf(proposal, decideRequestId),
        person.session,
        decideRequestId
      )
    );
    expect(accepted.status).toBe('accepted');

    const other = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: proposal.candidateRevision,
          pageId: 'other',
          content: page('Other', 'Unrelated page.', scope),
          summary: 'Add unrelated page',
        },
        person.session
      )
    );
    expect(other.outcome).toBe('published');

    await core.kill();
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    expect(
      ok(await core.call('memory.read', { pageId: 'cand' }, person.session)).page?.content
    ).toContain('Accepted memory.');
  });

  it('does not present a Proposal as open for review when it cannot be opened', async () => {
    // A-KNW-18
    const person = await openSession(core, 'extra3', 'sign-up');
    const { userId, session } = person;
    const scope = { kind: 'user', userId } as const;
    const base = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'seed',
          content: page('Seed', 'Initial memory.', scope),
          summary: 'Seed memory',
        },
        session
      )
    );
    await core.stop();
    const draft = (pageId: string) =>
      draftUserMemoryProposalAsync({
        dataRoot: team.dataRoot,
        userId,
        caller: { kind: 'user', userId, isDeploymentAdministrator: false },
        requestId: randomUUID(),
        baseRevision: base.notebookRevision,
        changes: { [`${pageId}.md`]: page(pageId, 'A drafted memory.', scope) },
        summary: `Add ${pageId}`,
        producer: { kind: 'agent', id: 'memory-agent', responsibleUserId: userId },
      });
    const intact = await draft('intact');
    const otherRequest = await draft('request');
    const otherProducer = await draft('producer');
    await shutdownFileWorker();
    await shutdownCoreStorageClient(team.dataRoot);

    // Stored versions are immutable, so damage has to get past the guard and leaves it in place.
    const db = new Database(join(team.dataRoot, 'users', userId, 'db', 'user.sqlite'));
    const { sql } = db
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'notebook_proposals_no_update'")
      .get() as { sql: string };
    db.exec('DROP TRIGGER notebook_proposals_no_update');
    db.prepare('UPDATE notebook_proposals SET request_id = ? WHERE proposal_id = ?').run(
      randomUUID(),
      otherRequest.proposalId
    ); // write-time-exception: damage
    db.prepare(
      "UPDATE notebook_proposals SET actor_json = json_set(actor_json, '$.id', 'another') WHERE proposal_id = ?"
    ).run(otherProducer.proposalId); // write-time-exception: damage
    db.exec(sql);
    db.close();
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

    const opened = async ({ proposalId }: { proposalId: string }) => {
      const reply = await core.call('memory.proposal.read', { proposalId }, session);
      return reply.status === 200 ? 'opens' : reply.body.code;
    };
    expect(await opened(intact)).toBe('opens');
    expect(await opened(otherRequest)).toBe('recovery_required');
    expect(await opened(otherProducer)).toBe('recovery_required');

    const personal = ok(await core.call('workspace.list', {}, session)).items.find(
      (entry: { isOwner: boolean; workspace: { kind: string } }) =>
        entry.isOwner && entry.workspace.kind === 'personal'
    ).workspace.id as string;
    const { items } = ok(await core.call('attention.list', { workspaceId: personal }, session));
    const shown = ({ proposalId }: { proposalId: string }) => {
      const row = items.find(
        (item: { source: { knowledgeProposalId?: string } }) =>
          item.source.knowledgeProposalId === proposalId
      );
      return [row?.source.status, row?.actions.map(({ kind }: { kind: string }) => kind)];
    };
    expect(shown(intact)).toEqual(['pending', ['accept_knowledge', 'reject_knowledge', 'defer']]);
    const closed = ['recovery_required', []];
    expect({ request: shown(otherRequest), producer: shown(otherProducer) }).toEqual({
      request: closed,
      producer: closed,
    });
  });
});
