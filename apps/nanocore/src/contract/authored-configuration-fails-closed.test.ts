// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';

// biome-ignore lint/suspicious/noExplicitAny: Each case changes the members that it names.
type Authored = any;

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
});

afterAll(disposeCores);

/** Edits one authored file of a stopped deployment, as an operator does. */
async function edit(path: string, change: (authored: Authored) => void): Promise<string> {
  const original = await readFile(path, 'utf8');
  const authored = JSON.parse(original);
  change(authored);
  await writeFile(path, JSON.stringify(authored)); // write-time-exception: operator authors invalid boot.jsonc that Core must refuse at start
  return original;
}

// `config/config-tolerance.test.ts` proves which unknown keys and features each authored file may and may not hold.
describe('the authored configuration', () => {
  it.each([
    [
      'has an unknown Core mode',
      (boot: Authored) => {
        boot.mode = 'colleagues';
      },
    ],
  ])('of a deployment stops its start when it %s, until it is corrected', async (_what, change) => {
    // A-EVO-88, A-FLT-66
    const dataRoot = await copyRoot(team.dataRoot);
    const path = join(dataRoot, 'config', 'boot.jsonc');
    const original = await edit(path, change);
    await expect(startCore({ dataRoot, mode: 'server' })).rejects.toThrow(
      'Core did not become healthy'
    );
    await writeFile(path, original); // write-time-exception: operator restores the corrected boot.jsonc after the refused start
    const core = await startCore({ dataRoot, mode: 'server' });
    ok(await core.call('thread.list', { workspaceId: team.workspaceId }, team.owner.session));
  });
});
