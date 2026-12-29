// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  IMAGE_ENVIRONMENT,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

const SKILL = 'house-rules';
const SECRET = 'value-of-the-stored-token-7d1e';
/** A Skill with a program, a page and an empty directory. */
const skillTree = (rule: string) => ({
  'SKILL.md': `---\nname: ${SKILL}\ndescription: How this house works.\n---\n${rule}\n`,
  'scripts/check.sh': '#!/bin/sh\nexit 0\n',
  'empty/': '',
});

let provider: ModelProvider;
let seed: WorkerSeed;
/** A program of the administrator, which changes the catalog. */
let operator: Caller;
/** The digests of the two versions of the Skill; the later one is the current one. */
let earlier: string;
let later: string;
/** A stored secret of the Workspace, granted to the environment of a Worker. */
let grantId: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  operator = await openOperator(core, administrator);
  earlier = await importSkill(core, 'Leave the kitchen clean.');
  later = await importSkill(core, 'Leave every room clean.');
  const secret = { workspaceId, secretKind: 'github-token', material: SECRET };
  const { referenceId } = ok(await core.call('vault.secret-create', secret, administrator.session));
  const grant = { workspaceId, referenceId, injectionPath: 'runtime-env' };
  ({ grantId } = ok(await core.call('vault.grant-create', grant, administrator.session)));
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The revision of the catalog of the Workspace. */
async function catalogRevision(core: Core): Promise<number> {
  const { workspaceId } = seed.team;
  return ok(await core.call('catalog.read', { workspaceId }, operator)).revision;
}

/** Imports one version of the Skill and makes it the current one. */
async function importSkill(core: Core, rule: string): Promise<string> {
  const { workspaceId } = seed.team;
  const tree = Object.entries(skillTree(rule)).map(([path, text]) =>
    path.endsWith('/')
      ? { kind: 'directory', path: path.slice(0, -1) }
      : {
          kind: 'file',
          path,
          contentBase64: Buffer.from(text).toString('base64'),
          executable: path.endsWith('.sh'),
        }
  );
  const expectedRevision = await catalogRevision(core);
  const input = { workspaceId, id: SKILL, displayName: 'House rules', tree, expectedRevision };
  return ok(await core.call('catalog.skill-import', input, operator)).version.digest;
}

// biome-ignore lint/suspicious/noExplicitAny: Standing configuration document mutated per case.
type Json = any;

/** What a case authors: the Agent, what the Workspace adds to it, the Workspace itself, the models. */
interface Setup {
  readonly agent?: (agent: Json) => void;
  readonly binding?: Json;
  readonly workspace?: (workspace: Json) => void;
  readonly gateway?: (gateway: Json) => void;
}

async function editStanding(
  core: Core,
  key: {
    readonly scopeKind: 'server' | 'workspace' | 'user';
    readonly ownerId: string;
    readonly kind: string;
    readonly instanceId: string;
  },
  change: (config: Json) => void,
  reason: string
): Promise<void> {
  const { administrator } = seed.team;
  const prior = await readStandingConfig(core, administrator.session, key);
  if (!prior.currentRevisionId || !prior.document) {
    throw new Error(`Expected selected standing configuration for ${key.kind}/${key.instanceId}.`);
  }
  const next = structuredClone(prior.document);
  change(next);
  await applyStandingConfig(core, administrator.session, key, next, prior, reason);
}

