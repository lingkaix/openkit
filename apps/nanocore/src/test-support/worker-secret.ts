import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Core, ok, type Reply, startCore } from './core-process.js';
import {
  accepted,
  CANCELLED,
  type OutsideHost,
  openWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from './outside-host.js';

const REQUIREMENT = 'github-token';

/** Where a Worker finds the secret that it gets as a file. */
export const SECRET_FILE = '/sandbox/secrets/github-token';

/** How an Agent asks for the secret, by the way in which its grant gives it. */
const WAYS = {
  'runtime-env': { visibility: 'runtime-env', targetEnvVarName: 'GH_TOKEN' },
  'runtime-file': { visibility: 'runtime-file', targetPath: SECRET_FILE },
} as const;

/** A secret in the Vault of the seeded Workspace, and a grant that gives it to Workers in one way. */
export interface StoredSecret {
  readonly injectionPath: keyof typeof WAYS;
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
export async function storeSecret(
  { team }: WorkerSeed,
  material: string,
  injectionPath: StoredSecret['injectionPath'] = 'runtime-env'
): Promise<StoredSecret> {
  const { dataRoot, workspaceId, administrator } = team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const secret = { workspaceId, secretKind: REQUIREMENT, material };
  const { referenceId } = ok(await core.call('vault.secret-create', secret, administrator.session));
  const grant = { workspaceId, referenceId, injectionPath };
  const { grantId } = ok(await core.call('vault.grant-create', grant, administrator.session));
  await core.stop();
  return { injectionPath, referenceId, grantId };
}

/** Starts Core with an Agent whose Workers get the stored secret: as the environment value `GH_TOKEN`, or as `SECRET_FILE`. */
export function openWorkersWithSecret(
  seed: WorkerSeed,
  { grantId, injectionPath }: StoredSecret
): Promise<{ core: Core; host: OutsideHost }> {
  const declaration = {
    ...{ id: 'github-environment', requirementId: REQUIREMENT, required: true },
    ...WAYS[injectionPath],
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

export const WORKER_ARCHIVE = Buffer.from(
  'OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the Worker did so far\n'
);

/** A Worker that changed files and works until Core interrupts it, or until the case lets it end. */
export async function workerWithSecretAtWork(
  seed: WorkerSeed,
  secret: StoredSecret
): Promise<{
  readonly core: Core;
  readonly host: OutsideHost;
  readonly task: WorkerTask;
  readonly complete: () => void;
}> {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  let complete = () => {};
  const completed = new Promise<'completed'>((resolve) => {
    complete = () => resolve('completed');
  });
  let interrupt = () => {};
  const interrupted = new Promise<'interrupted'>((resolve) => {
    interrupt = () => resolve('interrupted');
  });
  host.answer = ({ operation }) => {
    if (operation === 'turn.interrupt') interrupt();
    return undefined;
  };
  const started = new Promise<void>((resolve) => {
    host.worker = async (turn) => {
      await turn.start();
      host.leave(turn, WORKER_ARCHIVE);
      resolve();
      if ((await Promise.race([completed, interrupted])) === 'interrupted')
        accepted(await turn.finish(CANCELLED));
      else accepted(await turn.finish());
    };
  });
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  await started;
  return { core, host, task, complete };
}

export type Withdrawal = 'vault.grant-revoke' | 'vault.secret-revoke';

/** An administrator withdraws the stored secret, or the grant through which Workers get it. */
export function withdrawSecret(
  core: Core,
  { team: { workspaceId, administrator } }: WorkerSeed,
  { grantId, referenceId }: StoredSecret,
  operation: Withdrawal
): Promise<Reply> {
  const target = operation === 'vault.grant-revoke' ? { grantId } : { referenceId };
  return core.call(operation, { workspaceId, ...target }, administrator.session);
}

/** How many Sandboxes the deployment still has. */
export async function countOpenSandboxes(core: Core, { team }: WorkerSeed): Promise<number> {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, team.administrator.session)
  );
  return items.filter(({ source }: { source: string }) => source === 'sandbox-runtime').length;
}
