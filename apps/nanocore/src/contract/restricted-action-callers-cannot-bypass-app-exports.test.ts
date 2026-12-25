// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeActionRules } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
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

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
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

  // The export, appRevision, and live record data remain unchanged after all refused attempts.
  const still = ok(
    await core.call('kernel.apps.get', { workspaceId, appId }, unrestricted.session)
  );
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

  // Unrestricted member can still drop exports via activate and pre-export rollback.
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
});
