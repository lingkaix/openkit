import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { deriveEntityId, ProductTurnSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { StructuredWorkerDelegationRequestSchema } from '../internal-agents/delegation.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import type { FsStore } from '../lib/store.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import { getSchedulerPreparationClaims } from '../runtime/scheduler-dispatch-loop.js';
import { findSchedulerAdmissionForTurn } from '../scheduler-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { confirmContextDefaultsForApp } from '../test-support/context-defaults.js';
import { DEMO_WORKSPACE_ID, retainSharedAssistantTurn } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import {
  createTestServerWorkDemoStore,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { disposeTestStore, shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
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
const owner = { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID } as const;

/** Reads the retained Task input (if scheduled), Turn and immutable user Item without replay. */
function readInput(
  store: FsStore,
  coreDb: CoreDb,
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
    try {
      applyMigrations(coreDb);
      const setup = createTestAgentSetup();
      const nanoHostStorage =
        target === 'internal-role:assistant'
          ? undefined
          : await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      if (nanoHostStorage) await recordTestNativeRuntimeTarget(coreDb);
      const userId = ensureLocalUser(coreDb);
      const store = await createTestServerWorkDemoStore(coreDb);
      const { workspaceId } = owner;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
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
      // Only external execution is simulated; admission, publication and storage are production owners.
      const fileAdmission = configuredFileStorageAdmission(root);
      const executor = new SimulatedTurnExecutor({ coreDb, fileAdmission });
      const app = createApp(
        await confirmContextDefaultsForApp({
          coreDb,
          dataRoot: root,
          store,
          turnExecutor: executor,
          fileAdmission,
          ...(nanoHostStorage ? { nanoHostStorage } : {}),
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
        })
      );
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
      const task = target !== 'internal-role:assistant';
      const result = await turnResponse.json();
      const code = result.code ?? result.error?.code;
      expect(turnResponse.status, /^[a-z_]+$/.test(code) ? code : 'Original input response').toBe(
        task ? 202 : 200
      );
      const accepted = ProductTurnSchema.parse(target === 'turn.start' ? result : result.turn);
      const itemId = deriveEntityId('it', [task ? 'task-user' : 'chat-user', accepted.id]);
      await setImmediate();
      await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]);
      if (task) {
        await vi.waitFor(
          () => {
            expect(['completed', 'failed']).toContain(store.getTurnById(accepted.id).status);
            expect(executor.isTurnExecutionActive(accepted.id)).toBe(false);
          },
          { timeout: 20_000 }
        );
      }
      const before = readInput(store, coreDb, accepted.threadId, accepted.id, itemId);

      await shutdownTestStoreWorker();
      closeWorkspaceProductReadHandles(root);
      coreDb.sqlite.close();
      coreDb = openCoreDb(root);
      const reopened = await createTestServerWorkStore(coreDb);
      const after = readInput(reopened, coreDb, accepted.threadId, accepted.id, itemId);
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
      await disposeTestStore(root, coreDb);
    }
  },
  60_000
);
