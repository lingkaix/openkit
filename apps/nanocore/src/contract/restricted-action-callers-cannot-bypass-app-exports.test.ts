// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeActionRules } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

const field = (name: string, type: string, required: boolean) => ({
  name,
  type,
  required,
  description: name,
});

const COUNT_BIRDS = {
  id: 'count_birds',
  purpose: 'Record how many birds of one kind were seen.',
  objectType: 'sighting',
  command: 'kernel.records.create',
  collection: 'birds',
  fields: [
    { field: 'kind', dataClass: 'workspace' },
    { field: 'seen', dataClass: 'workspace' },
  ],
};

const BASE_COLLECTIONS = [
  {
    name: 'birds',
    type: 'base',
    description: 'Bird sightings.',
    fields: [field('kind', 'text', true), field('seen', 'number', false)],
    indexes: [],
  },
];

const DEFINITION = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Birds',
  purpose: 'Count birds.',
  collections: BASE_COLLECTIONS,
};

let seed: WorkerSeed;
let team: WorkerSeed['team'];
let provider: ModelProvider;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  team = seed.team;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/**
 * Seeds one App with:
 * - catalog `birds-open` v1 (`openDigest`): NO exports
 * - catalog `birds-open` v2 (`exportedDigest`): WITH `count_birds`
 * - snapshot #1 (schema rev 1, NO exports)
 * - snapshot #2 (schema rev 2, WITH `count_birds`)
 * - current state (schema rev 3, WITH `count_birds` + updated purpose)
 */
async function seedExportedApp(core: Core, workspaceId: string, owner: Person, admin: Person) {
  const operator = await openOperator(core, admin);
  const { revision } = ok(
    await core.call('catalog.light-app-list', { workspaceId }, owner.session)
  );
  const openPublished = ok(
    await core.call(
      'catalog.light-app-import',
      {
        workspaceId,
        entryId: 'birds-open',
        expectedRevision: revision,
        selectDefault: true,
        displayName: 'Birds Open',
        definition: { ...DEFINITION, purpose: 'Export-free catalog definition.' },
      },
      operator
    )
  );
  const openDigest = openPublished.version.digest as string;

  const created = ok(
    await core.call(
      'kernel.apps.instantiate',
      { workspaceId, entryId: 'birds-open', digest: openDigest },
      owner.session
    )
  );
  const appId = created.appId as string;
  const rev1 = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

  const { revision: catRev2 } = ok(
    await core.call('catalog.light-app-list', { workspaceId }, owner.session)
  );
  const exportedPublished = ok(
    await core.call(
      'catalog.light-app-import',
      {
        workspaceId,
        entryId: 'birds-open',
        expectedRevision: catRev2,
        selectDefault: true,
        displayName: 'Birds Exported',
        definition: {
          ...DEFINITION,
          collections: rev1.schema.collections,
          purpose: 'Catalog definition preserving count_birds.',
          exports: [COUNT_BIRDS],
        },
      },
      operator
    )
  );
  const exportedDigest = exportedPublished.version.digest as string;

  // Rev 1 -> Rev 2: adds `count_birds` (creates pre-export snapshot #1).
  ok(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: rev1.appRevision,
        expectedSchemaRevision: rev1.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: rev1.schema.collections,
          purpose: 'Count birds through Action.',
          exports: [COUNT_BIRDS],
        },
      },
      owner.session
    )
  );
  const rev2 = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

  // Insert one record after pre-export snapshot #1 so refused rollbacks prove data stays unchanged.
  ok(
    await core.call(
      'kernel.records.create',
      {
        workspaceId,
        appId,
        collection: 'birds',
        schemaRevision: rev2.schemaRevision,
        data: { kind: 'osprey', seen: 4 },
      },
      owner.session
    )
  );

  // Rev 2 -> Rev 3: harmless purpose update while keeping `count_birds` (creates same-export snapshot #2).
  ok(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: rev2.appRevision,
        expectedSchemaRevision: rev2.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: rev2.schema.collections,
          purpose: 'Count birds through Action (v3).',
          exports: [COUNT_BIRDS],
        },
      },
      owner.session
    )
  );

  const { snapshots } = ok(
    await core.call('kernel.snapshots.list', { workspaceId, appId }, owner.session)
  );
  expect(snapshots).toHaveLength(2);
  const preExportSnapshotId = snapshots.find(
    (snap: { schemaRevision: number }) => snap.schemaRevision === 1
  ).snapshotId as string;
  const sameExportSnapshotId = snapshots.find(
    (snap: { schemaRevision: number }) => snap.schemaRevision === 2
  ).snapshotId as string;

  return { appId, openDigest, exportedDigest, preExportSnapshotId, sameExportSnapshotId };
}

