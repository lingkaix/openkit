import { access, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { lightAppDbPath, workspaceGenerationPath } from './fs-layout.js';

/** One database of a Workspace that a stopped process left without a clean close. */
export type ColdDatabase =
  | { readonly generation: number; readonly appId?: undefined }
  | { readonly appId: string; readonly generation?: undefined };

/** Lists the scope directories below `root`. A name with a leading dot is a private stage. */
export async function listScopeIds(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(whenMissing([]));
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Finds the databases of a frozen Workspace that still have a write-ahead log or a journal. The
 * generation that Core selects counts; without a selection, each one on disk does.
 */
export async function* findColdDatabases(
  dataRoot: string,
  workspaceId: string,
  selected: number | null
): AsyncGenerator<ColdDatabase> {
  const root = join(dataRoot, 'workspaces', workspaceId);
  const generations = selected === null ? await listGenerations(root, workspaceId) : [selected];
  for (const generation of generations) {
    if (await isUnclean(workspaceGenerationPath(root, workspaceId, generation)))
      yield { generation };
  }
  for (const appId of await listScopeIds(join(root, 'light-apps'))) {
    if (await isUnclean(lightAppDbPath(dataRoot, workspaceId, appId))) yield { appId };
  }
}

async function listGenerations(root: string, workspaceId: string): Promise<number[]> {
  const directory = dirname(workspaceGenerationPath(root, workspaceId, 1));
  const names = new Set(await readdir(directory).catch(whenMissing([])));
  return [...names]
    .map((name) => Number(/\.gen_(\d+)\./.exec(name)?.[1]))
    .filter(
      (generation, index, all) =>
        generation >= 1 &&
        all.indexOf(generation) === index &&
        names.has(basename(workspaceGenerationPath(root, workspaceId, generation)))
    );
}

async function isUnclean(path: string): Promise<boolean> {
  const found = await Promise.all(
    ['-wal', '-shm', '-journal'].map((suffix) =>
      access(`${path}${suffix}`).then(() => true, whenMissing(false))
    )
  );
  return found.includes(true);
}

function whenMissing<T>(value: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === 'ENOENT') return value;
    throw error;
  };
}