async function applySetup(
  core: Core,
  { agent, binding, workspace, gateway }: Setup
): Promise<void> {
  const { workspaceId } = seed.team;
  if (agent) {
    await editStanding(
      core,
      { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: WORKER_AGENT },
      agent,
      'Update Worker Agent setup.'
    );
  }
  if (gateway) {
    await editStanding(
      core,
      { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
      gateway,
      'Update Gateway setup.'
    );
  }
  if (binding || workspace) {
    await editStanding(
      core,
      {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      (doc) => {
        if (binding) doc.agents = [{ agentId: WORKER_AGENT, ...binding }];
        workspace?.(doc);
      },
      'Update Workspace Worker setup.'
    );
  }
}

/** Starts Core with this setup and lets a Worker begin one Task. */
async function workerWith(setup: Setup): Promise<{
  core: Core;
  host: OutsideHost;
  task: WorkerTask;
  turn: WorkerTurn;
}> {
  const { core, host } = await openWorkers(seed);
  await applySetup(core, setup);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  return { core, host, task, turn: await workerTurn(host, task) };
}

/** Starts a Task that cannot begin, and gives the reason that its person reads. */
async function refusal(core: Core, host: OutsideHost, threadId?: string): Promise<string> {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner, threadId);
  const { status, error } = await endOfTask(core, host, task, owner);
  expect(status).toBe('failed');
  expect(host.turns.filter(({ lineage }) => lineage.turnId === task.turnId)).toEqual([]);
  return error.message;
}

const NOTES = {
  id: 'notes-service',
  host: 'notes.example.com',
  port: 443,
  protocol: 'rest',
  rules: [{ method: 'GET', path: '/pages/**' }],
  purpose: 'Read the notes of the team.',
  binaries: ['/usr/local/bin/node'],
};
const REFERENCE_DATA = {
  id: 'reference-data',
  targetPath: '/srv/reference-data',
  access: 'read-only',
  purpose: 'Read the reference data of the team.',
};
const NEEDS_GITHUB_TOKEN = {
  id: 'github-environment',
  requirementId: 'github-token',
  visibility: 'runtime-env',
  targetEnvVarName: 'GH_TOKEN',
  purpose: 'Read the repositories of the team.',
  required: true,
};
const needsToken = (agent: Json) => {
  agent.sandbox.credentialDeclarations = [NEEDS_GITHUB_TOKEN];
};
const bindsToken = () => ({
  credentialBindings: [{ requirementId: 'github-token', vaultGrantId: grantId }],
});

/** What a person needs in a Thread to work with a Worker there. */
const ORDINARY_WORK = [
  'thread.read',
  'turn.run',
  'runtime.launch',
  'workspace.read',
  'workspace.write',
  'llm.gateway.use',
];

describe('the Sandbox of a Worker', () => {
  it('reaches the destinations and directories that its Agent and its Workspace grant, and no other', async () => {
    // A-SBX-7
    const { turn } = await workerWith({
      binding: { sandbox: { network: [NOTES], filesystem: [REFERENCE_DATA] } },
    });
    const { additionalFilesystemGrants, additionalNetworkEndpoints } = turn.place.spec.policyIntent;
    expect(additionalFilesystemGrants).toEqual([
      { access: 'read-only', path: '/srv/reference-data' },
    ]);
    const reached = Object.fromEntries(
      additionalNetworkEndpoints.map((endpoint: Json) => [
        `${endpoint.host}:${endpoint.port}`,
        endpoint,
      ])
    );
    expect(Object.keys(reached).sort()).toEqual([
      'api.github.com:443',
      'files.pythonhosted.org:443',
      'github.com:443',
      'notes.example.com:443',
      'pypi.org:443',
      'registry.npmjs.org:443',
    ]);
    expect(reached['notes.example.com:443']).toMatchObject({
      binaries: NOTES.binaries,
      rules: NOTES.rules,
    });
    expect(reached['github.com:443']).toMatchObject({ binaries: ['/usr/bin/git'] });
    expect(reached['registry.npmjs.org:443']).toMatchObject({
      access: 'read-only',
      allowEncodedSlash: true,
    });
    // The package says the same as the Sandbox does.
    const { filesystem, network } = turn.package.policy;
    expect(network.default).toBe('deny');
    expect(network.rules.map(({ host, port }: Json) => `${host}:${port}`).sort()).toEqual(
      Object.keys(reached).sort()
    );
    expect(filesystem.rules).toContainEqual(
      expect.objectContaining({ access: 'read-only', workerPath: '/srv/reference-data' })
    );
  });

  it('reaches no destination in a Thread whose rules do not give the network to its Agent', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const threadId = await restrictThread(core, workspaceId, owner, {
      readers: [owner],
      actions: ORDINARY_WORK,
      agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
    });
    const turn = await workerTurn(host, await startTask(core, workspaceId, owner, threadId));
    expect(turn.place.spec.policyIntent.additionalNetworkEndpoints ?? []).toEqual([]);
    expect(turn.package.policy.network.rules).toEqual([]);
  });

  it('does not exist for a Thread whose rules do not let its Agent change files', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const terms = { readers: [owner], actions: ORDINARY_WORK };
    const threadId = await restrictThread(core, workspaceId, owner, terms);
    expect(await refusal(core, host, threadId)).toContain('change files');
  });
});

describe('the environment of a Worker', () => {
  it('is what the image brings along, changed by its Agent', async () => {
    const { turn } = await workerWith({
      agent: (agent) => {
        agent.runtime.environment = { EDITOR: null, TEAM_STAGE: 'review' };
      },
    });
    const environment = { LANG: IMAGE_ENVIRONMENT.LANG, TEAM_STAGE: 'review' };
    expect(turn.package.runtime.environment.values).toEqual(environment);
    expect(turn.place.session.nativeEnvironment).toEqual(environment);
  });
});

