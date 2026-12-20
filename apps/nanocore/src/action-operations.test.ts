import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as policyKernel from '@openkit/policy-kernel';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createLightApp,
  retireLightApp,
  updateLightAppSchema,
} from './generative-kernel/commands.js';
import { createOperationInvocation } from './operation-composition.js';
import { seedDemoWorkspace, DEMO_WORKSPACE_ID as workspaceId } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const actor = { kind: 'public', actor: { kind: 'local', userId: FIXTURE_LOCAL_USER_ID } } as const;
const note = {
  id: 'add_note',
  purpose: 'Record a note',
  objectType: 'note',
  command: 'kernel.records.create' as const,
  collection: 'notes',
  fields: [{ field: 'text', dataClass: 'workspace' }],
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
        { name: 'text', type: 'text', required: true, description: 'Body', options: { max: 20 } },
        { name: 'reviewed', type: 'bool', required: false, description: 'Private state' },
      ],
    },
  ],
  exports: [note],
};

async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'action-discovery-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot });
  await seedDemoWorkspace(store);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: FIXTURE_LOCAL_USER_ID });
  const dependencies = { coreDb, store, dataRoot, inflightCommands: new WeakMap() };
  const invoke = createOperationInvocation(dependencies);
  const request = () => ({
    ...dependencies,
    workspaceId,
    actor: { kind: 'user' as const, id: FIXTURE_LOCAL_USER_ID },
    requestId: randomUUID(),
  });
  const search = (query = '') => invoke('action.search', { workspaceId, query, limit: 1 }, actor);
  return { invoke, request, search };
}

// ACTION-REGISTRY-DESIGN-V2-1219 §2. Search and description use the active instance.
it('discovers only exported fields and refuses stale or retired app pins', async () => {
  const { request, invoke, search } = await fixture();
  const app = await createLightApp(request(), definition);
  const key = { origin: 'app' as const, appId: app.appId, actionId: note.id };
  const pin = { workspaceId, key, version: app.schemaDigest, bindingRevision: 1 };
  const summary = {
    key,
    version: pin.version,
    bindingRevision: 1,
    purpose: note.purpose,
    effect: 'write',
    inputSummary: ['text'],
  };
  expect(await search(' Note ')).toEqual({ items: [summary] });
  expect(await search('reviewed')).toEqual({ items: [] });
  const detail = await invoke('action.describe', pin, actor);
  expect(detail.input).toEqual({
    type: 'object',
    required: ['text'],
    properties: { text: { type: 'string', maxLength: 20, dataClass: 'workspace' } },
  });
  expect(detail.output.required).toEqual(['id']);
  expect(JSON.stringify(detail)).not.toContain('reviewed');
  await expect(invoke('action.read', { ...pin, arguments: {} }, actor)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    invoke('action.describe', { ...pin, bindingRevision: 2 }, actor)
  ).rejects.toMatchObject({ status: 404 });
  const changed = await updateLightAppSchema(
    request(),
    app.appId,
    app.appRevision,
    app.schemaRevision,
    {
      ...definition,
      collections: app.schema!.collections,
      exports: [{ ...note, purpose: 'Add a comment' }],
    }
  );
  await expect(invoke('action.describe', pin, actor)).rejects.toMatchObject({ status: 404 });
  const next = { ...pin, version: changed.schemaDigest, bindingRevision: changed.schemaRevision };
  expect((await invoke('action.describe', next, actor)).purpose).toBe('Add a comment');
  await retireLightApp(request(), app.appId, changed.appRevision);
  expect(await search()).toEqual({ items: [] });
  await expect(invoke('action.describe', next, actor)).rejects.toMatchObject({ status: 404 });
});

