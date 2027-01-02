// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

const ASSISTANT = 'internal-role:assistant';
const RECOVERY = { status: 409, body: { code: 'recovery_required' } };

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let workers: WorkerSeed;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'Forty-two.' });
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  workers = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Leaves nothing of the stored record of a Turn, or of its Thread, but the row. Core must have stopped. */
function damage(
  dataRoot: string,
  { workspaceId, threadId, turnId }: WorkerTask,
  record: 'turn' | 'thread' = 'turn'
): void {
  const live = workspaceLiveDir(dataRoot, workspaceId);
  const database = new Database(workspaceGenerationPath(live, workspaceId, 1), {
    fileMustExist: true,
  });
  const { changes } = database
    .prepare(`UPDATE control_${record}s SET record_json = '{}' WHERE id = ?`)
    .run(record === 'turn' ? turnId : threadId);
  database.close();
  expect(changes).toBe(1);
}

// A-FLT-68: a step of the start that walks Workspaces goes on with what is not damaged.
describe('a Turn that did not end before Core stopped, and whose record is damaged', () => {
  it('holds its own Thread, and the other waiting Tasks run', async () => {
    const { core, host } = await openWorkers(workers);
    const { workspaceId, owner } = workers.team;
    const other = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    await host.disconnect();
    const damaged = await startTask(core, workspaceId, owner);
    const waiting = [
      await startTask(core, workspaceId, owner),
      await startTask(core, other, owner),
    ];
    await core.stop();
    damage(core.dataRoot, damaged);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    for (const task of waiting)
      expect(await endOfTask(next, host, task, owner)).toMatchObject({ status: 'completed' });
    expect(await next.call('turn.read', { ...damaged }, owner.session)).toMatchObject(RECOVERY);
    expect(
      await next.call(
        'task.start',
        { workspaceId, threadId: damaged.threadId, input: 'More work.' },
        owner.session
      )
    ).toMatchObject(RECOVERY);
    expect(next.output()).toMatch(new RegExp(`turn_record_damaged[^}]*${damaged.turnId}`));
    await next.stop();
  });

  it.each([
    ['turn', 'turn_record_damaged'],
    ['thread', 'assistant_turn_not_ended'],
  ] as const)(
    'holds its own Thread, and the other questions to the Assistant end (%s)',
    async (record, logged) => {
      const { workspaceId, owner, member } = team;
      const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
      provider.answer = () => ({ text: 'Forty', hold: true });
      /** A person asks in their private conversation, and the model does not finish its answer. */
      const ask = async ({ session }: Person, asked: number) => {
        const open = { workspaceId, name: 'Talk' };
        const { id: threadId } = ok(await core.call('thread.create', open, session));
        const question = { workspaceId, threadId, targetRef: ASSISTANT, input: 'What is it?' };
        void core.call('conversation.submit', question, session).catch(() => undefined);
        await expect.poll(() => provider.waiting(), { timeout: 20_000 }).toBe(asked);
        const place = { workspaceId, threadId, limit: 100 };
        const [{ turnId }] = ok(await core.call('thread.items', place, session)).items;
        return { workspaceId, threadId, turnId };
      };
      const damaged = await ask(owner, 1);
      const left = await ask(member, 2);
      await core.kill();
      provider.answer = () => ({ text: 'Forty-two.' });
      damage(core.dataRoot, damaged, record);

      const next = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      expect(ok(await next.call('turn.read', left, member.session))).toMatchObject({
        status: 'interrupted',
      });
      expect(await next.call('turn.read', damaged, owner.session)).toMatchObject(RECOVERY);
      expect(
        await next.call(
          'conversation.submit',
          {
            workspaceId,
            threadId: damaged.threadId,
            targetRef: ASSISTANT,
            input: 'Another question?',
          },
          owner.session
        )
      ).toMatchObject(RECOVERY);
      expect(next.output()).toMatch(new RegExp(`${logged}[^]*${damaged.turnId}`));
      await next.stop();
    }
  );
});
