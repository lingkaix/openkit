// openkit-test-platform: posix
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { SwitchableRoute } from '@openkit/protocol/operations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  initializeFreshCoreShippedDefaultsInTx,
  loadVerifiedShippedCoreDefaults,
} from '../config/fresh-core-defaults.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import { arrangeSwitchedOff, switchOf } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  enableTestWebOrigin,
  fixtureRoot,
  mergeBootConfig,
  neverInReplies,
  ok,
  openSession,
  PASSWORD,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { configureSignIn, connection, registerClient } from '../test-support/mcp-sign-in.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  activateImage,
  configureHost,
  endOfTask,
  enrollHost,
  OutsideHost,
  openWorkers,
  prepareImage,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { controlStoreFor } from './control-store.js';
import { openCoreDb } from './db.js';
import { ensureLayout, readDataRootLayoutMarker } from './fs-layout.js';
import { requireInstallationAuditIdInTx } from './installation-audit.js';
import { applyMigrations } from './migrate.js';
import { createNanoHostDatabase } from './user-database.js';

/*
 * An administrator can turn a group of entries off for the whole server. Then nobody gets anything
 * through them, and the work of a Worker still comes to its end
 * (legacy:docs/specs/20261109-runtime_security.md, Route-Group Switches).
 */

/** One deployment in which a Worker runs, and what each entry needs to be asked properly. */
interface Deployment {
  readonly core: Core;
  readonly host: OutsideHost;
  readonly owner: Person;
  readonly token: string;
  readonly programKey: string;
  readonly task: WorkerTask;
  readonly worker: WorkerTurn;
}
interface Answer {
  readonly status: number;
  /** The words of a refusal, or nothing when the entry served the request. */
  readonly refusal: string;
}

const GROUPS = ['llm-gateway', 'thread', 'mcp', 'worker-mcp', 'channel'];
const QUESTION = { model: 'core', messages: [{ role: 'user', content: 'Which harbor?' }] };
let provider: ModelProvider;
let seed: WorkerSeed;
let administrator: Person;
let open: Deployment;
let closed: Deployment;
/** Starts one more copy of the seeded deployment in which these groups are turned off. */
let deploymentWithout: (...groups: readonly string[]) => Promise<Deployment>;

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'The north one.' });
  seed = await seedWorkers(provider);
  // What a person cannot make any more when the entries are off.
  const { dataRoot, owner: seeded, workspaceId } = seed.team;
  const before = await startCore({ dataRoot, mode: 'server' });
  await configureSignIn(
    before,
    await openOperator(before, await openSession(before, 'administrator')),
    WEB_ORIGIN
  );
  const owner = await openSession(before, 'owner');
  administrator = await openSession(before, 'administrator');
  const { token } = await issueToken(before, administrator, seeded, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const { key: programKey } = ok(
    await before.call(
      'channel.connection-add',
      { name: 'Test', owner: { kind: 'user', id: owner.userId }, program: 'own', settings: {} },
      owner.session
    )
  );
  if (!programKey) throw new Error('Expected a key for the connection');
  neverInReplies(programKey, 'the key of a program');
  const thread = { workspaceId, name: 'Work', visibility: 'workspace' };
  const { id: threadId } = ok(await before.call('thread.create', thread, owner.session));
  await before.stop();

  deploymentWithout = async (...groups) => {
    const { core, host } = await openWorkers(seed, async (root) => {
      if (groups.length) await arrangeSwitchedOff(root, administrator.userId, ...groups);
    });
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner, threadId);
    return { core, host, owner, token, programKey, task, worker: await workerTurn(host, task) };
  };
  [open, closed] = await Promise.all([deploymentWithout(), deploymentWithout(...GROUPS)]);
});

afterAll(async () => {
  await Promise.all([open, closed].map((deployment) => deployment?.host.disconnect()));
  await disposeCores();
  await provider?.close();
});

