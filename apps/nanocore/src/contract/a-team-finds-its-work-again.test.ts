// openkit-test-platform: posix
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  joinWorkspace,
  ok,
  openSession,
  PASSWORD,
  type Person,
  setUpAdministrator,
  startCore,
  startEmptyDeployment,
  stopCaseCores,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  admitConversations,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  type ContentRead,
  downloadFile,
  importFile,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

const QUESTION = 'What did we decide about the launch?';
const ANSWER = 'You decided to launch in the spring.';

let provider: ModelProvider;

beforeAll(async () => {
  provider = await startModelProvider(() => ({ text: ANSWER }));
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The administrator invites one person, who then registers and signs in. */
async function admit(core: Core, administrator: Person, name: string): Promise<Person> {
  const { code } = ok(
    await core.call(
      'user.registration-invite',
      {
        email: `${name}@example.invalid`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  );
  ok(
    await core.request('/api/auth/registration/complete', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code, name, password: PASSWORD }),
    })
  );
  return openSession(core, name);
}

/** Asks the Assistant in the private conversation of this person. */
async function ask(core: Core, workspaceId: string, session: Person['session']) {
  const { id: threadId } = ok(
    await core.call('thread.create', { workspaceId, name: 'Assistant' }, session)
  );
  const thread = { workspaceId, threadId };
  const input = { ...thread, input: QUESTION, targetRef: 'internal-role:assistant' };
  ok(await core.call('conversation.submit', input, session));
  expect(provider.requests.at(-1)?.raw).toContain(QUESTION);
  return thread;
}

/** The texts of one conversation, in their order. */
async function conversation(core: Core, thread: object, session: Person['session']) {
  const { items } = ok(await core.call('thread.items', { ...thread, limit: 50 }, session));
  return items
    .filter(({ type }: { type: string }) => /^(user|assistant)-message$/.test(type))
    .map(({ text }: { text: string }) => text);
}

describe('the ordinary work of', () => {
  it('a team goes from the first start through invitation, shared content and a conversation to a restart', async () => {
    // A-IDN-1, A-FLT-57, A-PRT-25
    let { core, setupToken } = await startEmptyDeployment(false);
    ok(await setUpAdministrator(core, setupToken));
    await core.stop();
    await useModelProvider(core.dataRoot, provider);
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const administrator = await openSession(core, 'administrator');
    await admitConversations(core, provider, administrator);
    const lead = await admit(core, administrator, 'lead');
    const guest = await admit(core, administrator, 'guest');
    const { id: workspaceId } = ok(
      await core.call('workspace.create', { name: 'Launch' }, lead.session)
    );
    await joinWorkspace(core, workspaceId, lead, guest);
    const content: readonly ContentRead[] = [
      ...(await writeWorkspaceContent(core, workspaceId, lead)),
      ...(await writeKnowledge(core, workspaceId, lead)),
    ];
    const thread = await ask(core, workspaceId, guest.session);

    for (const restarted of [false, true]) {
      if (restarted) {
        await core.stop();
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      }
      const again = await openSession(core, 'guest');
      expect(again.userId).toBe(guest.userId);
      for (const { session } of [lead, guest, again])
        for (const { name, operation, input, marker } of content) {
          const reply = await core.call(operation, input, session);
          expect(ok(reply) && reply.raw, name).toContain(marker);
        }
      const found = await core.call('app.search', { query: 'lapwing' }, guest.session);
      expect(ok(found) && found.raw).toContain(workspaceId);
      expect(await conversation(core, thread, guest.session)).toEqual([QUESTION, ANSWER]);
    }
  });

  it('one person on an own computer needs no account and survives a restart', async () => {
    // A-FLT-57, A-PRT-25
    const dataRoot = join(await fixtureRoot(), 'data');
    let core = await startCore({ dataRoot });
    await core.stop();
    await useModelProvider(dataRoot, provider);
    core = await startCore({ dataRoot });
    const local = { userId: '', email: '', session: {} };
    await admitConversations(core, provider, local);
    const { id: workspaceId } = ok(await core.call('workspace.create', { name: 'Notes' }));
    const file = { title: 'Plan', bytes: 'Launch in the spring' };
    const { artifactId } = ok(await importFile(core, workspaceId, file, {}));
    const thread = await ask(core, workspaceId, {});
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.stop();
        core = await startCore({ dataRoot });
      }
      expect(await conversation(core, thread, {})).toEqual([QUESTION, ANSWER]);
      const version = { workspaceId, artifactId, artifactVersion: 1 };
      expect(ok(await downloadFile(core, version, {}))).toBe(file.bytes);
    }
  });
});
