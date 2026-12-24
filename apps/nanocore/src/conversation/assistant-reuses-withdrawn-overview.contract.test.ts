// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

/*
 * A-POL-123: an earlier answer that cited the overview, without a search, must not be reused after
 * that overview text is withdrawn. A current overview and a Turn that never used the notebook stay
 * usable.
 */

const OVERVIEW = 'amber-compass-51';
const overviewPage = (body: string) => `---\nokf_version: "0.2"\n---\n# Overview\n\n${body}\n`;
const question = 'Where is the amber compass?';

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

const call = (operation: string, input: object) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);

async function writeOverview(body: string) {
  const { notebookRevision } = ok(await call('knowledge.notebook.list', {}));
  ok(
    await call('knowledge.notebook.update', {
      baseRevision: notebookRevision,
      summary: 'Write the overview.',
      changes: [{ path: 'index.md', content: overviewPage(body) }],
    })
  );
}

/** The overview that the Knowledge Manager received with this question. */
function overviewOf(request: ModelRequest): string {
  for (const message of request.body?.messages ?? []) {
    const text =
      typeof message.content === 'string'
        ? message.content
        : (message.content ?? []).map((part: { text?: string }) => part.text ?? '').join('');
    try {
      const task = JSON.parse(text) as { overviews?: Array<{ pageId?: string }> };
      const pageId = task.overviews?.[0]?.pageId;
      if (pageId && text.includes(OVERVIEW)) return pageId;
    } catch {
      // The question of the Knowledge Manager is one JSON text.
    }
  }
  throw new Error('The Knowledge Manager got no overview.');
}

function citeOverview(follow: boolean) {
  provider.answer = (request: ModelRequest) => {
    // biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
    const result = lastToolResult(request) as any;
    if (toolNames(request).includes('knowledge_result')) {
      return {
        toolCalls: [
          {
            name: 'knowledge_result',
            arguments: {
              answer: OVERVIEW,
              citationIds: [overviewOf(request)],
              uncertainty: null,
            },
          },
        ],
      };
    }
    if (!follow && result === undefined)
      return { toolCalls: [{ name: 'knowledge_ask', arguments: { question } }] };
    return {
      text: follow ? 'The overview is still current.' : `The compass is ${OVERVIEW}.`,
    };
  };
}

async function askOnce() {
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  citeOverview(false);
  ok(
    await call('conversation.submit', {
      threadId,
      targetRef: 'internal-role:assistant',
      input: question,
    })
  );
  const first = ok(await call('thread.items', { threadId })).items as Array<{
    type: string;
    text?: string;
  }>;
  expect(
    first.some((item) => item.type === 'assistant-message' && item.text?.includes(OVERVIEW))
  ).toBe(true);
  return threadId;
}

it('A-POL-123: a later message still answers when the earlier Turn never used the notebook', async () => {
  provider.answer = () => ({ text: 'Hello.' });
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  ok(
    await call('conversation.submit', {
      threadId,
      targetRef: 'internal-role:assistant',
      input: 'Hello.',
    })
  );
  provider.answer = () => ({ text: 'Still here.' });
  const reply = await call('conversation.submit', {
    threadId,
    targetRef: 'internal-role:assistant',
    input: 'Are you there?',
  });
  expect(reply.status).toBe(200);
});

describe('A-POL-123: an earlier answer that cited the overview', () => {
  it('still answers while that overview is current', async () => {
    await writeOverview(`The amber compass is ${OVERVIEW}.`);
    const threadId = await askOnce();
    citeOverview(true);
    provider.requests.length = 0;
    const reply = await call('conversation.submit', {
      threadId,
      targetRef: 'internal-role:assistant',
      input: 'Repeat what you found.',
    });
    expect(reply.status).toBe(200);
    const later = ok(await call('thread.items', { threadId })).items as Array<{
      type: string;
      text?: string;
    }>;
    expect(
      later.some(
        (item) =>
          item.type === 'assistant-message' && item.text === 'The overview is still current.'
      )
    ).toBe(true);
  });

  it('does not reuse that answer after the overview text is withdrawn', async () => {
    await writeOverview(`The amber compass is ${OVERVIEW}.`);
    const threadId = await askOnce();
    await writeOverview('The shelves hold spare rope.');
    provider.answer = () => ({ text: 'I still have the earlier answer.' });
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
    expect(provider.requests.some((request) => request.raw.includes(OVERVIEW))).toBe(false);
    expect(
      later.some((item) => item.type === 'assistant-message' && item.text?.includes(OVERVIEW))
    ).toBe(true);
    expect(
      later.some(
        (item) =>
          item.type === 'assistant-message' && item.text === 'I still have the earlier answer.'
      )
    ).toBe(false);
  });
});
