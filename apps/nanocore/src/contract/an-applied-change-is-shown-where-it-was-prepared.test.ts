// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administer, renameProvider } from '../test-support/administration-conversation.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

/*
 * An administrator confirms a change of the configuration that the conversation prepared. The
 * conversation then shows what came of it, so that nobody who opens it later takes an applied change
 * for one that still waits (legacy:docs/specs/20260704-chat_mode_assistant.md, Candidate Confirmation And Application).
 */
describe('a change of the configuration that an administrator confirmed', () => {
  let team: Awaited<ReturnType<typeof seedTeam>>;
  let provider: ModelProvider;

  beforeAll(async () => {
    team = await seedTeam();
    provider = await startModelProvider();
    const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    await configureModelProvider(setupCore, team.administrator.session, provider);
    await setupCore.stop();
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  const open = async () => startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });

  /** The changes and outcomes that a Thread shows, in the order in which they came. */
  async function shown(core: Core, place: { workspaceId: string; threadId: string }) {
    const { workspaceId, threadId } = place;
    const { session } = team.administrator;
    const { items } = ok(await core.call('thread.items', { workspaceId, threadId }, session));
    const references = items.filter(({ type }: { type: string }) => type === 'artifact-reference');
    return Promise.all(
      references.map(async ({ artifactId }: { artifactId: string }) => {
        const artifact = ok(await core.call('artifact.read', { workspaceId, artifactId }, session));
        expect(artifact).toMatchObject({ version: 1, status: 'ready', threadId });
        return JSON.parse(artifact.content.body);
      })
    );
  }

  const confirm = (
    core: Core,
    { candidate, confirmation }: Record<string, unknown>,
    requestId: string
  ) =>
    core.call(
      'administration.configuration-apply',
      { candidate, confirmation },
      team.administrator.session,
      requestId
    );

  it('is shown with its outcome in the conversation that prepared it, once', async () => {
    const core = await open();
    const { results, ...place } = await administer(
      core,
      provider,
      team.administrator,
      renameProvider('A clearer name')
    );
    const [, proposal] = results;
    expect(await shown(core, place)).toEqual([proposal.preview]);

    const requestId = randomUUID();
    const applied = ok(await confirm(core, proposal, requestId));
    expect(applied).toMatchObject({ candidate: proposal.candidate, persisted: true });
    expect(await shown(core, place)).toEqual([proposal.preview, applied]);

    // Neither a repeat nor another start of Core shows it again or loses it.
    expect(ok(await confirm(core, proposal, requestId))).toEqual(applied);
    await core.kill();
    const later = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    expect(ok(await confirm(later, proposal, requestId))).toEqual(applied);
    expect(await shown(later, place)).toEqual([proposal.preview, applied]);

    // The conversation goes on after it.
    const more = await administer(later, provider, team.administrator, [], place.threadId);
    expect(more.threadId).toBe(place.threadId);
    await later.stop();
  }, 120_000);

  it('is shown while the Assistant already answers the next message there', async () => {
    const core = await open();
    const { results, ...place } = await administer(
      core,
      provider,
      team.administrator,
      renameProvider('Another name')
    );
    const [, proposal] = results;
    const before = provider.answer;
    let goOn = () => {};
    const asked = new Promise<void>((resolve) => {
      provider.answer = async () => {
        resolve();
        await new Promise<void>((settle) => {
          goOn = settle;
        });
        return { text: 'Here I am again.' };
      };
    });
    const next = core.call(
      'administration.conversation-submit',
      { input: 'And what else is there?', threadId: place.threadId },
      team.administrator.session
    );
    try {
      await asked;
      const applied = ok(await confirm(core, proposal, randomUUID()));
      expect(await shown(core, place)).toEqual([proposal.preview, applied]);
    } finally {
      goOn();
      provider.answer = before;
    }
    expect(ok(await next)).toMatchObject({ outcome: 'answered' });
    await core.stop();
  }, 120_000);

  it('is made and reported also when its conversation is archived, which shows nothing more', async () => {
    const core = await open();
    const { results, ...place } = await administer(
      core,
      provider,
      team.administrator,
      renameProvider('A last name')
    );
    const [, proposal] = results;
    const { session } = team.administrator;
    const { workspaceId, threadId } = place;
    ok(await core.call('thread.archive', { workspaceId, threadId }, session));
    const itemsBefore = ok(
      await core.call('thread.items', { workspaceId, threadId }, session)
    ).items;
    expect(await shown(core, place)).toEqual([proposal.preview]);
    const requestId = randomUUID();
    const applied = ok(await confirm(core, proposal, requestId));
    expect(applied).toMatchObject({ persisted: true });
    expect(ok(await confirm(core, proposal, requestId))).toEqual(applied);
    expect(await shown(core, place)).toEqual([proposal.preview]);
    expect(ok(await core.call('thread.items', { workspaceId, threadId }, session)).items).toEqual(
      itemsBefore
    );
    await core.stop();
  }, 120_000);
});
