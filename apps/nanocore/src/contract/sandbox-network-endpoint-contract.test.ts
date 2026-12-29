// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  type StandingConfigHead,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: WORKER_AGENT,
};

// biome-ignore lint/suspicious/noExplicitAny: Authored JSONC configuration under test.
type Json = any;

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function assertNonPublicDraftRefused(
  core: Core,
  operator: Caller,
  key: {
    scopeKind: 'server' | 'workspace';
    ownerId: string;
    kind: string;
    instanceId: string;
  },
  draft: Json,
  prior: StandingConfigHead
) {
  const validated = ok(
    await core.call(
      'config.validate',
      {
        key,
        expectedRevisionId: prior.currentRevisionId,
        text: JSON.stringify(draft),
        remove: false,
      },
      operator
    )
  );
  expect(validated.valid).toBe(false);
  expect(validated.errors).toContainEqual(
    expect.stringContaining('cannot target private or non-public network hosts')
  );
  const requestId = randomUUID();
  const refused = await core.call(
    'config.apply',
    {
      requestId,
      key,
      targetGeneration: prior.targetGeneration,
      expectedRevisionId: prior.currentRevisionId,
      text: JSON.stringify(draft),
      remove: false,
      reason: 'Refuse a non-public sandbox network grant.',
    },
    operator,
    requestId
  );
  expect(refused).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  expect(refused.raw).toContain('cannot target private or non-public network hosts');
}

describe('Sandbox network endpoint contract (A-SBX-5, A-SBX-7, DA-1)', () => {
  it('refuses a new non-public Agent grant on validate and apply', async () => {
    const { core } = await openWorkers(seed);
    const operator: Caller = await openOperator(core, seed.team.administrator);
    const prior = await readStandingConfig(core, operator, AGENT_KEY);
    const withNewBadGrant = structuredClone(prior.document);
    withNewBadGrant.sandbox.network.push({
      id: 'new-gateway-alias',
      host: 'host.openshell.internal',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Should be refused at write.',
      scope: 'session',
    });
    await assertNonPublicDraftRefused(core, operator, AGENT_KEY, withNewBadGrant, prior);
    const after = await readStandingConfig(core, operator, AGENT_KEY);
    expect(after.document).toEqual(prior.document);
    expect(after.currentRevisionId).toBe(prior.currentRevisionId);
  });

  it('refuses retained and new non-public Workspace grants on validate and apply', async () => {
    const { workspaceId, administrator } = seed.team;
    const workspaceKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const retainedWorkspaceGrant = {
      id: 'legacy-gateway-alias',
      host: 'host.openshell.internal',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Retained workspace grant witness.',
      scope: 'session',
    };

    const { core: healthy } = await openBeforeTheHost(seed);
    const admin = await openOperator(healthy, administrator);
    const prior = await readStandingConfig(healthy, admin, workspaceKey);
    const editedDoc = structuredClone(prior.document);
    editedDoc.agents = [
      { agentId: WORKER_AGENT, sandbox: { filesystem: [], network: [retainedWorkspaceGrant] } },
    ];
    editedDoc.assistant = {
      ...(editedDoc.assistant ?? {}),
      repositoryInspection: { enabled: true, excludedPaths: ['notes'] },
    };

    await assertNonPublicDraftRefused(healthy, admin, workspaceKey, editedDoc, prior);
    const withNewBadGrant = structuredClone(editedDoc);
    withNewBadGrant.agents[0].sandbox.network = [];
    withNewBadGrant.agents[0].sandbox.network.push({
      id: 'new-cgnat-workspace-grant',
      host: '100.64.0.2',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Should be refused at write.',
      scope: 'session',
    });

    await assertNonPublicDraftRefused(healthy, admin, workspaceKey, withNewBadGrant, prior);
    const unchanged = await readStandingConfig(healthy, admin, workspaceKey);
    expect(unchanged.document).toEqual(prior.document);
    expect(unchanged.currentRevisionId).toBe(prior.currentRevisionId);
  });
});
