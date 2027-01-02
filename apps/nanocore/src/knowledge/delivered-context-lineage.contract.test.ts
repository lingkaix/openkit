// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { zstdDecompressSync } from 'node:zlib';
import { extract } from 'tar-stream';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { contentDigest, page } from '../test-support/workspace-content.js';

/*
 * M7 Slice D (A-KNW-17..19, A-KNW-27..30, A-PRT-20, A-EVD-4/7/8):
 * End-to-end Source revision -> notebook revision citing source:<id>@<digest> -> delivered excerpt
 * -> conversation answer -> workspace.export, with audience recheck on mask/restore, A-KNW-30
 * confirmation notice + preserved quoted history, attribution, learning cursor stripping, and
 * explicit unknown when trace bytes are missing.
 */

// biome-ignore lint/suspicious/noExplicitAny: Model requests and public operation payloads are read by documented keys.
type Any = any;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const isManager = (request: ModelRequest) => toolNames(request).includes('knowledge_result');

const messageText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : '';

const requestText = (request: ModelRequest): string =>
  (request.body?.messages ?? []).map((item: Any) => messageText(item.content)).join('\n');

async function extractExportSections(archive: Buffer): Promise<{
  readonly entryNames: readonly string[];
  readonly knowledgePages: string;
  readonly knowledgeSources: string;
  readonly conversations: string;
  readonly items: unknown[];
  readonly all: string;
}> {
  const entries = extract();
  entries.end(zstdDecompressSync(archive));
  const entryNames: string[] = [];
  let knowledgePages = '';
  let knowledgeSources = '';
  let conversations = '';
  const items: unknown[] = [];
  let all = '';
  for await (const entry of entries) {
    const { name } = entry.header;
    entryNames.push(name);
    const content = (await buffer(entry)).toString('utf8');
    all += `${name}\n${content}\n`;
    if (/^knowledge\/pages\/|^records\/knowledge-pages\.jsonl$/.test(name))
      knowledgePages += `${name}\n${content}\n`;
    if (/^knowledge\/sources\/|^records\/knowledge-sources\.jsonl$/.test(name))
      knowledgeSources += `${name}\n${content}\n`;
    if (name === 'records/items.jsonl') {
      for (const row of content.trim().split('\n')) items.push(JSON.parse(row));
    }
    if (/^records\/(?:items|item-revisions|threads|turns)\.jsonl$/.test(name))
      conversations += `${name}\n${content}\n`;
  }
  return { entryNames, knowledgePages, knowledgeSources, conversations, items, all };
}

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

