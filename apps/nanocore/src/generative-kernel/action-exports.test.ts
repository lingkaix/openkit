import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';

import { afterEach, describe, expect, it } from 'vitest';
import {
  exportWorkspaceLightAppDefinition,
  importWorkspaceLightAppDefinition,
  importWorkspaceLightAppDefinitionHistory,
  resolveWorkspaceLightAppDefinition,
} from '../catalog/light-app-catalog.js';
import { executeLightAppActionOperation } from '../kernel-operation-implementations.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createDemoStore } from '../test-support/demo-store.js';
import {
  createLightApp,
  createRecord,
  executeLightAppAction,
  type KernelCommandContext,
  listLightAppSnapshots,
  listRecords,
  resolveLightAppActions,
  retireLightApp,
  rollbackLightAppSnapshot,
  updateLightAppSchema,
} from './commands.js';
import { admitLightAppDefinition } from './schema.js';

const action: NonNullable<LightAppSchemaInput['exports']>[number] = {
  id: 'add_note',
  purpose: 'Record an observation.',
  command: 'kernel.records.create',
  objectType: 'note',
  collection: 'notes',
  fields: [{ field: 'text', dataClass: 'internal' }],
};

const definition: LightAppSchemaInput = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Notes',
  purpose: 'Track observations.',
  collections: [
    {
      name: 'notes',
      type: 'base',
      description: 'Observations.',
      indexes: [],
      fields: [
        {
          name: 'text',
          type: 'text',
          required: true,
          description: 'Observation.',
          options: { max: 20 },
        },
        { name: 'reviewed', type: 'bool', required: false, description: 'Review status.' },
      ],
    },
  ],
};

const roots: string[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Isolate each app and its native command receipts in a fresh Workspace. */
async function fixture(): Promise<KernelCommandContext> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'light-app-actions-'));
  roots.push(dataRoot);
  return {
    dataRoot,
    store: await createDemoStore({ dataRoot }),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    inflightCommands: new WeakMap(),
    requestId: randomUUID(),
  };
}

