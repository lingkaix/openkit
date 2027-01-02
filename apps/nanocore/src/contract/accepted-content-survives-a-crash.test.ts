// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  type ContentRead,
  contentDigest,
  downloadFile,
  importFile,
  page,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(() => ({ text: 'The answer is petrel.' }));
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setupCore, team.administrator.session, provider);
  await setupCore.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function openDeployment(): Promise<Core> {
  return startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
}

/** Reads every piece, ends the process at once, and requires the same answers from the next start. */
async function expectKept(core: Core, reads: readonly ContentRead[]): Promise<Core> {
  const { session } = team.owner;
  const read = async (from: Core) => {
    const replies: Record<string, unknown> = {};
    for (const { name, operation, input, marker } of reads) {
      const reply = await from.call(operation, input, session);
      expect([reply.status, reply.raw.includes(marker)], name).toEqual([200, true]);
      replies[name] = reply.body;
    }
    return replies;
  };
  const before = await read(core);
  await core.kill();
  const next = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect(await read(next)).toEqual(before);
  return next;
}

describe('accepted content after a crash', () => {
  it('keeps the same identity and text when the process dies right after acceptance', async () => {
    // A-FLT-57, A-FLT-93, A-STO-11, A-STO-12, A-STO-61
    const { workspaceId, owner, member } = team;
    const core = await openDeployment();
    const content = await writeWorkspaceContent(core, workspaceId, owner);
    const members = {
      name: 'the members',
      operation: 'workspace.member-list',
      input: { workspaceId },
      marker: member.userId,
    };
    const next = await expectKept(core, [...content, members]);
    const { artifactId } = content.at(-1)!.input as { artifactId: string };
    const version = { workspaceId, artifactId, artifactVersion: 1 };
    const file = await downloadFile(next, version, owner.session);
    expect([file.status, file.raw.endsWith('\n\nBytes osprey')]).toEqual([200, true]);
  });

  it('keeps Knowledge and Memory', async () => {
    // A-FLT-57, A-FLT-93, A-STO-12, A-STO-61
    const { workspaceId, owner } = team;
    const core = await openDeployment();
    const knowledge = await writeKnowledge(core, workspaceId, owner);
    const memory = {
      baseRevision: null,
      pageId: 'reading-style',
      summary: 'Remember my reading style',
      content: page('Reading style', 'Memory wagtail', { kind: 'user', userId: owner.userId }),
    };
    ok(await core.call('memory.create', memory, owner.session));
    const input = { pageId: memory.pageId };
    await expectKept(core, [
      ...knowledge,
      { name: 'a Memory page', operation: 'memory.read', input, marker: 'Memory wagtail' },
    ]);
  });

  it('keeps a question to the Assistant and its answer', async () => {
    // A-FLT-57, A-FLT-93, A-STO-12
    const { workspaceId, owner, administrator } = team;
    const core = await openDeployment();
    await admitConversations(core, provider, administrator);
    const place = { workspaceId, name: 'Question' };
    const { id: threadId } = ok(await core.call('thread.create', place, owner.session));
    const targetRef = 'internal-role:assistant';
    const question = { workspaceId, threadId, input: 'Which bird is it?', targetRef };
    const { turn } = ok(await core.call('conversation.submit', question, owner.session));
    const input = { workspaceId, threadId, turnId: turn.id };
    await expectKept(core, [
      { name: 'the answer', operation: 'turn.read', input, marker: 'petrel' },
      {
        name: 'the question',
        operation: 'turn.read',
        input,
        marker: 'Which bird is it?',
      },
    ]);
  });

  it('keeps everything that it acknowledged when the process dies under concurrent work', async () => {
    // A-FLT-57, A-FLT-58, A-FLT-93, A-STO-12: an acknowledgement follows the durable commit that covers it.
    let core = await openDeployment();
    const { workspaceId, owner } = team;
    const app = ok(
      await core.call(
        'kernel.apps.create',
        {
          workspaceId,
          format: 'openkit.light-app',
          schemaVersion: 1,
          title: 'Log',
          purpose: 'Keep entries.',
          collections: [
            {
              name: 'entries',
              type: 'base',
              description: 'Entries.',
              fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
              indexes: [],
            },
          ],
        },
        owner.session
      )
    );
    const acknowledged = {
      threads: [] as string[],
      records: [] as { readonly id: string; readonly note: string }[],
    };
    const materials: { materialId: string; revisionId: string; content: string }[] = [];
    const files: { artifactId: string; bytes: string }[] = [];
    let alive = true;
    /** Repeats one kind of work until the process is gone; only a complete reply counts. */
    const repeat = async (work: (index: number) => Promise<void>) => {
      for (let index = 0; alive; index += 1) {
        try {
          await work(index);
        } catch (error) {
          if (alive) throw error;
        }
      }
    };
    const call = async (operation: string, input: object) =>
      ok(await core.call(operation, { workspaceId, ...input }, owner.session));
    const lanes = [
      repeat(async (index) => {
        const { id } = await call('thread.create', {
          name: `Thread ${index}`,
          visibility: 'workspace',
        });
        acknowledged.threads.push(id);
      }),
      repeat(async (index) => {
        const note = `Entry ${index}`;
        const { id } = await call('kernel.records.create', {
          appId: app.appId,
          collection: 'entries',
          schemaRevision: 1,
          data: { note },
        });
        acknowledged.records.push({ id, note });
      }),
      repeat(async (index) => {
        const { materialId } = await call('material.create', {
          title: `Material ${index}`,
          kind: 'markdown',
          sensitivity: 'internal',
        });
        const content = `Material text ${index}`;
        const { revisionId } = await call('material.revision-save', {
          materialId,
          expectedRevisionId: null,
          content,
          contentDigest: contentDigest(content),
        });
        materials.push({ materialId, revisionId, content });
      }),
      repeat(async (index) => {
        const bytes = `File bytes ${index}`;
        const { artifactId } = ok(
          await importFile(core, workspaceId, { title: `File ${index}`, bytes }, owner.session)
        );
        files.push({ artifactId, bytes });
      }),
    ];
    const deadline = Date.now() + 30_000;
    while (
      Math.min(
        acknowledged.threads.length,
        acknowledged.records.length,
        materials.length,
        files.length
      ) < 8 &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    const ended = core.kill();
    alive = false;
    await Promise.all([ended, ...lanes]);
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });

    const threads = (await call('thread.list', {})).items.map(({ id }: { id: string }) => id);
    expect(threads).toEqual(expect.arrayContaining(acknowledged.threads));
    for (const { id: recordId, note } of acknowledged.records)
      expect(
        await call('kernel.records.get', {
          appId: app.appId,
          collection: 'entries',
          recordId,
          schemaRevision: 1,
        })
      ).toMatchObject({ id: recordId, data: { note } });
    for (const { materialId, revisionId, content } of materials)
      expect(await call('material.revision-read', { materialId, revisionId })).toMatchObject({
        revision: { content },
      });
    for (const { artifactId, bytes } of files) {
      const file = await downloadFile(
        core,
        { workspaceId, artifactId, artifactVersion: 1 },
        owner.session
      );
      expect([file.status, file.raw.endsWith(`\n\n${bytes}`)]).toEqual([200, true]);
    }
    expect(
      Math.min(
        acknowledged.threads.length,
        acknowledged.records.length,
        materials.length,
        files.length
      )
    ).toBeGreaterThan(7);
    // The interrupted requests leave no partial record behind that breaks later work.
    await writeWorkspaceContent(core, workspaceId, owner);
  });
});
