import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Core, ok, startCore } from './core-process.js';
import { type OutsideHost, openWorkers, WORKER_AGENT, type WorkerSeed } from './outside-host.js';

const REQUIREMENT = 'github-token';

/** A secret in the Vault of the seeded Workspace, and a grant that gives it to Workers. */
export interface StoredSecret {
  readonly referenceId: string;
  readonly grantId: string;
}

// biome-ignore lint/suspicious/noExplicitAny: Authored configuration in the form of its file.
async function edit(path: string, change: (config: any) => void): Promise<void> {
  const config = JSON.parse(await readFile(path, 'utf8'));
  change(config);
  await writeFile(path, JSON.stringify(config));
}

/** Writes which secrets the shipped Agent declares, and which grants the Workspace binds to them. */
async function author(
  { dataRoot, workspaceId }: { readonly dataRoot: string; readonly workspaceId: string },
  credentialDeclarations: readonly object[],
  credentialBindings: readonly object[]
): Promise<void> {
  await edit(join(dataRoot, 'config', 'agents/codex.agent.jsonc'), (agent) => {
    agent.sandbox.credentialDeclarations = credentialDeclarations;
  });
  await edit(
    join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
    ({ workspace }) => {
      workspace.agents = [
        {
          agentId: WORKER_AGENT,
          ...(credentialBindings.length > 0 ? { credentialBindings } : {}),
        },
      ];
    }
  );
}

/** An administrator stores a secret in a seeded and stopped deployment, and grants it to Workers. */
export async function storeSecret({ team }: WorkerSeed, material: string): Promise<StoredSecret> {
  const { dataRoot, workspaceId, administrator } = team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const secret = { workspaceId, secretKind: REQUIREMENT, material };
  const { referenceId } = ok(await core.call('vault.secret-create', secret, administrator.session));
  const grant = { workspaceId, referenceId, injectionPath: 'runtime-env' };
  const { grantId } = ok(await core.call('vault.grant-create', grant, administrator.session));
  await core.stop();
  return { referenceId, grantId };
}

/** Starts Core with an Agent whose Workers get the stored secret as the environment value `GH_TOKEN`. */
export function openWorkersWithSecret(
  seed: WorkerSeed,
  { grantId }: StoredSecret
): Promise<{ core: Core; host: OutsideHost }> {
  const declaration = {
    ...{ id: 'github-environment', requirementId: REQUIREMENT, required: true },
    ...{ visibility: 'runtime-env', targetEnvVarName: 'GH_TOKEN' },
    purpose: 'Read the repositories of the team.',
  };
  const { workspaceId } = seed.team;
  return openWorkers(seed, (dataRoot) =>
    author(
      { dataRoot, workspaceId },
      [declaration],
      [{ requirementId: REQUIREMENT, vaultGrantId: grantId }]
    )
  );
}

/** Lets the Agent work without the stored secret. Core reads this when it starts. */
export const takeSecretFromAgent = ({ dataRoot }: Core, { team: { workspaceId } }: WorkerSeed) =>
  author({ dataRoot, workspaceId }, [], []);
