// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openThreeNotebooks } from '../test-support/three-notebooks.js';
import { inlineContentBody } from './content-body.js';
import { workspaceGenerationPath } from './fs-layout.js';

/*
 * A Turn of the Knowledge Manager, its status line and the Audit name the notebook revision that the
 * run started from. They are stored once and never rewritten, so a revision in the shorter form of an
 * earlier notebook format stays in them, and they stay readable. (A-EVO-15)
 */

/** A revision as a notebook with SHA-1 names it. */
const OLDER = 'a1b2c3d4'.repeat(5);

/** Every stored place of the work and of the Audit that can name a notebook revision. */
const PLACES = [
  ['control_turns', 'record_json'],
  ['control_product_entries', 'content_json'],
  ['audit_events', 'notebook_admission_json'],
  ['audit_events', 'resource'],
] as const;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The stored text with the older revision. The text of an Item keeps a digest beside it. */
function withOlder(column: string, stored: string, revision: string): string {
  if (column !== 'content_json') return stored.replaceAll(revision, OLDER);
  const { status, reference } = JSON.parse(stored);
  const body = reference.body.replaceAll(revision, OLDER);
  return JSON.stringify({ status, ...inlineContentBody(reference.ownerScope, body) });
}

/** Puts the older revision in the place of this one, while no Core runs. */
function nameOlder(revision: string): void {
  const { dataRoot, workspaceId } = team;
  const root = join(dataRoot, 'workspaces', workspaceId);
  const database = new Database(workspaceGenerationPath(root, workspaceId, 1));
  for (const [table, column] of PLACES) {
    const rows = database
      .prepare(
        `SELECT rowid AS row, ${column} AS stored FROM ${table} WHERE instr(${column}, ?) > 0`
      )
      .all(revision) as { row: number; stored: string }[];
    expect(rows, table).not.toEqual([]);
    const change = database.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
    for (const { row, stored } of rows) change.run(withOlder(column, stored, revision), row);
  }
  database.close();
}

it('a conversation and the Audit are read as before when they name a revision of an earlier notebook format', async () => {
  const { workspaceId, owner, administrator } = team;
  const notebook = openThreeNotebooks({ core: () => core, provider, team })['Workspace Knowledge'];
  const run = await notebook.maintain({ ferry: 'Leaves at noon.' });
  ok(await notebook.decide(await notebook.read(run.proposalId), 'accepted'));
  const { threadId, turnId, notebookRevision } = run;
  const read = async () => {
    const work = { workspaceId, threadId };
    const [turn, items, audit] = await Promise.all([
      core.call('turn.read', { ...work, turnId }, owner.session),
      core.call('thread.items', work, owner.session),
      core.call('audit.workspace-list', { workspaceId }, administrator.session),
    ]);
    const admitted = ok(audit).auditEvents.filter(
      ({ action }: { action: string }) => action === 'knowledge.notebook.admit'
    );
    return { turn: ok(turn), items: ok(items), admitted };
  };
  const before = await read();
  for (const [name, answer] of Object.entries({ items: before.items, audit: before.admitted }))
    expect(JSON.stringify(answer), name).toContain(notebookRevision);

  await core.stop();
  nameOlder(notebookRevision);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const asOlder = JSON.parse(JSON.stringify(before).replaceAll(notebookRevision, OLDER));
  expect(await read()).toEqual(asOlder);
});
