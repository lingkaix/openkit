// openkit-test-platform: posix
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, expect, it, vi } from 'vitest';
import * as auditEvents from '../audit-events.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { withNotebookGate } from '../knowledge/notebook-gate.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { disposeCores } from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { createDataRootAdminOperationImplementations } from './data-root-admin-operations.js';

vi.mock('../audit-events.js', async (original) => ({
  ...(await original<typeof auditEvents>()),
}));

afterAll(disposeCores);

it('A-STO-34: a deployment backup holds the whole change of a notebook that began before it', async () => {
  const { dataRoot, owner } = await copyTeam();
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
  const firstStepReady: Promise<void>[] = [];
  const changes = places.map(({ scope, directory }) => {
    let markFirstWritten!: () => void;
    firstStepReady.push(
      new Promise<void>((resolve) => {
        markFirstWritten = resolve;
      })
    );
    return withNotebookGate(dataRoot, scope, async () => {
      await mkdir(join(dataRoot, directory), { recursive: true });
      await writeFile(join(dataRoot, directory, steps[0]!), 'written');
      markFirstWritten();
      await mayFinish;
      await writeFile(join(dataRoot, directory, steps[1]!), 'written');
    });
  });
  await Promise.all(firstStepReady);
  let backupFinishedBeforeRelease = false;
  const backup = operations['backup.create']().then((result) => {
    backupFinishedBeforeRelease = true;
    return result;
  });
  await Promise.race([backup, delay(2_500)]);
  expect(backupFinishedBeforeRelease).toBe(false);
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

it('preserves a sealed deployment backup when writing its Server Audit event fails', async () => {
  const { dataRoot } = await copyTeam();
  const operations = createDataRootAdminOperationImplementations(
    dataRoot,
    new FileStorageAdmission(dataRoot, () => 0n)
  );
  const spy = vi
    .spyOn(auditEvents, 'recordServerAuditEvent')
    .mockRejectedValueOnce(new Error('Audit write failed.'));
  try {
    await expect(operations['backup.create']()).rejects.toThrow('Audit write failed.');
    const backups = await readdir(`${dataRoot}.backups`);
    expect(backups).toHaveLength(1);
    const verified = await operations['backup.verify'](
      { backupId: backups[0]! },
      { signal: new AbortController().signal }
    );
    expect(verified.backupId).toBe(backups[0]);
  } finally {
    spy.mockRestore();
    await getCoreStorageClient(dataRoot).shutdown();
  }
});
