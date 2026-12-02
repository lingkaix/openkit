import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { allocateEntityId, deriveEntityId, ProductTurnSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { ensureLocalUser } from '../auth/identity.js';
import { StructuredWorkerDelegationRequestSchema } from '../internal-agents/delegation.js';
import type { FsStore } from '../lib/store.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
} from '../runtime/execution-journal.js';
import type {
  ExecutionJournalIntent,
  ExecutionJournalSpan,
} from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import { getSchedulerPreparationClaims } from '../runtime/scheduler-dispatch-loop.js';
import { readAdmittedWorkerImageEnvironment } from '../runtime/worker-image-settlements-records.js';
import { findSchedulerAdmissionForTurn } from '../scheduler-records.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { confirmContextDefaultsForApp } from '../test-support/context-defaults.js';
import {
  createDemoWorkspaceForUser,
  retainSharedAssistantTurn,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { disposeTestStore, shutdownTestStoreWorker } from '../test-support/store.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { publishWorkspaceOwnerMembership } from '../workspace-membership.js';
import { configuredFileStorageAdmission } from './configured-file-admission.js';
import { closeWorkspaceProductReadHandles } from './control-store-product-records.js';
import { type CoreDb, openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import {
  nativeProductScope,
  readNativeProduct,
  readNativeProductEntries,
  readPublishedTurnFileRecords,
} from './workspace-file-records.js';

const text = '  Check the input exactly.\nKeep the café spelling.  ';
const file = Uint8Array.of(0xff, 0, 7);
const fileRef = {
  name: 'original.bin',
  mediaType: 'application/octet-stream',
  sizeBytes: file.byteLength,
  contentDigest: `sha256:${sha256Hex(file)}`,
};
const imageDigest = `sha256:${'a'.repeat(64)}`;

type WorkspaceOwner = { readonly kind: 'workspace'; readonly workspaceId: string };

/** Posts modeled peer image facts through the native intent, result and defaults owners. */
async function admitFixtureImage(
  coreDb: CoreDb,
  manifest: ReturnType<typeof createTestAgentSetup>['manifest'],
  userId: string,
  workId: string
) {
  const storage = await reopenAdmittedTestNanoHost(coreDb);
  const current = storage.value.owner.readRuntimeTarget('target_local');
  if (current.state !== 'ready' || !current.value?.physicalEpoch)
    throw new Error('Fixture image requires the ready admitted target.');
  const { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch } = current.value;
  const target = { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch };
  const image = materializeRuntimeImage(manifest.runtime.image);
  const candidate = {
    authoredArtifactId: allocateEntityId('ar'),
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: commandInputHash(manifest),
    inputDigest: commandInputHash(image),
  };
  const definition = CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION;
  const requestId = randomBytes(32).toString('hex');
  const execution = { owner: { kind: 'server' as const }, executionId: randomUUID() };
  const stepId = randomUUID();
  const bindingRef = `nanohost-target/v1:${deploymentId}:${targetId}:${connectionGeneration}:${physicalEpoch}`;
  const fingerprint = commandInputHash({ candidate, image });
  const rootSpan: ExecutionJournalSpan & { readonly endTimeUnixNano: null } = {
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    flags: 0,
    name: 'Fixture image preparation',
    kind: 'INTERNAL',
    startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: { name: 'openkit.execution', attributes: [], droppedAttributesCount: 0 },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: execution,
      definitionVersion: definition,
      workId,
      fingerprint,
      exclusionRefs: [`native-image-invocation/v1:${execution.executionId}:${stepId}`],
      span: rootSpan,
    },
    stepId,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: { operation: 'image.acquire', requestId, sequence: null, bindingRef },
    control: {
      definitionVersion: definition,
      kind: 'resolve-setup',
      target: { backendKind: 'nanohost', targetId, allocationRef: null },
      workId,
      operationId: null,
      attemptId: null,
      invocationId: randomUUID(),
      actor: { kind: 'user', id: userId },
      inputRefs: [
        `artifact/v1:${candidate.authoredArtifactId}:1:${candidate.authoredContentDigest}`,
        `image-input/v1:${candidate.inputDigest}`,
      ],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: null,
      authorityRefs: [`turn/v1:${workId}`, bindingRef],
      retryDeclarationRef: definition,
      retryPermitted: false,
      deadlineUnixNano: rootSpan.startTimeUnixNano + 900_000_000_000n,
      physicalFenceRefs: [],
    },
    span: { ...rootSpan, spanId: randomBytes(8).toString('hex'), parentSpanId: rootSpan.spanId },
  };
  await publishCoreJournal(coreDb, {
    kind: 'image-intent',
    intentJson: encodeExecutionJournalValue(intent),
    processWitness: executionJournalProcessWitness(),
    target,
  });
  await settlePreparedNanoHostImage(coreDb, storage, {
    settlement: {
      ...candidate,
      requestId,
      operation: 'image.acquire',
      outcome: { kind: 'success', imageDigest },
    },
    target,
    originalExecution: { execution, stepId },
  });
  const environment = { imageDigest, defaultsDigest: `sha256:${sha256Hex('{}')}`, values: {} };
  await storage.value.owner.workerImage({ kind: 'environment', candidate, environment });
  expect(
    storage.value.owner.read((sqlite) =>
      readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest)
    )
  ).toEqual({ state: 'ready', value: environment });
  return storage;
}

