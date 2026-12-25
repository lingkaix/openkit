// openkit-test-platform: posix
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { workspaceGenerationPath } from './fs-layout.js';
import {
  readTurnRetrievalTraces,
  retrievalTraceRelativePath,
  traceReference,
} from './retrieval-traces.js';

/*
 * Case 28 / Format Committee K3 (A-EVO-15): a Turn of the Knowledge Manager, its terminal Status
 * Item, the Audit admission row, and stored retrieval trace files written with 40-hex SHA-1
 * notebook revisions stay readable alongside strict 64-hex SHA-256 live operations.
 */

const OLDER_BASE = 'a1b2c3d4'.repeat(5);
const OLDER_CANDIDATE = 'e5f60718'.repeat(5);

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function replaceRevisions(
  text: string,
  replacements: ReadonlyArray<readonly [string, string]>
): string {
  let updated = text;
  for (const [from, to] of replacements) {
    updated = updated.replaceAll(from, to);
  }
  return updated;
}

function nameOlder(replacements: ReadonlyArray<readonly [string, string]>): void {
  const { dataRoot, workspaceId } = team;
  const root = join(dataRoot, 'workspaces', workspaceId);
  const database = new Database(workspaceGenerationPath(root, workspaceId, 1));

  // Rewrite Turn rows (plain JSON).
  let turnChanges = 0;
  for (const row of database.prepare('SELECT id, record_json FROM control_turns').all() as Array<{
    id: string;
    record_json: string;
  }>) {
    const next = replaceRevisions(row.record_json, replacements);
    if (next !== row.record_json) {
      database.prepare('UPDATE control_turns SET record_json = ? WHERE id = ?').run(next, row.id);
      turnChanges += 1;
    }
  }
  expect(turnChanges, 'control_turns').toBeGreaterThan(0);

  // Rewrite inline Item and Event entries, keeping each inline ContentBody descriptor's digest & byteLength exact.
  let entryChanges = 0;
  for (const row of database
    .prepare('SELECT rowid, content_json FROM control_product_entries')
    .all() as Array<{ rowid: number; content_json: string }>) {
    const parsed = JSON.parse(row.content_json) as {
      reference?: { representation?: string; body?: string; contentDigest?: string };
      byteLength?: number;
    };
    if (
      parsed.reference?.representation !== 'inline' ||
      typeof parsed.reference.body !== 'string'
    ) {
      continue;
    }
    const nextBody = replaceRevisions(parsed.reference.body, replacements);
    if (nextBody !== parsed.reference.body) {
      const nextBytes = Buffer.from(nextBody, 'utf8');
      parsed.reference.body = nextBody;
      parsed.reference.contentDigest = `sha256:${sha256Hex(nextBytes)}`;
      parsed.byteLength = nextBytes.length;
      database
        .prepare('UPDATE control_product_entries SET content_json = ? WHERE rowid = ?')
        .run(JSON.stringify(parsed), row.rowid);
      entryChanges += 1;
    }
  }
  expect(entryChanges, 'control_product_entries').toBeGreaterThan(0);

  // Rewrite Audit admission rows (plain JSON column + resource column).
  let auditChanges = 0;
  for (const row of database
    .prepare(
      'SELECT rowid, resource, notebook_admission_json FROM audit_events WHERE notebook_admission_json IS NOT NULL'
    )
    .all() as Array<{ rowid: number; resource: string | null; notebook_admission_json: string }>) {
    const nextJson = replaceRevisions(row.notebook_admission_json, replacements);
    const nextResource =
      row.resource === null ? null : replaceRevisions(row.resource, replacements);
    if (nextJson !== row.notebook_admission_json || nextResource !== row.resource) {
      database
        .prepare(
          'UPDATE audit_events SET resource = ?, notebook_admission_json = ? WHERE rowid = ?'
        )
        .run(nextResource, nextJson, row.rowid);
      auditChanges += 1;
    }
  }
  expect(auditChanges, 'audit_events').toBeGreaterThan(0);

  database.close();
}

