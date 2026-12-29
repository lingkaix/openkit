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
  type OutsideHost,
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

async function createThread(core: Core) {
  const { workspaceId, owner } = seed.team;
  return ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Work', visibility: 'workspace' },
      owner.session
    )
  ).id;
}

async function assertRefusedBeforeHostEffect(
  core: Core,
  host: OutsideHost,
  threadId: string,
  code: 'task_mode_not_delegated' | 'recovery_required'
) {
  const { workspaceId, owner } = seed.team;
  const refused = await core.call(
    'task.start',
    { workspaceId, threadId, agentId: WORKER_AGENT, input: 'Do the work.' },
    owner.session
  );
  expect(refused).toMatchObject({ status: 409, body: { code } });
  expect(host.turns).toEqual([]);
}

describe('Sandbox network endpoint contract (A-SBX-5, A-SBX-7, DA-1)', () => {
  it('excludes the stored Agent with a non-public host and refuses unrelated edits, new grants and Tasks', async () => {
    const retainedGrant = {
      id: 'legacy-cgnat-service',
      host: '100.64.0.1',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Retained grant witness.',
      scope: 'session',
    };
    const { core, host } = await openWorkers(seed);
    const operator: Caller = await openOperator(core, seed.team.administrator);
    const read1 = await readStandingConfig(core, operator, AGENT_KEY);
    const retained = {
      ...read1.document,
      sandbox: {
        ...read1.document.sandbox,
        network: [...(read1.document.sandbox?.network ?? []), retainedGrant],
      },
    };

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

    const plantId = randomUUID();
    ok(
      await core.call(
        'config.apply',
        {
          requestId: plantId,
          key: AGENT_KEY,
          targetGeneration: read1.targetGeneration,
          expectedRevisionId: read1.currentRevisionId,
          text: JSON.stringify(retained),
          remove: false,
          reason: 'Store the retained non-public Agent grant.',
        },
        operator,
        plantId
      )
    );

    const listed = ok(await core.call('agent.list', {}, seed.team.owner.session));
    expect(listed.items.some((a: Json) => a.id === WORKER_AGENT)).toBe(false);

    // Standing text is still available for repair, but the invalid manifest cannot be applied.
    const stored = await readStandingConfig(core, operator, AGENT_KEY);
    const editedDoc = structuredClone(stored.document);
    expect(editedDoc.sandbox.network.at(-1)).toEqual(retainedGrant);
    editedDoc.displayName = 'Codex Updated Name';
    await assertNonPublicDraftRefused(
      core,
      operator,
      AGENT_KEY,
      editedDoc,
      stored.currentRevisionId
    );
    const after = await readStandingConfig(core, operator, AGENT_KEY);
    expect(after.document).toEqual(stored.document);
    expect(after.currentRevisionId).toBe(stored.currentRevisionId);
    await assertRefusedBeforeHostEffect(
      core,
      host,
      await createThread(core),
      'task_mode_not_delegated'
    );
  });

  it('refuses non-public Workspace grants on write and quarantines the stored Workspace before dispatch', async () => {
    const { workspaceId, owner, administrator } = seed.team;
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
    const threadId = await createThread(healthy);
    const admin = await openOperator(healthy, administrator);
    const original = await readStandingConfig(healthy, admin, workspaceKey);
    const editedDoc = structuredClone(original.document);
    editedDoc.agents = [
      { agentId: WORKER_AGENT, sandbox: { filesystem: [], network: [retainedWorkspaceGrant] } },
    ];
    const retainedDocument = structuredClone(editedDoc);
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
    await healthy.stop();

    const { core, host } = await openWorkers({
      ...seed,
      team: { ...seed.team, dataRoot: healthy.dataRoot },
    });
    const operator = await openOperator(core, administrator);
    const plant = await readStandingConfig(core, operator, workspaceKey);
    const plantId = randomUUID();
    ok(
      await core.call(
        'config.apply',
        {
          requestId: plantId,
          key: workspaceKey,
          targetGeneration: plant.targetGeneration,
          expectedRevisionId: plant.currentRevisionId,
          text: JSON.stringify(retainedDocument),
          remove: false,
          reason: 'Store the retained non-public Workspace grant.',
        },
        operator,
        plantId
      )
    );
    const workspaces = ok(await core.call('workspace.list', {}, owner.session));
    expect(workspaces.items.some((w: Json) => w.workspace.id === workspaceId)).toBe(false);
    const read = await core.call('config.read', { key: workspaceKey }, operator);
    expect(read).toMatchObject({ status: 400, body: { code: 'config_path_not_allowed' } });
    const current = await readStandingConfig(core, operator, workspaceKey);
    const editId = randomUUID();
    const edit = await core.call(
      'config.apply',
      {
        requestId: editId,
        key: workspaceKey,
        targetGeneration: current.targetGeneration,
        expectedRevisionId: current.currentRevisionId,
        text: JSON.stringify(editedDoc),
        remove: false,
        reason: 'Repair the quarantined Workspace grant.',
      },
      operator,
      editId
    );
    expect(edit).toMatchObject({ status: 400, body: { code: 'config_path_not_allowed' } });
    await assertRefusedBeforeHostEffect(core, host, threadId, 'recovery_required');
    expect((await readStandingConfig(core, operator, workspaceKey)).document).toEqual(
      retainedDocument
    );
  });
});