/** Reads the retained Task input (if scheduled), Turn and immutable user Item without replay. */
function readInput(
  store: FsStore,
  coreDb: CoreDb,
  owner: WorkspaceOwner,
  threadId: string,
  turnId: string,
  itemId: string
) {
  const scope = nativeProductScope(coreDb.dataRoot, owner);
  const turn = store.getTurnById(turnId);
  const history = readPublishedTurnFileRecords(
    coreDb.dataRoot,
    owner.workspaceId,
    threadId,
    turnId
  );
  const item = history?.itemRevisions.find(({ id }) => id === itemId);
  if (!item || item.type !== 'user-message') {
    const code = turn.error?.code;
    throw new Error(`Original user Item is missing: ${turn.status}/${code ?? 'no-terminal-code'}.`);
  }
  const itemRecord = readNativeProductEntries(scope, turnId, 'item').find(
    (entry) => entry.id === item.id && entry.revision === 1
  );
  const admission = findSchedulerAdmissionForTurn(coreDb, {
    workspaceId: owner.workspaceId,
    threadId,
    turnId,
  });
  const threadRecord = readNativeProduct(scope, 'thread', threadId)?.record;
  const turnRecord = readNativeProduct(scope, 'turn', turnId)?.record;
  return {
    thread: { schemaVersion: threadRecord?.schemaVersion, id: threadRecord?.id },
    turn: {
      schemaVersion: turnRecord?.schemaVersion,
      id: turnRecord?.id,
      threadId: turnRecord?.threadId,
    },
    fileInputs: turn.fileInputs ?? [],
    item,
    itemRecord: itemRecord?.value,
    task: admission
      ? {
          queueEntryId: admission.queueEntryId,
          threadId: admission.threadId,
          turnId: admission.turnId,
          requestId: admission.requestId,
          inputRef: admission.inputRef,
          input: readScheduledAdmissionText(coreDb, admission),
        }
      : null,
  };
}

