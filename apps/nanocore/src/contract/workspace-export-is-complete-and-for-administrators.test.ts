// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  partOfSetup,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  answerQuestion,
  askingTask,
  completeTurn,
  endOfTask,
  eventually,
  firstRun,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { writeKnowledge, writeWorkspaceContent } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

const SECRET = `fixture-secret-${randomUUID()}`;
/** What people and a Worker wrote into the Workspace. */
const WRITTEN = [
  'Shared launch heron',
  'Private launch curlew',
  'Material ibis',
  'Record merlin',
  'File nightjar',
  'Bytes osprey',
  'Interview kestrel',
  'The interview text.',
  'Page lapwing',
  'Work gadwall',
];

let core: Core;
let host: OutsideHost;
let seed: WorkerSeed;
let provider: ModelProvider;
let workspaceId: string;
let administrator: Person;
let owner: Person;
let member: Person;
/** Throws where a case needs all the content and a part of it could not be written. */
let needContent: () => void;

const exportFor = ({ session }: Person) => core.call('workspace.export', { workspaceId }, session);

/** Every line of every file that one export wrote, except its own description. */
async function linesOf({ exportId }: { readonly exportId: string }): Promise<Set<string>> {
  const lines = new Set<string>();
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !path.includes(exportId)) continue;
    const text = await readFile(path, 'utf8');
    if (!text.includes(exportId)) for (const line of text.split('\n')) lines.add(line);
  }
  return lines;
}

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  ({ workspaceId, administrator, owner, member } = seed.team);
  ({ core, host } = await openBeforeTheHost(seed));
  await writeWorkspaceContent(core, workspaceId, owner);
  const thread = { workspaceId, name: 'Private launch curlew', visibility: 'private' };
  ok(await core.call('thread.create', thread, member.session));
  const secret = { workspaceId, secretKind: 'api-key', material: SECRET };
  ok(await core.call('vault.secret-create', secret, administrator.session));
  needContent = await partOfSetup(async () => {
    await writeKnowledge(core, workspaceId, owner);
    seed.needHost();
    await host.connect();
    host.worker = async (turn) => {
      await turn.start();
      turn.say('Work gadwall');
      accepted(await turn.finish());
    };
    await endOfTask(core, host, await startTask(core, workspaceId, owner), owner);
    host.worker = completeTurn;
  });
}, 200_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('the export of a Workspace', () => {
  it('is refused to its owner and to a member', async () => {
    // A-POL-25
    for (const person of [owner, member]) expect((await exportFor(person)).status).toBe(403);
  });

  it('holds everything that people and Workers wrote, and no stored secret', async () => {
    // A-POL-25, A-STO-95
    needContent();
    const text = [...(await linesOf(ok(await exportFor(administrator))))].join('\n');
    for (const written of WRITTEN) expect(text, written).toContain(written);
    expect(text).not.toContain(SECRET);
  });

  it('holds the same records again after a crash', async () => {
    // A-FLT-57, A-STO-92
    const earlier = await linesOf(ok(await exportFor(administrator)));
    await host.disconnect();
    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const later = await linesOf(ok(await exportFor(administrator)));
    expect([...earlier].filter((line) => !later.has(line))).toEqual([]);
  });

  it.each([
    [
      'a Worker asked a question and was answered',
      async () => {
        const { task, requestId } = await askingTask(core, host, workspaceId, owner);
        ok(await answerQuestion(core, owner, task, requestId, 'Left'));
        const isNext = ({ lineage }: WorkerTurn) =>
          lineage.threadId === task.threadId && lineage.turnId !== task.turnId;
        const next = await eventually('the answer', async () => host.turns.find(isNext), host);
        await endOfTask(core, host, { ...task, turnId: next.lineage.turnId }, owner);
      },
    ],
    [
      'scheduled work ran',
      async () => {
        const due = new Date(Date.now() + 2000).toISOString();
        const scheduled = await scheduleWork(core, workspaceId, owner, due);
        await endOfTask(core, host, await firstRun(core, workspaceId, owner, scheduled), owner);
      },
    ],
  ])('is possible after %s', async (_what, work) => {
    // A-POL-25
    ({ core, host } = await openWorkers(seed));
    await work();
    ok(await exportFor(administrator));
  });
});
