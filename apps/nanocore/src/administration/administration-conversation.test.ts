// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  proposeConversationDefaults,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function submit(
  input: Readonly<Record<string, unknown>>,
  person: Person = team.administrator,
  requestId = randomUUID()
) {
  return core.call('administration.conversation-submit', input, person.session, requestId);
}

async function modelIsAnswering(): Promise<void> {
  await expect.poll(() => provider.waiting(), { timeout: 20_000 }).toBeTruthy();
}

function itemsOf(body: { originatingWorkspaceId: string; originatingThreadId: string }) {
  return core
    .call(
      'thread.items',
      { workspaceId: body.originatingWorkspaceId, threadId: body.originatingThreadId, limit: 100 },
      team.administrator.session
    )
    .then((reply) => ok(reply).items);
}

describe('the administration conversation', () => {
  it('answers once, continues its Thread, and gives a repeat the same answer', async () => {
    const requestId = randomUUID();
    provider.answer = () => ({ text: 'The server is ready.' });
    const first = ok(await submit({ input: 'Is the server ready?' }, undefined, requestId));
    expect(first).toMatchObject({
      outcome: 'answered',
      item: { type: 'assistant-message', text: 'The server is ready.' },
      turn: { status: 'completed' },
    });
    // Internal Role Tool Identity And Admission: administration instructions use the wire names.
    expectPromptToolAgreement(provider.requests.at(-1)!, [
      'administration.configuration.dispatch',
      'nanohost.runtime-target',
    ]);
    const sent = provider.requests.length;
    expect(ok(await submit({ input: 'Is the server ready?' }, undefined, requestId))).toEqual(
      first
    );
    expect(provider.requests).toHaveLength(sent);

    const threadId = first.originatingThreadId;
    ok(await submit({ input: 'And now?', threadId }));
    const asked = JSON.stringify(provider.requests.at(-1)?.body.messages);
    expect(asked).toContain('Is the server ready?');
    expect(asked).toContain('The server is ready.');
    expect((await itemsOf(first)).map(({ type }: { type: string }) => type)).toEqual([
      'user-message',
      'assistant-message',
      'user-message',
      'assistant-message',
    ]);
  });

  it('is only for administrators', async () => {
    const sent = provider.requests.length;
    const reply = await submit({ input: 'Hello' }, team.owner);
    expect(reply.status, reply.raw).toBe(403);
    expect(provider.requests).toHaveLength(sent);
  });

  it('lets the model read and propose a configuration, and keeps the candidate with the Turn', async () => {
    const proposal = await proposeConversationDefaults(core, provider, team.administrator);
    expect(proposal.candidate).toMatchObject({
      artifactId: expect.stringMatching(/^ar_/),
      artifactVersion: 1,
    });
    expect(proposal.confirmation).toMatchObject({
      action: 'administration.configuration.apply',
    });
  });

  it('gives the model no Workspace that the person cannot administer', async () => {
    provider.answer = (request) =>
      lastToolResult(request) === undefined
        ? {
            toolCalls: [
              {
                name: 'administration_configuration_read',
                arguments: { targetFamily: 'workspace', targetId: `ws_${randomUUID()}` },
              },
            ],
          }
        : { text: 'There is no such Workspace.' };
    expect(ok(await submit({ input: 'Read it.' })).outcome).toBe('answered');
    expect(provider.requests.at(-1)?.raw).not.toContain('"configuration\\"');
  });

  it('ends its Turn with the reason when the provider refuses', async () => {
    provider.answer = () => ({ status: 500, message: 'upstream-detail-7781' });
    const reply = await submit({ input: 'What failed?' });
    expect(ok(reply)).toMatchObject({
      outcome: 'refused',
      item: { type: 'status' },
      turn: { status: 'failed', error: { code: expect.any(String) } },
    });
    expect(reply.raw).not.toContain('upstream-detail-7781');
  });

  it('shows no answer when the person is no longer an administrator', async () => {
    const before = core;
    await before.stop();
    core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    provider.answer = () => ({ text: 'A late answer', hold: true });
    const reply = submit({ input: 'Summarize the server.' });
    await modelIsAnswering();
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: team.setup.record.tokenId },
        team.administrator.session
      )
    );
    provider.settle('complete');
    const { raw, body } = await reply;
    expect(raw).not.toContain('A late answer');
    expect(body.turn.error.code).toBe('deployment_admin_required');
    await core.stop();
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  });

  it('ends a Turn that a crash left, and never asks the model again by itself', async () => {
    const requestId = randomUUID();
    const input = { input: 'Question that a crash interrupts' };
    provider.answer = () => ({ text: 'Partial', hold: true });
    const reply = submit(input, undefined, requestId).catch(() => undefined);
    await modelIsAnswering();
    const sent = provider.requests.length;
    await core.kill();
    expect(await reply).toBeUndefined();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    expect(ok(await submit(input, undefined, requestId))).toMatchObject({
      outcome: 'refused',
      turn: { status: 'interrupted', error: { code: 'server_stopped' } },
    });
    expect(provider.requests).toHaveLength(sent);
  });
});