it('Case 28: stored conversations, Audit admissions, and retrieval traces with 40-hex SHA-1 revisions stay readable', async () => {
  const { workspaceId, owner, administrator } = team;

  // Seed one Workspace page and run Knowledge Manager maintenance to create a Turn, Status Item, and Proposal.
  const initial = ok(await core.call('knowledge.notebook.list', { workspaceId }, owner.session));
  ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId,
        baseRevision: initial.notebookRevision,
        path: 'ferry.md',
        summary: 'Add ferry',
        content: page('Ferry', 'Leaves at nine.', { kind: 'workspace', workspaceId }),
      },
      owner.session
    )
  );

  const steps: Array<(request: ModelRequest) => object> = [
    (req) => {
      const texts = JSON.stringify(req).matchAll(/"((?:[^"\\]|\\.)*)"/g);
      let ref = '';
      for (const [whole] of texts) {
        const value = JSON.parse(whole) as string;
        if (value.startsWith('{"task":"maintenance"')) {
          ref = (JSON.parse(value) as { information: { reference: string } }).information.reference;
        }
      }
      expect(ref).not.toBe('');
      return {
        toolCalls: [
          {
            name: 'knowledge_notebook_edit',
            arguments: {
              changes: [
                {
                  path: 'harbour.md',
                  content: page('Harbour', 'Opens at six.', {
                    kind: 'workspace',
                    workspaceId,
                  }).replace('sources: []', `sources: [{"resource":"${ref}"}]`),
                },
              ],
            },
          },
        ],
      };
    },
    () => ({
      toolCalls: [
        {
          name: 'knowledge_notebook_update',
          arguments: { summary: 'Add harbour hours' },
        },
      ],
    }),
    (req) => {
      expect(lastToolResult(req)).toBeTruthy();
      return { text: 'Proposed harbour page.' };
    },
  ];
  provider.answer = (req) => steps.shift()!(req) as never;

  const maintained = ok(
    await core.call(
      'knowledge.tell',
      { workspaceId, content: 'The harbour opens at six.' },
      owner.session
    )
  );
  expect(maintained.outcome).toBe('review-required');
  const proposal = ok(
    await core.call(
      'knowledge.proposal.read',
      { workspaceId, proposalId: maintained.proposalId },
      owner.session
    )
  );
  ok(
    await core.call(
      'knowledge.proposal.decide',
      {
        workspaceId,
        proposalId: maintained.proposalId,
        proposalDigest: proposal.proposalDigest,
        baseRevision: proposal.baseRevision,
        candidateRevision: proposal.candidateRevision,
        decision: 'accepted',
      },
      owner.session
    )
  );

  const { threadId, turnId, notebookRevision } = maintained;
  const read = async () => {
    const work = { workspaceId, threadId };
    const [turn, items, timeline, audit] = await Promise.all([
      core.call('turn.read', { ...work, turnId }, owner.session),
      core.call('thread.items', work, owner.session),
      core.call('thread.timeline', work, owner.session),
      core.call('audit.workspace-list', { workspaceId }, administrator.session),
    ]);
    const admitted = ok(audit).auditEvents.filter(
      ({ action }: { action: string }) => action === 'knowledge.notebook.admit'
    );
    return { turn: ok(turn), items: ok(items), timeline: ok(timeline), admitted };
  };

  const before = await read();
  expect(JSON.stringify(before.items)).toContain(notebookRevision);
  expect(JSON.stringify(before.items)).toContain(proposal.candidateRevision);
  expect(JSON.stringify(before.admitted)).toContain(notebookRevision);
  expect(JSON.stringify(before.admitted)).toContain(proposal.candidateRevision);

  const replacements: ReadonlyArray<readonly [string, string]> = [
    [notebookRevision, OLDER_BASE],
    [proposal.candidateRevision, OLDER_CANDIDATE],
  ];

  await core.stop();
  nameOlder(replacements);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

  const asOlder = JSON.parse(replaceRevisions(JSON.stringify(before), replacements));
  expect(await read()).toEqual(asOlder);

  // Retained retrieval trace file written with 40-hex SHA-1 revisions also remains readable.
  const traceId = allocateEntityId('krt');
  const kbId = allocateEntityId('kb');
  const sourceScope = `page/workspace/${workspaceId}/${kbId}`;
  const digest = `sha256:${'c'.repeat(64)}`;
  const tracePayload = writeRetainedV1({
    traceId,
    queryContext: {
      serverId: 'local',
      workspaceId,
      threadId,
      turnId,
      actor: { kind: 'user', id: owner.userId },
    },
    sourceScope,
    notebookRevision: OLDER_BASE,
    caller: 'assistant',
    requestDigest: digest,
    retrievalParameters: {
      limit: 5,
      pinnedReferences: [],
      states: ['active'],
      sourceScope: 'workspace',
    },
    selected: [
      {
        reference: { scopeId: sourceScope, objectId: 'ferry' },
        revision: OLDER_BASE,
        contentDigest: digest,
        sourceReferences: [],
      },
    ],
    excluded: [
      {
        reference: { scopeId: sourceScope, objectId: 'harbour' },
        revision: OLDER_CANDIDATE,
        contentDigest: digest,
        sourceReferences: [],
        reason: 'budget_exceeded',
      },
    ],
    createdAt: '2026-10-16T00:00:00.000Z',
    futureNote: 'retained-annotation',
  });
  const traceText = JSON.stringify(tracePayload);
  const traceRef = traceReference({ workspaceId, threadId, turnId }, traceId);
  const tracePath = join(
    team.dataRoot,
    'workspaces',
    workspaceId,
    retrievalTraceRelativePath(traceRef)
  );
  mkdirSync(dirname(tracePath), { recursive: true });
  writeFileSync(tracePath, traceText, 'utf8');

  const traces = await readTurnRetrievalTraces(team.dataRoot, workspaceId, threadId, turnId, [
    { id: traceId, contentDigest: `sha256:${sha256Hex(traceText)}` },
  ]);
  expect(traces).toHaveLength(1);
  expect(traces[0]?.notebookRevision).toBe(OLDER_BASE);
  expect(traces[0]?.selected[0]?.revision).toBe(OLDER_BASE);
  expect(traces[0]?.excluded[0]?.revision).toBe(OLDER_CANDIDATE);
  expect(traces[0]).not.toHaveProperty('futureNote');
});
