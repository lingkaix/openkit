// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { convertOldForgetRequests } from '../../scripts/convert-old-forget-requests.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

/*
 * An old memory.forget intent still holds the page text. The new Core refuses the repeat of that
 * finished request until the one-off conversion removes the text. The conversion is not a product path.
 */

const MARKER = 'old-forget-page-text-1224';
const PAGE = 'lantern';

let team: Awaited<ReturnType<typeof seedTeam>>;
let personalId: string;

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  try {
    const { items } = ok(await core.call('workspace.list', {}, team.owner.session));
    personalId = items.find(
      ({ workspace }: { workspace: { kind: string } }) => workspace.kind === 'personal'
    ).workspace.id;
  } finally {
    await core.stop();
  }
});

afterAll(disposeCores);

it('converts an old finished forget request so its repeat gives the first answer', async () => {
  const core = await start(team.dataRoot);
  const requestId = randomUUID();
  let first: unknown;
  let pendingRequestId = '';
  let threadId = '';
  let backupId = '';
  try {
    ok(
      await call(core, 'memory.create', {
        baseRevision: null,
        pageId: PAGE,
        summary: 'Remember the lantern',
        content: page('Lantern', `The lantern is ${MARKER}.`, {
          kind: 'user',
          userId: team.owner.userId,
        }),
      })
    );
    const { pages, notebookRevision } = ok(await call(core, 'memory.list', {}));
    const { digest } = pages.find(({ id }: { id: string }) => id === PAGE);
    const asked = ok(
      await core.call(
        'memory.forget.prepare',
        { workspaceId: personalId, pageId: PAGE, notebookRevision, digest },
        team.owner.session,
        requestId
      )
    );
    pendingRequestId = asked.pendingRequestId;
    threadId = asked.threadId;
    ok(
      await call(core, 'approval.respond', {
        workspaceId: personalId,
        threadId,
        turnId: asked.turnId,
        approvalRequestId: pendingRequestId,
        decision: 'granted',
      })
    );
    first = ok(
      await core.call(
        'memory.forget',
        { workspaceId: personalId, threadId, pendingRequestId },
        team.owner.session,
        requestId
      )
    );
    backupId = 'wsbak_00000000-0000-7000-8000-000000001224';
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId: personalId, backupId, purpose: 'backup' },
        team.administrator.session
      )
    );
  } finally {
    await core.stop();
  }

  putOldContent(liveDatabase(), pendingRequestId, `The lantern is ${MARKER}.`);
  putOldContent(
    backupDatabase(team.dataRoot, backupId),
    pendingRequestId,
    `The lantern is ${MARKER}.`
  );

  const refusedCore = await start(team.dataRoot);
  try {
    const refused = await refusedCore.call(
      'memory.forget',
      { workspaceId: personalId, threadId, pendingRequestId },
      team.owner.session,
      requestId
    );
    expect(refused.status).toBe(409);
    expect(refused.body?.code).toBe('recovery_required');
    expect(() => convertOldForgetRequests({ dataRoot: team.dataRoot })).toThrow(/holds/);
  } finally {
    await refusedCore.stop();
  }

  const dry = convertOldForgetRequests({ dataRoot: team.dataRoot, dryRun: true });
  expect(dry.dryRun).toBe(true);
  expect(dry.intentsConverted).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(dry)).not.toContain(MARKER);
  expect(await filesHolding(team.dataRoot, personalId, MARKER)).not.toEqual([]);

  const converted = convertOldForgetRequests({ dataRoot: team.dataRoot });
  expect(converted.intentsConverted).toBe(dry.intentsConverted);
  expect(JSON.stringify(converted)).not.toContain(MARKER);
  expect(await filesHolding(team.dataRoot, personalId, MARKER)).toEqual([]);
  expect(intentOf(liveDatabase(), pendingRequestId)).not.toHaveProperty('content');

  const again = convertOldForgetRequests({ dataRoot: team.dataRoot });
  expect(again.intentsConverted).toBe(0);
  expect(again.backupsResealed).toBe(0);

  const replay = await start(team.dataRoot);
  try {
    expect(
      ok(
        await replay.call(
          'workspace.backup-verify',
          { workspaceId: personalId, backupId },
          team.administrator.session
        )
      ).disposition
    ).toBe('verified');
    const repeated = ok(
      await replay.call(
        'memory.forget',
        { workspaceId: personalId, threadId, pendingRequestId },
        team.owner.session,
        requestId
      )
    );
    expect(repeated).toEqual(first);
  } finally {
    await replay.stop();
  }
}, 180_000);

it('changes nothing when a memory.forget intent has a member it does not know', async () => {
  const database = liveDatabase();
  const sqlite = new Database(database);
  const row = sqlite
    .prepare(
      `SELECT request_id AS requestId, governed_intent_json AS intent
       FROM pending_requests WHERE governed_intent_json LIKE '%memory.forget%' LIMIT 1`
    )
    .get() as { requestId: string; intent: string };
  const intent = JSON.parse(row.intent) as Record<string, unknown>;
  intent.extra = 'unknown';
  const changed = JSON.stringify(intent);
  sqlite
    .prepare(`UPDATE pending_requests SET governed_intent_json = ? WHERE request_id = ?`)
    .run(changed, row.requestId);
  sqlite.close();

  expect(() => convertOldForgetRequests({ dataRoot: team.dataRoot })).toThrow(/does not know/);
  const after = new Database(database, { readonly: true });
  try {
    const kept = after
      .prepare(`SELECT governed_intent_json AS intent FROM pending_requests WHERE request_id = ?`)
      .get(row.requestId) as { intent: string };
    expect(kept.intent).toBe(changed);
  } finally {
    after.close();
  }
});

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });

const call = (core: Core, operation: string, input: object, person: Person = team.owner) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session);

function liveDatabase(): string {
  return workspaceGenerationPath(join(team.dataRoot, 'workspaces', personalId), personalId, 1);
}

function backupDatabase(dataRoot: string, backupId: string): string {
  return join(
    dataRoot,
    'server',
    'backups',
    'workspaces',
    personalId,
    backupId,
    'db',
    'workspace.sqlite'
  );
}

function putOldContent(databasePath: string, requestId: string, content: string): void {
  const sqlite = new Database(databasePath);
  try {
    const row = sqlite
      .prepare(`SELECT governed_intent_json AS intent FROM pending_requests WHERE request_id = ?`)
      .get(requestId) as { intent: string };
    const intent = JSON.parse(row.intent) as Record<string, unknown>;
    intent.content = content;
    sqlite
      .prepare(`UPDATE pending_requests SET governed_intent_json = ? WHERE request_id = ?`)
      .run(JSON.stringify(intent), requestId);
  } finally {
    sqlite.close();
  }
}

function intentOf(databasePath: string, requestId: string): Record<string, unknown> {
  const sqlite = new Database(databasePath, { readonly: true });
  try {
    const row = sqlite
      .prepare(`SELECT governed_intent_json AS intent FROM pending_requests WHERE request_id = ?`)
      .get(requestId) as { intent: string };
    return JSON.parse(row.intent) as Record<string, unknown>;
  } finally {
    sqlite.close();
  }
}

async function filesHolding(
  dataRoot: string,
  workspaceId: string,
  words: string
): Promise<string[]> {
  const found: string[] = [];
  const roots = [
    join(dataRoot, 'workspaces', workspaceId),
    join(dataRoot, 'server', 'backups', 'workspaces', workspaceId),
  ];
  for (const root of roots) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      if ((await readFile(path)).includes(words)) found.push(path.slice(dataRoot.length + 1));
    }
  }
  return found;
}
