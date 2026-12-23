// openkit-test-platform: posix
// Public-seam contract suite for CR-MEMORY-DECISION-1222 (V-9):
// observes ONLY through compiled Core HTTP operations and persisted user.sqlite / disk records.
// Anchors: A-PRT-103, A-PRT-104, A-PRT-105, A-PRT-106, A-PRT-109, A-STO-7, docs/core/knowledge.md:99,193.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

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

/**
 * Seeds a retained User Memory Proposal directly in persisted storage (`notebook.git`,
 * `proposals/<proposalId>.md`, `user_memory_proposals`, and `knowledge.proposal.draft` Audit)
 * because no public HTTP operation drafts User Memory Proposals yet.
 */
function seedPersistedUserProposal(input: {
  readonly dataRoot: string;
  readonly userId: string;
  readonly baseRevision: string;
  readonly pageId: string;
  readonly pageBytes: string;
  readonly rationale: string;
}): {
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly proposalFile: string;
} {
  const { dataRoot, userId, baseRevision, pageId, pageBytes, rationale } = input;
  const memoryRoot = join(dataRoot, 'users', userId, 'memory');
  const repoPath = join(memoryRoot, 'notebook.git');
  const dbPath = join(dataRoot, 'users', userId, 'db', 'user.sqlite');

  const draftRequestId = randomUUID();
  const proposalId = `kp_${sha256CanonicalJson({
    ownerScope: { kind: 'user', userId },
    requestId: draftRequestId,
  })}`;
  const path = `${pageId}.md`;
  const contentDigest = sha256(JSON.stringify([{ path, content: pageBytes }]));
  const producer = { kind: 'agent', id: 'memory-agent', responsibleUserId: userId };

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
    `refs/proposals/${proposalId}`,
    candidateRevision,
    '0'.repeat(candidateRevision.length),
  ]);

  const createdAt = '2026-12-22T12:00:00.000Z';
  const proposalDoc = [
    '---',
    'type: "proposal"',
    'review_required: true',
    `created_at: ${JSON.stringify(createdAt)}`,
    '---',
    rationale,
    '',
  ].join('\n');
  const proposalDigest = sha256(proposalDoc);
  mkdirSync(join(memoryRoot, 'proposals'), { recursive: true });
  const proposalFile = join(memoryRoot, 'proposals', `${proposalId}.md`);
  writeFileSync(proposalFile, proposalDoc, 'utf8');

  const recordJson = JSON.stringify({
    schemaVersion: 1,
    requiredFeatures: [],
    userId,
    proposalId,
    draftRequestId,
    proposalDigest,
    baseRevision,
    candidateRevision,
    contentDigest,
    changedPageIds: [pageId],
    targetAbsentAtDecision: true,
    producer,
    sourceReferences: [],
    rationale,
    createdAt,
  });
  const db = new Database(dbPath);
  try {
    db.prepare(
      `INSERT INTO user_memory_proposals
         (user_id, proposal_id, proposal_digest, base_revision, candidate_revision,
          content_digest, record_json, reviews_json, schema_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?)`
    ).run(
      userId,
      proposalId,
      proposalDigest,
      baseRevision,
      candidateRevision,
      contentDigest,
      recordJson,
      createdAt,
      createdAt
    );
    db.prepare(
      `INSERT INTO audit_events
         (audit_event_id, workspace_id, request_id, actor_json, category, action, resource,
          outcome, severity, summary, notebook_admission_json, schema_version, created_at, occurred_at)
       VALUES (?, NULL, ?, ?, 'knowledge', 'knowledge.proposal.draft', ?,
               'succeeded', 'info', 'User Memory Proposal drafted.', NULL, 1, ?, ?)`
    ).run(
      `ae_${randomUUID()}`,
      draftRequestId,
      JSON.stringify({ kind: 'user', id: userId }),
      `knowledge-proposal:${proposalId}`,
      createdAt,
      createdAt
    );
  } finally {
    db.close();
  }

  return { proposalId, proposalDigest, baseRevision, candidateRevision, proposalFile };
}