/** ACTION-REGISTRY-DESIGN-V2-1219 U4: catalog publication is not live selection. */
describe('Light App exported Actions', () => {
  it('preserves exact bindings across import and selects each instance independently through recovery', async () => {
    const context = await fixture();
    const { dataRoot } = context;
    const request = () => ({ ...context, requestId: randomUUID() });
    const scope = { dataRoot, workspaceId: context.workspaceId, entryId: 'notes' };
    const publish = {
      ...scope,
      displayName: 'Notes',
      producer: { kind: 'user' as const, id: context.actor.id },
      createdAt: '2026-12-19T00:00:00.000Z',
      selectDefault: true,
    };
    const first = importWorkspaceLightAppDefinition({
      ...publish,
      expectedRevision: 0,
      definition: { ...definition, exports: [action] },
    });
    const copy = importWorkspaceLightAppDefinitionHistory({
      ...scope,
      entryId: 'copy',
      expectedRevision: first.catalog.revision,
      export: exportWorkspaceLightAppDefinition(scope),
    });
    const source = { entryId: 'copy', digest: first.version.digest };
    const selected = resolveWorkspaceLightAppDefinition({ ...scope, ...source });
    const collection = selected.definition.collections[0]!;
    const field = collection.fields[0]!;
    expect(selected.definition.exports).toEqual([
      {
        ...action,
        collection: collection.id,
        fields: [{ field: field.id, dataClass: 'internal' }],
      },
    ]);
    const app = await createLightApp(context, selected.definition, source, source);
    const sibling = await createLightApp(request(), selected.definition, source, source);
    const [original] = await resolveLightAppActions(context, app.appId);
    expect(original).toMatchObject({
      id: action.id,
      effect: 'write',
      appId: app.appId,
      definitionVersion: app.definitionVersion,
      schemaRevision: 1,
      fields: [{ id: field.id, name: 'text', dataClass: 'internal', options: { max: 20 } }],
    });
    const requestId = randomUUID();
    const data = { text: 'Good' };
    const submit = (workspaceId: string) =>
      executeLightAppActionOperation(
        { store: context.store, inflightCommands: context.inflightCommands, coreDb: undefined },
        {
          kind: 'public',
          actor: { kind: 'local', userId: context.actor.id },
          actorRef: context.actor,
          scope: { kind: 'workspace', workspaceId },
        },
        original!,
        requestId,
        data
      );
    await expect(submit('ws_00000000-0000-7000-8000-000000000002')).rejects.toMatchObject({
      code: 'access_denied',
    });
    const receipt = await submit(context.workspaceId);
    expect(await submit(context.workspaceId)).toEqual(receipt);
    await expect(
      createRecord({ ...context, requestId }, app.appId, collection.id!, 1, data)
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    await expect(
      executeLightAppAction(request(), original!, { ...data, reviewed: true })
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      executeLightAppAction(request(), original!, { text: 'x'.repeat(21) })
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(
      listRecords(dataRoot, context.workspaceId, app.appId, 'notes', { schemaRevision: 1 })
    ).toMatchObject({
      totalItems: 1,
      items: [{ id: receipt.id, data }],
    });
    expect(Object.keys(receipt)).toEqual(['id']);

    field.name = 'body';
    const second = importWorkspaceLightAppDefinition({
      ...publish,
      entryId: source.entryId,
      parentDigest: source.digest,
      expectedRevision: copy.catalog.revision,
      definition: selected.definition,
    });
    expect(await resolveLightAppActions(context, app.appId)).toEqual([original]);
    const next = resolveWorkspaceLightAppDefinition({ ...scope, entryId: source.entryId });
    const updated = await updateLightAppSchema(request(), app.appId, 1, 1, next.definition, {
      entryId: source.entryId,
      digest: second.version.digest,
    });
    const [current] = await resolveLightAppActions(context, app.appId);
    expect(current).toMatchObject({ schemaRevision: 2, fields: [{ id: field.id, name: 'body' }] });
    await expect(executeLightAppAction(request(), original!, data)).rejects.toMatchObject({
      code: 'schema_stale',
    });
    const [snapshot] = listLightAppSnapshots(dataRoot, context.workspaceId, app.appId).snapshots;
    const restored = await rollbackLightAppSnapshot(
      request(),
      app.appId,
      updated.appRevision!,
      snapshot!.snapshotId
    );
    expect(await resolveLightAppActions(context, app.appId)).toEqual([original]);
    await expect(
      executeLightAppAction(request(), current!, { body: 'Other' })
    ).rejects.toMatchObject({ code: 'schema_stale' });
    await retireLightApp(request(), app.appId, restored.appRevision!);
    expect(await resolveLightAppActions(context, app.appId)).toEqual([]);
    await expect(executeLightAppAction(request(), original!, data)).rejects.toMatchObject({
      code: 'schema_stale',
    });
    expect(await resolveLightAppActions(context, sibling.appId)).toMatchObject([
      { appId: sibling.appId, schemaRevision: 1, fields: [{ name: 'text' }] },
    ]);
  });

  it('applies the exported text budget in UTF-8 bytes at the native write', async () => {
    const context = await fixture();
    const app = await createLightApp(context, { ...definition, exports: [action] });
    const [exported] = await resolveLightAppActions(context, app.appId);
    const submit = (text: string) =>
      executeLightAppAction({ ...context, requestId: randomUUID() }, exported!, { text });
    const limit = 'é'.repeat(10);
    await expect(submit(limit)).resolves.toHaveProperty('id');
    await expect(submit(`${limit}a`)).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(
      listRecords(context.dataRoot, context.workspaceId, app.appId, 'notes', { schemaRevision: 1 })
    ).toMatchObject({ totalItems: 1, items: [{ data: { text: limit } }] });
  });

  it('rejects reuse of a receipt through a different export of the same command', async () => {
    const context = await fixture();
    const app = await createLightApp(context, {
      ...definition,
      exports: [action, { ...action, id: 'add_other_note' }],
    });
    const [first, other] = await resolveLightAppActions(context, app.appId);
    const request = { ...context, requestId: randomUUID() };
    const data = { text: 'Same input' };
    await executeLightAppAction(request, first!, data);
    await expect(executeLightAppAction(request, other!, data)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
  });

  it('leaves old definitions unextended and refuses invalid or authority-bearing exports', () => {
    const admitted = admitLightAppDefinition(definition);
    expect(admitted).not.toHaveProperty('exports');
    const fieldId = admitted.collections[0]!.fields[0]!.id!;
    for (const exports of [
      [action, action],
      [{ ...action, collection: 'unknown' }],
      [{ ...action, fields: [{ field: 'missing', dataClass: 'internal' }] }],
      [{ ...action, fields: [{ field: 'reviewed', dataClass: 'internal' }] }],
      [{ ...action, fields: [...action.fields, { field: fieldId, dataClass: 'other' }] }],
      [{ ...action, fields: [{ field: 'text' }] }],
      [{ ...action, command: 'kernel.records.update' }],
      [{ ...action, effect: 'read' }],
    ]) {
      expect(() => admitLightAppDefinition({ ...admitted, exports }, admitted)).toThrowError(
        expect.objectContaining({ code: 'validation_failed' })
      );
    }
  });
});
