// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { openOperator } from '../test-support/stored-credentials.js';

let seeded: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  seeded = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(seeded.dataRoot, seeded.administrator.userId);
  const core = await startCore({ dataRoot: seeded.dataRoot, mode: 'server' });
  await configureModelProvider(core, seeded.administrator.session, provider);
  const operator = await openOperator(core, seeded.administrator);
  for (const id of ['skill-review', 'skill-research']) {
    const requestId = randomUUID();
    ok(
      await core.call(
        'catalog.skill-import',
        {
          workspaceId: seeded.workspaceId,
          requestId,
          expectedReadSet: ok(
            await core.call('catalog.read', { workspaceId: seeded.workspaceId }, operator)
          ).readSet,
          id,
          displayName: id,
          activate: true,
          tree: [
            {
              kind: 'file',
              path: 'SKILL.md',
              contentBase64: Buffer.from(
                `---\nname: ${id}\ndescription: Fixture selection Skill.\n---\n# ${id}\n`
              ).toString('base64'),
            },
          ],
        },
        operator,
        requestId
      )
    );
  }
  await core.stop();
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function liveAssistantSkillIds(
  core: Core,
  workspaceId: string,
  person: Person
): Promise<string[]> {
  let listed: { readonly skills?: readonly { readonly skillId: string }[] } | undefined;
  provider.answer = (request) => {
    const result = lastToolResult(request) as
      | { readonly skills?: readonly { readonly skillId: string }[] }
      | undefined;
    if (result !== undefined) {
      listed = result;
      return { text: 'Listed.' };
    }
    return { toolCalls: [{ name: 'skill_read', arguments: {} }] };
  };
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Skill Selection Check', visibility: 'private' },
      person.session
    )
  );
  ok(
    await core.call(
      'conversation.submit',
      { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'List skills.' },
      person.session
    )
  );
  return (listed?.skills ?? []).map((entry) => entry.skillId);
}

