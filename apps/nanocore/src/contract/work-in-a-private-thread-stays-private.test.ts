// openkit-test-platform: posix
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  toolResult,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { downloadFile } from '../test-support/workspace-content.js';

const TITLE = 'Private report pangolin';
const BYTES = 'Private bytes quokka';
const ANSWER = 'Private answer axolotl';
const PLAN = 'Private plan narwhal';
const PROMPT = 'Private words ocelot';

/** The shared operation catalog declares which published operations only read. */
const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** A person starts one Worker in the private Thread of that person. */
async function startPrivateWork(
  core: Core,
  workspaceId: string,
  { session }: Person
): Promise<WorkerTask> {
  const thread = { workspaceId, name: 'Private work' };
  const { id: threadId } = ok(await core.call('thread.create', thread, session));
  const input = { workspaceId, threadId, input: 'Do the private work.', agentId: WORKER_AGENT };
  const { id: turnId } = ok(await core.call('turn.start', input, session));
  return { workspaceId, threadId, turnId };
}

describe('the work of a Worker in a private Thread of a shared Workspace', () => {
  it('shows its file and its answer to the owner of the Thread, and to no other member, also after a crash', async () => {
    // A-PRT-80, A-POL-54
    const { workspaceId, owner, member } = seed.team;
    const opened = await openWorkers(seed);
    const { host } = opened;
    let { core } = opened;
    host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from(BYTES) : turn.transcript(path);
    host.worker = async (turn) => {
      await turn.start();
      toolResult(
        await turn.tool('openkit-work', 'work_artifact_submit', {
          requestId: 'report',
          path: `/openkit/sessions/${turn.lineage.launchId}/outputs/report.md`,
          kind: 'report',
          title: TITLE,
          mediaType: 'text/markdown',
        })
      );
      turn.say(ANSWER);
      accepted(await turn.finish());
    };
    const work = await startPrivateWork(core, workspaceId, owner);
    await workerTurn(host, work);
    expect((await endOfTask(core, host, work, owner)).status).toBe('completed');
    const { items } = ok(await core.call('artifact.list', { workspaceId }, owner.session));
    const { id: artifactId } = items.find(({ title }: { title: string }) => title === TITLE);
    const { launchId, packageSnapshotId } = host.turns[0]!.lineage;
    const { threadId } = work;
    const plan = { workspaceId, threadId, name: PLAN, prompt: PROMPT, intervalSeconds: 86_400 };
    const { id: automationId } = ok(await core.call('automation.create', plan, owner.session));
    const names = [
      work.threadId,
      work.turnId,
      `${launchId}`,
      `${packageSnapshotId}`,
      PLAN,
      PROMPT,
      automationId,
    ];

    /** Every read of one person and the raw reply map so content assertions verify file and answer visibility. */
    const readReplies = async ({ session }: Person): Promise<Map<string, Reply>> => {
      const fixed = {
        ...work,
        artifactId,
        automationId,
        artifactVersion: 1,
        version: 1,
        originThreadId: work.threadId,
        query: 'Private',
        limit: 10,
        view: 'items',
        snapshotId: `${packageSnapshotId}`,
      };
      const replies = new Map<string, Reply>();
      for (const operation of PUBLISHED_OPERATIONS)
        if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
          replies.set(
            operation.id,
            await core.call(operation.id, publishedInput(operation, fixed), session)
          );
      const file = { workspaceId, artifactId, artifactVersion: 1 };
      replies.set('artifact.download', await downloadFile(core, file, session));
      return replies;
    };
    const seenIn = (replies: Map<string, Reply>): string[] =>
      [...replies]
        .filter(([, { raw }]) =>
          [TITLE, BYTES, ANSWER, ...names].some((text) => raw.includes(text))
        )
        .map(([operation]) => operation);
    for (const crash of [false, true]) {
      if (crash) {
        await core.kill();
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      }
      const ownerReplies = await readReplies(owner);
      expect(seenIn(ownerReplies)).toEqual(
        expect.arrayContaining([
          'automation.list',
          'artifact.list',
          'artifact.read',
          'artifact.download',
          'thread.items',
          'environment.snapshot-list',
          'environment.snapshot-read',
        ])
      );
      expect(ownerReplies.get('thread.items')?.raw).toContain(ANSWER);
      expect(ownerReplies.get('artifact.read')?.raw).toContain(TITLE);
      expect(ownerReplies.get('artifact.download')?.raw).toContain(BYTES);
      expect(seenIn(await readReplies(member))).toEqual([]);
    }
  });
});
