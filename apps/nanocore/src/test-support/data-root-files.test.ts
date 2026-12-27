// openkit-test-platform: posix
import { chmod, link, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, fixtureRoot, snapshotDataRoot, startCore } from './core-process.js';

afterAll(disposeCores);

it('captures every name before and after publication, including temporary files', async () => {
  const core = await startCore({ dataRoot: join(await fixtureRoot(), 'core') });
  const backups = join(core.dataRoot, 'server', 'backups');
  const stage = join(backups, '.staging', 'workspaces', 'fixture', 'stage-copy');
  const published = join(backups, 'published-copy');
  const marker = join(stage, 'marker');
  const alias = join(backups, 'alias');
  const journal = join(stage, 'fixture.sqlite-journal');
  const hits = () =>
    snapshotDataRoot(core)
      .files.filter(({ bytes }) => bytes.equals(Buffer.from('snapshot marker')))
      .map(({ path }) => path)
      .sort();
  await mkdir(stage, { recursive: true });
  await writeFile(marker, 'snapshot marker');
  await link(marker, alias);
  await writeFile(journal, 'snapshot marker');
  expect(hits()).toEqual([marker, alias, journal].sort());
  await unlink(journal);
  expect(hits()).toEqual([marker, alias].sort());
  await rename(stage, published);
  expect(hits()).toEqual([join(published, 'marker'), alias].sort());
});

it('resumes the same Core after a strict file read fails', async () => {
  const core = await startCore({ dataRoot: join(await fixtureRoot(), 'core') });
  const file = join(core.dataRoot, 'unreadable');
  await writeFile(file, 'private fixture');
  await chmod(file, 0);
  try {
    expect(() => snapshotDataRoot(core)).toThrow(/EACCES.*unreadable/);
  } finally {
    await chmod(file, 0o600);
  }
  const response = await fetch(`${core.baseUrl}/api/health`, {
    signal: AbortSignal.timeout(2_000),
  });
  expect(response.ok).toBe(true);
  expect(snapshotDataRoot(core).files.some(({ path }) => path === file)).toBe(true);
});