it.each([
  { shape: 'scalar text', input: text, attachment: false, target: 'turn.start' },
  { shape: 'attachment only', input: '', attachment: true, target: 'internal-role:assistant' },
  {
    shape: 'text and attachment',
    input: text,
    attachment: true,
    target: 'internal-role:assistant',
  },
  { shape: 'structured delegation', input: text, attachment: true, target: 'new-task-worker' },
])(
  'reopens the original V1 input for $shape',
  async ({ input, attachment, target }) => {
    const root = mkdtempSync(join(tmpdir(), 'retained-work-input-'));
    let coreDb = openCoreDb(root);
    let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
    try {
      applyMigrations(coreDb);
      // Keep the same Main handle read-only throughout positive fixture setup.
      coreDb.sqlite.pragma('query_only = ON');
      const task = target !== 'internal-role:assistant';
      const setup = createTestAgentSetup({
        imageRef: imageDigest,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const userId = await ensureLocalUser(coreDb);
      const store = await createTestServerWorkStore(coreDb);
      await store.ensureQuickChatWorkspace(userId);
      await seedDemoWorkspace(store, userId);
      const workspaceId = createDemoWorkspaceForUser(userId).workspace.id;
      const owner = { kind: 'workspace', workspaceId } as const;
      await publishWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
      const thread = await store.createThread(
        workspaceId,
        'Original input',
        undefined,
        'conversation',
        {
          visibility: 'workspace',
        }
      );
      await retainSharedAssistantTurn(store, workspaceId, thread.id, userId);
      const fileAdmission = configuredFileStorageAdmission(root);
      const appOptions = await confirmContextDefaultsForApp({
        coreDb,
        dataRoot: root,
        store,
        fileAdmission,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
        llmPiAiClient: asPiAiGatewayClientDouble({
          createResponses: async () => ({
            id: 'retained-input-answer',
            object: 'response',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Checked.' }],
              },
            ],
          }),
        }),
      });
      const manager = appOptions.runtimeConfigManager;
      if (!manager) throw new Error('Fixture runtime configuration is unavailable.');
      if (task) {
        // The in-memory config starts without the persisted Workspace entry used by launch Policy.
        await manager.publishWorkspaceConfiguration(
          workspaceId,
          store.getWorkspace(workspaceId).name
        );
        native = await createNativeTaskAdmissionFixture(coreDb, store, {
          readRuntimeConfig: () => manager.current(),
        });
      }
      const app = createApp({
        ...appOptions,
        ...(native
          ? {
              turnExecutor: native.executor,
              workerControlGateway: native.workerControlGateway,
              fileAdmission: native.fileAdmission,
              nanoHostStorage: await admitFixtureImage(
                coreDb,
                setup.manifest,
                userId,
                store.listThreadTurns(workspaceId, thread.id)[0]!.id
              ),
            }
          : {}),
      });
      expect(coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
      coreDb.sqlite.pragma('query_only = OFF');
      const requestId = randomUUID();
      const turnResponse =
        target === 'turn.start'
          ? await app.request(
              ...operationRequest(
                'turn.start',
                { workspaceId, threadId: thread.id },
                {
                  body: JSON.stringify({ requestId, input }),
                }
              )
            )
          : await (async () => {
              const bytes = Buffer.from(
                JSON.stringify({
                  workspaceId,
                  threadId: thread.id,
                  requestId,
                  input,
                  targetRef: target,
                  fileInputs: attachment ? [fileRef] : [],
                  ...(target === 'new-task-worker' ? { fileHandoffConfirmed: true } : {}),
                })
              );
              const prefix = Buffer.alloc(4);
              prefix.writeUInt32BE(bytes.length);
              return app.request('/api/app/operations/conversation.submit', {
                method: 'POST',
                headers: {
                  'content-type': CONVERSATION_FILE_MEDIA_TYPE,
                  'x-openkit-request-id': requestId,
                },
                body: new Blob([prefix, bytes, file]),
              });
            })();
      const result = await turnResponse.json();
      const code = result.code ?? result.error?.code;
      expect(turnResponse.status, /^[a-z_]+$/.test(code) ? code : 'Original input response').toBe(
        task ? 202 : 200
      );
      const accepted = ProductTurnSchema.parse(target === 'turn.start' ? result : result.turn);
      const itemId = deriveEntityId('it', [task ? 'task-user' : 'chat-user', accepted.id]);
      if (native) {
        const execution = native.executionFor(accepted.id);
        // Release the modeled peer only after the shipping executor delivers the original Turn.
        await execution.launched.promise;
        execution.completion.resolve();
        await execution.execution;
      }
      await setImmediate();
      await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
      if (native) {
        await vi.waitFor(() => expect(store.getTurnById(accepted.id).status).toBe('completed'), {
          timeout: 20_000,
        });
        await native.restore();
        native = undefined;
      }
      const before = readInput(store, coreDb, owner, accepted.threadId, accepted.id, itemId);

      await shutdownTestStoreWorker();
      closeWorkspaceProductReadHandles(root);
      coreDb.sqlite.close();
      coreDb = openCoreDb(root);
      const reopened = await createTestServerWorkStore(coreDb);
      const after = readInput(reopened, coreDb, owner, accepted.threadId, accepted.id, itemId);
      expect(after).toEqual(before);
      expect(after.thread).toMatchObject({ schemaVersion: 1, id: accepted.threadId });
      expect(after.turn).toMatchObject({
        schemaVersion: 1,
        id: accepted.id,
        threadId: accepted.threadId,
      });
      expect(after.fileInputs).toEqual(attachment ? [fileRef] : []);
      expect(after.item).toMatchObject({
        id: itemId,
        turnId: accepted.id,
        threadId: accepted.threadId,
      });
      expect(after.itemRecord).toMatchObject({ schemaVersion: 1, id: itemId });
      if (target === 'new-task-worker') {
        expect(
          StructuredWorkerDelegationRequestSchema.parse(JSON.parse(after.item.text))
        ).toMatchObject({
          objective: input,
          contextRefs: [
            { kind: 'workspace', id: workspaceId },
            { kind: 'thread', id: accepted.threadId },
          ],
        });
      } else {
        expect(after.item.text).toBe(input);
      }
      if (task) {
        expect(after.task).toMatchObject({
          requestId,
          turnId: accepted.id,
          threadId: accepted.threadId,
          input: after.item.text,
          inputRef: { owner, inputId: itemId, digest: sha256Hex(after.item.text) },
        });
      } else {
        // The Assistant publishes a conversation Turn, not a scheduled Task.
        expect(after.task).toBeNull();
      }
    } finally {
      if (native) {
        native.executor.completion.resolve();
        await native.restore();
      }
      await disposeTestStore(root, coreDb);
    }
  },
  120_000
);