async function assertExportProtection(
  core: Core,
  workspaceId: string,
  appId: string,
  openDigest: string,
  exportedDigest: string,
  preExportSnapshotId: string,
  sameExportSnapshotId: string,
  restricted: Person,
  unrestricted: Person
) {
  const codeOf = (reply: { readonly body: unknown }) =>
    (reply.body as { readonly code?: string } | null)?.code;
  const messageOf = (reply: { readonly body: unknown }) =>
    (reply.body as { readonly message?: string } | null)?.message ?? '';

  const current = ok(
    await core.call('kernel.apps.get', { workspaceId, appId }, unrestricted.session)
  );
  expect(current.schema.exports).toHaveLength(1);

  // Direct create and batch on the exported collection stay blocked with action_required.
  const direct = await core.call(
    'kernel.records.create',
    {
      workspaceId,
      appId,
      collection: 'birds',
      schemaRevision: current.schemaRevision,
      data: { kind: 'heron', seen: 1 },
    },
    restricted.session
  );
  expect(direct.status, direct.raw).toBe(403);
  expect(codeOf(direct), direct.raw).toBe('action_required');

  const directBatch = await core.call(
    'kernel.records.batch',
    {
      workspaceId,
      appId,
      schemaRevision: current.schemaRevision,
      requests: [
        {
          method: 'POST',
          url: '/api/collections/birds/records',
          body: { data: { kind: 'curlew', seen: 2 } },
        },
      ],
    },
    restricted.session
  );
  expect(directBatch.status, directBatch.raw).toBe(403);
  expect(codeOf(directBatch), directBatch.raw).toBe('action_required');

  const expectExportProtected = (
    reply: { status: number; raw: string; body: unknown },
    expectedMessage = 'This App exports the Action count_birds, and a rule restricts Actions for you, so you cannot change or remove it. You can make changes that leave this Action as it is. Somebody without that restriction can make this change.'
  ) => {
    expect(reply.status, reply.raw).toBe(403);
    expect(codeOf(reply), reply.raw).toBe('action_export_protected');
    expect(messageOf(reply), reply.raw).toBe(expectedMessage);
  };

  // A caller without read authority on the Workspace is refused before the export check and learns no Action name.
  const outsiderReply = await core.call(
    'kernel.schema.update',
    {
      workspaceId,
      appId,
      expectedAppRevision: current.appRevision,
      expectedSchemaRevision: current.schemaRevision,
      schema: {
        ...DEFINITION,
        collections: current.schema.collections,
        purpose: 'Outsider attempt.',
      },
    },
    team.outsider.session
  );
  expect(outsiderReply.status, outsiderReply.raw).toBe(403);
  expect(codeOf(outsiderReply), outsiderReply.raw).toBe('workspace_access_denied');
  expect(messageOf(outsiderReply), outsiderReply.raw).not.toContain('count_birds');

  const outsiderRetireReply = await core.call(
    'kernel.apps.retire',
    {
      workspaceId,
      appId,
      expectedAppRevision: current.appRevision,
    },
    team.outsider.session
  );
  expect(outsiderRetireReply.status, outsiderRetireReply.raw).toBe(403);
  expect(codeOf(outsiderRetireReply), outsiderRetireReply.raw).toBe('workspace_access_denied');
  expect(messageOf(outsiderRetireReply), outsiderRetireReply.raw).not.toContain('count_birds');

  // Retiring an App that exports an Action is refused with the retire-specific action_export_protected text.
  expectExportProtected(
    await core.call(
      'kernel.apps.retire',
      {
        workspaceId,
        appId,
        expectedAppRevision: current.appRevision,
      },
      restricted.session
    ),
    'This App exports the Action count_birds, and a rule restricts Actions for you, so you cannot retire this App. Somebody without that restriction can retire it.'
  );

  // Dropping the export via kernel.schema.update is refused.
  expectExportProtected(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: current.appRevision,
        expectedSchemaRevision: current.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: current.schema.collections,
          purpose: 'Attempt to drop export.',
        },
      },
      restricted.session
    )
  );

  // Altering an existing export (narrowing its fields) via kernel.schema.update is also refused.
  expectExportProtected(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: current.appRevision,
        expectedSchemaRevision: current.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: current.schema.collections,
          purpose: 'Attempt to change export fields.',
          exports: [
            {
              ...COUNT_BIRDS,
              fields: [{ field: 'kind', dataClass: 'workspace' }],
            },
          ],
        },
      },
      restricted.session
    )
  );

  // Switching via kernel.schema.activate to a definition without count_birds is refused.
  expectExportProtected(
    await core.call(
      'kernel.schema.activate',
      {
        workspaceId,
        appId,
        expectedAppRevision: current.appRevision,
        expectedSchemaRevision: current.schemaRevision,
        entryId: 'birds-open',
        digest: openDigest,
      },
      restricted.session
    )
  );

  // Rolling back via kernel.snapshots.rollback to a pre-export snapshot is refused.
  expectExportProtected(
    await core.call(
      'kernel.snapshots.rollback',
      {
        workspaceId,
        appId,
        expectedAppRevision: current.appRevision,
        snapshotId: preExportSnapshotId,
      },
      restricted.session
    )
  );

  // The export, lifecycle, appRevision, and live record data remain unchanged after all refused attempts.
  const still = ok(
    await core.call('kernel.apps.get', { workspaceId, appId }, unrestricted.session)
  );
  expect(still.lifecycle).toBe('active');
  expect(still.appRevision).toBe(current.appRevision);
  expect(still.schemaRevision).toBe(current.schemaRevision);
  expect(still.schema.exports).toHaveLength(1);
  const recordsAfterRefusals = ok(
    await core.call(
      'kernel.records.list',
      { workspaceId, appId, collection: 'birds', schemaRevision: still.schemaRevision },
      unrestricted.session
    )
  );
  expect(recordsAfterRefusals.items).toHaveLength(1);
  expect(recordsAfterRefusals.items[0]?.data?.kind).toBe('osprey');

  // Allowed changes for the restricted member:
  // (1) Add an optional column, another collection, and a NEW export while keeping count_birds unchanged.
  const evolvedByRestricted = ok(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: still.appRevision,
        expectedSchemaRevision: still.schemaRevision,
        schema: {
          ...DEFINITION,
          purpose: 'Restricted member adds column, collection, and new export.',
          collections: [
            {
              ...still.schema.collections[0],
              fields: [...still.schema.collections[0].fields, field('note', 'text', false)],
            },
            {
              name: 'places',
              type: 'base',
              description: 'Places.',
              fields: [field('name', 'text', true)],
              indexes: [],
            },
          ],
          exports: [
            COUNT_BIRDS,
            {
              id: 'add_place',
              purpose: 'Record one bird-watching place.',
              objectType: 'place',
              command: 'kernel.records.create',
              collection: 'places',
              fields: [{ field: 'name', dataClass: 'workspace' }],
            },
          ],
        },
      },
      restricted.session
    )
  );
  expect(evolvedByRestricted.schema.exports).toHaveLength(2);

  // Dropping multiple exports in one kernel.schema.update names ALL affected Actions in one refusal.
  expectExportProtected(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: evolvedByRestricted.appRevision,
        expectedSchemaRevision: evolvedByRestricted.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: evolvedByRestricted.schema.collections,
          purpose: 'Attempt to drop both exports.',
        },
      },
      restricted.session
    ),
    'This App exports the Actions count_birds, add_place, and a rule restricts Actions for you, so you cannot change or remove them. You can make changes that leave these Actions as they are. Somebody without that restriction can make this change.'
  );

  // Retiring a multi-export App names ALL exported Actions in one refusal and keeps it active.
  expectExportProtected(
    await core.call(
      'kernel.apps.retire',
      {
        workspaceId,
        appId,
        expectedAppRevision: evolvedByRestricted.appRevision,
      },
      restricted.session
    ),
    'This App exports the Actions count_birds, add_place, and a rule restricts Actions for you, so you cannot retire this App. Somebody without that restriction can retire it.'
  );
  expect(
    ok(await core.call('kernel.apps.get', { workspaceId, appId }, unrestricted.session)).lifecycle
  ).toBe('active');

  // Rolling back a multi-export App to a snapshot that drops add_place refuses with the fixed storage text.
  expectExportProtected(
    await core.call(
      'kernel.snapshots.rollback',
      {
        workspaceId,
        appId,
        expectedAppRevision: evolvedByRestricted.appRevision,
        snapshotId: sameExportSnapshotId,
      },
      restricted.session
    ),
    'This App exports an Action, and a rule restricts Actions for you, so you cannot change or remove it. You can make changes that leave this Action as it is. Somebody without that restriction can make this change.'
  );

  // (2) Rollback to a snapshot that keeps count_birds intact when the current app has only count_birds.
  // First let the unrestricted owner activate birds-same-export (restoring the 1-export set),
  // then verify the restricted member can BOTH activate birds-same-export AND roll back to sameExportSnapshotId.
  const singleExportAgain = ok(
    await core.call(
      'kernel.snapshots.rollback',
      {
        workspaceId,
        appId,
        expectedAppRevision: evolvedByRestricted.appRevision,
        snapshotId: sameExportSnapshotId,
      },
      unrestricted.session
    )
  );
  const activatedSameByRestricted = ok(
    await core.call(
      'kernel.schema.activate',
      {
        workspaceId,
        appId,
        expectedAppRevision: singleExportAgain.appRevision,
        expectedSchemaRevision: singleExportAgain.schemaRevision,
        entryId: 'birds-open',
        digest: exportedDigest,
      },
      restricted.session
    )
  );
  const rolledBackSameByRestricted = ok(
    await core.call(
      'kernel.snapshots.rollback',
      {
        workspaceId,
        appId,
        expectedAppRevision: activatedSameByRestricted.appRevision,
        snapshotId: sameExportSnapshotId,
      },
      restricted.session
    )
  );
  expect(rolledBackSameByRestricted.schema.exports).toHaveLength(1);

  // Unrestricted member can still drop exports via activate, roll back, and retire an exported App.
  const ownerActivatedOpen = ok(
    await core.call(
      'kernel.schema.activate',
      {
        workspaceId,
        appId,
        expectedAppRevision: rolledBackSameByRestricted.appRevision,
        expectedSchemaRevision: rolledBackSameByRestricted.schemaRevision,
        entryId: 'birds-open',
        digest: openDigest,
      },
      unrestricted.session
    )
  );
  expect(ownerActivatedOpen.schema.exports ?? []).toHaveLength(0);
  ok(
    await core.call(
      'kernel.snapshots.rollback',
      {
        workspaceId,
        appId,
        expectedAppRevision: ownerActivatedOpen.appRevision,
        snapshotId: preExportSnapshotId,
      },
      unrestricted.session
    )
  );

  // Restricted member can retire an App that exports no Actions.
  const plainApp = ok(
    await core.call(
      'kernel.apps.create',
      { workspaceId, ...DEFINITION, title: 'Plain Birds' },
      unrestricted.session
    )
  );
  const retiredPlain = ok(
    await core.call(
      'kernel.apps.retire',
      { workspaceId, appId: plainApp.appId, expectedAppRevision: plainApp.appRevision },
      restricted.session
    )
  );
  expect(retiredPlain.lifecycle).toBe('retired');

  // Unrestricted member can retire an App that exports an Action.
  const exportedToRetire = ok(
    await core.call(
      'kernel.apps.create',
      { workspaceId, ...DEFINITION, title: 'Exported Retire', exports: [COUNT_BIRDS] },
      unrestricted.session
    )
  );
  const retiredExported = ok(
    await core.call(
      'kernel.apps.retire',
      {
        workspaceId,
        appId: exportedToRetire.appId,
        expectedAppRevision: exportedToRetire.appRevision,
      },
      unrestricted.session
    )
  );
  expect(retiredExported.lifecycle).toBe('retired');
}