async function readAnswer(response: Response): Promise<Answer> {
  if (response.ok) {
    await response.body?.cancel();
    return { status: response.status, refusal: '' };
  }
  return { status: response.status, refusal: await response.text() };
}
const json = { 'content-type': 'application/json' };
const ask =
  (path: string, body?: object) =>
  async ({ core, owner }: Deployment) =>
    readAnswer(
      await core.send(
        path,
        body ? { headers: json, body: JSON.stringify(body) } : { method: 'GET' },
        owner.session
      )
    );
const fromWorker = ({ status, text }: { status: number; text: string }): Answer => ({
  status,
  refusal: status === 200 ? '' : text,
});

/** How somebody uses each entry that an administrator can turn off, and the words of its refusal. */
const ENTRIES = {
  'POST /api/channels/program': [
    async ({ core, programKey }) =>
      readAnswer(
        await core.send('/api/channels/program', {
          headers: { ...json, authorization: `Bearer ${programKey}` },
          body: '{',
        })
      ),
    'route_group_unavailable',
  ],
  'GET /v1/models': [ask('/v1/models'), 'gateway_disabled'],
  'POST /v1/chat/completions': [ask('/v1/chat/completions', QUESTION), 'gateway_disabled'],
  'POST /v1/responses': [
    ask('/v1/responses', { model: 'core', input: 'Which harbor?' }),
    'gateway_disabled',
  ],
  'POST /inference/v1/chat/completions': [
    async ({ worker }) => fromWorker(await worker.infer('Which harbor?')),
    'worker_inference_unavailable',
  ],
  'POST /inference/v1/responses': [
    async ({ worker }) => fromWorker(await worker.inferResponse('Which harbor?')),
    'worker_inference_unavailable',
  ],
  'GET /api/workspaces/:workspaceId/threads/:threadId/events': [
    async (deployment) => {
      const { workspaceId, threadId, turnId } = deployment.task;
      const path = `/api/workspaces/${workspaceId}/threads/${threadId}/events`;
      return ask(`${path}?turnId=${turnId}&since=0`)(deployment);
    },
    'route_group_unavailable',
  ],
  'GET /api/workspaces/:workspaceId/turn-outcomes': [
    (deployment) => ask(`/api/workspaces/${deployment.task.workspaceId}/turn-outcomes`)(deployment),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-protected-resource': [
    ask('/.well-known/oauth-protected-resource'),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-protected-resource/mcp': [
    ask('/.well-known/oauth-protected-resource/mcp'),
    'route_group_unavailable',
  ],
  'GET /.well-known/oauth-authorization-server': [
    ask('/.well-known/oauth-authorization-server'),
    'route_group_unavailable',
  ],
  'POST /api/oauth/register': [
    async ({ core }) => {
      const reply = await registerClient(core);
      // Registration succeeds with Created. Report the same successful use as the other entries.
      if (reply.status === 201) return { status: 200, refusal: '' };
      return { status: reply.status, refusal: reply.body.code };
    },
    'route_group_unavailable',
  ],
  'POST /api/oauth/token': [
    async (deployment) => {
      const { core } = deployment;
      // An off entry cannot give out a code. Ask it to redeem one made while the entry is on.
      const from = core === closed.core ? open : deployment;
      const { issuer } = ok(
        await from.core.request('/.well-known/oauth-authorization-server', { method: 'GET' })
      );
      const caller = { ...from.owner.session, origin: issuer };
      const { offer, exchange } = await connection(from.core, caller);
      const { redirectTo } = ok(
        await from.core.call(
          'mcp.oauth-approve',
          {
            consentToken: offer.consentToken,
            resource: offer.resource,
            choice: {
              decision: 'approve',
              workspaceIds: [from.task.workspaceId],
              access: 'read',
              expiresAt: offer.expiresAt,
            },
          },
          caller
        )
      );
      const reply = await exchange(core, redirectTo);
      return { status: reply.status, refusal: reply.status === 200 ? '' : reply.body.code };
    },
    'route_group_unavailable',
  ],
  'POST /mcp': [
    async ({ core, token }) =>
      readAnswer(
        await core.send(
          '/mcp',
          {
            headers: { ...json, accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          },
          { authorization: `Bearer ${token}` }
        )
      ),
    'route_group_unavailable',
  ],
  'POST /capabilities/mcp/:serverId': [
    async ({ worker }) => fromWorker(await worker.tools('openkit-work')),
    'route_group_unavailable',
  ],
} satisfies Record<SwitchableRoute, readonly [(from: Deployment) => Promise<Answer>, string]>;

describe('an entry that an administrator can turn off', () => {
  it('accepts only the connection key before reading a program request (A-COM-43)', async () => {
    const { core, owner, programKey, token } = open;
    const path = '/api/channels/program';
    const request = { headers: json, body: '{' };
    for (const caller of [
      {},
      owner.session,
      { authorization: `Bearer ${token}` },
      { authorization: `Bearer ${programKey}x` },
    ]) {
      const reply = await core.send(path, request, caller);
      expect(reply.status).toBe(401);
      await reply.body?.cancel();
    }
    const bearer = { authorization: `Bearer ${programKey}` };
    const answer = await core.request(path, request, bearer);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: null, error: { code: -32700 } });
    const large = await core.request(path, { ...request, body: 'é'.repeat(32_769) }, bearer);
    expect(large.status).toBe(200);
    expect(large.body).toMatchObject({ id: null, error: { code: -32600 } });
    expect((await core.call('channel.list', {}, bearer)).status).toBe(401);
  });

  it.each(Object.entries(ENTRIES))(
    '%s serves while it is on, and refuses everybody while it is off',
    async (_, [use, code]) => {
      expect(await use(open)).toEqual({ status: 200, refusal: '' });
      const contacts = provider.requests.length;
      const { status, refusal } = await use(closed);
      expect([status, refusal]).toEqual([403, expect.stringContaining(code)]);
      // A refused question reaches no model.
      expect(provider.requests.length).toBe(contacts);
    }
  );
});