describe('User Memory decisions over public HTTP operations and persisted records (CR-MEMORY-DECISION-1222)', () => {
  afterEach(disposeCores);

  it('keeps direct no-op memory.update answers identical on repeat and conflicts on changed resend (A-PRT-105)', async () => {
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const scope = { kind: 'user', userId: team.owner.userId } as const;
    const content = page('Preferences', 'Prefers concise diffs.', scope);

    const created = ok(
      await core.call(
        'memory.create',
        { baseRevision: null, pageId: 'pref', content, summary: 'Seed preference' },
        team.owner.session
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
    const first = ok(
      await core.call('memory.update', updateBody, team.owner.session, updateRequestId)
    );
    const repeat = ok(
      await core.call('memory.update', updateBody, team.owner.session, updateRequestId)
    );
    expect(first.outcome).toBe('published');
    expect(first.changedPageIds).toEqual([]);
    expect(repeat).toEqual(first);

    const changed = await core.call(
      'memory.update',
      { ...updateBody, summary: 'Mutated summary under same key' },
      team.owner.session,
      updateRequestId
    );
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('idempotency_key_conflict');
  });

  it('commits persisted User Memory Proposals once, validates schema on accept, and fails closed on missing Audit or Proposal Markdown (A-PRT-103..106, A-STO-7, knowledge.md:99,193)', async () => {
    const team = await seedTeam();
    let core: Core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const userId = team.owner.userId;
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
        team.owner.session
      )
    );
    await core.kill();

    // Seed one valid Proposal and one invalid-schema Proposal in persisted storage.
    const validProposal = seedPersistedUserProposal({
      dataRoot: team.dataRoot,
      userId,
      baseRevision: base.notebookRevision,
      pageId: 'cand',
      pageBytes: page('Candidate', 'Accepted memory.', scope),
      rationale: 'Add accepted candidate',
    });
    const invalidProposal = seedPersistedUserProposal({
      dataRoot: team.dataRoot,
      userId,
      baseRevision: base.notebookRevision,
      pageId: 'badtype',
      pageBytes: page('BadType', 'Invalid type.', scope).replace(
        'type: "KnowledgePage"',
        'type: "UndefinedType"'
      ),
      rationale: 'Add invalid schema type',
    });

    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

    // Invalid schema type MUST be refused on accept without advancing head or serving the page.
    const invalidDecideReq = randomUUID();
    const invalidReply = await core.call(
      'memory.proposal.decide',
      {
        proposalId: invalidProposal.proposalId,
        requestId: invalidDecideReq,
        decision: 'accepted',
        proposalDigest: invalidProposal.proposalDigest,
        baseRevision: invalidProposal.baseRevision,
        candidateRevision: invalidProposal.candidateRevision,
      },
      team.owner.session,
      invalidDecideReq
    );
    expect(invalidReply).toMatchObject({
      status: 400,
      body: { code: 'invalid_request' },
    });
    expect(
      ok(await core.call('memory.read', { pageId: 'badtype' }, team.owner.session)).page
    ).toBeNull();

    // Valid Proposal reads, accepts once, replays identically, conflicts on changed resend and fresh contrary request.
    const preview = ok(
      await core.call(
        'memory.proposal.read',
        { proposalId: validProposal.proposalId, offset: 0 },
        team.owner.session
      )
    );
    expect(preview.paths).toEqual(['cand.md']);

    const decideRequestId = randomUUID();
    const decideBody = {
      proposalId: validProposal.proposalId,
      requestId: decideRequestId,
      decision: 'accepted' as const,
      proposalDigest: validProposal.proposalDigest,
      baseRevision: validProposal.baseRevision,
      candidateRevision: validProposal.candidateRevision,
    };
    const accepted = ok(
      await core.call('memory.proposal.decide', decideBody, team.owner.session, decideRequestId)
    );
    expect(accepted.status).toBe('accepted');
    expect(accepted.application?.notebookRevision).toBe(validProposal.candidateRevision);
    expect(
      ok(await core.call('memory.read', { pageId: 'cand' }, team.owner.session)).page?.content
    ).toContain('Accepted memory.');

    // Exact replay and changed resend with intact evidence.
    const replayed = ok(
      await core.call('memory.proposal.decide', decideBody, team.owner.session, decideRequestId)
    );
    expect(replayed).toEqual(accepted);
    const changed = await core.call(
      'memory.proposal.decide',
      { ...decideBody, decision: 'rejected' },
      team.owner.session,
      decideRequestId
    );
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('idempotency_key_conflict');
    const contraryReq = randomUUID();
    const contrary = await core.call(
      'memory.proposal.decide',
      { ...decideBody, requestId: contraryReq, decision: 'rejected' },
      team.owner.session,
      contraryReq
    );
    expect(contrary.status).toBe(409);
    expect(contrary.body.code).toBe('conflict');

    // Advance head with an unrelated direct memory.create and confirm intact control serves cand after restart.
    const other = ok(
      await core.call(
        'memory.create',
        {
          baseRevision: validProposal.candidateRevision,
          pageId: 'other',
          content: page('Other', 'Unrelated page.', scope),
          summary: 'Add unrelated page',
        },
        team.owner.session
      )
    );
    expect(other.outcome).toBe('published');
    await core.kill();
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    expect(
      ok(await core.call('memory.read', { pageId: 'cand' }, team.owner.session)).page?.content
    ).toContain('Accepted memory.');

    // Remove ONLY the knowledge.proposal.decide Audit across restart -> even with head advanced to 'other',
    // memory.read(cand) and decide MUST refuse recovery_required (knowledge.md:193).
    await core.kill();
    const dbPath = join(team.dataRoot, 'users', userId, 'db', 'user.sqlite');
    let savedAuditRow: Record<string, unknown>;
    {
      const db = new Database(dbPath);
      try {
        savedAuditRow = db
          .prepare(
            `SELECT * FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.proposal.decide'`
          )
          .get(decideRequestId) as Record<string, unknown>;
        expect(savedAuditRow).toBeTruthy();
        const deleted = db
          .prepare(
            `DELETE FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = 'knowledge.proposal.decide'`
          )
          .run(decideRequestId);
        expect(deleted.changes).toBe(1);
      } finally {
        db.close();
      }
    }
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const readWithoutDecideAudit = await core.call(
      'memory.read',
      { pageId: 'cand' },
      team.owner.session
    );
    expect(readWithoutDecideAudit.body.code).toBe('recovery_required');
    const decideWithoutAudit = await core.call(
      'memory.proposal.decide',
      decideBody,
      team.owner.session,
      decideRequestId
    );
    expect(decideWithoutAudit.body.code).toBe('recovery_required');

    // Restore Audit and remove ONLY Proposal Markdown -> BOTH exact repeat AND changed resend MUST refuse recovery_required (not idempotency_key_conflict).
    await core.kill();
    {
      const db = new Database(dbPath);
      try {
        const columns = Object.keys(savedAuditRow);
        db.prepare(
          `INSERT INTO audit_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
        ).run(...columns.map((column) => savedAuditRow[column]));
      } finally {
        db.close();
      }
    }
    rmSync(validProposal.proposalFile);
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

    const exactMissingMd = await core.call(
      'memory.proposal.decide',
      decideBody,
      team.owner.session,
      decideRequestId
    );
    expect(exactMissingMd.body.code).toBe('recovery_required');
    const changedMissingMd = await core.call(
      'memory.proposal.decide',
      { ...decideBody, decision: 'rejected' },
      team.owner.session,
      decideRequestId
    );
    expect(changedMissingMd.body.code).toBe('recovery_required');
  }, 60000);
});
