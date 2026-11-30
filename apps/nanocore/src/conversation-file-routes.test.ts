import { createHash, randomUUID } from 'node:crypto';
import fs, {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_FILE_MEDIA_TYPE } from './conversation-file-body.js';
import * as assistantCommandOwners from './internal-agents/assistant-command-run.js';
import * as knowledgeAgent from './knowledge/knowledge-agent.js';
import * as knowledgeOwners from './knowledge-operations.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import type { PiAiGatewayClient } from './llm/pi-ai-client.js';
import { getSchedulerPreparationClaims } from './runtime/scheduler-dispatch-loop.js';
import { WorkerGovernanceCapacityUnavailableError } from './runtime/worker-governance-backend.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { openCoreDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { verifyWorkspaceExportTree } from './storage/workspace-export.js';
import { turnFilePayloadPath } from './storage/workspace-file-records.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { confirmContextDefaultsForApp } from './test-support/context-defaults.js';
import { DEMO_WORKSPACE_ID, retainSharedAssistantTurn } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { asPiAiGatewayClientDouble } from './test-support/pi-ai-gateway-client-double.js';
import {
  createTestServerWorkDemoStore,
  createTestServerWorkStore,
} from './test-support/server-work-store.js';
import { shutdownTestStoreWorker } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

const cleanups: Array<() => void> = [];
afterEach(async () => {
  await shutdownTestStoreWorker();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Completes the real Assistant loop without an external Provider or automatic handoff. */
function assistantAnswer() {
  return {
    id: 'bounded-answer',
    object: 'response',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'A bounded answer.' }],
      },
    ],
  };
}

/** Proposes exact shared work through the real Assistant Tools before completing the model run. */
function proposalProvider(name: 'task_start' | 'goal_create', work: Record<string, string>) {
  let calls = 0;
  return {
    createResponses: vi.fn(async () =>
      ++calls === 1
        ? {
            id: 'work-proposal',
            object: 'response',
            status: 'completed',
            output: [
              {
                type: 'function_call',
                name,
                call_id: 'propose-exact-work',
                arguments: JSON.stringify(work),
              },
            ],
          }
        : assistantAnswer()
    ),
  };
}

/** Uses the real public operation, local authority, command receipts, and canonical Turn tree. */
async function fixture(availableBytes?: () => bigint) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'conversation-files-'));
  cleanups.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const coreDb = openCoreDb(dataRoot);
  cleanups.push(() => coreDb.sqlite.close());
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createTestServerWorkDemoStore(coreDb);
  const workspaceId = DEMO_WORKSPACE_ID;
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });
  const thread = await store.createThread(workspaceId, 'File input', undefined, 'conversation', {
    visibility: 'workspace',
  });
  await retainSharedAssistantTurn(store, workspaceId, thread.id, LOCAL_USER_ID);
  const provider = {
    createResponses: vi.fn<PiAiGatewayClient['createResponses']>(async () => assistantAnswer()),
  };
  const app = createApp(
    await confirmContextDefaultsForApp({
      coreDb,
      dataRoot,
      store,
      llmPiAiClient: asPiAiGatewayClientDouble(provider as Record<string, unknown>),
      ...(availableBytes
        ? { fileAdmission: new FileStorageAdmission(dataRoot, () => 1_000_000n, availableBytes) }
        : {}),
    })
  );
  return { dataRoot, coreDb, store, workspaceId, thread, app, provider };
}

