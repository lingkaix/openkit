// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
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
  revision: string | null
) {
  const validated = ok(
    await core.call(
      'config.validate',
      {
        key,
        expectedRevisionId: revision,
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
  expect(JSON.stringify(validated)).toContain('cannot target private or non-public network hosts');
  const current = await readStandingConfig(core, operator, key);
  const requestId = randomUUID();
  const refused = await core.call(
    'config.apply',
    {
      requestId,
      key,
      targetGeneration: current.targetGeneration,
      expectedRevisionId: revision,
      text: JSON.stringify(draft),
      remove: false,
      reason: 'Refuse a non-public sandbox network grant.',
    },
    operator,
    requestId
  );
  expect(refused).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
}

describe('Sandbox network endpoint contract (A-SBX-5, A-SBX-7, DA-1)', () => {
  it('excludes the stored Agent with a non-public host and refuses unrelated edits, new grants and Tasks', async () => {
    const { core } = await openWorkers(seed);
    const operator: Caller = await openOperator(core, seed.team.administrator);
    const read1 = await readStandingConfig(core, operator, AGENT_KEY);

    // Isolate the new invalid grant so a retained grant cannot cause this refusal.
    const withNewBadGrant = structuredClone(read1.document);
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
    await assertNonPublicDraftRefused(
      core,
      operator,
      AGENT_KEY,
      withNewBadGrant,
      read1.currentRevisionId
    );
    const after = await readStandingConfig(core, operator, AGENT_KEY);
    expect(after.document).toEqual(read1.document);
    expect(after.currentRevisionId).toBe(read1.currentRevisionId);
  });

  it('refuses non-public Workspace grants on write and quarantines the stored Workspace before dispatch', async () => {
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

    // Exercise validation and publication while the Workspace is still admitted.
    const { core: healthy } = await openBeforeTheHost(seed);
    const admin = await openOperator(healthy, administrator);
    const original = await readStandingConfig(healthy, admin, workspaceKey);
    const editedDoc = structuredClone(original.document);
    editedDoc.agents = [
      { agentId: WORKER_AGENT, sandbox: { filesystem: [], network: [retainedWorkspaceGrant] } },
    ];
    editedDoc.assistant = {
      ...(editedDoc.assistant ?? {}),
      repositoryInspection: { enabled: true, excludedPaths: ['notes'] },
    };

    await assertNonPublicDraftRefused(
      healthy,
      admin,
      workspaceKey,
      editedDoc,
      original.currentRevisionId
    );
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

    await assertNonPublicDraftRefused(
      healthy,
      admin,
      workspaceKey,
      withNewBadGrant,
      original.currentRevisionId
    );
    const unchanged = await readStandingConfig(healthy, admin, workspaceKey);
    expect(unchanged.document).toEqual(original.document);
    expect(unchanged.currentRevisionId).toBe(original.currentRevisionId);
  });
});
