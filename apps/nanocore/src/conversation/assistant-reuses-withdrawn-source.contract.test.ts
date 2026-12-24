// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { toolNames } from '../test-support/goals.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A-POL-123: earlier Tool results must not restore access after a source is withdrawn.
 * The Assistant asks Knowledge, the page is deleted, and the next message must not reuse that answer.
 */

const MARKER = 'violet-lantern-51';
const PAGE = 'lantern';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let followUp = false;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  ok(
    await call('knowledge.notebook.create', {
      baseRevision,
      path: `${PAGE}.md`,
      summary: 'Add the lantern',
      content: page('Lantern', `The lantern is ${MARKER}.`, {
        kind: 'workspace',
        workspaceId: team.workspaceId,
      }),
    })
  );
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('A-POL-123: the Assistant does not reuse an earlier answer after its Knowledge source is withdrawn', async () => {
  const { workspaceId, owner } = team;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, owner.session);
  provider.answer = (request: ModelRequest) => {
    // biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
    const result = lastToolResult(request) as any;
    if (toolNames(request).includes('knowledge_result')) {
      if (result === undefined)
        return { toolCalls: [{ name: 'knowledge_retrieval', arguments: { query: MARKER } }] };
      if (result.selected)
        return {
          toolCalls: [
            { name: 'knowledge_page_read', arguments: { pageId: result.selected[0]?.pageId } },
          ],
        };
      return {
        toolCalls: [
          {
            name: 'knowledge_result',
            arguments: { answer: MARKER, citationIds: [result.pageId], uncertainty: null },
          },
        ],
      };
    }
    if (!followUp && result === undefined)
      return {
        toolCalls: [{ name: 'knowledge_ask', arguments: { question: 'What is the lantern?' } }],
      };
    return { text: followUp ? 'I still have the earlier answer.' : `The lantern is ${MARKER}.` };
  };

  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  ok(
    await call('conversation.submit', {
      threadId,
      targetRef: 'internal-role:assistant',
      input: 'What is the lantern?',
    })
  );
  const first = ok(await call('thread.items', { threadId })).items as Array<{
    type: string;
    text?: string;
  }>;
  expect(
    first.some((item) => item.type === 'assistant-message' && item.text?.includes(MARKER))
  ).toBe(true);

  const listed = ok(await call('knowledge.notebook.list', {}));
  const current = listed.pages.find(({ id }: { id: string }) => id === PAGE);
  ok(
    await call('knowledge.notebook.delete', {
      baseRevision: listed.notebookRevision,
      path: `${PAGE}.md`,
      expectedContentDigest: current.contentDigest,
      confirmRemoval: true,
      summary: 'Remove the lantern',
    })
  );

  followUp = true;
  provider.requests.length = 0;
  const reply = await call('conversation.submit', {
    threadId,
    targetRef: 'internal-role:assistant',
    input: 'Repeat what you found.',
  });
  const later = ok(await call('thread.items', { threadId })).items as Array<{
    type: string;
    text?: string;
  }>;
  expect(reply).toMatchObject({
    status: 502,
    body: { code: 'internal_agent_context_source_unavailable' },
  });
  expect(provider.requests.some((request) => request.raw.includes(MARKER))).toBe(false);
  expect(
    later.some((item) => item.type === 'assistant-message' && item.text?.includes(MARKER))
  ).toBe(true);
  expect(
    later.some(
      (item) =>
        item.type === 'assistant-message' && item.text === 'I still have the earlier answer.'
    )
  ).toBe(false);
});