describe('a Worker whose entries are turned off', () => {
  it('still ends its work, and the person gets the result', async () => {
    const { core, host, owner, task, worker } = closed;
    worker.say('The harbor is chosen.');
    await worker.finish();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  });
});

/** An earlier version of Core stored a switch of these groups too, and turned nothing off for it. */
const NOT_OFFERED = ['worker-control', 'nanohost'];

describe('a stored switch of a group that Core cannot turn off', () => {
  it('turns nothing off', async () => {
    const stored = await storedDeploymentWithout(...NOT_OFFERED);
    try {
      const { core, host, owner, task, worker } = stored;
      for (const [entry, [use]] of Object.entries(ENTRIES))
        expect([entry, await use(stored)]).toEqual([entry, { status: 200, refusal: '' }]);
      await worker.finish();
      expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    } finally {
      await stored.host.disconnect();
    }
  });

  it('does not block another change of the Policy, and an administrator can remove it', async () => {
    const { core, admin } = await coreWithStoredSwitches();
    const added = switchOf(admin.userId, 'thread');
    await change(core, (statements) => [...statements, added], admin);
    expect(await switchedOff(core, admin)).toEqual([...NOT_OFFERED, 'thread']);
    for (const [index, group] of NOT_OFFERED.entries()) {
      await change(core, (statements) => statements.filter((one) => groupOf(one) !== group), admin);
      expect(await switchedOff(core, admin)).toEqual([...NOT_OFFERED.slice(index + 1), 'thread']);
    }
  });

  it.each(NOT_OFFERED)('is not changed by a new version of it: %s', async (group) => {
    const { core, admin } = await coreWithStoredSwitches();
    const refusal = await refusalOf(
      core,
      (statements) =>
        statements.map((one) => (groupOf(one) === group ? { ...one, state: 'inactive' } : one)),
      admin
    );
    const { id } = switchOf(admin.userId, group);
    for (const told of ['policy_switch_not_offered', group, id]) expect(refusal).toContain(told);
    expect(await switchedOff(core, admin)).toEqual(NOT_OFFERED);
  });
});

const RETIRED_TO_CHANNEL = ['discord', 'notification'] as const;

