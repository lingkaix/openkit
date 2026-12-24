import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Core, ok, type Person } from './core-process.js';

/** An administrator pauses the work of agents, or ends the pause, in the configuration of a running Core. */
export async function pauseAgentWork(
  core: Core,
  { session }: Person,
  pauseAgentWork: boolean
): Promise<void> {
  const path = join(core.dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(
    path,
    JSON.stringify({ ...config, security: { ...config.security, pauseAgentWork } })
  );
  ok(await core.call('runtime.reload', { dryRun: false, mode: 'safe' }, session));
}
