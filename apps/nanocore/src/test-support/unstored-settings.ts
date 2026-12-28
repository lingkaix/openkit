import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

/** Runs something while Core cannot write the settings of one Workspace. */
export async function whileSettingsCannotBeWritten<T>(
  { dataRoot }: { readonly dataRoot: string },
  workspaceId: string,
  run: () => Promise<T>
): Promise<T> {
  const config = join(dataRoot, 'workspaces', workspaceId, 'config');
  await chmod(config, 0o500);
  try {
    return await run();
  } finally {
    await chmod(config, 0o700);
  }
}