describe('a stored switch of a retired group closing channel', () => {
  it.each(RETIRED_TO_CHANNEL)(
    'stays readable and shown, keeps other entries open, refuses edits, and can be removed: %s',
    async (group) => {
      const { core, admin } = await coreWithStoredSwitches(group);
      expect(await switchedOff(core, admin)).toEqual([group]);

      // Adding an unrelated switch keeps the stored retired switch intact.
      const added = switchOf(admin.userId, 'thread');
      await change(core, (statements) => [...statements, added], admin);
      expect(await switchedOff(core, admin)).toEqual([group, 'thread']);

      // Modifying the retired switch is refused.
      const editRefusal = await refusalOf(
        core,
        (statements) =>
          statements.map((one) => (groupOf(one) === group ? { ...one, state: 'inactive' } : one)),
        admin
      );
      const { id } = switchOf(admin.userId, group);
      for (const told of ['policy_switch_not_offered', group, id])
        expect(editRefusal).toContain(told);

      // Removing the retired switch succeeds.
      await change(core, (statements) => statements.filter((one) => groupOf(one) !== group), admin);
      expect(await switchedOff(core, admin)).toEqual(['thread']);
    }
  );
});

describe('a new switch', () => {
  it.each<[group: string, told: string[]]>([
    ...NOT_OFFERED.map((group): [string, string[]] => [
      group,
      ['policy_switch_not_offered', group, 'night-rest'],
    ]),
    ...RETIRED_TO_CHANNEL.map((group): [string, string[]] => [
      group,
      ['policy_switch_not_offered', group, 'night-rest'],
    ]),
    ['no-such-group', ['configuration_request_rejected']],
  ])('is refused for the group %s, which Core cannot turn off', async (group, told) => {
    const { core } = open;
    const added = { ...switchOf(administrator.userId, group), id: 'night-rest' };
    const refusal = await refusalOf(core, (statements) => [...statements, added]);
    for (const word of told) expect(refusal).toContain(word);
    expect(await switchedOff(core)).toEqual([]);
  });
});

/** A statement of the Policy, as an administrator reads it. */
interface Statement {
  readonly id: string;
  readonly scope: {
    readonly resources: readonly { readonly container?: { kind: string; id: string } }[];
  };
}
type Revision = (statements: readonly Statement[]) => readonly object[];

/** The group that a statement turns off, or nothing when it is no switch. */
function groupOf({ scope }: Statement): string | undefined {
  const [resource] = scope.resources;
  return resource?.container?.kind === 'route-group-switch' ? resource.container.id : undefined;
}

/** Prepares a change of the Policy with the steps of an administrator. */
const propose = (core: Core, revise: Revision, admin = administrator) =>
  proposePolicy(core, provider, admin, (document) => ({
    ...document,
    statements: revise(document.statements),
  }));

async function change(core: Core, revise: Revision, admin = administrator): Promise<void> {
  const proposal = await propose(core, revise, admin);
  ok(await core.call('administration.configuration-apply', proposal, admin.session));
}

/** What an administrator is told when Core prepares no candidate for a change. */
async function refusalOf(core: Core, revise: Revision, admin = administrator): Promise<string> {
  const outcome = await propose(core, revise, admin).catch((error: Error) => error);
  if (!(outcome instanceof Error)) throw new Error('Core prepared a candidate for this change.');
  return outcome.message;
}

/** The groups for which the selected active Server Policy has a switch. */
async function switchedOff(core: Core, admin: Person = administrator): Promise<string[]> {
  const before = provider.answer;
  let statements: readonly Statement[] | undefined;
  let refusal: unknown;
  provider.answer = (request) => {
    // biome-ignore lint/suspicious/noExplicitAny: The tool result is read by its documented members.
    const result = lastToolResult(request) as any;
    if (!result)
      return {
        toolCalls: [
          {
            name: 'administration_configuration_read',
            arguments: { targetFamily: 'policy', targetId: 'server' },
          },
        ],
      };
    if (Array.isArray(result.configuration?.statements)) {
      statements = result.configuration.statements as readonly Statement[];
      return { text: 'The current Policy has been read.' };
    }
    refusal = result;
    return { text: 'Could not read the current Policy.' };
  };
  try {
    ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Read the current Policy.' },
        admin.session
      )
    );
  } finally {
    provider.answer = before;
  }
  if (!statements) {
    throw new Error(`Could not read the active Server Policy: ${JSON.stringify(refusal)}`);
  }
  return statements.flatMap((statement) => groupOf(statement) ?? []);
}

