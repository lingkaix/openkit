import {
  applyStandingConfig,
  type Core,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
} from './core-process.js';

/** An administrator pauses the work of agents, or ends the pause, in the Server runtime configuration of a running Core. */
export async function pauseAgentWork(
  core: Core,
  { session }: Person,
  pauseAgentWork: boolean
): Promise<void> {
  const current = await readStandingConfig(core, session, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    session,
    SERVER_RUNTIME_KEY,
    { ...current.document, security: { ...current.document?.security, pauseAgentWork } },
    current,
    pauseAgentWork ? 'Pause the work of agents.' : 'End the pause of agent work.'
  );
}