describe('the Skills of a Worker', () => {
  /** The Skill as the Worker finds it: its version, and its files in the Sandbox. */
  function placedSkill({ package: { supply }, place }: WorkerTurn) {
    const [skill, ...others] = supply.skills;
    expect(others).toEqual([]);
    expect(skill).toMatchObject({ id: SKILL, digestFormat: 'openkit-tree-v1' });
    const files: Record<string, string> = {};
    for (const [name, bytes] of place.files)
      if (name.startsWith('worker-supply/') && name.includes(`/${SKILL}/`))
        files[name.slice(name.indexOf(`/${SKILL}/`) + SKILL.length + 2)] = bytes.toString('utf8');
    return { digest: skill.integrity.sha256, source: skill.selectionSource, files };
  }
  const filesOf = (rule: string) => ({ ...skillTree(rule), 'scripts/': '' });
  const usesSkill = (agent: Json) => {
    agent.skills = [{ id: SKILL }];
  };

  it('arrive in the version that the Workspace, the Agent or the person chose', async () => {
    const { core, host, turn } = await workerWith({ agent: usesSkill });
    const { workspaceId, owner } = seed.team;
    expect(placedSkill(turn)).toEqual({
      digest: later,
      source: 'current',
      files: filesOf('Leave every room clean.'),
    });

    const expectedRevision = await catalogRevision(core);
    const pin = { workspaceId, skillId: SKILL, digest: earlier, expectedPinDigest: null };
    ok(await core.call('catalog.skill-pin', { ...pin, expectedRevision }, operator));
    const pinned = await workerTurn(host, await startTask(core, workspaceId, owner));
    expect(placedSkill(pinned)).toEqual({
      digest: earlier,
      source: 'pin',
      files: filesOf('Leave the kitchen clean.'),
    });

    const thread = { workspaceId, name: 'Work', visibility: 'workspace' };
    const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
    const choice = { agentId: WORKER_AGENT, skillSelections: [{ skillId: SKILL, digest: later }] };
    const input = { workspaceId, threadId, input: 'Do the work.', ...choice };
    const { id: turnId } = ok(await core.call('turn.start', input, owner.session));
    const chosen = await workerTurn(host, { workspaceId, threadId, turnId });
    expect(placedSkill(chosen)).toMatchObject({ digest: later, source: 'run' });
  });

  it('must all be there before the Worker starts', async () => {
    const { core, host } = await openWorkers(seed);
    await applySetup(core, { agent: usesSkill });
    const { workspaceId } = seed.team;
    const expectedRevision = await catalogRevision(core);
    const remove = { workspaceId, skillId: SKILL, expectedRevision };
    ok(await core.call('catalog.skill-remove', remove, operator));
    expect(await refusal(core, host)).toContain(SKILL);
  });

  it('keeps the pinned Agent setup and selected Skill when work that waited for its Host starts after a later Agent edit', async () => {
    seed.needHost();
    const { core: earlierCore, host } = await openBeforeTheHost(seed);
    await applySetup(earlierCore, { agent: usesSkill });
    const { workspaceId, owner } = seed.team;
    const { dataRoot } = earlierCore;
    const thread = { workspaceId, name: 'Work', visibility: 'workspace' };
    const { id: threadId } = ok(await earlierCore.call('thread.create', thread, owner.session));
    const skillSelections = [{ skillId: SKILL, digest: later }];
    const work = { workspaceId, threadId, input: 'Do the work.', agentId: WORKER_AGENT };
    const { id: turnId } = ok(
      await earlierCore.call('turn.start', { ...work, skillSelections }, owner.session)
    );
    await applySetup(earlierCore, {
      agent: (agent) => {
        agent.skills = [];
      },
    });
    await earlierCore.stop();
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    const task = { workspaceId, threadId, turnId };
    const waited = await workerTurn(host, task);
    expect(placedSkill(waited)).toEqual({
      digest: later,
      source: 'run',
      files: filesOf('Leave every room clean.'),
    });
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  });

  it('leaves a Skill behind at the next start when the Agent setup no longer names it', async () => {
    const { core: firstCore, host, task, turn } = await workerWith({ agent: usesSkill });
    const { workspaceId, owner } = seed.team;
    const { dataRoot } = firstCore;
    expect(placedSkill(turn)).toMatchObject({ digest: later, source: 'current' });
    expect((await endOfTask(firstCore, host, task, owner)).status).toBe('completed');
    await host.disconnect();
    await applySetup(firstCore, {
      agent: (agent) => {
        agent.skills = [];
      },
    });
    await firstCore.stop();

    const nextCore = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    const followUp = await workerTurn(
      host,
      await startTask(nextCore, workspaceId, owner, task.threadId)
    );
    expect(followUp.package.supply.skills).toEqual([]);
    expect(
      [...followUp.place.files.keys()].filter((name) => name.startsWith('worker-supply/'))
    ).toEqual([]);
    const fresh = await workerTurn(host, await startTask(nextCore, workspaceId, owner));
    expect(fresh.package.supply.skills).toEqual([]);
    expect(
      [...fresh.place.files.keys()].filter((name) => name.startsWith('worker-supply/'))
    ).toEqual([]);
  });
});