interface PredecessorPolicySeed {
  readonly dataRoot: string;
  readonly administrator: Person;
  readonly place?: Awaited<ReturnType<typeof configureHost>> | undefined;
}

/**
 * Seeds a stopped current-shape Data Root whose initial Server Policy head is an admitted
 * predecessor import carrying the given route-group switches before first Core boot, then
 * bootstraps its administrator and configures current standing Server config via public owners.
 */
async function seedPredecessorPolicyRoot(
  groups: readonly string[],
  options: { readonly withNanoHost?: boolean } = {}
): Promise<PredecessorPolicySeed> {
  const dataRoot = join(await fixtureRoot(), 'data');
  const adminId = allocateEntityId('usr');
  const document: PolicyDocumentV1 = {
    schemaVersion: 1,
    statements: groups.map((group) => switchOf(adminId, group)),
  };

  ensureLayout(dataRoot, { releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE });
  await mergeBootConfig(dataRoot, { mode: 'server' });

  const coreDb = openCoreDb(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  try {
    applyMigrations(coreDb);
    const shippedDefaults = loadVerifiedShippedCoreDefaults(SOURCE_BUILD_WORKER_IMAGE);
    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const initializedAt = new Date().toISOString();
    controlStoreFor(coreDb.sqlite).write((tx) => {
      const expectedDigest = policyDigest(document);
      const seeded = ensureInitialPolicyRevisionInTx(
        tx,
        { kind: 'server' },
        {
          origin: 'admitted-import',
          sourceFormat: 'legacy-server-jsonc-v1',
          sourceDigest: expectedDigest,
          document,
        }
      );
      const active = readActiveCompiledPolicyInTx(tx, { kind: 'server' });
      if (
        active.headRevisionId !== seeded.revisionId ||
        active.revision.contentDigest !== expectedDigest ||
        active.revision.document.statements.length !== document.statements.length
      ) {
        throw new Error('Predecessor Policy import did not activate the requested statements.');
      }
      initializeFreshCoreShippedDefaultsInTx(tx, {
        deploymentId,
        auditEventId: requireInstallationAuditIdInTx(tx),
        publishedAt: initializedAt,
        defaults: shippedDefaults,
      });
    });
    if (options.withNanoHost) {
      createNanoHostDatabase(coreDb.sqlite, dataRoot);
    }
    controlStoreFor(coreDb.sqlite).write((tx) => {
      initializeFreshCoreShippedDefaultsInTx(tx, {
        deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        auditEventId: requireInstallationAuditIdInTx(tx),
        publishedAt: new Date().toISOString(),
        defaults: loadVerifiedShippedCoreDefaults(SOURCE_BUILD_WORKER_IMAGE),
      });
    });
  } finally {
    coreDb.sqlite.close();
  }

  let place: Awaited<ReturnType<typeof configureHost>> | undefined;
  if (options.withNanoHost) {
    await placeVaultKey(dataRoot);
    place = await configureHost(dataRoot);
  }
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    const emission = await readFile(
      join(dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
      'utf8'
    );
    const setupToken = /^Token: (\S+)$/m.exec(emission)?.[1];
    if (!setupToken) throw new Error('Core wrote no setup Token.');
    const setup = ok(
      await core.call('bootstrap.consume', {
        displayName: 'administrator',
        email: 'administrator@example.invalid',
        ownerUserId: adminId,
        password: PASSWORD,
        token: setupToken,
        tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    );
    await enableTestWebOrigin(
      core,
      { authorization: `Bearer ${setup.token}` },
      { signup: true, requireShippedDefaults: true }
    );
    const rootAdmin = await openSession(core, 'administrator');
    expect(rootAdmin.userId).toBe(adminId);
    await configureModelProvider(core, rootAdmin.session, provider);
    if (options.withNanoHost) {
      const operator = await openOperator(core, rootAdmin);
      await configureSignIn(core, operator, WEB_ORIGIN);
      const currentRuntime = await readStandingConfig(core, operator, SERVER_RUNTIME_KEY);
      if (!currentRuntime.currentRevisionId || !currentRuntime.document) {
        throw new Error('Expected selected Server runtime configuration before default Agent.');
      }
      await applyStandingConfig(
        core,
        operator,
        SERVER_RUNTIME_KEY,
        {
          ...currentRuntime.document,
          defaults: { ...(currentRuntime.document.defaults ?? {}), defaultAgentId: WORKER_AGENT },
        },
        currentRuntime,
        `Select ${WORKER_AGENT} as default Worker Agent for stored predecessor Policy fixture.`
      );
    }
    return { dataRoot, administrator: rootAdmin, place };
  } finally {
    await core.stop();
  }
}

let storedNotOfferedSeed: Promise<PredecessorPolicySeed> | undefined;

/** A running Core whose Policy still has the switches of the earlier version (no Worker). */
async function coreWithStoredSwitches(
  ...groups: readonly string[]
): Promise<{ readonly core: Core; readonly admin: Person }> {
  const targetGroups = groups.length > 0 ? groups : NOT_OFFERED;
  if (
    targetGroups.length === NOT_OFFERED.length &&
    targetGroups.every((group, index) => group === NOT_OFFERED[index])
  ) {
    storedNotOfferedSeed ??= seedPredecessorPolicyRoot(NOT_OFFERED);
    const seeded = await storedNotOfferedSeed;
    const root = await copyRoot(seeded.dataRoot);
    const core = await startCore({ dataRoot: root, mode: 'server', identified: true });
    return { core, admin: seeded.administrator };
  }
  const seeded = await seedPredecessorPolicyRoot(targetGroups);
  const core = await startCore({ dataRoot: seeded.dataRoot, mode: 'server', identified: true });
  return { core, admin: seeded.administrator };
}

/** A running deployment with Worker whose initial Policy holds predecessor non-switchable groups. */
async function storedDeploymentWithout(...groups: readonly string[]): Promise<Deployment> {
  seed.needHost();
  const { dataRoot, place } = await seedPredecessorPolicyRoot(groups, { withNanoHost: true });
  if (!place) throw new Error('Expected configured Host for predecessor Worker deployment.');
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await configureSignIn(core, await openSession(core, 'administrator'), WEB_ORIGIN);
  const rootAdmin = await openSession(core, 'administrator');
  expect(await switchedOff(core, rootAdmin)).toEqual([...groups]);
  const owner = await openSession(core, 'owner', 'sign-up');
  const workspaceId = ok(await core.call('workspace.create', { name: 'Shared' }, owner.session))
    .id as string;
  const { token } = await issueToken(core, rootAdmin, owner, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const { key: programKey } = ok(
    await core.call(
      'channel.connection-add',
      { name: 'Test', owner: { kind: 'user', id: owner.userId }, program: 'own', settings: {} },
      owner.session
    )
  );
  if (!programKey) throw new Error('Expected a key for the connection');
  neverInReplies(programKey, 'the key of a program');
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Work', visibility: 'workspace' },
      owner.session
    )
  );
  const host = new OutsideHost(place);
  await enrollHost(core, rootAdmin);
  await host.connect();
  try {
    const preparation = await prepareImage(core, host, rootAdmin);
    if (preparation.state !== 'resolved') {
      throw new Error(`The preparation failed: ${JSON.stringify(preparation)}`);
    }
    ok(await activateImage(core, rootAdmin, preparation.result));
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner, threadId);
    return { core, host, owner, token, programKey, task, worker: await workerTurn(host, task) };
  } catch (error) {
    await host.disconnect();
    throw error;
  }
}