it('filters unsupported classifications before limiting results and conceals foreign app references', async () => {
  const { request, invoke, search } = await fixture();
  const app = await createLightApp(request(), {
    ...definition,
    exports: [
      { ...note, id: 'hidden', fields: [{ field: 'text', dataClass: 'unclassified' }] },
      note,
    ],
  });
  expect((await search()).items.map((item) => item.key.actionId)).toEqual([note.id]);
  const key = { origin: 'app' as const, appId: app.appId, actionId: 'hidden' };
  const pin = { workspaceId, key, version: app.schemaDigest, bindingRevision: 1 };
  for (const target of [
    key,
    { ...key, appId: randomUUID() },
    { ...key, appId: '../other' },
    { ...key, actionId: 'missing' },
  ]) {
    await expect(invoke('action.describe', { ...pin, key: target }, actor)).rejects.toMatchObject({
      status: 404,
      message: 'Action not found.',
    });
  }
  const foreign = {
    ...pin,
    workspaceId: testEntityId('ws', 'other'),
    key: { ...key, actionId: note.id },
  };
  await expect(invoke('action.describe', foreign, actor)).rejects.toMatchObject({ status: 403 });
  await expect(
    invoke('action.search', { workspaceId: foreign.workspaceId, query: '', limit: 1 }, actor)
  ).rejects.toMatchObject({ status: 403 });
});

it('projects the selected field constraints without exposing collection or relation targets', async () => {
  const { invoke, request } = await fixture();
  const collection = definition.collections[0]!;
  const optional = { required: false, description: 'Optional detail' };
  const app = await createLightApp(request(), {
    ...definition,
    collections: [
      {
        ...collection,
        fields: [
          ...collection.fields,
          {
            ...optional,
            name: 'score',
            type: 'number',
            options: { onlyInt: true, min: 1, max: 5 },
          },
          {
            ...optional,
            name: 'category',
            type: 'select',
            options: { values: ['idea', 'bug', 'été'] },
          },
          { ...optional, name: 'event_date', type: 'date' },
          { ...optional, name: 'parent', type: 'relation', options: { collection: 'notes' } },
        ],
      },
    ],
    exports: [
      {
        ...note,
        fields: ['text', 'score', 'category', 'reviewed', 'event_date', 'parent'].map((field) => ({
          field,
          dataClass: field === 'category' ? 'public' : 'workspace',
        })),
      },
    ],
  });
  const detail = await invoke(
    'action.describe',
    {
      workspaceId,
      key: { origin: 'app', appId: app.appId, actionId: note.id },
      version: app.schemaDigest,
      bindingRevision: app.schemaRevision,
    },
    actor
  );
  expect(detail.input.required).toEqual(['text']);
  expect(detail.input.properties).toEqual({
    text: { type: 'string', maxLength: 20, dataClass: 'workspace' },
    score: { type: 'integer', minimum: 1, maximum: 5, dataClass: 'workspace' },
    category: { type: 'string', maxLength: 5, enum: ['idea', 'bug', 'été'], dataClass: 'public' },
    reviewed: { type: 'boolean', dataClass: 'workspace' },
    event_date: { type: 'string', maxLength: 24, dataClass: 'workspace' },
    parent: { type: 'string', maxLength: 36, dataClass: 'workspace' },
  });
});

// ACTION-REGISTRY-DESIGN-V2-1219 §3. Remove one grant while leaving membership intact.
it('requires both the Action and native rights before lookup on every router', async () => {
  const { invoke, request, search } = await fixture();
  const app = await createLightApp(request(), definition);
  const pin = {
    workspaceId,
    key: { origin: 'app' as const, appId: app.appId, actionId: note.id },
    version: app.schemaDigest,
    bindingRevision: app.schemaRevision,
  };
  const describe = () => invoke('action.describe', pin, actor);
  const read = () => invoke('action.read', { ...pin, arguments: {} }, actor);
  const call = () =>
    invoke(
      'action.call',
      {
        ...pin,
        requestId: randomUUID(),
        arguments: { text: 'private' },
      },
      actor
    );
  const evaluate = policyKernel.evaluateAccess;
  let withheld = '';
  const kernel = vi
    .spyOn(policyKernel, 'evaluateAccess')
    .mockImplementation((policy, access) =>
      evaluate(access.operation === withheld ? { ...policy, associations: [] } : policy, access)
    );
  onTestFinished(() => {
    kernel.mockRestore();
  });
  for (const [right, operations] of [
    ['workspace.read', [search, describe, read]],
    ['action.discover', [search, describe]],
    ['action.read', [read]],
    ['workspace.write', [call]],
    ['action.execute', [call]],
  ] as const) {
    withheld = right;
    for (const operation of operations)
      await expect(operation(), right).rejects.toMatchObject({ status: 403 });
  }
  withheld = 'action.execute';
  expect((await search()).items).toHaveLength(1);
  expect((await describe()).key).toEqual(pin.key);
});