describe('the record of the work of a Worker', () => {
  it('follows the capture setting that its Workspace had when the Turn began', async () => {
    const captured = (turn: WorkerTurn) => turn.package.observability.captureCoverage;
    const { core: ordinaryCore, host: ordinaryHost, turn: ordinary } = await workerWith({});
    expect(captured(ordinary)).toEqual({ scope: 'server', value: 'on' });
    await ordinaryHost.disconnect();
    await ordinaryCore.stop();
    const { turn: closed } = await workerWith({
      workspace: (workspace) => {
        workspace.workDataCapture = { value: 'off' };
      },
    });
    expect(captured(closed)).toEqual({ scope: 'workspace', value: 'off' });
  });
});

describe('the models of a Worker', () => {
  it('are all that its Agent allows, and no other', async () => {
    const setup: Setup = {
      gateway: (gateway) => {
        const core = gateway.logicalModels.find(({ id }: Json) => id === 'core');
        gateway.titleLogicalModelId = 'core';
        gateway.logicalModels = [
          core,
          { ...core, id: 'quick', displayName: 'Quick' },
          { ...core, id: 'secret-model', displayName: 'Not for this Agent' },
        ];
      },
      binding: { allowedLogicalModelIds: ['core', 'quick'] },
    };
    const { core, host } = await openWorkers(seed);
    await applySetup(core, setup);
    host.worker = async () => {};
    const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
    const turn = await workerTurn(host, task);
    await turn.start();
    expect(turn.package.llm.preferredLogicalModelId).toBe('core');
    expect(turn.package.llm.routes.map(({ model }: Json) => model).sort()).toEqual([
      'core',
      'quick',
    ]);
    accepted(await turn.infer('Hello?', 'core'));
    expect((await turn.infer('Hello?', 'secret-model')).status).toBe(403);
  });
});

describe('a stored secret that a Worker needs', () => {
  it('reaches the Worker alone, and the Vault keeps the record of its use', async () => {
    // A-VLT-3, A-VLT-9
    const { core, host, task, turn } = await workerWith({
      agent: needsToken,
      binding: bindsToken(),
    });
    const { workspaceId, administrator, owner } = seed.team;
    const { session, spec, files } = turn.place;
    expect(session.runtimeEnvironment).toEqual({ GH_TOKEN: SECRET });
    expect(turn.package.credentials.declarations).toMatchObject([
      { id: 'github-environment', targetEnvVarName: 'GH_TOKEN', vaultGrantId: grantId },
    ]);
    for (const given of [turn.package, spec, [...files.values()].map(String)])
      expect(JSON.stringify(given)).not.toContain(SECRET);

    for (const operation of ['vault.use-list']) {
      const { status, raw } = await core.call(operation, { workspaceId }, administrator.session);
      expect([status, raw.includes(grantId), raw.includes(SECRET)], operation).toEqual([
        200,
        true,
        false,
      ]);
    }
    await endOfTask(core, host, task, owner);
    expect(JSON.stringify(await readTask(core, task, owner))).not.toContain(SECRET);
  });

  it('keeps the Worker from starting when its grant ended or nobody granted it', async () => {
    // A-VLT-10
    const setup = { agent: needsToken, binding: bindsToken() };
    const { core, host } = await openWorkers(seed);
    await applySetup(core, setup);
    const { workspaceId, administrator } = seed.team;
    ok(await core.call('vault.grant-revoke', { workspaceId, grantId }, administrator.session));
    expect(await refusal(core, host)).toContain('github-environment');
    await host.disconnect();
    await core.stop();

    const { workspaceId: scope, owner } = seed.team;
    const { core: other } = await openWorkers(seed);
    await applySetup(other, { agent: needsToken });
    const thread = { workspaceId: scope, name: 'Work', visibility: 'workspace' };
    const { id: threadId } = ok(await other.call('thread.create', thread, owner.session));
    const input = { workspaceId: scope, threadId, input: 'Do the work.', agentId: WORKER_AGENT };
    const refused = await other.call('task.start', input, owner.session);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('github-token');
  });

  it('keeps the Worker from starting when Core has no way to hand it over', async () => {
    const { core, host } = await openWorkers(seed);
    await applySetup(core, {
      agent: (agent) => {
        agent.sandbox.credentialDeclarations = [
          {
            id: 'team-key',
            visibility: 'external-handle',
            consumer: 'ssh-agent',
            vaultGrantId: grantId,
          },
        ];
      },
    });
    expect(await refusal(core, host)).toContain('team-key');
  });
});