/** Describes exact bytes without decoding them or deriving path identity from the name. */
function metadata(bytes: Uint8Array, name = '../arbitrary.bin') {
  return {
    name,
    mediaType: 'application/octet-stream',
    sizeBytes: bytes.byteLength,
    contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

/** Builds the active framing from bounded JSON and raw parts, including empty parts. */
function frame(input: unknown, bytes: readonly Uint8Array[]): Blob {
  const json = Buffer.from(JSON.stringify(input));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(json.byteLength);
  return new Blob([prefix, json, ...(bytes as Uint8Array<ArrayBuffer>[])]);
}

describe('Turn-owned conversation originals', () => {
  it.each([
    { target: 'assistant', attachment: 'file' },
    { target: 'assistant', attachment: 'Artifact' },
    { target: 'knowledge-manager', attachment: 'file' },
    { target: 'knowledge-manager', attachment: 'Artifact' },
  ])(
    'publishes and exactly replays attachment-only $attachment input for $target',
    async ({ target, attachment }) => {
      const state = await fixture();
      const preview = state.store.getThread(state.workspaceId, state.thread.id).preview;
      const ask = vi.spyOn(knowledgeAgent, 'askKnowledgeAgent').mockResolvedValue({
        threadId: testEntityId('th', 'attachment-only-query'),
        turnId: testEntityId('tu', 'attachment-only-query'),
        answer: 'No supported evidence was found.',
        citations: [],
        uncertainty: 'The notebook has no matching evidence.',
      });
      const bytes = Buffer.from('Exact attachment-only input');
      const requestId = randomUUID();
      const importRequestId = randomUUID();
      const at = new Date().toISOString();
      const artifact =
        attachment === 'Artifact'
          ? await state.store.createArtifact({
              id: testEntityId('ar', 'attachment-only-input'),
              workspaceId: state.workspaceId,
              threadId: null,
              turnId: null,
              kind: 'file',
              title: 'Attachment-only context',
              status: 'ready',
              summary: null,
              version: 1,
              content: { format: 'text', body: bytes.toString() },
              contentDigest: metadata(bytes).contentDigest,
              lastMutationRequestId: importRequestId,
              origin: {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: importRequestId,
                sourceDigest: metadata(bytes).contentDigest,
                actor: { kind: 'user', id: LOCAL_USER_ID },
                requestId: importRequestId,
                recordedAt: at,
              },
              createdAt: at,
              updatedAt: at,
            })
          : null;
      const input = {
        workspaceId: state.workspaceId,
        threadId: state.thread.id,
        requestId,
        input: '',
        targetRef: `internal-role:${target}`,
        artifactRefs: artifact
          ? [{ artifactId: artifact.id, artifactVersion: artifact.version }]
          : [],
        ...(attachment === 'file' ? { fileInputs: [metadata(bytes)] } : {}),
      };
      const response = await state.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: {
          'content-type': attachment === 'file' ? CONVERSATION_FILE_MEDIA_TYPE : 'application/json',
          'x-openkit-request-id': requestId,
        },
        body: attachment === 'file' ? frame(input, [bytes]) : JSON.stringify(input),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const accepted = await response.json();
      const initiating = accepted.turn.items.filter(
        (item: { type: string }) => item.type === 'user-message'
      );
      expect(initiating).toHaveLength(1);
      expect(initiating[0]).toMatchObject({
        text: '',
        turnId: accepted.turn.id,
        status: 'completed',
      });
      expect(accepted.turn.status).toBe('completed');
      expect(state.store.getThread(state.workspaceId, state.thread.id).preview).toBe(preview);
      if (artifact) {
        expect(accepted.turn.items).toContainEqual(
          expect.objectContaining({
            type: 'artifact-reference',
            turnId: accepted.turn.id,
            artifactId: artifact.id,
            artifactVersion: artifact.version,
          })
        );
      } else {
        expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
      }
      if (target === 'knowledge-manager') {
        expect(state.store.getThread(state.workspaceId, accepted.receivingThreadId)).toMatchObject({
          name: 'Knowledge question',
          preview: 'Knowledge question',
        });
        expect(
          state.store.listThreadTurns(state.workspaceId, state.thread.id).at(-1)
        ).toMatchObject({
          status: 'completed',
          items: expect.arrayContaining([
            expect.objectContaining({ type: 'user-message', text: '' }),
          ]),
        });
      }
      const replay = await state.app.request(
        ...operationRequest('conversation.submit', {}, { body: JSON.stringify(input) })
      );
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual(accepted);
      await shutdownTestStoreWorker();
      const restarted = await createTestServerWorkStore(state.coreDb);
      const restartedApp = createApp(
        await confirmContextDefaultsForApp({
          coreDb: state.coreDb,
          dataRoot: state.dataRoot,
          store: restarted,
          llmPiAiClient: asPiAiGatewayClientDouble(state.provider as Record<string, unknown>),
        })
      );
      const before = restarted
        .listThreads(state.workspaceId)
        .flatMap((thread) => restarted.listThreadTurns(state.workspaceId, thread.id));
      const restartedReplay = await restartedApp.request(
        ...operationRequest('conversation.submit', {}, { body: JSON.stringify(input) })
      );
      expect(restartedReplay.status, await restartedReplay.clone().text()).toBe(200);
      expect(await restartedReplay.json()).toEqual(accepted);
      expect(
        restarted
          .listThreads(state.workspaceId)
          .flatMap((thread) => restarted.listThreadTurns(state.workspaceId, thread.id))
      ).toEqual(before);
      if (attachment === 'file') {
        expect(
          readFileSync(
            turnFilePayloadPath(
              join(state.dataRoot, 'workspaces', state.workspaceId),
              accepted.receivingThreadId,
              accepted.turn.id,
              0
            )
          )
        ).toEqual(bytes);
      }
      expect(state.provider.createResponses).toHaveBeenCalledTimes(target === 'assistant' ? 1 : 0);
      expect(ask).toHaveBeenCalledTimes(target === 'knowledge-manager' ? 1 : 0);
    }
  );

  it.each([
    { kind: 'empty', input: '' },
    { kind: 'whitespace', input: '   ' },
  ])(
    'preserves the preview of a first Assistant Turn with $kind text and a file',
    async ({ input }) => {
      const state = await fixture();
      const name = 'New private Assistant Timeline';
      const created = await state.app.request(
        ...operationRequest(
          'thread.create',
          {},
          {
            body: JSON.stringify({
              workspaceId: state.workspaceId,
              name,
              visibility: 'private',
              requestId: randomUUID(),
            }),
          }
        )
      );
      expect(created.status, await created.clone().text()).toBe(200);
      const thread = await created.json();
      const threadId = thread.id;
      expect(thread).toMatchObject({ preview: name, visibility: 'private' });
      expect(state.store.listThreadTurns(state.workspaceId, threadId)).toEqual([]);

      const bytes = Buffer.from('First Turn file');
      const requestId = randomUUID();
      const response = await state.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': requestId,
        },
        body: frame(
          {
            workspaceId: state.workspaceId,
            threadId,
            requestId,
            input,
            targetRef: 'internal-role:assistant',
            fileInputs: [metadata(bytes)],
          },
          [bytes]
        ),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const accepted = await response.json();
      expect(accepted.turn.items).toContainEqual(
        expect.objectContaining({ type: 'user-message', text: input })
      );
      expect(state.store.getThread(state.workspaceId, threadId).preview).toBe(name);

      if (input !== '') return;
      const nextInput = 'Continue after the attachment-only Turn.';
      const next = await state.app.request(
        ...operationRequest(
          'conversation.submit',
          { workspaceId: state.workspaceId, threadId },
          {
            body: JSON.stringify({
              input: nextInput,
              targetRef: 'internal-role:assistant',
              requestId: randomUUID(),
            }),
          }
        )
      );
      expect(next.status, await next.clone().text()).toBe(200);
      expect(state.provider.createResponses).toHaveBeenCalledTimes(2);
      const providerInput = state.provider.createResponses.mock.calls[1]?.[1].input;
      expect(providerInput).not.toContainEqual(
        expect.objectContaining({
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'input_text', text: '' }),
          ]),
        })
      );
      expect(providerInput).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: expect.stringMatching(/^<retained_item>.*"type":"user-message"/),
              },
            ],
          }),
          expect.objectContaining({
            role: 'assistant',
            content: [{ type: 'output_text', text: 'A bounded answer.' }],
          }),
          expect.objectContaining({
            role: 'user',
            content: [{ type: 'input_text', text: nextInput }],
          }),
        ])
      );
    }
  );

  it.each(['', '   '])(
    'refuses empty text %j without attachments before effects',
    async (input) => {
      const state = await fixture();
      const before = state.store.listThreadTurns(state.workspaceId, state.thread.id);
      const response = await state.app.request(
        ...operationRequest(
          'conversation.submit',
          {
            workspaceId: state.workspaceId,
            threadId: state.thread.id,
          },
          {
            body: JSON.stringify({
              input,
              targetRef: 'internal-role:assistant',
              artifactRefs: [],
              fileInputs: [],
              requestId: randomUUID(),
            }),
          }
        )
      );
      expect(response.status, await response.clone().text()).toBe(400);
      expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toEqual(before);
      expect(state.provider.createResponses).not.toHaveBeenCalled();
    }
  );

  it('requires exact file handoff confirmation before exposing a private brief or bytes to shared Worker work', async () => {
    const state = await fixture();
    const source = await state.store.createThread(
      state.workspaceId,
      'Private files',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: LOCAL_USER_ID }
    );
    const setup = createTestAgentSetup();
    const executor = new SimulatedTurnExecutor({ coreDb: state.coreDb });
    const prepare = vi
      .spyOn(executor, 'prepareAgentSessionForTurn')
      .mockRejectedValue(new WorkerGovernanceCapacityUnavailableError());
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb: state.coreDb,
        dataRoot: state.dataRoot,
        store: state.store,
        turnExecutor: executor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      })
    );
    const before = state.store.listThreads(state.workspaceId).map((thread) => thread.id);
    const bytes = Buffer.from('Private original');
    const input = {
      workspaceId: state.workspaceId,
      threadId: source.id,
      requestId: randomUUID(),
      input: 'Private brief must not become shared',
      targetRef: 'new-task-worker',
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const response = await app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
    });
    expect(response.status, await response.clone().text()).toBe(403);
    expect((await response.json()).code).toBe('file_handoff_confirmation_required');
    expect(state.store.listThreads(state.workspaceId).map((thread) => thread.id)).toEqual(before);
    expect(state.store.listThreadTurns(state.workspaceId, source.id)).toHaveLength(0);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('does not disclose a private Artifact through confirmed file handoff', async () => {
    const state = await fixture();
    const source = await state.store.createThread(
      state.workspaceId,
      'Private output',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: LOCAL_USER_ID }
    );
    const prior = await state.store.createTurn(state.workspaceId, source.id, 'Private output', {
      kind: 'user',
      id: LOCAL_USER_ID,
    });
    const at = new Date().toISOString();
    const body = 'PRIVATE_ARTIFACT_MUST_NOT_BE_SHARED';
    const artifactRequestId = randomUUID();
    const artifact = await state.store.createArtifact({
      id: testEntityId('ar', 'private-file-handoff-output'),
      workspaceId: state.workspaceId,
      threadId: source.id,
      turnId: prior.id,
      kind: 'report',
      title: 'Private report',
      status: 'ready',
      summary: 'Private output',
      version: 1,
      content: { format: 'markdown', body },
      contentDigest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
      lastMutationRequestId: artifactRequestId,
      origin: {
        kind: 'turn-output',
        threadId: source.id,
        turnId: prior.id,
        requestId: artifactRequestId,
      },
      createdAt: at,
      updatedAt: at,
    });
    await state.store.updateTurn(prior.id, { status: 'completed', completedAt: at });
    const setup = createTestAgentSetup();
    const executor = new SimulatedTurnExecutor({ coreDb: state.coreDb });
    const prepare = vi.spyOn(executor, 'prepareAgentSessionForTurn');
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb: state.coreDb,
        dataRoot: state.dataRoot,
        store: state.store,
        turnExecutor: executor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      })
    );
    const before = state.store.listThreads(state.workspaceId).map((thread) => thread.id);
    const bytes = new Uint8Array();
    const input = {
      workspaceId: state.workspaceId,
      threadId: source.id,
      requestId: randomUUID(),
      input: 'Use this report.',
      targetRef: 'new-task-worker',
      fileHandoffConfirmed: true,
      artifactRefs: [{ artifactId: artifact.id, artifactVersion: artifact.version }],
      fileInputs: [metadata(bytes)],
    };
    const response = await app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'refused', handoff: null });
    expect(state.store.listThreads(state.workspaceId).map((thread) => thread.id)).toEqual(before);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('refuses file Turn publication when the request aborts during awaited Worker preparation', async () => {
    const state = await fixture();
    const setup = createTestAgentSetup();
    const executor = new SimulatedTurnExecutor({ coreDb: state.coreDb });
    const start = vi
      .spyOn(executor, 'prepareAgentSessionForTurn')
      .mockRejectedValue(new WorkerGovernanceCapacityUnavailableError());
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb: state.coreDb,
        dataRoot: state.dataRoot,
        store: state.store,
        turnExecutor: executor,
        agentManifests: [setup.manifest],
        openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
      })
    );
    let reached!: () => void;
    const ready = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = knowledgeOwners.createTaskKnowledgePreparation;
    vi.spyOn(knowledgeOwners, 'createTaskKnowledgePreparation').mockImplementation(
      (dependencies) => {
        const prepare = original(dependencies);
        return async (...arguments_) => {
          const prepared = await prepare(...arguments_);
          reached();
          await held;
          return prepared;
        };
      }
    );
    const controller = new AbortController();
    const bytes = new Uint8Array([0xff, 0]);
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'Implement a focused correction.',
      targetRef: 'new-task-worker',
      fileHandoffConfirmed: true as const,
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const result = app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
      signal: controller.signal,
    });
    await ready;
    controller.abort();
    release();
    const response = await result;
    expect(response.status, await response.clone().text()).toBe(499);
    expect(
      state.store
        .listThreads(state.workspaceId)
        .flatMap((thread) => state.store.listThreadTurns(state.workspaceId, thread.id))
    ).not.toContainEqual(expect.objectContaining({ fileInputs: input.fileInputs }));
    expect(start).not.toHaveBeenCalled();
    expect(
      state.store.listCommandRequests().some((receipt) => receipt.requestId === input.requestId)
    ).toBe(false);
  });

  it('rechecks shared capacity after file staging before Assistant execution', async () => {
    let available = 2_000_000_000n;
    const state = await fixture(() => available);
    const bytes = new Uint8Array([0xff]);
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'Explain why the sky appears blue.',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const framed = new Uint8Array(await frame(input, [bytes]).arrayBuffer());
    let sent = false;
    // Composer requires a live capacity recheck after preparation, before the first Turn.
    const source = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (!sent) {
            sent = true;
            stream.enqueue(framed);
          } else {
            available = 999_999n;
            stream.close();
          }
        },
      },
      { highWaterMark: 0 }
    );
    const artifactsBefore = state.store.listArtifacts(state.workspaceId).length;
    const response = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: source,
      duplex: 'half',
    } as RequestInit);
    expect(available).toBe(999_999n);
    expect(response.status, await response.clone().text()).toBe(507);
    expect((await response.json()).code).toBe('storage_capacity_unavailable');
    expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toMatchObject([
      { agentId: 'quick-chat', status: 'completed' },
    ]);
    expect(state.store.listArtifacts(state.workspaceId)).toHaveLength(artifactsBefore);
    expect(state.provider.createResponses).not.toHaveBeenCalled();
    expect(
      state.store.listCommandRequests().some((receipt) => receipt.requestId === input.requestId)
    ).toBe(false);
    available = 2_000_000_000n;
    const retried = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
    });
    expect(retried.status, await retried.clone().text()).toBe(200);
    const accepted = await retried.json();
    expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
    expect(
      readFileSync(
        turnFilePayloadPath(
          join(state.dataRoot, 'workspaces', state.workspaceId),
          state.thread.id,
          accepted.turn.id,
          0
        )
      )
    ).toEqual(Buffer.from(bytes));
    expect(state.provider.createResponses).toHaveBeenCalledTimes(1);
  });

  it('exposes no input inventory after a proved unpublished Turn failure and permits the exact retry', async () => {
    const state = await fixture();
    const before = state.store.getThread(state.workspaceId, state.thread.id);
    const bytes = new Uint8Array([0xff, 0]);
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'help',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (
        String(target).includes(`/threads/${state.thread.id}/turns/`) &&
        /\/turns\/[^/]+$/.test(String(target))
      )
        throw new Error('Injected Turn publication failure.');
      rename(source, target);
    });
    syncBuiltinESMExports();
    const submit = () =>
      state.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': input.requestId,
        },
        body: frame(input, [bytes]),
      });
    const failed = await submit();
    expect(failed.status).toBe(500);
    expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toMatchObject([
      { agentId: 'quick-chat', status: 'completed' },
    ]);
    expect(state.store.getThread(state.workspaceId, state.thread.id)).toEqual(before);
    expect(
      state.store.listCommandRequests().some((receipt) => receipt.requestId === input.requestId)
    ).toBe(false);
    fault.mockRestore();
    syncBuiltinESMExports();
    const retried = await submit();
    expect(retried.status, await retried.clone().text()).toBe(200);
    expect((await retried.json()).turn.fileInputs).toEqual(input.fileInputs);
    expect(state.provider.createResponses).toHaveBeenCalledTimes(1);
  });

  it('publishes originals before Assistant execution and sends no original bytes into its assembly', async () => {
    const state = await fixture();
    const bytes = Buffer.from('UNIQUE_ORIGINAL_CONTENT_MUST_STAY_OUT_OF_MODEL_CONTEXT');
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'Explain why the sky appears blue.',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const run = vi
      .spyOn(assistantCommandOwners, 'runAssistantCommand')
      .mockImplementation(async (execution) => {
        expect(execution.turn.fileInputs).toEqual(input.fileInputs);
        expect(
          readFileSync(
            turnFilePayloadPath(
              join(state.dataRoot, 'workspaces', state.workspaceId),
              state.thread.id,
              execution.turn.id,
              0
            )
          )
        ).toEqual(bytes);
        expect(JSON.stringify(execution.assembly.messages)).not.toContain(bytes.toString());
        return { id: 'answer', content: 'A bounded answer.', providerId: 'fixture' };
      });
    const response = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  // Allow 60 seconds for real file handoff, scheduler preparation and exact replay in this fixture.
  it.each([
    { targetRef: 'new-task-worker', privateSource: false },
    { targetRef: 'new-task-worker', privateSource: true },
    { targetRef: 'internal-role:assistant', privateSource: true },
  ])(
    'keeps exact originals with the receiving Turn for $targetRef (private source: $privateSource)',
    async ({ targetRef, privateSource }) => {
      const state = await fixture();
      const source = privateSource
        ? await state.store.createThread(
            state.workspaceId,
            'Private files',
            undefined,
            'conversation',
            {
              visibility: 'private',
              privateOwnerUserId: LOCAL_USER_ID,
            }
          )
        : state.thread;
      const privateMarker = 'PRIVATE_TRANSCRIPT_MUST_STAY_OUT_OF_SHARED_WORK';
      if (privateSource) {
        const prior = await state.store.createTurn(state.workspaceId, source.id, privateMarker, {
          kind: 'user',
          id: LOCAL_USER_ID,
        });
        const completedAt = new Date().toISOString();
        for (const type of ['user-message', 'assistant-message'] as const)
          await state.store.createItem({
            id: testEntityId('it', `private-file-handoff-${type}`),
            owner: { kind: 'workspace', workspaceId: state.workspaceId },
            threadId: source.id,
            turnId: prior.id,
            type,
            status: 'completed',
            text: privateMarker,
            actor: { kind: 'user', id: LOCAL_USER_ID },
            createdAt: completedAt,
            completedAt,
          });
        await state.store.updateTurn(prior.id, { status: 'completed', completedAt });
      }
      const setup = createTestAgentSetup();
      const executor = new SimulatedTurnExecutor({ coreDb: state.coreDb });
      const launches = vi.spyOn(executor, 'startTurn');
      const provider = proposalProvider('task_start', {
        input: 'Implement a focused correction.',
        agentId: setup.manifest.id,
      });
      const observed: Array<{ inventory: unknown; bytes: Buffer[]; turnInput: string }> = [];
      const prepare = vi
        .spyOn(executor, 'prepareAgentSessionForTurn')
        .mockImplementation(async (_store, preparation) => {
          observed.push({
            inventory: preparation.turn.fileInputs,
            bytes: preparation.turn.fileInputs!.map((_, ordinal) =>
              readFileSync(
                turnFilePayloadPath(
                  join(state.dataRoot, 'workspaces', state.workspaceId),
                  preparation.turn.threadId,
                  preparation.turn.id,
                  ordinal
                )
              )
            ),
            turnInput: preparation.turnInput,
          });
          throw new WorkerGovernanceCapacityUnavailableError();
        });
      const app = createApp(
        await confirmContextDefaultsForApp({
          coreDb: state.coreDb,
          dataRoot: state.dataRoot,
          store: state.store,
          turnExecutor: executor,
          llmPiAiClient: asPiAiGatewayClientDouble(provider as Record<string, unknown>),
          agentManifests: [setup.manifest],
          openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
        })
      );
      const bytes = [new Uint8Array([0xff, 0, 1]), new Uint8Array()];
      const input = {
        workspaceId: state.workspaceId,
        threadId: source.id,
        requestId: randomUUID(),
        input: 'Implement a focused correction.',
        targetRef,
        ...(targetRef === 'new-task-worker' ? { fileHandoffConfirmed: true as const } : {}),
        artifactRefs: [],
        fileInputs: bytes.map((part) => metadata(part)),
      };
      const threadsBefore = state.store.listThreads(state.workspaceId).map((thread) => thread.id);
      const artifactsBefore = state.store.listArtifacts(state.workspaceId).length;
      const response = await app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': input.requestId,
        },
        body: frame(input, bytes),
      });
      expect(response.status, await response.clone().text()).toBe(202);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await Promise.allSettled([...getSchedulerPreparationClaims(state.coreDb).values()]);
      const accepted = await response.json();
      if (targetRef === 'internal-role:assistant') {
        expect(accepted.outcome).toBe('clarification-needed');
        expect(accepted.item).toMatchObject({ type: 'user-input-request' });
        expect(accepted.item.assistantHandoff).toEqual({
          kind: 'task',
          targetWorkspaceId: state.workspaceId,
          input: input.input,
          agentId: setup.manifest.id,
        });
        expect(accepted.item.prompt).toBe(
          'Confirm the exact work before it becomes shared execution. Private files are not included. Attach files explicitly when you select a Worker.'
        );
        expect(accepted.handoff).toBeNull();
        expect(accepted.turn.threadId).toBe(source.id);
        expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
        expect(
          bytes.map((_, ordinal) =>
            readFileSync(
              turnFilePayloadPath(
                join(state.dataRoot, 'workspaces', state.workspaceId),
                source.id,
                accepted.turn.id,
                ordinal
              )
            )
          )
        ).toEqual(bytes.map((part) => Buffer.from(part)));
        expect(state.store.listThreads(state.workspaceId).map((thread) => thread.id)).toEqual(
          threadsBefore
        );
        expect(state.store.listArtifacts(state.workspaceId)).toHaveLength(artifactsBefore);
        expect(prepare).not.toHaveBeenCalled();
        expect(launches).not.toHaveBeenCalled();
        expect(provider.createResponses).toHaveBeenCalledTimes(2);
        const replay = await app.request(
          ...operationRequest('conversation.submit', {}, { body: JSON.stringify(input) })
        );
        expect(replay.status, await replay.clone().text()).toBe(202);
        expect((await replay.json()).turn.id).toBe(accepted.turn.id);
        expect(provider.createResponses).toHaveBeenCalledTimes(2);
        expect(prepare).not.toHaveBeenCalled();
        return;
      }
      expect(prepare).toHaveBeenCalled();
      expect(observed.length).toBeGreaterThan(0);
      for (const observation of observed) {
        expect(observation.inventory).toEqual(input.fileInputs);
        expect(observation.bytes).toEqual(bytes.map((part) => Buffer.from(part)));
        if (privateSource) {
          const delegation = JSON.parse(observation.turnInput);
          // The exact objective stays separate from the receiving Turn's verified file inventory.
          expect(delegation.objective).toBe(input.input);
          expect(delegation.contextRefs).toEqual([
            { kind: 'workspace', id: state.workspaceId },
            { kind: 'thread', id: accepted.turn.threadId },
          ]);
          expect(delegation.resources).toEqual([]);
          expect(observation.turnInput).not.toContain(privateMarker);
        }
      }
      if (privateSource) {
        const receiving = state.store.getThread(state.workspaceId, accepted.turn.threadId);
        expect(receiving.visibility).toBe('workspace');
        expect(receiving.id).not.toBe(source.id);
        expect(state.store.getThread(state.workspaceId, source.id).visibility).toBe('private');
        expect(
          JSON.stringify(state.store.listThreadItems(state.workspaceId, receiving.id))
        ).not.toContain(privateMarker);
      }
      if (targetRef === 'new-task-worker') {
        const reference = state.store
          .listThreadItems(state.workspaceId, source.id)
          .find((item) => item.type === 'status' && item.causationId === accepted.turn.id);
        expect(reference).toBeDefined();
        expect(state.store.getTurnById(reference!.turnId).fileInputs ?? []).toEqual([]);
      }
      if (targetRef === 'new-task-worker')
        expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
      expect(provider.createResponses).not.toHaveBeenCalled();
      const replay = await app.request(
        ...operationRequest('conversation.submit', {}, { body: JSON.stringify(input) })
      );
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect((await replay.json()).turn.id).toBe(accepted.turn.id);
      if (targetRef === 'new-task-worker') {
        const { fileHandoffConfirmed: _consent, ...unconfirmed } = input;
        const changed = await app.request(
          ...operationRequest('conversation.submit', {}, { body: JSON.stringify(unconfirmed) })
        );
        expect(changed.status, await changed.clone().text()).toBe(409);
        expect((await changed.json()).code).toBe('idempotency_key_conflict');
        const changedBrief = await app.request(
          ...operationRequest(
            'conversation.submit',
            {},
            { body: JSON.stringify({ ...input, input: 'Changed disclosure' }) }
          )
        );
        expect(changedBrief.status, await changedBrief.clone().text()).toBe(409);
        expect((await changedBrief.json()).code).toBe('idempotency_key_conflict');
      }
    },
    60_000
  );

  it('retains Assistant originals while a Goal proposal creates no execution owners', async () => {
    const state = await fixture();
    const source = await state.store.createThread(
      state.workspaceId,
      'Private Goal proposal',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: LOCAL_USER_ID }
    );
    const bytes = new Uint8Array();
    const input = {
      workspaceId: state.workspaceId,
      threadId: source.id,
      requestId: randomUUID(),
      input: 'Plan a multi-step release goal for NanoCore.',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [metadata(bytes)],
    };
    const provider = proposalProvider('goal_create', { intent: input.input });
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb: state.coreDb,
        dataRoot: state.dataRoot,
        store: state.store,
        llmPiAiClient: asPiAiGatewayClientDouble(provider as Record<string, unknown>),
      })
    );
    const threadsBefore = state.store.listThreads(state.workspaceId).map((thread) => thread.id);
    const response = await app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, [bytes]),
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    expect(accepted.outcome).toBe('clarification-needed');
    expect(accepted.item.assistantHandoff).toEqual({
      kind: 'goal',
      targetWorkspaceId: state.workspaceId,
      intent: input.input,
    });
    expect(accepted.handoff).toBeNull();
    expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
    expect(state.store.listThreadTurns(state.workspaceId, source.id)).toHaveLength(1);
    expect(
      readFileSync(
        turnFilePayloadPath(
          join(state.dataRoot, 'workspaces', state.workspaceId),
          source.id,
          accepted.turn.id,
          0
        )
      )
    ).toEqual(Buffer.from(bytes));
    expect(state.store.listThreads(state.workspaceId).map((thread) => thread.id)).toEqual(
      threadsBefore
    );
    expect(provider.createResponses).toHaveBeenCalledTimes(2);
    expect(
      state.store.listCommandRequests().some((receipt) => receipt.command === 'goal.create')
    ).toBe(false);
  });

  it('cancels an incomplete file stream without publishing a Turn and removes private stages', async () => {
    const state = await fixture();
    const controller = new AbortController();
    const bytes = new Uint8Array(65_536);
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'help',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [{ ...metadata(bytes), sizeBytes: bytes.length + 1 }],
    };
    let part = 0;
    const framed = new Uint8Array(await frame(input, [bytes]).arrayBuffer());
    const source = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (part++ === 0) stream.enqueue(framed);
          else setTimeout(() => controller.abort(), 0);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: source,
      signal: controller.signal,
      duplex: 'half',
    } as RequestInit);
    expect(response.status, await response.clone().text()).toBe(499);
    expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toMatchObject([
      { agentId: 'quick-chat', status: 'completed' },
    ]);
    expect(
      readdirSync(join(state.dataRoot, 'workspaces', '.staging')).filter((name) =>
        name.startsWith('artifact-')
      )
    ).toEqual([]);
  });

  it('exports exact conversation file originals', async () => {
    const state = await fixture();
    const bytes = [new Uint8Array(), new Uint8Array([0xff, 0, 0xc0, 0x80])];
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'search the web',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: bytes.map((part) => metadata(part)),
    };
    const acceptedResponse = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, bytes),
    });
    expect(acceptedResponse.status, await acceptedResponse.clone().text()).toBe(200);
    const accepted = await acceptedResponse.json();
    const exported = await state.app.request(
      ...operationRequest('workspace.export', { workspaceId: state.workspaceId })
    );
    expect(exported.status, await exported.clone().text()).toBe(200);
    const { exportId } = await exported.json();
    const exportRoot = join(
      state.dataRoot,
      'server',
      'exports',
      'workspaces',
      state.workspaceId,
      exportId
    );
    const verified = verifyWorkspaceExportTree({ exportRoot });
    const turns = (verified.fileContents.get('records/turns.jsonl') ?? '')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { id: string; fileInputs?: unknown });
    expect(turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: accepted.turn.id,
          fileInputs: input.fileInputs,
        }),
      ])
    );
    for (const [ordinal, part] of bytes.entries())
      expect(
        readFileSync(turnFilePayloadPath(exportRoot, state.thread.id, accepted.turn.id, ordinal))
      ).toEqual(Buffer.from(part));
  });

  it('retains ordered empty and invalid UTF-8 originals without creating an Artifact, then replays without retry bytes', async () => {
    const state = await fixture();
    const bytes = [new Uint8Array(), new Uint8Array([0xff, 0, 0xc0, 0x80, 0x7f])];
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId: randomUUID(),
      input: 'help',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: bytes.map((part) => metadata(part)),
    };
    const artifactsBefore = state.store.listArtifacts(state.workspaceId).length;
    const response = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, bytes),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const accepted = await response.json();
    expect(accepted.turn.fileInputs).toEqual(input.fileInputs);
    expect(state.store.listArtifacts(state.workspaceId)).toHaveLength(artifactsBefore);
    const root = join(state.dataRoot, 'workspaces', state.workspaceId);
    for (const [ordinal, part] of bytes.entries())
      expect(
        readFileSync(turnFilePayloadPath(root, state.thread.id, accepted.turn.id, ordinal))
      ).toEqual(Buffer.from(part));
    const replay = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': input.requestId },
      body: JSON.stringify(input),
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).turn.id).toBe(accepted.turn.id);
    const fileReplay = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': input.requestId,
      },
      body: frame(input, []),
    });
    expect(fileReplay.status).toBe(200);
    expect((await fileReplay.json()).turn.id).toBe(accepted.turn.id);
    expect(state.provider.createResponses).toHaveBeenCalledTimes(1);
    await shutdownTestStoreWorker();
    const restarted = await createTestServerWorkStore(state.coreDb);
    expect(restarted.getTurnById(accepted.turn.id).fileInputs).toEqual(input.fileInputs);
    await restarted.updateThread(state.workspaceId, state.thread.id, { name: 'Retained inputs' });
    for (const [ordinal, part] of bytes.entries())
      expect(
        readFileSync(turnFilePayloadPath(root, state.thread.id, accepted.turn.id, ordinal))
      ).toEqual(Buffer.from(part));
    const restartedApp = createApp(
      await confirmContextDefaultsForApp({
        coreDb: state.coreDb,
        dataRoot: state.dataRoot,
        store: restarted,
        llmPiAiClient: asPiAiGatewayClientDouble(state.provider as Record<string, unknown>),
      })
    );
    const restartedReplay = await restartedApp.request(
      ...operationRequest('conversation.submit', {}, { body: JSON.stringify(input) })
    );
    expect(restartedReplay.status, await restartedReplay.clone().text()).toBe(200);
    expect((await restartedReplay.json()).turn.id).toBe(accepted.turn.id);
    expect(state.provider.createResponses).toHaveBeenCalledTimes(1);
    const changed = { ...input, fileInputs: [input.fileInputs[1], input.fileInputs[0]] };
    const conflict = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': input.requestId },
      body: JSON.stringify(changed),
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe('idempotency_key_conflict');
    writeFileSync(turnFilePayloadPath(root, state.thread.id, accepted.turn.id, 1), 'other');
    const corrupt = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': input.requestId },
      body: JSON.stringify(input),
    });
    expect(corrupt.status).toBe(409);
    expect((await corrupt.json()).code).toBe('recovery_required');
    expect(state.provider.createResponses).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'surplus', 'digest'] as const)(
    'rejects %s bytes before Turn or Artifact publication',
    async (kind) => {
      const state = await fixture();
      const bytes = new Uint8Array([0xff, 0, 1]);
      const input = {
        workspaceId: state.workspaceId,
        threadId: state.thread.id,
        requestId: randomUUID(),
        input: 'help',
        targetRef: 'internal-role:assistant',
        artifactRefs: [],
        fileInputs: [metadata(bytes)],
      };
      const body =
        kind === 'missing'
          ? bytes.subarray(0, 2)
          : kind === 'surplus'
            ? new Uint8Array([0xff, 0, 1, 9])
            : new Uint8Array([1, 0, 0xff]);
      const response = await state.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': input.requestId,
        },
        body: frame(input, [body]),
      });
      expect(response.status, await response.clone().text()).toBe(400);
      expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toMatchObject([
        { agentId: 'quick-chat', status: 'completed' },
      ]);
      expect(
        existsSync(
          join(
            state.dataRoot,
            'workspaces',
            state.workspaceId,
            'threads',
            state.thread.id,
            'turns',
            'tu_1'
          )
        )
      ).toBe(false);
    }
  );

  it('requires bytes for a new metadata-only command before effects', async () => {
    const state = await fixture();
    const requestId = randomUUID();
    const input = {
      workspaceId: state.workspaceId,
      threadId: state.thread.id,
      requestId,
      input: 'help',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      fileInputs: [metadata(new Uint8Array())],
    };
    const response = await state.app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('file_input_bytes_required');
    expect(state.store.listThreadTurns(state.workspaceId, state.thread.id)).toMatchObject([
      { agentId: 'quick-chat', status: 'completed' },
    ]);
  });
});
