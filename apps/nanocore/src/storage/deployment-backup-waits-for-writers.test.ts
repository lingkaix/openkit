// openkit-test-platform: posix
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, expect, it } from 'vitest';
import { withNotebookGate } from '../knowledge/notebook-gate.js';
import { copyRoot, disposeCores, seedTeam } from '../test-support/core-process.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { createDataRootAdminOperationImplementations } from './data-root-admin-operations.js';

afterAll(disposeCores);

it('A-STO-34: a deployment backup holds the whole change of a notebook that began before it', async () => {
  const { dataRoot, owner } = await seedTeam().then(async (team) => ({
    ...team,
    dataRoot: await copyRoot(team.dataRoot),
  }));
  const operations = createDataRootAdminOperationImplementations(
    dataRoot,
    new FileStorageAdmission(dataRoot, () => 0n)
  );
  const steps = ['first', 'second'];
  const places = [
    { scope: { kind: 'server' as const }, directory: 'server/knowledge' },
    {
      scope: { kind: 'user' as const, userId: owner.userId },
      directory: `users/${owner.userId}/knowledge`,
    },
  ];
  let finish = () => {};
  const mayFinish = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const changes = places.map(({ scope, directory }) =>
    withNotebookGate(dataRoot, scope, async () => {
      await mkdir(join(dataRoot, directory), { recursive: true });
      await writeFile(join(dataRoot, directory, steps[0]!), 'written');
      await mayFinish;
      await writeFile(join(dataRoot, directory, steps[1]!), 'written');
    })
  );
  await delay(100);
  const backup = operations['backup.create']({}, { signal: new AbortController().signal });
  await Promise.race([backup, delay(3_000)]);
  finish();
  const { backupId } = await backup;
  await Promise.all(changes);
  for (const { directory } of places)
    for (const step of steps)
      expect(
        await readFile(join(`${dataRoot}.backups`, backupId, directory, step), 'utf8'),
        `${directory}/${step}`
      ).toBe('written');
  await getCoreStorageClient(dataRoot).shutdown();
});
