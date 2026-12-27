import { randomUUID } from 'node:crypto';
import type { OperationInput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import {
  GENERATIVE_UI_NATIVE_CATALOG_ID,
  GENERATIVE_UI_PROTOCOL_VERSION,
} from '@openkit/protocol/retained';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createPresentationOperations } from '../generative-ui/commands.js';
import { openThread } from '../history/thread-commands.js';
import { listThreadItems, workspaceHistory } from '../history/work-history.js';
import { createTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { projectOperationError } from '../operation-error.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const userId = allocateEntityId('usr');
const otherMember = allocateEntityId('usr');
const agentId = 'writer';
const caller = {
  kind: 'user' as const,
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
let fixture: StorageFixture;
let operations: ReturnType<typeof createPresentationOperations>;
let context: Extract<AdmittedOperationContext, { kind: 'worker' }>;
let input: OperationInput<'generative-ui.publish'>;
const history = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

beforeEach(async () => {
  fixture = createStorageFixture([userId, otherMember]);
  const { dataRoot, workspaceId } = fixture;
  operations = createPresentationOperations(
    dataRoot,
    createKernelOperations(dataRoot, () => false)
  );
  const owner = { kind: 'workspace' as const, workspaceId };
  const actor = { kind: 'user' as const, id: userId };
  const { id: threadId } = await openThread(history(), {
    actor,
    userId,
    authentication: null,
    visibility: 'workspace',
    name: 'Log',
    requestId: randomUUID(),
  });
  const { id: turnId } = await createTurn(history(), {
    turn: {
      owner,
      id: allocateEntityId('tu'),
      threadId,
      agentId,
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Publish',
    start: true,
  });
  const actorRef = { kind: 'agent' as const, id: agentId, responsibleUserId: userId };
  const requestId = randomUUID();
  context = {
    kind: 'worker',
    modelRole: 'worker',
    actor: actorRef,
    actorRef,
    caller,
    scope: owner,
    lineage: {
      workspaceId,
      threadId,
      turnId,
      launchId: allocateEntityId('launch'),
      packageSnapshotId: randomUUID(),
    },
    requestId,
    bindings: { workspaceId, threadId, turnId },
  };
  const version = GENERATIVE_UI_PROTOCOL_VERSION;
  input = {
    workspaceId,
    threadId,
    turnId,
    requestId,
    title: 'Status',
    fallbackText: 'Ready.',
    actions: [],
    source: { kind: 'answer', text: 'Ready.' },
    messages: [
      {
        version,
        createSurface: {
          surfaceId: 'status',
          catalogId: GENERATIVE_UI_NATIVE_CATALOG_ID,
          sendDataModel: false,
        },
      },
      {
        version,
        updateComponents: {
          surfaceId: 'status',
          components: [{ id: 'root', component: 'Text', text: 'Ready.' }],
        },
      },
    ],
  };
});
afterEach(() => fixture.close());

it('A-GEN-12: malformed producer messages project a public 400 before any Items are written', async () => {
  const malformed = { ...input, messages: [{ invalid: true }, {}] };
  const result = await operations['generative-ui.publish'](malformed, context).catch(
    projectOperationError
  );
  expect(result).toMatchObject({ code: 'validation_failed', status: 400 });
  expect(await listThreadItems(history(), input.threadId)).toEqual([]);
});

it('A-GEN-12/13: one request names the committed presentation and its reference on replay', async () => {
  const result = await operations['generative-ui.publish'](input, context);
  expect(result.publication).toBe('published');
  await expect(operations['generative-ui.publish'](input, context)).resolves.toEqual(result);
  await expect(
    operations['generative-ui.get'](
      { workspaceId: input.workspaceId, presentationId: result.id },
      context
    )
  ).resolves.toEqual(result);
  expect(await listThreadItems(history(), input.threadId)).toMatchObject([
    { type: 'assistant-message', text: 'Ready.' },
    { type: 'generative-ui-reference', id: result.itemId, presentationId: result.id },
  ]);
});

it('A-GEN-25/A-IDN-27: another active member cannot publish for the same Agent on this Turn', async () => {
  const actorRef = { kind: 'agent' as const, id: agentId, responsibleUserId: otherMember };
  const other = {
    ...context,
    actorRef,
    actor: actorRef,
    caller: { ...caller, userId: otherMember },
  };
  await expect(operations['generative-ui.publish'](input, other)).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(await listThreadItems(history(), input.threadId)).toEqual([]);
  expect(
    fixture.workspace.prepare('SELECT count(*) FROM generative_presentations').pluck().get()
  ).toBe(0);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
      .pluck()
      .get(input.requestId)
  ).toBe(0);
  await expect(operations['generative-ui.publish'](input, context)).resolves.toMatchObject({
    publication: 'published',
  });
});

it('A-GEN-25: a different Turn or package cannot replay an Agent publication', async () => {
  await operations['generative-ui.publish'](input, context);
  for (const change of [{ turnId: allocateEntityId('tu') }, { packageSnapshotId: randomUUID() }]) {
    await expect(
      operations['generative-ui.publish'](input, {
        ...context,
        lineage: { ...context.lineage, ...change },
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  }
  expect(await listThreadItems(history(), input.threadId)).toHaveLength(2);
});

it('A-GEN-25: another Agent cannot publish to this Turn', async () => {
  const actorRef = { kind: 'agent' as const, id: 'another', responsibleUserId: userId };
  await expect(
    operations['generative-ui.publish'](input, { ...context, actor: actorRef, actorRef })
  ).rejects.toMatchObject({ code: 'forbidden' });
  expect(await listThreadItems(history(), input.threadId)).toEqual([]);
  expect(
    fixture.workspace.prepare('SELECT count(*) FROM generative_presentations').pluck().get()
  ).toBe(0);
});

it('A-STO-12: failure after the Items are written rolls back both Items, publication and receipt', async () => {
  fixture.workspace.exec(
    'CREATE UNIQUE INDEX publication_failure ON generative_presentations (workspace_id)'
  );
  const first = await operations['generative-ui.publish'](input, context);
  const next = { ...input, requestId: randomUUID() };
  await expect(operations['generative-ui.publish'](next, context)).rejects.toThrow();
  expect(await listThreadItems(history(), input.threadId)).toHaveLength(2);
  expect(
    fixture.workspace.prepare('SELECT presentation_id FROM generative_presentations').pluck().all()
  ).toEqual([first.id]);
  expect(
    fixture.workspace
      .prepare('SELECT 1 FROM idempotency_requests WHERE request_id=?')
      .get(next.requestId)
  ).toBeUndefined();
});

it('A-GEN-25: the person that the Turn works for publishes on it, and no other member does', async () => {
  const as = (id: string): AdmittedOperationContext => ({
    kind: 'public',
    modelRole: null,
    delivery: 'human',
    actor: { kind: 'local', userId: id },
    actorRef: { kind: 'user', id },
    caller: { ...caller, userId: id },
    scope: context.scope,
  });
  await expect(operations['generative-ui.publish'](input, as(otherMember))).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(await listThreadItems(history(), input.threadId)).toEqual([]);
  await expect(operations['generative-ui.publish'](input, as(userId))).resolves.toMatchObject({
    publication: 'published',
  });
});
