import {
  applyStandingConfig,
  type Core,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
} from './core-process.js';
import { openOperator } from './stored-credentials.js';

/** An administrator pauses the work of agents, or ends the pause, in the Server runtime configuration of a running Core. */
export async function pauseAgentWork(
  core: Core,
  administrator: Person,
  pauseAgentWork: boolean
): Promise<void> {
  const operator = await openOperator(core, administrator);
  const current = await readStandingConfig(core, operator, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    operator,
    SERVER_RUNTIME_KEY,
    { ...current.document, security: { ...current.document?.security, pauseAgentWork } },
    current,
    pauseAgentWork ? 'Pause the work of agents.' : 'End the pause of agent work.'
  );
}
