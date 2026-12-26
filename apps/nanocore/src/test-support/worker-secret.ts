import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Core, copyRoot, ok, type Reply, startCore } from './core-process.js';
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

/** One stored secret and how an Agent declares it, by the name of the declaration. */
export interface DeclaredSecret {
  readonly id: string;
  readonly material: string;
  /** How the Agent declares it, without its name and its grant. */
  readonly way:
    | {
        readonly visibility: 'runtime-token' | 'external-handle';
        readonly consumer: string;
        readonly helper?: object;
      }
    | { readonly visibility: 'runtime-file'; readonly targetPath: string }
    | { readonly visibility: 'sandbox-provider'; readonly provider: object };
}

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

/** The owner of the Workspace asks for a grant, and an administrator approves and issues it. */
async function requestGrant(
  core: Core,
  { team: { workspaceId, owner, administrator } }: WorkerSeed,
  use: { readonly referenceId: string; readonly injectionPath: string }
): Promise<{ readonly grantId: string }> {
  const thread = { workspaceId, name: 'Secrets', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const requestId = randomUUID();
  const terms = { ...use, ownerScope: 'workspace', lifetime: 'workspace' };
  const request = { workspaceId, threadId, requestId, terms };
  const { approvalRequestId, raisingTurnId: turnId } = ok(
    await core.call('vault.grant-request', request, owner.session, requestId)
  );
  const asked = { workspaceId, threadId, approvalRequestId };
  const decisionId = randomUUID();
  const decision = { ...asked, turnId, requestId: decisionId, decision: 'granted' };
  ok(await core.call('approval.respond', decision, administrator.session, decisionId));
  return ok(await core.call('vault.grant-issue', asked, administrator.session));
}

/** Starts Core with an Agent that declares these secrets, each under its own grant. */
export async function openWorkersWithSecrets(
  seed: WorkerSeed,
  declared: readonly DeclaredSecret[]
): Promise<{ core: Core; host: OutsideHost; stored: ReadonlyMap<string, StoredGrant> }> {
  const { dataRoot, workspaceId, administrator } = seed.team;
  const root = await copyRoot(dataRoot);
  const before = await startCore({ dataRoot: root, mode: 'server', identified: true });
  const stored = new Map<string, StoredGrant>();
  const call = async (operation: string, input: object) => {
    const requestId = randomUUID();
    const reply = await before.call(
      operation,
      { workspaceId, ...input },
      administrator.session,
      requestId
    );
    return ok(reply);
  };
  for (const { id, material, way } of declared) {
    const secret = { secretKind: id, material };
    const { referenceId } = await call('vault.secret-create', secret);
    let grantId: string;
    if (way.visibility === 'runtime-file' || way.visibility === 'sandbox-provider')
      // Nobody can give a grant for a provider of the Sandbox, so the Agent names one for a file.
      ({ grantId } = await call('vault.grant-create', {
        referenceId,
        injectionPath: 'runtime-file',
      }));
    else
      ({ grantId } = await requestGrant(before, seed, {
        referenceId,
        injectionPath: way.visibility,
      }));
    stored.set(id, { referenceId, grantId });
  }
  await before.stop();
  const opened = await openWorkers({ ...seed, team: { ...seed.team, dataRoot: root } }, (place) =>
    author(
      { dataRoot: place, workspaceId },
      declared.map(({ id, way }) => ({
        ...{ id, requirementId: id, required: true, ...way },
        purpose: 'Work with the systems of the team.',
      })),
      declared.map(({ id }) => ({ requirementId: id, vaultGrantId: stored.get(id)?.grantId }))
    )
  );
  return { ...opened, stored };
}

/** What the Vault calls one stored secret and its grant. */
export type StoredGrant = Pick<StoredSecret, 'referenceId' | 'grantId'>;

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

export type Withdrawal =
  | 'vault.grant-revoke'
  | 'vault.secret-revoke'
  | 'vault.secret-emergency-revoke';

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