function workspaceSettingsKey(workspaceId: string) {
  return {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
}

async function openSelectionCore(): Promise<{
  core: Core;
  dataRoot: string;
  workspaceId: string;
  admin: Caller;
}> {
  const dataRoot = await copyRoot(seeded.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  return {
    core,
    dataRoot,
    workspaceId: seeded.workspaceId,
    admin: seeded.administrator.session,
  };
}

async function applyAssistantSelection(
  core: Core,
  admin: Caller,
  workspaceId: string,
  assistant?: unknown
) {
  const key = workspaceSettingsKey(workspaceId);
  const prior = await readStandingConfig(core, admin, key);
  const nextDoc: Record<string, unknown> = {
    schemaVersion: 2,
    agents: prior.document?.agents ?? [],
    internalRoles: prior.document?.internalRoles ?? [],
    roots: prior.document?.roots ?? [],
    ...(prior.document?.channels ? { channels: prior.document.channels } : {}),
    ...(prior.document?.knowledgeMounts ? { knowledgeMounts: prior.document.knowledgeMounts } : {}),
    ...(assistant === undefined ? {} : { assistant }),
  };
  await applyStandingConfig(
    core,
    admin,
    key,
    nextDoc,
    prior,
    'Update Assistant resource selection.'
  );
  return readStandingConfig(core, admin, key);
}

async function hydrateWorkspaceAssistant(dataRoot: string, workspaceId: string) {
  const manager = await openRuntimeConfig({ dataRoot, mode: 'server', hydrate: false });
  try {
    await hydrateRuntimeConfigFromS2Storage(dataRoot, manager);
    return {
      snapshot: manager.current(),
      workspace: manager
        .current()
        .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId),
    };
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
}

describe('Assistant resource selection configuration seam', () => {
  it('carries real schema output through config apply, live update and restart', async () => {
    const { core, dataRoot, workspaceId, admin } = await openSelectionCore();
    const inspection = { enabled: false, excludedPaths: ['private'] };

    const firstHead = await applyAssistantSelection(core, admin, workspaceId, {
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-review'] },
    });
    expect(firstHead.document?.assistant).toEqual({
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-review'] },
    });
    expect(await liveAssistantSkillIds(core, workspaceId, seeded.owner)).toEqual(['skill-review']);

    await core.stop();
    const afterFirstHydration = await hydrateWorkspaceAssistant(dataRoot, workspaceId);
    expect(afterFirstHydration.workspace?.config.workspace.assistant).toEqual({
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-review'] },
    });
    expect(afterFirstHydration.snapshot.diagnostics).not.toContainEqual(
      expect.objectContaining({ severity: 'error' })
    );

    const restarted = await startCore({ dataRoot, mode: 'server' });
    const afterRestart = await readStandingConfig(
      restarted,
      admin,
      workspaceSettingsKey(workspaceId)
    );
    expect(afterRestart.document?.assistant).toEqual({
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-review'] },
    });
    expect(await liveAssistantSkillIds(restarted, workspaceId, seeded.owner)).toEqual([
      'skill-review',
    ]);

    const secondHead = await applyAssistantSelection(restarted, admin, workspaceId, {
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-research', 'skill-review'] },
    });
    expect(secondHead.document?.assistant).toEqual({
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-research', 'skill-review'] },
    });
    expect(await liveAssistantSkillIds(restarted, workspaceId, seeded.owner)).toEqual([
      'skill-research',
      'skill-review',
    ]);
    await restarted.stop();

    const afterSecondHydration = await hydrateWorkspaceAssistant(dataRoot, workspaceId);
    expect(afterSecondHydration.workspace?.config.workspace.assistant).toEqual({
      repositoryInspection: inspection,
      resources: { skillIds: ['skill-research', 'skill-review'] },
    });
    expect(afterSecondHydration.snapshot.contentHash).not.toBe(
      afterFirstHydration.snapshot.contentHash
    );
  }, 120_000);

  it.each([undefined, {}, { resources: { skillIds: [] } }])(
    'loads an empty or omitted selection without selecting installed Skills: %j',
    async (assistant) => {
      const { core, dataRoot, workspaceId, admin } = await openSelectionCore();
      await applyAssistantSelection(core, admin, workspaceId, assistant);
      await core.stop();

      const hydrated = await hydrateWorkspaceAssistant(dataRoot, workspaceId);
      expect(hydrated.workspace?.config.workspace.assistant).not.toHaveProperty(
        'resources.skillIds.0'
      );
      expect(hydrated.workspace?.config.workspace.assistant).toMatchObject({
        repositoryInspection: { enabled: true, excludedPaths: [] },
      });
    },
    120_000
  );

  it('retains the last good snapshot after invalid selection and recovers from corrected source', async () => {
    const { core, dataRoot, workspaceId, admin } = await openSelectionCore();
    const key = workspaceSettingsKey(workspaceId);
    const initial = await applyAssistantSelection(core, admin, workspaceId, {
      resources: { skillIds: ['skill-review'] },
    });

    for (const resources of [
      { skillIds: ['skill-review', 'skill-review'] },
      { skillIds: [''] },
      { skillIds: ['skill-review'], command: 'sh' },
    ]) {
      const requestId = randomUUID();
      const refused = await core.call(
        'config.apply',
        {
          requestId,
          key,
          expectedReadSet: initial.readSet,
          text: JSON.stringify({
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            roots: [],
            assistant: { resources },
          }),
          remove: false,
          reason: 'Reject invalid Assistant resource selection.',
        },
        admin,
        requestId
      );
      expect(refused.status).toBe(400);
      const stillGood = await readStandingConfig(core, admin, key);
      expect(stillGood.currentRevisionId).toBe(initial.currentRevisionId);
      expect(stillGood.document?.assistant).toMatchObject({
        resources: { skillIds: ['skill-review'] },
      });
      expect(await liveAssistantSkillIds(core, workspaceId, seeded.owner)).toEqual([
        'skill-review',
      ]);
    }

    await applyAssistantSelection(core, admin, workspaceId, { resources: { skillIds: [] } });
    await core.stop();
    const afterCleared = await hydrateWorkspaceAssistant(dataRoot, workspaceId);
    expect(afterCleared.workspace?.config.workspace.assistant).toMatchObject({
      repositoryInspection: { enabled: true, excludedPaths: [] },
    });
    expect(afterCleared.workspace?.config.workspace.assistant).not.toHaveProperty(
      'resources.skillIds.0'
    );

    const restarted = await startCore({ dataRoot, mode: 'server' });
    await applyAssistantSelection(restarted, admin, workspaceId, undefined);
    await restarted.stop();
    const afterRemoved = await hydrateWorkspaceAssistant(dataRoot, workspaceId);
    expect(afterRemoved.workspace?.config.workspace.assistant).toMatchObject({
      repositoryInspection: { enabled: true, excludedPaths: [] },
    });
    expect(afterRemoved.workspace?.config.workspace.assistant).not.toHaveProperty(
      'resources.skillIds.0'
    );
  }, 120_000);
});
