import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  coreDbPath,
  lightAppDbPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';

/** One database of a Workspace that a stopped process left without a clean close. */
export type ColdDatabase =
  | { readonly generation: number; readonly appId?: undefined }
  | { readonly appId: string; readonly generation?: undefined };

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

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

/**
 * True when every canonical live database of the root has no `-wal`, `-shm` or `-journal` sidecar.
 * An inspection error, a non-regular file, or an orphan sidecar is unproved.
 */
export async function canonicalDatabasesAreAtRest(dataRoot: string): Promise<boolean> {
  try {
    for (const path of await listCanonicalDatabasePaths(dataRoot)) {
      if (!(await databaseIsAtRest(path))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the sorted canonical scope labels (`core`, `nanohost`, `server-knowledge`, `user:<id>`,
 * `workspace:<id>`) whose databases are not at rest (remaining sidecar or nonregular file), or
 * `null` when directory inspection fails (verify-only `lstat`, D2).
 */
export async function findUncleanDatabaseScopes(
  dataRoot: string
): Promise<readonly string[] | null> {
  try {
    const scopes = new Set<string>();
    const checkPaths = async (scope: string, paths: Iterable<string>) => {
      for (const path of paths) {
        if (!(await databaseIsAtRest(path))) {
          scopes.add(scope);
          return;
        }
      }
    };
    const corePaths = new Set<string>([coreDbPath(dataRoot)]);
    await addSqlitePaths(dirname(coreDbPath(dataRoot)), corePaths);
    await checkPaths('core', corePaths);

    const nhPaths = new Set<string>([serverStoragePath(dataRoot, 'nanohost')]);
    await addSqlitePaths(dirname(serverStoragePath(dataRoot, 'nanohost')), nhPaths);
    await checkPaths('nanohost', nhPaths);

    const skPaths = new Set<string>([serverStoragePath(dataRoot, 'server-knowledge')]);
    await addSqlitePaths(dirname(serverStoragePath(dataRoot, 'server-knowledge')), skPaths);
    await checkPaths('server-knowledge', skPaths);

    for (const userId of await listScopeIds(join(dataRoot, 'users'))) {
      const userPaths = new Set<string>([userDbPath(dataRoot, userId)]);
      await addSqlitePaths(dirname(userDbPath(dataRoot, userId)), userPaths);
      await checkPaths(`user:${userId}`, userPaths);
    }
    for (const workspaceId of await listScopeIds(join(dataRoot, 'workspaces'))) {
      await checkPaths(
        `workspace:${workspaceId}`,
        await listWorkspaceDatabasePaths(dataRoot, workspaceId)
      );
    }
    return [...scopes].sort();
  } catch {
    return null;
  }
}

/** True when one database path has no sidecar. Inspection errors are unproved. */
export async function databasePathIsAtRest(path: string): Promise<boolean> {
  try {
    return await databaseIsAtRest(path);
  } catch {
    return false;
  }
}

/** Resolves a non-Workspace `dbKey` to its canonical SQLite path. */
export function canonicalPathForDbKey(dataRoot: string, dbKey: string): string | undefined {
  if (dbKey === 'core') return coreDbPath(dataRoot);
  if (dbKey === 'nanohost') return serverStoragePath(dataRoot, 'nanohost');
  if (dbKey === 'server-knowledge') return serverStoragePath(dataRoot, 'server-knowledge');
  if (dbKey.startsWith('user:')) return userDbPath(dataRoot, dbKey.slice('user:'.length));
  return undefined;
}

/** True when the live databases of one Workspace have no sidecar. */
export async function workspaceDatabasesAreAtRest(
  dataRoot: string,
  workspaceId: string
): Promise<boolean> {
  try {
    for (const path of await listWorkspaceDatabasePaths(dataRoot, workspaceId)) {
      if (!(await databaseIsAtRest(path))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function listCanonicalDatabasePaths(dataRoot: string): Promise<string[]> {
  const paths = new Set<string>([
    coreDbPath(dataRoot),
    serverStoragePath(dataRoot, 'nanohost'),
    serverStoragePath(dataRoot, 'server-knowledge'),
  ]);
  for (const userId of await listScopeIds(join(dataRoot, 'users'))) {
    paths.add(userDbPath(dataRoot, userId));
    await addSqlitePaths(dirname(userDbPath(dataRoot, userId)), paths);
  }
  await addSqlitePaths(dirname(coreDbPath(dataRoot)), paths);
  await addSqlitePaths(dirname(serverStoragePath(dataRoot, 'nanohost')), paths);
  await addSqlitePaths(dirname(serverStoragePath(dataRoot, 'server-knowledge')), paths);
  for (const workspaceId of await listScopeIds(join(dataRoot, 'workspaces'))) {
    for (const path of await listWorkspaceDatabasePaths(dataRoot, workspaceId)) paths.add(path);
  }
  return [...paths];
}

async function listWorkspaceDatabasePaths(
  dataRoot: string,
  workspaceId: string
): Promise<string[]> {
  const paths = new Set<string>();
  const root = join(dataRoot, 'workspaces', workspaceId);
  for (const generation of await listGenerations(root, workspaceId)) {
    paths.add(workspaceGenerationPath(root, workspaceId, generation));
  }
  await addSqlitePaths(join(root, 'db'), paths);
  for (const appId of await listScopeIds(join(root, 'light-apps'))) {
    paths.add(lightAppDbPath(dataRoot, workspaceId, appId));
    await addSqlitePaths(join(root, 'light-apps', appId), paths);
  }
  return [...paths];
}

async function addSqlitePaths(directory: string, paths: Set<string>): Promise<void> {
  const names = await readdir(directory).catch(whenMissing([] as string[]));
  for (const name of names) {
    for (const suffix of SIDECAR_SUFFIXES) {
      if (name.endsWith(suffix) && name.length > suffix.length) {
        paths.add(join(directory, name.slice(0, -suffix.length)));
      }
    }
  }
}

async function listGenerations(root: string, workspaceId: string): Promise<number[]> {
  const directory = dirname(workspaceGenerationPath(root, workspaceId, 1));
  const names = new Set(await readdir(directory).catch(whenMissing([])));
  return [...names]
    .map((name) => Number(/\.gen_(\d+)\./.exec(name)?.[1]))
    .filter((generation, index, all) => generation >= 1 && all.indexOf(generation) === index);
}

async function isUnclean(path: string): Promise<boolean> {
  return !(await databaseIsAtRest(path));
}

async function databaseIsAtRest(path: string): Promise<boolean> {
  const main = await fileState(path);
  if (main === 'other') return false;
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = await fileState(`${path}${suffix}`);
    if (sidecar !== 'missing') return false;
  }
  return true;
}

async function fileState(path: string): Promise<'missing' | 'file' | 'other'> {
  try {
    const metadata = await lstat(path);
    return metadata.isFile() ? 'file' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function whenMissing<T>(value: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === 'ENOENT') return value;
    throw error;
  };
}