async function callGenerativeTool(
  worker: WorkerTurn,
  name: string,
  input: Record<string, unknown>
) {
  const reply = await worker.tool('openkit-generative', name, input);
  accepted(reply);
  const result = JSON.parse(reply.text).result as {
    readonly isError?: boolean;
    readonly content?: readonly { readonly text?: string }[];
    readonly structuredContent?: Record<string, unknown>;
  };
  const body =
    result.structuredContent ??
    (result.content?.[0]?.text
      ? (JSON.parse(result.content[0].text) as Record<string, unknown>)
      : {});
  return { isError: result.isError === true, body };
}

describe('restricted Action callers cannot bypass App exports', () => {
  it.each(['prohibit', 'require_approval'] as const)(
    'protects existing exports across schema update, catalog activation, and rollback while allowing export-preserving changes under Workspace %s',
    async (effect) => {
      // A-POL-23, A-POL-39
      const dataRoot = await copyRoot(team.dataRoot);
      await arrangeActionRules(dataRoot, team.administrator.userId, [
        {
          workspaceId: team.workspaceId,
          userId: team.member.userId,
          right: 'action.execute',
          effect,
        },
      ]);
      const core = await startCore({ dataRoot, mode: 'server' });
      const { appId, openDigest, exportedDigest, preExportSnapshotId, sameExportSnapshotId } =
        await seedExportedApp(core, team.workspaceId, team.owner, team.administrator);

      await assertExportProtection(
        core,
        team.workspaceId,
        appId,
        openDigest,
        exportedDigest,
        preExportSnapshotId,
        sameExportSnapshotId,
        team.member,
        team.owner
      );
    }
  );

  it('protects existing exports and direct writes when Server Policy prohibits action.execute', async () => {
    // A-POL-23, A-POL-39
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { appId, openDigest, exportedDigest, preExportSnapshotId, sameExportSnapshotId } =
      await seedExportedApp(core, team.workspaceId, team.owner, team.administrator);
    const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
    const statement = {
      id: 'restrict-member-action-execute',
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'prohibit' as const,
      grant: { kind: 'ordinary' as const },
      author: { kind: 'human' as const, id: team.administrator.userId },
      authority: { kind: 'human' as const, userId: team.administrator.userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human' as const, id: team.member.userId }],
        actions: ['action.execute' as const],
        resources: [{ kind: 'container' as const, container: server }],
      },
      lifetime: { anchor: server },
    };
    const proposal = await proposePolicy(core, provider, team.administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, team.administrator.session));

    await assertExportProtection(
      core,
      team.workspaceId,
      appId,
      openDigest,
      exportedDigest,
      preExportSnapshotId,
      sameExportSnapshotId,
      team.member,
      team.owner
    );
  });

  it('judges a Worker of an unrestricted non-member administrator with its Turn credential and allows export changes and retirement', async () => {
    // A-POL-23, A-POL-39
    const { workspaceId, administrator, owner } = team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const created = ok(
      await core.call(
        'kernel.apps.create',
        { workspaceId, ...DEFINITION, exports: [COUNT_BIRDS] },
        owner.session
      )
    );
    const appId = created.appId as string;

    const task = await startTask(core, workspaceId, administrator);
    const worker = await workerTurn(host, task);

    // Non-member administrator is unrestricted: Worker can write directly, drop export, and retire.
    const direct = await callGenerativeTool(worker, 'kernel_records_create', {
      appId,
      collection: 'birds',
      schemaRevision: created.schemaRevision,
      data: { kind: 'eagle', seen: 2 },
    });
    expect(direct.isError, JSON.stringify(direct.body)).toBe(false);

    const dropped = await callGenerativeTool(worker, 'kernel_schema_update', {
      appId,
      expectedAppRevision: created.appRevision,
      expectedSchemaRevision: created.schemaRevision,
      schema: {
        ...DEFINITION,
        collections: created.schema.collections,
        purpose: 'Administrator Worker drops export.',
      },
    });
    expect(dropped.isError, JSON.stringify(dropped.body)).toBe(false);
    expect(dropped.body.schema).toMatchObject({ purpose: 'Administrator Worker drops export.' });

    // Re-export count_birds and prove the unrestricted administrator Worker can also retire the App.
    const reExported = ok(
      await core.call(
        'kernel.schema.update',
        {
          workspaceId,
          appId,
          expectedAppRevision: (dropped.body as { appRevision: number }).appRevision,
          expectedSchemaRevision: (dropped.body as { schemaRevision: number }).schemaRevision,
          schema: {
            ...DEFINITION,
            collections: created.schema.collections,
            purpose: 'Re-exported before retire.',
            exports: [COUNT_BIRDS],
          },
        },
        owner.session
      )
    );
    const retired = await callGenerativeTool(worker, 'kernel_apps_retire', {
      appId,
      expectedAppRevision: reExported.appRevision,
    });
    expect(retired.isError, JSON.stringify(retired.body)).toBe(false);
    expect(retired.body.lifecycle).toBe('retired');

    await worker.finish();
    await endOfTask(core, host, task, owner);
  });

  it.each(['server-policy', 'workspace-policy'] as const)(
    'applies an issuer restriction on action.execute to a Worker started with a Token (%s)',
    async (source) => {
      // A-POL-23, A-POL-39
      const { workspaceId, administrator, owner, member } = team;
      const { core, host } = await openWorkers(
        seed,
        source === 'workspace-policy'
          ? (dataRoot) =>
              arrangeActionRules(dataRoot, administrator.userId, [
                {
                  workspaceId,
                  userId: administrator.userId,
                  right: 'action.execute',
                  effect: 'require_approval',
                },
              ])
          : undefined
      );
      host.worker = (turn) => turn.start();

      // Give owner a server-admin Token so restricting administrator leaves another unrestricted admin.
      await issueToken(core, administrator, owner, { scope: 'server-admin' });
      const issued = await issueToken(core, administrator, member, {
        scope: 'workspace',
        workspaceIds: [workspaceId],
        forMcpClient: true,
      });
      const memberTokenHeaders = { authorization: `Bearer ${issued.token}` };

      if (source === 'server-policy') {
        const server = {
          owner: { kind: 'server' as const },
          kind: 'server' as const,
          id: 'server',
        };
        const statement = {
          id: 'restrict-issuer-action-execute',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'prohibit' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: owner.userId },
          authority: { kind: 'human' as const, userId: owner.userId },
          authoredAt: '2026-12-25T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human' as const, id: administrator.userId }],
            actions: ['action.execute' as const],
            resources: [{ kind: 'container' as const, container: server }],
          },
          lifetime: { anchor: server },
        };
        const proposal = await proposePolicy(core, provider, owner, (document) => ({
          ...document,
          statements: [...document.statements, statement],
        }));
        ok(await core.call('administration.configuration-apply', proposal, owner.session));
      }

      const created = ok(
        await core.call(
          'kernel.apps.create',
          { workspaceId, ...DEFINITION, exports: [COUNT_BIRDS] },
          owner.session
        )
      );
      const appId = created.appId as string;

      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Token Worker', visibility: 'workspace' },
          memberTokenHeaders
        )
      ).id as string;
      const { turn } = ok(
        await core.call(
          'task.start',
          { workspaceId, threadId, input: 'Check export guard.' },
          memberTokenHeaders
        )
      );
      const task = { workspaceId, threadId, turnId: turn.id as string };
      const worker = await workerTurn(host, task);

      // Member is unrestricted, but the Token issuer (administrator) is restricted on action.execute.
      const direct = await callGenerativeTool(worker, 'kernel_records_create', {
        appId,
        collection: 'birds',
        schemaRevision: created.schemaRevision,
        data: { kind: 'kite', seen: 1 },
      });
      expect(direct.isError, JSON.stringify(direct.body)).toBe(true);
      expect(direct.body.code).toBe('action_required');

      const drop = await callGenerativeTool(worker, 'kernel_schema_update', {
        appId,
        expectedAppRevision: created.appRevision,
        expectedSchemaRevision: created.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: created.schema.collections,
          purpose: 'Attempt to drop export from issuer-restricted Token Worker.',
        },
      });
      expect(drop.isError, JSON.stringify(drop.body)).toBe(true);
      expect(drop.body.code).toBe('action_export_protected');

      const retire = await callGenerativeTool(worker, 'kernel_apps_retire', {
        appId,
        expectedAppRevision: created.appRevision,
      });
      expect(retire.isError, JSON.stringify(retire.body)).toBe(true);
      expect(retire.body.code).toBe('action_export_protected');

      const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
      expect(after.lifecycle).toBe('active');
      expect(after.appRevision).toBe(created.appRevision);
      expect(after.schema.exports).toHaveLength(1);

      await worker.finish();
      await endOfTask(core, host, task, owner);
    }
  );
});
