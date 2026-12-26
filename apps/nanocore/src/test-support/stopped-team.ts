import { copyRoot, seedTeam } from './core-process.js';

let stoppedTeam: ReturnType<typeof seedTeam> | undefined;

/** Seed one stopped Team on first use in this file. Each case changes its own copy. */
export async function copyTeam() {
  stoppedTeam ??= seedTeam();
  const team = await stoppedTeam;
  return { ...team, dataRoot: await copyRoot(team.dataRoot) };
}
