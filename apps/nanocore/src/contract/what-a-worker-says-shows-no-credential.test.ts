// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
} from '../test-support/worker-secret.js';

/*
 * An agent can repeat a credential that it finds in its Sandbox, for example when it prints a file.
 * Core takes the exact value out of the words, or takes nothing of the content that has it. The
 * anchors are A-VLT-6 in docs/core/vault.md and A-SBX-73 in docs/core/sandbox.md.
 */

const SECRET = `fixture-secret-${randomUUID()}`;
const HARMLESS = 'The harbour is quiet.';

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET, 'runtime-file');
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

/** The Worker reports one text that its agent wrote, in the given parts. */
async function observe(worker: WorkerTurn, place: number, ...parts: string[]): Promise<void> {
  const observationId = `obs-${place}`;
  const text = parts.join('');
  const content = {
    ...{ state: 'expected', mediaType: 'text/plain', boundary: 'assistant-message' },
    bytes: Buffer.byteLength(text),
    sha256: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    chunkCount: parts.length,
  };
  const fact = {
    ...{ kind: 'assistant', runtimeOriginRef: null, phase: 'completed' },
    ...{ messageRef: `message-${place}`, representation: 'snapshot' },
  };
  const data = { observationId, sourceRef: 'source-1', sourceSequence: place, fact, content };
  const observedAt = '2026-12-24T00:00:00.000Z';
  accepted(await worker.report({ type: 'observation.recorded', data: { ...data, observedAt } }));
  let byteOffset = 0;
  for (const [chunkIndex, part] of parts.entries()) {
    const chunk = { observationId, chunkIndex, byteOffset, encoding: 'base64' };
    const bytes = Buffer.from(part);
    accepted(
      await worker.report({
        type: 'observation.content.chunk',
        data: { ...chunk, data: bytes.toString('base64') },
      })
    );
    byteOffset += bytes.byteLength;
  }
}

it('reaches people, outside agents and an export without the credentials that the Worker repeats', async () => {
  const { administrator, member, owner, workspaceId } = seed.team;
  const { core, host } = await openWorkersWithSecret(seed, secret);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const { threadId, turnId } = task;
  const worker = await workerTurn(host, task);
  const { body: start } = host.commands.find(({ operation }) => operation === 'turn.start')!;
  const credentials: string[] = [
    ...[start.workerControlToken, start.capabilityToken, start.inferenceToken],
    SECRET,
  ];
  expect(credentials.every((value) => typeof value === 'string' && value.length > 15)).toBe(true);

  const page = await core.send(
    `/api/workspaces/${workspaceId}/threads/${threadId}/events?turnId=${turnId}&since=0`,
    { method: 'GET' },
    owner.session
  );
  const watched = page.text();
  await observe(worker, 0, HARMLESS);
  for (const [place, value] of credentials.entries())
    await observe(worker, place + 1, `The file has ${value} in it.`);
  // No single part has the complete value.
  await observe(worker, credentials.length + 1, `It has ${SECRET.slice(0, 9)}`, SECRET.slice(9));
  worker.say([HARMLESS, ...credentials].join('\n'));
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);

  const scope = { scope: 'workspace', workspaceIds: [workspaceId] };
  const { token } = await issueToken(core, administrator, member, scope);
  const agent = await connectAgent(core, token);
  const list = { workspaceId, threadId };
  const answers = {
    stream: await watched,
    turn: (await core.call('turn.read', { ...task }, owner.session)).raw,
    items: (await core.call('thread.items', { ...list, limit: 100 }, owner.session)).raw,
    agentTurn: (await agent.use('turn_read', { ...task })).texts.join('\n'),
    agentItems: (await agent.read('thread.items', list)).texts.join('\n'),
  };
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  const exported = new Map<string, string>();
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && path.includes(exportId))
      exported.set(entry.name, await readFile(path, 'utf8'));
  }
  const observed = exported
    .get('turn-observations.jsonl')!
    .split('\n')
    .filter((line) => line)
    .map((line) => JSON.parse(line) as { type: string; payload: object; bodyText?: string });
  const words = observed.flatMap(({ bodyText }) =>
    bodyText === undefined ? [] : [Buffer.from(bodyText, 'base64').toString('utf8')]
  );

  // The words arrive everywhere, and a mark stands where each credential was.
  const marked = [HARMLESS, ...credentials.map(() => '[credential]')].join('\\n');
  for (const [name, text] of Object.entries({ ...answers, export: exported.get('items.jsonl')! }))
    expect(text.replaceAll('\\\\n', '\\n'), name).toContain(marked);
  // Of what the Worker observed, only the content without a credential is kept.
  expect(words).toEqual([HARMLESS]);
  const left = observed.filter(({ type }) => type === 'capture.unavailable');
  expect(left.map(({ payload }) => payload)).toEqual(
    Array.from({ length: credentials.length + 1 }, () => ({ reason: 'credential-excluded' }))
  );
  const everything = [...Object.values(answers), ...exported.values(), ...words, core.output()];
  for (const value of credentials)
    expect(everything.some((text) => text.includes(value))).toBe(false);
});