it('traces Source revision -> notebook revision -> delivered excerpt -> export, rechecks audience on mask/restore, keeps quoted history, strips learning cursor, and reports missing trace bytes as unknown (A-KNW-30, A-PRT-20)', async () => {
  const { workspaceId, owner, administrator } = team;
  const SOURCE_TOKEN = 'amber-compass-742';
  const EXCERPT_TOKEN = 'cobalt-harbor-918';
  const fact = `${EXCERPT_TOKEN} is stored in vault bay 4.`;
  const quotedAnswer = `Verified from the notebook: ${fact}`;

  // 1. Register an attributed Source revision.
  const registered = ok(
    await core.call(
      'knowledge.source.register',
      {
        workspaceId,
        kind: 'document',
        title: 'Harbor Inventory Manifest',
        content: `Primary inventory record: ${SOURCE_TOKEN} is stored in vault bay 4.`,
      },
      owner.session
    )
  ).source as { id: string; contentDigest: string };
  const sourceRef = `source:${registered.id}@${registered.contentDigest}`;

  // 2. Publish notebook revisions citing source:<id>@<digest> and a dependent citing page.
  const head1 = ok(await core.call('knowledge.notebook.list', { workspaceId }, owner.session))
    .notebookRevision as string;
  const created = ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId,
        baseRevision: head1,
        path: 'harbor-vault.md',
        summary: 'Record harbor vault manifest lineage',
        content: page(
          'Harbor Vault',
          `The manifest states ${EXCERPT_TOKEN} is stored in vault bay 4.`,
          { kind: 'workspace', workspaceId },
          [sourceRef]
        ),
      },
      owner.session
    )
  );
  const head2 = created.notebookRevision as string;
  const indexed = ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId,
        baseRevision: head2,
        path: 'harbor-index.md',
        summary: 'Cross-reference harbor vault',
        content: page(
          'Harbor Index',
          'See [Harbor Vault](harbor-vault.md) for current bay allocation.',
          { kind: 'workspace', workspaceId },
          []
        ),
      },
      owner.session
    )
  );

  // Verify attribution is preserved in notebook history.
  const history = ok(await core.call('knowledge.notebook.history', { workspaceId }, owner.session));
  expect(JSON.stringify(history)).toContain('Record harbor vault manifest lineage');
  expect(JSON.stringify(history)).toContain(owner.userId);

  // 3. Deliver an excerpt through the Knowledge Manager into an Assistant conversation answer.
  const threadId = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Harbor Delivery', visibility: 'private' },
      owner.session
    )
  ).id as string;

  const published = ok(await core.call('knowledge.notebook.list', { workspaceId }, owner.session));
  const vault = published.pages.find((entry: { id: string }) => entry.id === 'harbor-vault');
  const revision = indexed.notebookRevision;
  expect(published.notebookRevision).toBe(revision);
  const pageIdentity = {
    revision,
    contentDigest: contentDigest(vault.content),
    sourceReferences: [sourceRef],
  };
  let delivered: unknown;
  let managerAnswer: unknown;
  provider.answer = (request) => {
    const result = lastToolResult(request) as Any;
    if (isManager(request)) {
      if (result === undefined) return use('knowledge_retrieval', { query: EXCERPT_TOKEN });
      if (result.selected)
        return use('knowledge_page_read', { pageId: result.selected[0]?.pageId });
      delivered = result;
      const excerpt = result.content?.match(/The manifest states ([^\n]+)/)?.[1];
      return use('knowledge_result', {
        answer: excerpt,
        citationIds: [result.pageId],
        uncertainty: null,
      });
    }
    if (result === undefined)
      return use('knowledge_ask', { question: `Where is ${EXCERPT_TOKEN}?` });
    managerAnswer = result;
    return { text: `Verified from the notebook: ${result.answer}` };
  };

  const submitted = ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId,
        input: `Where is ${EXCERPT_TOKEN}?`,
        targetRef: 'internal-role:assistant',
      },
      owner.session
    )
  );

  expect(delivered).toMatchObject({ ...pageIdentity, content: vault.content });
  expect(managerAnswer).toMatchObject({ answer: fact, citations: [pageIdentity] });
  const expectedItem = { id: submitted.item.id, type: 'assistant-message', text: quotedAnswer };
  const itemsAfterAnswer = ok(
    await core.call('thread.items', { workspaceId, threadId }, owner.session)
  ).items as Array<{ id: string; turnId: string; type: string; text?: string }>;
  const answerItem = [...itemsAfterAnswer]
    .reverse()
    .find((item) => item.type !== 'user-message' && item.text?.includes(EXCERPT_TOKEN));
  expect(answerItem).toBeDefined();
  expect(answerItem).toMatchObject(expectedItem);

  // Run one maintenance turn to advance learning cursor, then confirm learning cursor is stripped
  // from public turn.read and workspace.export.
  provider.answer = (request) => {
    if (toolNames(request).includes('knowledge_notebook_update')) {
      return use('knowledge_notebook_update', { summary: 'No-op maintenance pass.' });
    }
    return { text: 'Done.' };
  };
  const maintained = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Review recent shared conversation.' },
      owner.session
    )
  );
  const maintenanceTurnRead = ok(
    await core.call(
      'turn.read',
      { workspaceId, threadId: maintained.threadId, turnId: maintained.turnId },
      owner.session
    )
  );
  expect(JSON.stringify(maintenanceTurnRead)).not.toContain('learnedThroughAdmissionOrder');
  expect(JSON.stringify(maintenanceTurnRead)).not.toContain('"knowledgeMaintenance":');

  // 4. Mask harbor-vault: first attempt must refuse with A-KNW-30 confirmation notice listing
  //    dependent citing page and stating that conversations keep their quotes.
  const currentHead = ok(await core.call('knowledge.notebook.list', { workspaceId }, owner.session))
    .notebookRevision as string;
  const maskAsk = await core.call(
    'knowledge.notebook.mask',
    {
      workspaceId,
      pageId: 'harbor-vault',
      baseRevision: currentHead,
      reason: 'Vault bay allocation restricted.',
    },
    administrator.session
  );
  expect(maskAsk.status).toBe(409);
  expect(maskAsk.body.error?.code ?? maskAsk.body.code).toBe('cascade_confirmation_required');
  expect(maskAsk.body.details.affected.citingPageIds).toEqual(['harbor-index']);
  expect(maskAsk.body.details.notice).toMatch(/conversations.*keep/i);
  const confirmationDigest = maskAsk.body.details.confirmationDigest as string;
  expect(confirmationDigest).toBeTruthy();

  ok(
    await core.call(
      'knowledge.notebook.mask',
      {
        workspaceId,
        pageId: 'harbor-vault',
        baseRevision: currentHead,
        reason: 'Vault bay allocation restricted.',
        confirmationDigest,
      },
      administrator.session
    )
  );

  // Audience recheck: masked page disappears from notebook list, retrieval, and app.search.
  const listAfterMask = ok(
    await core.call('knowledge.notebook.list', { workspaceId }, owner.session)
  );
  expect((listAfterMask.pages as Array<{ id: string }>).map((p) => p.id)).not.toContain(
    'harbor-vault'
  );
  expect(JSON.stringify(listAfterMask)).not.toContain(EXCERPT_TOKEN);
  const searchAfterMask = ok(
    await core.call('app.search', { query: EXCERPT_TOKEN }, owner.session)
  );
  const knowledgeHits = (searchAfterMask.items as Array<{ kind: string; id: string }>).filter(
    (entry) => entry.kind === 'knowledge'
  );
  expect(knowledgeHits).toEqual([]);

  // Quoted history stays intact in the conversation thread (A-KNW-30).
  const itemsAfterMask = ok(
    await core.call('thread.items', { workspaceId, threadId }, owner.session)
  ).items as Array<{ text?: string }>;
  expect(itemsAfterMask.some((item) => item.text?.includes(EXCERPT_TOKEN))).toBe(true);
  expect(itemsAfterMask).toContainEqual(expect.objectContaining(expectedItem));

  // Export excludes masked Knowledge page, excludes internal learning cursor / turn-knowledge
  // traces, and preserves quoted conversation history.
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  const archiveRes = await core.send(
    `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`,
    { method: 'GET' },
    administrator.session
  );
  expect(archiveRes.status).toBe(200);
  const sections = await extractExportSections(Buffer.from(await archiveRes.arrayBuffer()));
  expect(sections.entryNames).not.toContain('knowledge/pages/harbor-vault.md');
  expect(sections.knowledgePages).not.toContain('"path":"harbor-vault.md"');
  expect(sections.knowledgePages).not.toContain(EXCERPT_TOKEN);
  expect(sections.knowledgeSources).toContain(registered.id);
  expect(sections.knowledgeSources).toContain(registered.contentDigest);
  expect(sections.conversations).toContain(EXCERPT_TOKEN);
  expect(sections.items).toContainEqual(
    expect.objectContaining({ ...expectedItem, turnId: answerItem!.turnId })
  );
  expect(sections.all).not.toContain('learnedThroughAdmissionOrder');
  expect(sections.all).not.toMatch(/knowledgeTraces|turn-knowledge/);

  // 5. Missing trace bytes on disk must surface explicit unknown (`sourcesCannotBeChecked: true`)
  //    on a subsequent Assistant turn instead of pretending the delivered context still holds.
  const traceDir = join(
    team.dataRoot,
    'workspaces',
    workspaceId,
    'threads',
    threadId,
    'turns',
    answerItem!.turnId,
    'retrieval-traces'
  );
  const traceFiles = readdirSync(traceDir);
  expect(traceFiles.length).toBeGreaterThan(0);
  const traceBody = readFileSync(join(traceDir, traceFiles[0]!), 'utf8');
  expect(traceBody).toContain('harbor-vault');
  const selected = traceFiles.flatMap(
    (name) => JSON.parse(readFileSync(join(traceDir, name), 'utf8')).selected
  );
  expect(selected.filter((entry) => !entry.delivery)).toContainEqual(
    expect.objectContaining({
      reference: expect.objectContaining({ objectId: 'harbor-vault' }),
      ...pageIdentity,
    })
  );
  renameSync(traceDir, `${traceDir}-missing`);

  let seenPrompt = '';
  provider.answer = (request) => {
    seenPrompt = requestText(request);
    return { text: 'Noted that prior Knowledge sources cannot be verified.' };
  };
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId,
        input: 'Confirm whether the earlier harbor note is still valid.',
        targetRef: 'internal-role:assistant',
      },
      owner.session
    )
  );
  expect(seenPrompt).toContain('"sourcesCannotBeChecked":true');

  // 6. Backup + archive + restore preserves the mask so masked bytes never reappear after restore.
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  ok(
    await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      administrator.session
    )
  );
  await expect
    .poll(
      async () =>
        (await core.call('workspace.archive', { workspaceId }, owner.session)).body?.state,
      { timeout: 30_000 }
    )
    .toBe('archived');
  ok(
    await core.call(
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, administrator.session),
      administrator.session
    )
  );
  const listAfterRestore = ok(
    await core.call('knowledge.notebook.list', { workspaceId }, owner.session)
  );
  expect((listAfterRestore.pages as Array<{ id: string }>).map((p) => p.id)).not.toContain(
    'harbor-vault'
  );
  expect(JSON.stringify(listAfterRestore)).not.toContain(EXCERPT_TOKEN);
  // Prove the suppression row itself survived backup-restore (not just the post-mask Git head).
  const recreateSuppressed = await core.call(
    'knowledge.notebook.create',
    {
      workspaceId,
      baseRevision: listAfterRestore.notebookRevision,
      path: 'harbor-vault.md',
      summary: 'Attempt to recreate masked page after restore',
      content: page('Harbor Vault', 'Fresh text on masked page ID.', {
        kind: 'workspace',
        workspaceId,
      }),
    },
    owner.session
  );
  expect(recreateSuppressed).toMatchObject({
    status: 409,
    body: {
      code: 'conflict',
      details: {
        reason: 'suppressed_page_conflict',
        pageIds: ['harbor-vault'],
      },
    },
  });
}, 180_000);
