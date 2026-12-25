// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  expectMessageToolsOffered,
  lastMessageTextOf,
} from '../test-support/internal-agent-prompts.js';
import {
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Machine-facing texts that Core sends to agents match the real Tools and surfaces Core offers
 * (machine-text-truth-1224). Each case names the historical fault class it would have caught.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const { notebookRevision: baseRevision } = ok(
    await core.call(
      'knowledge.notebook.list',
      { workspaceId: team.workspaceId },
      team.owner.session
    )
  );
  ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId: team.workspaceId,
        baseRevision,
        path: 'ferry.md',
        summary: 'Add ferry',
        content: page('Ferry timetable', 'The ferry leaves at nine.', {
          kind: 'workspace',
          workspaceId: team.workspaceId,
        }),
      },
      team.owner.session
    )
  );
});

beforeEach(async () => {
  core = await runningCore(core);
  provider.requests.length = 0;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);

const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });

function play(...steps: ((request: ModelRequest) => object)[]) {
  provider.answer = (request) =>
    // biome-ignore lint/suspicious/noExplicitAny: Stand-in replies match the stub contract.
    steps.shift()!(request) as any;
}

it('Knowledge Manager server messages and Tool guidance name only Tools offered on the wire (catches IA1)', async () => {
  // Fault caught: IA1 — Knowledge Manager authoring guidance, retry reminders, and Tool-error
  // guidance previously taught dotted names (knowledge.notebook.edit, knowledge.notebook.update,
  // knowledge.retrieval, knowledge.result) while the Provider wire offers only underscored names.

  // 1. Maintenance run: checks authoring guidance (turn 1) and hand-in reminder (turn 2).
  const maintenanceRequests: ModelRequest[] = [];
  play(
    (request) => {
      maintenanceRequests.push(request);
      return { text: 'Plain text without calling the update Tool.' };
    },
    (request) => {
      maintenanceRequests.push(request);
      return use('knowledge_notebook_update', { summary: 'No changes needed.' });
    }
  );
  ok(await call('knowledge.tell', { content: 'The harbour clock strikes at noon.' }));
  expect(maintenanceRequests).toHaveLength(2);
  const maintenancePayload = JSON.parse(lastMessageTextOf(maintenanceRequests[0]!, 'user')) as {
    authoring: string;
  };
  const authoringTools = expectMessageToolsOffered(maintenanceRequests[0]!, [
    maintenancePayload.authoring,
  ]);
  expect(authoringTools.length).toBeGreaterThan(0);

  const maintenanceReminder = lastMessageTextOf(maintenanceRequests[1]!, 'user');
  const reminderTools = expectMessageToolsOffered(maintenanceRequests[1]!, [maintenanceReminder]);
  expect(reminderTools.length).toBeGreaterThan(0);

  // 2. Question run: checks hand-in reminder (turn 2), search-before-empty guidance (turn 3),
  //    and unoffered-page guidance (turn 4) — never inspecting user questions or page prose.
  const questionRequests: ModelRequest[] = [];
  play(
    (request) => {
      questionRequests.push(request);
      return { text: 'Plain text without calling the result Tool.' };
    },
    (request) => {
      questionRequests.push(request);
      return use('knowledge_result', {
        answer: 'No evidence.',
        citationIds: [],
        uncertainty: 'Nothing checked yet.',
      });
    },
    (request) => {
      questionRequests.push(request);
      return use('knowledge_page_read', { pageId: 'openkit:workspace/not-offered' });
    },
    (request) => {
      questionRequests.push(request);
      return { text: 'Done inspecting guidance.' };
    }
  );
  const questionReply = await call('knowledge.ask', { question: 'When does the ferry leave?' });
  expect(questionReply).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
  expect(questionRequests).toHaveLength(4);

  const questionReminder = lastMessageTextOf(questionRequests[1]!, 'user');
  expect(
    expectMessageToolsOffered(questionRequests[1]!, [questionReminder]).length
  ).toBeGreaterThan(0);

  const searchFirstGuidance = lastMessageTextOf(questionRequests[2]!, 'tool');
  expect(
    expectMessageToolsOffered(questionRequests[2]!, [searchFirstGuidance]).length
  ).toBeGreaterThan(0);

  const unofferedPageGuidance = lastMessageTextOf(questionRequests[3]!, 'tool');
  expect(
    expectMessageToolsOffered(questionRequests[3]!, [unofferedPageGuidance]).length
  ).toBeGreaterThan(0);
});
