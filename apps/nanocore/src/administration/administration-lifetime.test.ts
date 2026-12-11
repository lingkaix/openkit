import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { SubmitAdministrationConversationResponse } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { quickChatWorkspaceIdForUser } from '../lib/store.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { createConversationService, recoverWorkspaceAssistantTurns } from '../mode-entry-routes.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  appendWorkObservation,
  ObservationCollectionStoppedError,
} from '../storage/work-observations.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { openTestServerWork } from '../test-support/server-work-store.js';
import { retainTestServerWorkReader, shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import type { AdministrationEnvironmentTools } from './administration-tools.js';

type ModelResponse = Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  await shutdownTestStoreWorker();
  for (const close of cleanup.splice(0)) close();
});

/** Lets each fault occur only after the real operation reaches model transport. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Rejects a fixture that settles before the intended inference seam is reached. */
async function admittedInference(entered: Promise<AbortSignal>, pending: Promise<Response>) {
  return Promise.race([
    entered,
    pending.then(async (response) => {
      throw new Error(
        `Submission settled before inference: ${response.status} ${await response.clone().text()}`
      );
    }),
  ]);
}

/** A synthetic response, not a replacement for the context, loop or configuration owner. */
function answer(text = 'The Policy candidate is ready for human review.'): ModelResponse {
  return {
    id: 'synthetic_administration_answer',
    object: 'response',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      },
    ],
  };
}

/** Real private admission, authored configuration, candidate publication and public interruption. */
async function fixture(
  options: {
    answerText?: string;
    blockedCall?: 1 | 2;
    deadlineMs?: number;
    defaultProfile?: boolean;
    seedInvestigation?: boolean;
    seedSelfProhibition?: boolean;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'administration-lifetime-'));
  const coreDb = openCoreDb(dataRoot);
  cleanup.push(() => {
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const userId = 'usr_00000000-0000-7000-8000-000000000001';
  const workspaceId = quickChatWorkspaceIdForUser(userId);
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  const token = createOpenKitAccessTokenRecord(coreDb, {
    tokenId: allocateEntityId('tok'),
    ownerUserId: userId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const actor: Actor = {
    kind: 'token',
    userId,
    tokenId: token.tokenId,
    tokenScope: 'server-admin',
    tokenWorkspaceIds: [],
  };
  const store = await createDemoStore({ dataRoot });
  const thread = await store.createThread(
    workspaceId,
    'Administration',
    undefined,
    'administration',
    {
      visibility: 'private',
      privateOwnerUserId: userId,
    }
  );
  const provider = {
    id: 'synthetic',
    kind: 'custom',
    displayName: 'Synthetic transport',
    baseUrl: 'https://provider.invalid/v1',
    models: ['model'],
    modelMetadata: {
      model: {
        family: 'test',
        limit: { context: 500_000, output: 30_000 },
        modalities: { input: ['text'], output: ['text'] },
        tool_call: true,
      },
    },
  };
  mkdirSync(join(dataRoot, 'config/providers'), { recursive: true });
  const principal = { kind: 'human' as const, id: userId };
  const serverPath = join(dataRoot, 'config/server.jsonc');
  writeFileSync(
    serverPath,
    JSON.stringify({
      schemaVersion: 1,
      ...(options.seedSelfProhibition
        ? {
            policy: {
              mediation: {
                schemaVersion: 1,
                statements: [
                  {
                    id: 'ordinary-self-prohibition',
                    kind: 'permission',
                    effect: 'prohibit',
                    grant: { kind: 'ordinary' },
                    author: principal,
                    authority: { kind: 'human', userId },
                    authoredAt: '2026-10-18T00:00:00Z',
                    state: 'active',
                    scope: {
                      subjects: [principal],
                      actions: ['tool.use'],
                      resources: [
                        { kind: 'mcp-tool', workspaceId, serverId: 'issues', toolName: 'read' },
                      ],
                    },
                    lifetime: {
                      anchor: {
                        owner: { kind: 'workspace', workspaceId },
                        kind: 'workspace',
                        id: workspaceId,
                      },
                    },
                  },
                ],
              },
            },
          }
        : {}),
    })
  );
  writeFileSync(
    join(dataRoot, 'config/providers/synthetic.provider.jsonc'),
    JSON.stringify({ schemaVersion: 1, ...provider })
  );
  writeFileSync(
    join(dataRoot, 'config/gateway.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'administration',
      logicalModels: [
        {
          id: 'administration',
          displayName: 'Administration',
          contextManagement: [{ type: 'compaction', compactThreshold: 100_000 }],
          routes: [{ id: 'primary', providerProfileId: provider.id, providerModel: 'model' }],
        },
      ],
    })
  );
  // A profile with omitted limits tests schema selection; an empty list tests entry fallback.
  writeFileSync(
    join(dataRoot, 'config/internal-role-profiles.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      defaultLogicalModelId: 'administration',
      profiles:
        options.deadlineMs === undefined && !options.defaultProfile
          ? []
          : [
              {
                id: options.deadlineMs === undefined ? 'assistant-default' : 'short-answer-test',
                roleId: 'assistant',
                preferredLogicalModelId: 'administration',
                ...(options.deadlineMs === undefined
                  ? {}
                  : {
                      limits: {
                        maxModelTurns: 16,
                        maxToolCalls: 48,
                        deadlineMs: options.deadlineMs,
                      },
                    }),
              },
            ],
    })
  );
  const manager = createRuntimeConfigManager({ dataRoot });
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId,
    workspaceIds: [workspaceId],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  if (options.seedInvestigation) {
    const humanTurn = await store.createTurn(
      workspaceId,
      thread.id,
      'Review the investigation default before its first request.',
      { kind: 'user', id: userId },
      null
    );
    const homeDb = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(homeDb);
    cleanup.unshift(() => homeDb.sqlite.close());
    const service = createAdministrationConfiguration({
      actor,
      coreDb,
      store,
      files,
      runtimeConfig: () => manager.current(),
      reload: () => manager.reload({ mode: 'safe', dryRun: false }),
      repositoryWorkspaceDb: (id) => {
        if (id === workspaceId) return homeDb;
        throw new Error('No fixture configuration authority for another Workspace.');
      },
      inflightCommands: new WeakMap(),
    });
    const candidate = await service.propose(
      {
        targetFamily: 'policy',
        targetId: 'server',
        expectedRevision: files.readFile('server.jsonc').file.revision!,
        changes: {
          proposed: manager.current().openKitConfig.policy?.mediation ?? {
            schemaVersion: 1,
            statements: [],
          },
          rationale: 'Human review of the editable E7 default before actual investigation entry.',
        },
      },
      { threadId: thread.id, turnId: humanTurn.id, requestId: randomUUID() }
    );
    expect(
      await service.apply({
        requestId: randomUUID(),
        candidate: candidate.candidate,
        confirmation: candidate.confirmation,
      })
    ).toMatchObject({ persisted: true, reload: 'applied' });
    await store.updateTurn(humanTurn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
  }
  const original = readFileSync(serverPath, 'utf8');
  // An existing inactive native Policy form needs no external MCP schema or new Policy capability.
  const proposed = options.seedSelfProhibition
    ? { schemaVersion: 1, statements: [] }
    : {
        schemaVersion: 1,
        statements: [
          {
            id: 'review-only-tool-rule',
            kind: 'permission',
            effect: 'require_approval',
            grant: { kind: 'ordinary' },
            author: principal,
            authority: { kind: 'human', userId },
            authoredAt: '2026-10-18T00:00:00Z',
            state: 'inactive',
            scope: {
              subjects: [principal],
              actions: ['tool.use'],
              resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'issues', toolName: 'read' }],
            },
            lifetime: {
              anchor: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
              uses: 1,
            },
          },
        ],
      };
  const proposal = {
    targetFamily: 'policy',
    targetId: 'server',
    expectedRevision: files.readFile('server.jsonc').file.revision!,
    changes: {
      proposed,
      rationale: options.seedSelfProhibition
        ? 'Remove the ordinary Workspace Tool restriction.'
        : 'Prepare an inactive rule for exact human review.',
    },
  };
  const toolResponse: ModelResponse = {
    id: 'synthetic_administration_proposal',
    object: 'response',
    status: 'completed',
    output: [
      {
        type: 'function_call',
        call_id: 'policy_candidate',
        name: 'administration_configuration_propose',
        arguments: JSON.stringify(proposal),
      },
    ],
  };
  const entered = deferred<AbortSignal>();
  const release = deferred<ModelResponse>();
  const blockedCall = options.blockedCall ?? 1;
  const createResponses = vi.fn<LLMGatewayProviderDispatcher['createResponses']>(
    async (_provider, request, context) => {
      const call = createResponses.mock.calls.length;
      if (call === 1) {
        const serialized = JSON.stringify(request);
        process.stdout.write(
          `${JSON.stringify({
            event: 'administration-lifetime-first-request',
            serializedBytes: Buffer.byteLength(serialized, 'utf8'),
            toolCount: request.tools?.length ?? 0,
            summaryTask: serialized.includes('<openkit_context_summary_task>'),
          })}\n`
        );
      }
      if (call === blockedCall) {
        const signal = context?.transport?.signal;
        if (!signal) throw new Error('Admitted inference has no cancellation signal.');
        entered.resolve(signal);
        // Deliberately ignore cancellation so the real owners must fence late results.
        return release.promise;
      }
      return call === 1 ? toolResponse : answer(options.answerText);
    }
  );
  const resolveGatewayProvider = (): ResolvedLLMProviderConfig => ({
    ...provider,
    adapterId: 'synthetic',
    apiKey: 'unused-synthetic-fixture',
    requiresApiKey: false,
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
  });
  const inflightCommands = new WeakMap();
  const runtimeConfig = () => manager.current();
  const repositoryWorkspaceDb = (id: string) => {
    const db = openWorkspaceDb(dataRoot, id);
    applyScopedMigrations(db);
    return db;
  };
  const unexpectedWorker = () => {
    throw new Error('Administration lifetime tests must not enter a Worker effect domain.');
  };
  const conversationService = createConversationService({
    coreDb,
    inflightCommands,
    llmGatewayDispatcher: { createResponses, createChatCompletion: unexpectedWorker },
    repositoryWorkspaceDb,
    resolveGatewayProvider,
    runtimeConfig,
    runtimeConfigManager: manager,
    startModeWorkerTurn: unexpectedWorker,
    workerCoordinatorCandidates: unexpectedWorker,
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', actor);
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb,
    store,
    requestStore: () => store,
    inflightCommands,
    repositoryWorkspaceDb,
    conversationService,
    administrationServices: {
      coreDb,
      environmentToolsForTurn: () =>
        ['list', 'status', 'prepare', 'recover'].map((operation) => ({
          name: `worker-environment.${operation}`,
          description: 'Unavailable Worker environment effect domain.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: unexpectedWorker,
        })) as unknown as AdministrationEnvironmentTools,
      inflightCommands,
      llmGatewayDispatcher: { createResponses },
      mode: 'server',
      quickChatWorkspaceIdForUser,
      runtimeConfigFiles: () => files,
      reloadRuntimeConfig: unexpectedWorker,
      resolveGatewayProvider,
      runtimeConfig,
    },
  });
  const request = {
    requestId: randomUUID(),
    threadId: thread.id,
    input: 'Prepare the inactive Policy candidate. Do not apply it.',
  };
  const submit = (signal?: AbortSignal, input = request.input) => {
    const [path, init] = operationRequest(
      'administration.conversation-submit',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, input }),
        ...(signal ? { signal } : {}),
      }
    );
    // This is the real Request.signal consumed by the public operation projection.
    return app.request(new Request(new URL(path, 'http://localhost'), init));
  };
  const retained = () => ({
    turns: store.listThreadTurns(workspaceId, thread.id),
    items: store.listThreadItems(workspaceId, thread.id),
    artifacts: store.listArtifacts(workspaceId),
    receipts: store.listCommandRequests(),
  });
  return {
    dataRoot,
    coreDb,
    actor,
    app,
    store,
    workspaceId,
    thread,
    request,
    submit,
    retained,
    entered,
    release,
    createResponses,
    toolResponse,
    original,
    serverPath,
    proposal,
  };
}

describe('Administration admitted Turn lifetime', () => {
  it.each([
    {
      label: 'parsed default profile',
      defaultProfile: true,
      deadlineMs: undefined,
      profileId: 'assistant-default',
      expectedDeadlineMs: 600_000,
    },
    {
      label: 'no-profile fallback',
      defaultProfile: false,
      deadlineMs: undefined,
      profileId: null,
      expectedDeadlineMs: 600_000,
    },
    {
      label: 'explicit short profile',
      defaultProfile: false,
      deadlineMs: 4_000,
      profileId: 'short-answer-test',
      expectedDeadlineMs: 4_000,
    },
  ])('retains the shared Assistant admission deadline for $label', async (options) => {
    const f = await fixture(options);
    const pending = f.submit();
    await admittedInference(f.entered.promise, pending);
    const admitted = f.retained().turns[0]!;
    f.release.resolve(answer());
    const response = await pending;
    const body = (await response.json()) as SubmitAdministrationConversationResponse;

    expect(response.status).toBe(200);
    expect(body, JSON.stringify(body)).toMatchObject({
      outcome: 'answered',
      turn: { status: 'completed' },
    });
    const expected = {
      roleId: 'assistant',
      profileId: options.profileId,
      limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: options.expectedDeadlineMs },
    };
    expect(admitted.status).toBe('running');
    expect(admitted.internalExecution).toMatchObject(expected);
    expect(body.turn.internalExecution).toMatchObject(expected);
    expect(f.store.getTurnById(body.turn.id).internalExecution).toMatchObject(expected);
    expect(f.createResponses).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'publishes exactly one review-only Policy candidate after client disconnect %s',
    async (disconnect) => {
      const f = await fixture();
      const channel = new AbortController();
      const first = f.submit(channel.signal);
      const inferenceSignal = await admittedInference(f.entered.promise, first);
      expect(f.retained().turns).toHaveLength(1);
      expect(f.retained().turns[0]?.status).toBe('running');
      const duplicate = f.submit();
      if (disconnect) channel.abort(new Error('Synthetic submitting connection closed.'));
      f.release.resolve(f.toolResponse);
      const [response, duplicateResponse] = await Promise.all([first, duplicate]);
      const body = (await response.json()) as SubmitAdministrationConversationResponse;
      const duplicateBody = await duplicateResponse.json();

      expect(response.status).toBe(200);
      expect(body, JSON.stringify(body)).toMatchObject({
        outcome: 'answered',
        turn: { status: 'completed', error: null },
      });
      expect(duplicateResponse.status).toBe(200);
      expect(duplicateBody).toEqual(body);
      expect(inferenceSignal.aborted).toBe(false);
      const artifacts = f.retained().artifacts;
      expect(artifacts).toHaveLength(1);
      const artifact = f.store.getArtifact(f.workspaceId, artifacts[0]!.id);
      expect(artifact).toMatchObject({
        version: 1,
        threadId: f.thread.id,
        turnId: body.turn.id,
        origin: {
          kind: 'turn-output',
          threadId: f.thread.id,
          turnId: body.turn.id,
          requestId: f.request.requestId,
        },
      });
      expect(artifact.content.format).toBe('json');
      if (artifact.content.format !== 'json') throw new Error('Expected immutable JSON candidate.');
      expect(artifact.contentDigest).toBe(
        `sha256:${createHash('sha256').update(artifact.content.body).digest('hex')}`
      );
      const candidateBody = JSON.parse(artifact.content.body);
      expect(candidateBody).toMatchObject({
        kind: 'administration-configuration-candidate',
        targetFamily: 'policy',
        targetId: 'server',
        expectedRevision: f.proposal.expectedRevision,
        before: { schemaVersion: 1, statements: [] },
        after: { schemaVersion: 1 },
        policyProposal: {
          proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
          validation: 'valid',
        },
      });
      const human = { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' };
      expect(candidateBody.after.statements).toEqual([
        { ...f.proposal.changes.proposed.statements[0]!, authoredAt: expect.any(String) },
        expect.objectContaining({
          kind: 'agent-principal',
          state: 'active',
          agentId: 'security-investigation',
          creator: human,
          author: human,
          authority: { kind: 'human', userId: human.id },
          responsibleHumanId: human.id,
          responsibility: human,
          lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
          scope: {
            subjects: [{ kind: 'agent', id: 'security-investigation' }],
            actions: [
              'administration.configuration.read',
              'administration.schema.read',
              'administration.configuration.propose',
              'worker-environment.list',
              'worker-environment.status',
              'nanohost.runtime-target',
            ],
            resources: [
              {
                kind: 'container',
                container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
              },
            ],
          },
        }),
        ...['owner-direct', 'workspace-members', 'agent-initiated'].map((id) =>
          expect.objectContaining({
            kind: 'permission',
            state: 'active',
            effect: 'allow',
            grant: { kind: 'ordinary' },
            author: human,
            authority: { kind: 'human', userId: human.id },
            lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
            scope: {
              subjects: [human],
              actions: ['workspace.configure'],
              resources: [
                {
                  kind: 'container',
                  container: { owner: { kind: 'server' }, kind: 'context-preset', id },
                },
              ],
            },
          })
        ),
      ]);
      expect(candidateBody.changes.proposed).toEqual(candidateBody.after);
      expect(candidateBody.policyProposal.proposed).toEqual(candidateBody.after);
      expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);
      expect(f.createResponses).toHaveBeenCalledTimes(2);
      expect(f.retained().items.filter((item) => item.type === 'assistant-message')).toHaveLength(
        1
      );
      expect(
        f
          .retained()
          .receipts.filter((receipt) => receipt.command === 'administration.configuration.apply')
      ).toHaveLength(0);
      const settled = f.retained();
      const replay = await f.submit();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(body);
      const conflict = await f.submit(
        undefined,
        'Different semantic input under the same request.'
      );
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
      expect(f.retained()).toEqual(settled);
      expect(f.createResponses).toHaveBeenCalledTimes(2);
    }
  );

  it('publishes and replays the public Policy refusal when the final answer is generic', async () => {
    const refusal = 'Policy authors cannot widen their own authority.';
    const generic = 'Read the current target and allowed schema before proposing again.';
    const f = await fixture({ answerText: generic, seedSelfProhibition: true });
    const pending = f.submit();
    await admittedInference(f.entered.promise, pending);
    f.release.resolve(f.toolResponse);
    const response = await pending;
    const body = (await response.json()) as SubmitAdministrationConversationResponse;

    expect(response.status).toBe(200);
    expect(body, JSON.stringify(body)).toMatchObject({
      outcome: 'answered',
      turn: { status: 'completed', error: null },
    });
    expect(f.createResponses).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.createResponses.mock.calls[1]?.[1])).toContain(refusal);
    if (body.item.type !== 'assistant-message') throw new Error('Expected an assistant message.');
    expect(body.item.text).toContain(refusal);
    expect(body.item.text).toContain(generic);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);

    const replay = await f.submit();
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as SubmitAdministrationConversationResponse;
    expect(replayBody).toEqual(body);
    if (replayBody.item.type !== 'assistant-message')
      throw new Error('Expected a replayed assistant message.');
    expect(replayBody.item.text).toContain(refusal);
    expect(f.createResponses).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2] as const)(
    'turn.interrupt stops admitted inference %s and fences its late result',
    async (blockedCall) => {
      const f = await fixture({ blockedCall });
      const pending = f.submit();
      const inferenceSignal = await admittedInference(f.entered.promise, pending);
      const turn = f.retained().turns[0]!;
      expect(turn.status).toBe('running');
      expect(f.retained().artifacts).toHaveLength(blockedCall - 1);
      const interruptRequest = {
        workspaceId: f.workspaceId,
        threadId: f.thread.id,
        turnId: turn.id,
        requestId: randomUUID(),
      };
      const interrupt = () =>
        f.app.request(
          ...operationRequest('turn.interrupt', interruptRequest, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(interruptRequest),
          })
        );
      const stopped = await interrupt();
      const stoppedBody = await stopped.json();
      const statusAtStop = f.store.getTurnById(turn.id).status;
      const abortedAtStop = inferenceSignal.aborted;
      f.release.resolve(blockedCall === 1 ? f.toolResponse : answer());
      await pending;
      await setImmediate();

      expect(stopped.status, JSON.stringify(stoppedBody)).toBe(200);
      expect(stoppedBody).toMatchObject({ id: turn.id, status: 'interrupted' });
      expect(statusAtStop).toBe('interrupted');
      expect(abortedAtStop).toBe(true);
      expect(f.store.getTurnById(turn.id).status).toBe('interrupted');
      expect(f.retained().artifacts).toHaveLength(blockedCall - 1);
      expect(f.retained().items.filter((item) => item.type === 'assistant-message')).toHaveLength(
        0
      );
      expect(f.createResponses).toHaveBeenCalledTimes(blockedCall);
      expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);
      const settled = f.retained();
      const replay = await interrupt();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(stoppedBody);
      expect((await f.submit()).status).toBe(200);
      expect(f.retained()).toEqual(settled);
      expect(f.createResponses).toHaveBeenCalledTimes(blockedCall);
    }
  );

  it('reports a stalled ordinary answer as an answer deadline, not continuation summary failure', async () => {
    // Retained local timing showed preparation can take over 1 second before model admission.
    const f = await fixture({ deadlineMs: 4_000 });
    const pending = f.submit();
    await admittedInference(f.entered.promise, pending);
    const response = await pending;
    const body = (await response.json()) as SubmitAdministrationConversationResponse;
    const beforeLateResult = f.retained();
    f.release.resolve(f.toolResponse);
    await setImmediate();

    expect(response.status).toBe(200);
    expect(body, JSON.stringify(body)).toMatchObject({
      outcome: 'refused',
      turn: { status: 'failed', error: { code: 'internal_agent_deadline_limit' } },
    });
    expect(body.explanation).not.toMatch(/summary|continuation/i);
    expect(body.turn.error?.message).not.toMatch(/summary|continuation/i);
    expect(body.item).toMatchObject({ type: 'status', summary: body.explanation });
    expect(body.turn.internalExecution).toMatchObject({
      profileId: 'short-answer-test',
      limits: { deadlineMs: 4_000 },
    });
    expect(
      f
        .retained()
        .items.filter(
          (item) => item.type === 'context-summary' || item.type === 'assistant-message'
        )
    ).toHaveLength(0);
    expect(f.retained().artifacts).toHaveLength(0);
    expect(f.retained()).toEqual(beforeLateResult);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);
    const replay = await f.submit();
    expect(await replay.json()).toEqual(body);
    expect(f.createResponses).toHaveBeenCalledOnce();
  });
});

// FUTURE-only: do not collect until the real N3 security/threads module is landed.
// Append to existing administration-lifetime.test.ts after exposing existing coreDb and actor.
// No caller generation, guessed destination id, selector callback or ready-row fixture.
describe('E7 actual Administration entry classification', () => {
  it.each(['registered', 'lookalike'] as const)(
    'uses genuine destination classification for a %s private Thread',
    async (kind) => {
      const { SecurityTriggerStore } = await import('../security/trigger.js');
      const { prepareSecurityThread, selectSecurityThread } = await import(
        '../security/threads.js'
      );
      const f = await fixture();
      const trigger = new SecurityTriggerStore(f.coreDb);
      await expect(trigger.enable(f.actor)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(trigger.stop(f.actor)).rejects.toMatchObject({ code: 'forbidden' });
      expect(await trigger.readAlarms()).toEqual([]);
      await expect(
        prepareSecurityThread({
          coreDb: f.coreDb,
          store: f.store,
          requestId: 'request',
        })
      ).rejects.toMatchObject({ code: 'forbidden' });
      let threadId = f.thread.id;
      if (kind === 'lookalike') {
        const ordinary = await f.store.createThread(
          f.workspaceId,
          f.thread.name,
          undefined,
          'administration',
          { visibility: 'private', privateOwnerUserId: f.actor.userId }
        );
        threadId = ordinary.id;
      }
      expect(
        await selectSecurityThread({
          coreDb: f.coreDb,
          store: f.store,
          workspaceId: f.workspaceId,
          threadId,
        })
      ).toBeNull();
      const requestId = randomUUID();
      const [path, init] = operationRequest(
        'administration.conversation-submit',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, threadId, input: f.request.input }),
        }
      );
      const pending = f.app.request(path, init);
      try {
        await admittedInference(f.entered.promise, pending);
        f.release.resolve(f.toolResponse);
        const response = await pending;
        expect(response.status).toBe(200);
        const body = (await response.json()) as SubmitAdministrationConversationResponse;
        expect(body.outcome).toBe('answered');
        const turn = f.store.getTurn(f.workspaceId, threadId, body.turn.id);
        expect(turn).toMatchObject({
          agentId: 'assistant',
          triggerActor: { kind: 'user', id: f.actor.userId },
          status: 'completed',
        });
        // The actual provider request must retain all nine Tools in both entry modes.
        const supplied = f.createResponses.mock.calls[0]![1].tools!;
        expect(supplied.map((tool) => ('name' in tool ? tool.name : null)).sort()).toEqual(
          [
            'administration_configuration_read',
            'administration_schema_read',
            'administration_configuration_propose',
            'administration_configuration_dispatch',
            'worker-environment_list',
            'worker-environment_status',
            'worker-environment_prepare',
            'worker-environment_recover',
            'nanohost_runtime-target',
          ].sort()
        );
        const candidates = f.store
          .listArtifacts(f.workspaceId)
          .filter(
            (artifact) =>
              artifact.origin.kind === 'turn-output' && artifact.origin.turnId === turn.id
          );
        expect(candidates).toHaveLength(1);
        expect(candidates[0]!.origin).toMatchObject({
          kind: 'turn-output',
          threadId,
          turnId: turn.id,
          requestId,
        });
        expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);
      } finally {
        f.release.resolve(answer());
        await pending.catch(() => undefined);
      }
    }
  );

  it('S4P W4 — reruns S1 HP19 Boot sweep on an orphaned private Administration Turn, preserves sibling Thread, and accepts a fresh request on the same Administration Thread', async () => {
    const { recoverWorkspaceAssistantTurns } = await import('../mode-entry-routes.js');
    const f = await fixture();
    const siblingThread = await f.store.createThread(
      f.workspaceId,
      'Unaffected sibling Thread',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: f.actor.userId }
    );
    const orphan = await f.store.createTurn(
      f.workspaceId,
      f.thread.id,
      'Orphaned administration check before crash.',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant', status: 'running' }
    );
    await recoverWorkspaceAssistantTurns(f.store);

    expect(f.store.getTurn(f.workspaceId, f.thread.id, orphan.id)).toMatchObject({
      id: orphan.id,
      status: 'interrupted',
      error: { code: 'recovery_required' },
    });
    expect(
      f.store.getTurnEvents(orphan.id).filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);
    expect(f.store.getThread(f.workspaceId, siblingThread.id).name).toBe(
      'Unaffected sibling Thread'
    );

    // A fresh request on the same Administration Thread must now succeed cleanly.
    const freshRequestId = randomUUID();
    const [path, init] = operationRequest(
      'administration.conversation-submit',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: freshRequestId,
          threadId: f.thread.id,
          input: 'Fresh administration request after HP19 recovery.',
        }),
      }
    );
    const pending = f.app.request(path, init);
    try {
      await admittedInference(f.entered.promise, pending);
      f.release.resolve(answer('Fresh administration reply after HP19.'));
      const response = await pending;
      expect(response.status).toBe(200);
      const body = (await response.json()) as SubmitAdministrationConversationResponse;
      expect(body.turn.id).not.toBe(orphan.id);
      expect(body.turn.status).toBe('completed');
    } finally {
      f.release.resolve(answer());
      await pending.catch(() => undefined);
    }
  });
});

// Append to existing administration-lifetime.test.ts; genuine N3 source and actual recorded model loop.
// FUTURE/NEW-only: publication must be landed; no absent-module OLD claim.
it('E8 keeps person-only report preparation outside the actual Administration model Tools', async () => {
  const { SecurityTriggerStore } = await import('../security/trigger.js');
  const { publishSecurityAlarm } = await import('../security/publication.js');
  const f = await fixture();
  const trigger = new SecurityTriggerStore(f.coreDb);
  await expect(trigger.enable(f.actor)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(trigger.stop(f.actor)).rejects.toMatchObject({ code: 'forbidden' });
  expect(await trigger.readAlarms()).toEqual([]);
  await expect(
    publishSecurityAlarm({
      coreDb: f.coreDb,
      store: f.store,
      requestId: 'request',
    })
  ).rejects.toMatchObject({ code: 'forbidden' });
  const before = f.store.listArtifacts(f.workspaceId);
  const threadIds = f.store
    .listThreads(f.workspaceId)
    .map((thread) => thread.id)
    .sort();
  const [path, init] = operationRequest(
    'administration.conversation-submit',
    {},
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        threadId: f.thread.id,
        input: 'Read the report. Do not start work or publish anything.',
      }),
    }
  );
  const pending = f.app.request(path, init);
  try {
    await admittedInference(f.entered.promise, pending);
    const tools = f.createResponses.mock.calls[0]![1].tools!;
    expect(tools).toHaveLength(9);
    expect(
      tools.some((tool) => 'name' in tool && tool.name === 'administration_report-prepare')
    ).toBe(false);
    f.release.resolve({
      id: 'recorded_unadmitted_report_call',
      object: 'response',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          call_id: 'report_call',
          name: 'administration_report-prepare',
          arguments: JSON.stringify({
            requestId: randomUUID(),
            threadId: f.thread.id,
            sourceRequestId: randomUUID(),
            route: 'managed-issue',
            description: 'Publish without a person.',
          }),
        },
      ],
    });
    const response = await pending;
    expect(response.status).toBe(200);
    const body = (await response.json()) as SubmitAdministrationConversationResponse;
    expect(body.outcome).not.toBe('task-handoff');
    expect(f.store.listArtifacts(f.workspaceId)).toEqual(before);
    expect(
      f.store
        .listThreads(f.workspaceId)
        .map((thread) => thread.id)
        .sort()
    ).toEqual(threadIds);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(f.original);
  } finally {
    f.release.resolve(answer());
    await pending.catch(() => undefined);
  }
});

const administrationCrashProducer = String.raw`
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { createRuntimeConfigManager } from './src/config/runtime-config.ts';
import { RuntimeConfigFileService } from './src/config/runtime-config-files.ts';
import { FsStore, quickChatWorkspaceIdForUser } from './src/lib/store.ts';
import { createConversationService } from './src/mode-entry-routes.ts';
import { registerOperationJsonRoutes } from './src/operation-json-routes.ts';
import { openCoreDb, openWorkspaceDb } from './src/storage/db.ts';
import { applyScopedMigrations } from './src/storage/migrate.ts';
import { operationRequest } from './src/test-support/operation-request.ts';

const { cut, dataRoot, actor, workspaceId, threadId, requestId, proposal } =
  JSON.parse(readFileSync(0, 'utf8'));
const coreDb = openCoreDb(dataRoot);
const store = new FsStore({ dataRoot });
const manager = createRuntimeConfigManager({ dataRoot });
const files = new RuntimeConfigFileService({
  dataRoot,
  userId: actor.userId,
  workspaceIds: [workspaceId],
  runtimeConfigManager: manager,
  readRuntimeConfigStatus: () => manager.status(),
});
let providerCalls = 0;
let toolCalls = 0;
let currentTurnId = null;

const stop = (boundary, turnId = currentTurnId) =>
  new Promise((resolve) =>
    process.stdout.write(
      JSON.stringify({ boundary, turnId, providerCalls, toolCalls }) + '\n',
      resolve
    )
  ).then(() => process.exit(23));

const originalCreateTurn = store.createTurn.bind(store);
store.createTurn = async (...args) => {
  if (cut === 'before-turn-creation') await stop(cut, null);
  const created = await originalCreateTurn(...args);
  currentTurnId = created.id;
  if (cut === 'after-turn-before-user-item') await stop(cut, created.id);
  return created;
};

const originalCreateArtifact = store.createArtifact.bind(store);
store.createArtifact = async (...args) => {
  toolCalls += 1;
  return originalCreateArtifact(...args);
};

const originalCreateItem = store.createItem.bind(store);
store.createItem = async (...args) => {
  const created = await originalCreateItem(...args);
  if (cut === 'after-answer-item-before-terminal' && created.type === 'assistant-message') {
    await stop(cut, created.turnId);
  }
  return created;
};

const originalPublishSettled = store.publishSettledTurnItem.bind(store);
store.publishSettledTurnItem = async (...args) => {
  const published = await originalPublishSettled(...args);
  if (cut === 'after-refusal-item-before-terminal' && published.type === 'status') {
    await stop(cut, published.turnId);
  }
  return published;
};

const originalCompleteTurn = store.completeTurn.bind(store);
store.completeTurn = async (...args) => {
  const completed = await originalCompleteTurn(...args);
  if (cut === 'after-terminal-commit-before-reply') await stop(cut, completed.id);
  return completed;
};

const createResponses = async () => {
  providerCalls += 1;
  if (cut === 'during-loop-after-counted-tool') {
    if (providerCalls === 1) {
      return {
        id: 'synthetic_administration_proposal',
        object: 'response',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            call_id: 'policy_candidate',
            name: 'administration_configuration_propose',
            arguments: JSON.stringify(proposal),
          },
        ],
      };
    }
    await stop(cut, currentTurnId);
  }
  if (cut === 'after-refusal-item-before-terminal') {
    return {
      id: 'synthetic_administration_empty',
      object: 'response',
      status: 'completed',
      output: [],
    };
  }
  return {
    id: 'synthetic_administration_answer',
    object: 'response',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Administration completed before reply loss.' }],
      },
    ],
  };
};

const resolveGatewayProvider = () => ({
  id: 'synthetic',
  kind: 'custom',
  displayName: 'Synthetic transport',
  baseUrl: 'https://provider.invalid/v1',
  models: ['model'],
  modelMetadata: {
    model: {
      family: 'test',
      limit: { context: 500_000, output: 30_000 },
      modalities: { input: ['text'], output: ['text'] },
      tool_call: true,
    },
  },
  adapterId: 'synthetic',
  apiKey: 'unused-synthetic-fixture',
  requiresApiKey: false,
  gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
});
const inflightCommands = new WeakMap();
const repositoryWorkspaceDb = (id) => {
  const db = openWorkspaceDb(dataRoot, id);
  applyScopedMigrations(db);
  return db;
};
const unexpected = () => {
  throw new Error('Unexpected Worker effect domain in Administration crash producer.');
};
const conversationService = createConversationService({
  coreDb,
  inflightCommands,
  llmGatewayDispatcher: { createResponses, createChatCompletion: unexpected },
  repositoryWorkspaceDb,
  resolveGatewayProvider,
  runtimeConfig: () => manager.current(),
  runtimeConfigManager: manager,
  startModeWorkerTurn: unexpected,
  workerCoordinatorCandidates: unexpected,
});
const app = new Hono();
app.use('*', async (context, next) => {
  context.set('actor', actor);
  await next();
});
registerOperationJsonRoutes({
  app,
  coreDb,
  store,
  requestStore: () => store,
  inflightCommands,
  repositoryWorkspaceDb,
  conversationService,
  administrationServices: {
    coreDb,
    environmentToolsForTurn: () =>
      ['list', 'status', 'prepare', 'recover'].map((operation) => ({
        name: 'worker-environment.' + operation,
        description: 'Unavailable Worker environment effect domain.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: unexpected,
      })),
    inflightCommands,
    llmGatewayDispatcher: { createResponses },
    mode: 'server',
    quickChatWorkspaceIdForUser,
    runtimeConfigFiles: () => files,
    reloadRuntimeConfig: unexpected,
    resolveGatewayProvider,
    runtimeConfig: () => manager.current(),
  },
});

const [path, init] = operationRequest(
  'administration.conversation-submit',
  {},
  {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId,
      threadId,
      input: 'Prepare the inactive Policy candidate. Do not apply it.',
    }),
  }
);
await app.request(new Request(new URL(path, 'http://localhost'), init));
throw new Error('Producer returned without hitting cut ' + cut);
`;

type AdministrationCrashCut =
  | 'before-turn-creation'
  | 'after-turn-before-user-item'
  | 'during-loop-after-counted-tool'
  | 'after-answer-item-before-terminal'
  | 'after-refusal-item-before-terminal'
  | 'after-terminal-commit-before-reply';

/** Reopens one stopped Administration root with fresh Core, Store, and counted provider/tool spies. */
async function reopenAdministrationRoot(dataRoot: string, actor: Actor, workspaceId: string) {
  const coreDb = openCoreDb(dataRoot);
  cleanup.push(() => {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
  });
  const manager = createRuntimeConfigManager({ dataRoot });
  const serverWork = await openTestServerWork(coreDb, manager);
  cleanup.push(retainTestServerWorkReader(serverWork.reader));
  const store = serverWork.store;
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId: actor.userId,
    workspaceIds: [workspaceId],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  let toolExecutions = 0;
  const originalCreateArtifact = store.createArtifact.bind(store);
  vi.spyOn(store, 'createArtifact').mockImplementation(async (...args) => {
    toolExecutions += 1;
    return originalCreateArtifact(...args);
  });
  const createResponses = vi.fn<LLMGatewayProviderDispatcher['createResponses']>(async () =>
    answer('Fresh request answered after recovery.')
  );
  const resolveGatewayProvider = (): ResolvedLLMProviderConfig => ({
    id: 'synthetic',
    kind: 'custom',
    displayName: 'Synthetic transport',
    baseUrl: 'https://provider.invalid/v1',
    models: ['model'],
    modelMetadata: {
      model: {
        family: 'test',
        limit: { context: 500_000, output: 30_000 },
        modalities: { input: ['text'], output: ['text'] },
        tool_call: true,
      },
    },
    adapterId: 'synthetic',
    apiKey: 'unused-synthetic-fixture',
    requiresApiKey: false,
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
  });
  const inflightCommands = new WeakMap();
  const openedWorkspaceDbs: ReturnType<typeof openWorkspaceDb>[] = [];
  cleanup.push(() => {
    for (const db of openedWorkspaceDbs) if (db.sqlite.open) db.sqlite.close();
  });
  const repositoryWorkspaceDb = (id: string) => {
    const db = openWorkspaceDb(dataRoot, id);
    openedWorkspaceDbs.push(db);
    applyScopedMigrations(db);
    return db;
  };
  const unexpected = () => {
    throw new Error('Unexpected Worker effect domain in reopened Administration root.');
  };
  const conversationService = createConversationService({
    coreDb,
    inflightCommands,
    llmGatewayDispatcher: { createResponses, createChatCompletion: unexpected },
    repositoryWorkspaceDb,
    resolveGatewayProvider,
    runtimeConfig: () => manager.current(),
    runtimeConfigManager: manager,
    startModeWorkerTurn: unexpected,
    workerCoordinatorCandidates: unexpected,
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', actor);
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb,
    store,
    requestStore: () => store,
    inflightCommands,
    repositoryWorkspaceDb,
    conversationService,
    administrationServices: {
      coreDb,
      environmentToolsForTurn: () =>
        ['list', 'status', 'prepare', 'recover'].map((operation) => ({
          name: `worker-environment.${operation}`,
          description: 'Unavailable Worker environment effect domain.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: () => {
            toolExecutions += 1;
            throw new Error('Unexpected environment Tool call.');
          },
        })) as unknown as AdministrationEnvironmentTools,
      inflightCommands,
      llmGatewayDispatcher: { createResponses },
      mode: 'server',
      quickChatWorkspaceIdForUser,
      runtimeConfigFiles: () => files,
      reloadRuntimeConfig: unexpected,
      resolveGatewayProvider,
      runtimeConfig: () => manager.current(),
    },
  });
  const submit = (requestId: string, threadId: string, inputText: string) => {
    const [path, init] = operationRequest(
      'administration.conversation-submit',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, threadId, input: inputText }),
      }
    );
    return app.request(new Request(new URL(path, 'http://localhost'), init));
  };
  return {
    coreDb,
    store,
    app,
    submit,
    createResponses,
    get toolExecutions() {
      return toolExecutions;
    },
    retained: (threadId: string) => ({
      turns: store.listThreadTurns(workspaceId, threadId),
      items: store.listThreadItems(workspaceId, threadId),
      artifacts: store.listArtifacts(workspaceId),
      receipts: store.listCommandRequests(),
    }),
  };
}

/** Runs the rooted Administration submit route in a child process and stops at the named cut. */
async function runStoppedAdministrationCut(cut: AdministrationCrashCut) {
  const f = await fixture();
  const { dataRoot, actor, workspaceId, thread, request, proposal } = f;
  await shutdownTestStoreWorker();
  f.coreDb.sqlite.close();
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', administrationCrashProducer],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 60_000,
      input: JSON.stringify({
        cut,
        dataRoot,
        actor,
        workspaceId,
        threadId: thread.id,
        requestId: request.requestId,
        proposal,
      }),
    }
  );
  expect(child.status, child.stderr).toBe(23);
  const stoppedLine = child.stdout
    .trim()
    .split('\n')
    .find((line) => line.startsWith(`{"boundary":"${cut}",`));
  expect(stoppedLine, child.stdout).toBeDefined();
  const stopped = JSON.parse(stoppedLine!) as {
    boundary: AdministrationCrashCut;
    turnId: string | null;
    providerCalls: number;
    toolCalls: number;
  };
  return {
    dataRoot,
    actor,
    workspaceId,
    threadId: thread.id,
    requestId: request.requestId,
    input: request.input,
    stopped,
  };
}

describe('HP19 orphaned Administration conversation recovery', () => {
  it('leaves no orphan when stopped before Turn creation and serves the original Thread on reopen', async () => {
    const cut = await runStoppedAdministrationCut('before-turn-creation');
    expect(cut.stopped).toMatchObject({ turnId: null, providerCalls: 0, toolCalls: 0 });
    const reopened = await reopenAdministrationRoot(cut.dataRoot, cut.actor, cut.workspaceId);
    expect(reopened.retained(cut.threadId).turns).toEqual([]);

    await recoverWorkspaceAssistantTurns(reopened.store);
    expect(reopened.retained(cut.threadId).turns).toEqual([]);
    expect(reopened.createResponses).not.toHaveBeenCalled();
    expect(reopened.toolExecutions).toBe(0);

    const freshResponse = await reopened.submit(cut.requestId, cut.threadId, cut.input);
    expect(freshResponse.status).toBe(200);
    const body = (await freshResponse.json()) as SubmitAdministrationConversationResponse;
    expect(body, JSON.stringify(body)).toMatchObject({
      outcome: 'answered',
      turn: { status: 'completed' },
    });
    expect(reopened.createResponses).toHaveBeenCalledTimes(1);
  }, 90_000);

  for (const {
    cut,
    expectedProviderCalls,
    expectedToolCalls,
    expectedItems,
    expectedArtifacts,
  } of [
    {
      cut: 'after-turn-before-user-item',
      expectedProviderCalls: 0,
      expectedToolCalls: 0,
      expectedItems: 0,
      expectedArtifacts: 0,
    },
    {
      cut: 'during-loop-after-counted-tool',
      expectedProviderCalls: 2,
      expectedToolCalls: 1,
      expectedItems: 2,
      expectedArtifacts: 1,
    },
    {
      cut: 'after-answer-item-before-terminal',
      expectedProviderCalls: 1,
      expectedToolCalls: 0,
      expectedItems: 2,
      expectedArtifacts: 0,
    },
    {
      cut: 'after-refusal-item-before-terminal',
      expectedProviderCalls: 1,
      expectedToolCalls: 0,
      expectedItems: 2,
      expectedArtifacts: 0,
    },
  ] as const) {
    it(`interrupts an orphaned Administration Turn stopped at ${cut} without repeating effects and unblocks the Thread`, async () => {
      const crashed = await runStoppedAdministrationCut(cut);
      expect(crashed.stopped.providerCalls).toBe(expectedProviderCalls);
      expect(crashed.stopped.toolCalls).toBe(expectedToolCalls);
      const turnId = crashed.stopped.turnId!;
      expect(turnId).toEqual(expect.any(String));

      const reopened = await reopenAdministrationRoot(
        crashed.dataRoot,
        crashed.actor,
        crashed.workspaceId
      );
      const beforeBoot = reopened.retained(crashed.threadId);
      expect(beforeBoot.turns).toMatchObject([{ id: turnId, status: 'running' }]);
      expect(beforeBoot.items).toHaveLength(expectedItems);
      expect(beforeBoot.artifacts).toHaveLength(expectedArtifacts);

      await recoverWorkspaceAssistantTurns(reopened.store);

      expect(reopened.createResponses).not.toHaveBeenCalled();
      expect(reopened.toolExecutions).toBe(0);
      const interrupted = reopened.store.getTurn(crashed.workspaceId, crashed.threadId, turnId);
      expect(interrupted).toMatchObject({
        id: turnId,
        status: 'interrupted',
        error: { code: 'recovery_required' },
      });
      const terminalEvents = reopened.store
        .getTurnEvents(turnId)
        .filter((event) => event.event === 'turn.completed');
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0]!.data).toMatchObject({
        type: 'turn-completed',
        stopReason: 'aborted',
        turn: { id: turnId, status: 'interrupted' },
      });
      expect(reopened.retained(crashed.threadId).items).toEqual(beforeBoot.items);
      expect(reopened.retained(crashed.threadId).artifacts).toEqual(beforeBoot.artifacts);

      // Old-key replay returns 409 recovery_required without minting a receipt or rerunning Tools.
      const oldReplay = await reopened.submit(crashed.requestId, crashed.threadId, crashed.input);
      expect(oldReplay.status).toBe(409);
      expect(await oldReplay.json()).toMatchObject({ code: 'recovery_required' });
      expect(
        reopened
          .retained(crashed.threadId)
          .receipts.filter((receipt) => receipt.requestId === crashed.requestId)
      ).toHaveLength(0);
      expect(reopened.createResponses).not.toHaveBeenCalled();
      expect(reopened.toolExecutions).toBe(0);
      expect(reopened.retained(crashed.threadId).items).toEqual(beforeBoot.items);
      expect(reopened.retained(crashed.threadId).artifacts).toEqual(beforeBoot.artifacts);

      // A fresh authorized request on the same Thread creates and completes its own Turn.
      const freshKey = randomUUID();
      const freshResponse = await reopened.submit(
        freshKey,
        crashed.threadId,
        'Continue Administration after recovery.'
      );
      expect(freshResponse.status).toBe(200);
      const freshBody = (await freshResponse.json()) as SubmitAdministrationConversationResponse;
      expect(freshBody, JSON.stringify(freshBody)).toMatchObject({
        outcome: 'answered',
        turn: { threadId: crashed.threadId, status: 'completed' },
      });
      expect(freshBody.turn.id).not.toBe(turnId);
      expect(reopened.createResponses).toHaveBeenCalledTimes(1);
      expect(reopened.toolExecutions).toBe(0);

      // A repeated startup scan skips already sealed Turns.
      const decidedTurn = reopened.store.getTurn(crashed.workspaceId, crashed.threadId, turnId);
      await recoverWorkspaceAssistantTurns(reopened.store);
      expect(reopened.store.getTurn(crashed.workspaceId, crashed.threadId, turnId)).toEqual(
        decidedTurn
      );
      expect(
        reopened.store.getTurnEvents(turnId).filter((event) => event.event === 'turn.completed')
      ).toHaveLength(1);
    }, 90_000);
  }

  it('preserves the original terminal tuple and replays the receipt when stopped after terminal commit before reply', async () => {
    const crashed = await runStoppedAdministrationCut('after-terminal-commit-before-reply');
    expect(crashed.stopped).toMatchObject({ providerCalls: 1, toolCalls: 0 });
    const turnId = crashed.stopped.turnId!;

    const reopened = await reopenAdministrationRoot(
      crashed.dataRoot,
      crashed.actor,
      crashed.workspaceId
    );
    const beforeBoot = reopened.retained(crashed.threadId);
    expect(beforeBoot.turns).toMatchObject([{ id: turnId, status: 'completed' }]);
    const beforeTerminalEvents = reopened.store
      .getTurnEvents(turnId)
      .filter((event) => event.event === 'turn.completed');
    expect(beforeTerminalEvents).toHaveLength(1);

    await recoverWorkspaceAssistantTurns(reopened.store);

    expect(reopened.store.getTurn(crashed.workspaceId, crashed.threadId, turnId)).toEqual(
      beforeBoot.turns[0]
    );
    expect(
      reopened.store.getTurnEvents(turnId).filter((event) => event.event === 'turn.completed')
    ).toEqual(beforeTerminalEvents);
    expect(reopened.retained(crashed.threadId).items).toEqual(beforeBoot.items);
    expect(reopened.createResponses).not.toHaveBeenCalled();

    const replay = await reopened.submit(crashed.requestId, crashed.threadId, crashed.input);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      outcome: 'answered',
      turn: { id: turnId, status: 'completed' },
    });
    expect(reopened.createResponses).not.toHaveBeenCalled();
    expect(reopened.toolExecutions).toBe(0);
    expect(reopened.retained(crashed.threadId).items).toEqual(beforeBoot.items);

    const freshResponse = await reopened.submit(
      randomUUID(),
      crashed.threadId,
      'Submit a second Administration request.'
    );
    expect(freshResponse.status).toBe(200);
    const freshBody = (await freshResponse.json()) as SubmitAdministrationConversationResponse;
    expect(freshBody, JSON.stringify(freshBody)).toMatchObject({
      outcome: 'answered',
      turn: { threadId: crashed.threadId, status: 'completed' },
    });
    expect(reopened.createResponses).toHaveBeenCalledTimes(1);
  }, 90_000);

  it('resumes the Boot sweep after stopping between two Administration Turn commits without rewriting the sealed Turn', async () => {
    const f = await fixture();
    const secondThread = await f.store.createThread(
      f.workspaceId,
      'Second Administration',
      undefined,
      'administration',
      { visibility: 'private', privateOwnerUserId: f.actor.userId }
    );
    const firstTurn = await f.store.createTurn(
      f.workspaceId,
      f.thread.id,
      'First Administration request',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant' }
    );
    const secondTurn = await f.store.createTurn(
      f.workspaceId,
      secondThread.id,
      'Second Administration request',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant' }
    );
    await shutdownTestStoreWorker();
    f.coreDb.sqlite.close();

    const firstBoot = await reopenAdministrationRoot(f.dataRoot, f.actor, f.workspaceId);
    const completeWorkspaceTurn = firstBoot.store.completeWorkspaceTurn.bind(firstBoot.store);
    let completedCount = 0;
    const stopAfterFirst = vi
      .spyOn(firstBoot.store, 'completeWorkspaceTurn')
      .mockImplementation(async (...args) => {
        if (completedCount >= 1) {
          throw new ControlStoreWorkerError('unavailable', 'unknown');
        }
        completedCount += 1;
        return completeWorkspaceTurn(...args);
      });

    await expect(recoverWorkspaceAssistantTurns(firstBoot.store)).rejects.toBeInstanceOf(
      ControlStoreWorkerError
    );
    expect(completedCount).toBe(1);
    stopAfterFirst.mockRestore();
    expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(true);

    const statusesAfterInterruptedSweep = [firstTurn.id, secondTurn.id].map(
      (id) => firstBoot.store.getTurnById(id).status
    );
    expect(statusesAfterInterruptedSweep.sort()).toEqual(['interrupted', 'running']);
    const sealedId = [firstTurn.id, secondTurn.id].find(
      (id) => firstBoot.store.getTurnById(id).status === 'interrupted'
    )!;
    const remainingId = sealedId === firstTurn.id ? secondTurn.id : firstTurn.id;
    const sealedSnapshot = firstBoot.store.getTurnById(sealedId);
    const sealedEvents = firstBoot.store
      .getTurnEvents(sealedId)
      .filter((event) => event.event === 'turn.completed');
    expect(sealedEvents).toHaveLength(1);

    await shutdownTestStoreWorker();
    firstBoot.coreDb.sqlite.close();

    const secondBoot = await reopenAdministrationRoot(f.dataRoot, f.actor, f.workspaceId);
    await recoverWorkspaceAssistantTurns(secondBoot.store);

    expect(secondBoot.store.getTurnById(sealedId)).toEqual(sealedSnapshot);
    expect(
      secondBoot.store.getTurnEvents(sealedId).filter((event) => event.event === 'turn.completed')
    ).toEqual(sealedEvents);
    expect(secondBoot.store.getTurnById(remainingId)).toMatchObject({
      id: remainingId,
      status: 'interrupted',
      error: { code: 'recovery_required' },
    });
    expect(
      secondBoot.store
        .getTurnEvents(remainingId)
        .filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);

    for (const targetThreadId of [f.thread.id, secondThread.id]) {
      const response = await secondBoot.submit(
        randomUUID(),
        targetThreadId,
        'Fresh Administration request after resumed sweep.'
      );
      expect(response.status).toBe(200);
    }
  });

  it('publishes interrupted with observation_limit_reached when the orphaned Administration Turn has a retained observation cutoff', async () => {
    const crashed = await runStoppedAdministrationCut('during-loop-after-counted-tool');
    const turnId = crashed.stopped.turnId!;
    const workspaceDb = openWorkspaceDb(crashed.dataRoot, crashed.workspaceId);
    applyScopedMigrations(workspaceDb);
    try {
      await expect(
        appendWorkObservation(workspaceDb, {
          threadId: crashed.threadId,
          turnId,
          bodies: [],
          observation: {
            id: randomUUID(),
            corr: 'c'.repeat(61_440),
            ts: '2026-10-18T00:00:01.000Z',
            type: 'model.observed',
            obs: 'llm-gateway',
            payload: {
              attempt: 0,
              runtimeOriginRef: null,
              content: { state: 'off' },
              direction: 'request',
              event: 'request',
              providerRef: 'synthetic',
              model: 'model',
              systemPromptDigest: `sha256:${'a'.repeat(64)}`,
              sampling: {
                temperature: null,
                topP: null,
                maxOutputTokens: null,
                reasoningEffort: null,
                reasoningSummary: null,
                reasoningContext: null,
              },
            },
          },
        })
      ).rejects.toBeInstanceOf(ObservationCollectionStoppedError);
    } finally {
      await shutdownTestStoreWorker();
      workspaceDb.sqlite.close();
    }

    const reopened = await reopenAdministrationRoot(
      crashed.dataRoot,
      crashed.actor,
      crashed.workspaceId
    );
    await recoverWorkspaceAssistantTurns(reopened.store);

    expect(reopened.store.getTurn(crashed.workspaceId, crashed.threadId, turnId)).toMatchObject({
      id: turnId,
      status: 'interrupted',
      error: { code: 'observation_limit_reached' },
    });
    expect(
      reopened.store.getTurnEvents(turnId).filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);
    expect(reopened.createResponses).not.toHaveBeenCalled();

    const oldReplay = await reopened.submit(crashed.requestId, crashed.threadId, crashed.input);
    expect(oldReplay.status).toBe(409);
    expect(await oldReplay.json()).toMatchObject({ code: 'recovery_required' });
    expect(reopened.createResponses).not.toHaveBeenCalled();

    const freshResponse = await reopened.submit(
      randomUUID(),
      crashed.threadId,
      'Continue after cutoff interruption.'
    );
    expect(freshResponse.status).toBe(200);
    expect(reopened.createResponses).toHaveBeenCalledTimes(1);
  }, 90_000);

  it('interrupts both Quick Chat conversation and private Administration Assistant orphans while leaving other Turn owners untouched', async () => {
    const f = await fixture();
    const conversationThread = await f.store.createThread(f.workspaceId, 'Quick Chat conversation');
    const quickChatOrphan = await f.store.createTurn(
      f.workspaceId,
      conversationThread.id,
      'Quick Chat prompt',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: QUICK_CHAT_AGENT_ID }
    );
    const adminOrphan = await f.store.createTurn(
      f.workspaceId,
      f.thread.id,
      'Administration prompt',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant' }
    );

    const prepareThread = await f.store.createThread(
      f.workspaceId,
      'Environment prepare owner',
      undefined,
      'administration',
      { visibility: 'private', privateOwnerUserId: f.actor.userId }
    );
    const prepareTurn = await f.store.createTurn(
      f.workspaceId,
      prepareThread.id,
      'Prepare Worker environment',
      { kind: 'user', id: f.actor.userId },
      null
    );

    await shutdownTestStoreWorker();
    f.coreDb.sqlite.close();

    const reopened = await reopenAdministrationRoot(f.dataRoot, f.actor, f.workspaceId);
    await recoverWorkspaceAssistantTurns(reopened.store);

    expect(reopened.store.getTurnById(quickChatOrphan.id)).toMatchObject({
      status: 'interrupted',
      error: { code: 'recovery_required' },
    });
    expect(reopened.store.getTurnById(adminOrphan.id)).toMatchObject({
      status: 'interrupted',
      error: { code: 'recovery_required' },
    });
    expect(reopened.store.getTurnById(prepareTurn.id)).toMatchObject({
      status: 'running',
      error: null,
    });
  });

  it('leaves non-conversation Administration command owners, unidentified roles, and non-personal Workspaces untouched', async () => {
    const f = await fixture();
    const mkAdminThread = (name: string) =>
      f.store.createThread(f.workspaceId, name, undefined, 'administration', {
        visibility: 'private',
        privateOwnerUserId: f.actor.userId,
      });

    // Direct worker-environment.prepare and worker-environment.activate shapes with partial Items.
    const prepareThread = await mkAdminThread('Direct prepare');
    const prepareTurn = await f.store.createTurn(
      f.workspaceId,
      prepareThread.id,
      'Prepare Worker environment',
      { kind: 'user', id: f.actor.userId },
      null
    );
    await f.store.createItem({
      id: allocateEntityId('it'),
      owner: { kind: 'workspace', workspaceId: f.workspaceId },
      threadId: prepareThread.id,
      turnId: prepareTurn.id,
      type: 'status',
      level: 'info',
      status: 'completed',
      title: 'Preparing Worker environment',
      summary: 'Worker environment preparation request accepted.',
      createdAt: prepareTurn.startedAt!,
      completedAt: prepareTurn.startedAt!,
    });

    const activateThread = await mkAdminThread('Direct activate');
    const activateTurn = await f.store.createTurn(
      f.workspaceId,
      activateThread.id,
      'Activate Worker environment',
      { kind: 'user', id: f.actor.userId },
      null
    );
    await f.store.createItem({
      id: allocateEntityId('it'),
      owner: { kind: 'workspace', workspaceId: f.workspaceId },
      threadId: activateThread.id,
      turnId: activateTurn.id,
      type: 'status',
      level: 'info',
      status: 'completed',
      title: 'Activating Worker environment',
      summary: 'Activating prepared Worker environment.',
      createdAt: activateTurn.startedAt!,
      completedAt: activateTurn.startedAt!,
    });

    // Person-authored report draft shape with partial draft Artifact.
    const draftThread = await mkAdminThread('Private report draft');
    const draftTurn = await f.store.createTurn(
      f.workspaceId,
      draftThread.id,
      'Prepare a local private report draft',
      { kind: 'user', id: f.actor.userId },
      null,
      {
        agentId: null,
        agentSessionId: null,
        executorKind: 'person',
        externallyInfluenced: true,
        triggerSource: {
          kind: 'user-input',
          summary: 'Person requested a local private report draft.',
        },
      }
    );
    const draftBody = '# Draft report';
    const draftRequestId = randomUUID();
    await f.store.createArtifact({
      id: allocateEntityId('ar'),
      workspaceId: f.workspaceId,
      threadId: draftThread.id,
      turnId: draftTurn.id,
      kind: 'report',
      title: 'Private operator draft — unsubmitted and unverified',
      status: 'draft',
      summary: 'Local draft only; inspect the producing Turn for preparation status.',
      version: 1,
      content: { format: 'markdown', body: draftBody },
      contentDigest: `sha256:${createHash('sha256').update(draftBody, 'utf8').digest('hex')}`,
      origin: {
        kind: 'turn-output',
        threadId: draftThread.id,
        turnId: draftTurn.id,
        requestId: draftRequestId,
      },
      lastMutationRequestId: draftRequestId,
      createdAt: draftTurn.startedAt!,
      updatedAt: draftTurn.startedAt!,
    });

    // Different Turn trigger actor than privateOwnerUserId, and Session-bound Turn.
    const differentOwnerThread = await mkAdminThread('Different trigger user');
    const differentOwnerTurn = await f.store.createTurn(
      f.workspaceId,
      differentOwnerThread.id,
      'Foreign user trigger',
      { kind: 'user', id: allocateEntityId('usr') },
      null,
      { agentId: 'assistant' }
    );
    const sessionBoundThread = await mkAdminThread('Session bound');
    const agentSession = await f.store.createAgentSession({
      id: allocateEntityId('as'),
      workspaceId: f.workspaceId,
      threadId: sessionBoundThread.id,
      agentId: 'assistant',
      status: 'created',
      message: null,
      configVersion: null,
      environmentPackageSnapshotId: null,
      policySnapshotId: 'policy:v1',
      sessionCompatibilityKey: 'compat:v1',
      workspaceRoots: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const sessionBoundTurn = await f.store.createTurn(
      f.workspaceId,
      sessionBoundThread.id,
      'Session bound run',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant', agentSessionId: agentSession.id }
    );

    // Unidentified / security role without stock producer.
    const securityRoleThread = await mkAdminThread('Unidentified role');
    const securityRoleTurn = await f.store.createTurn(
      f.workspaceId,
      securityRoleThread.id,
      'Investigate',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'security-investigation' }
    );

    // Config-versioned Turn and triggered Turn in private administration Threads.
    const configThread = await mkAdminThread('Config pinned');
    const configTurn = await f.store.createTurn(
      f.workspaceId,
      configThread.id,
      'Configured run',
      { kind: 'user', id: f.actor.userId },
      1,
      { agentId: 'assistant' }
    );
    const triggeredThread = await mkAdminThread('Triggered run');
    const triggeredTurn = await f.store.createTurn(
      f.workspaceId,
      triggeredThread.id,
      'Scheduled run',
      { kind: 'user', id: f.actor.userId },
      null,
      {
        agentId: 'assistant',
        triggerSource: { kind: 'automation', summary: 'Recurring check.' },
      }
    );

    // Non-personal code Workspace with an administration-shaped Turn.
    const codeWorkspace = f.store.listWorkspaces().find((ws) => ws.kind === 'code')!;
    const codeThread = await f.store.createThread(
      codeWorkspace.id,
      'Project admin lookalike',
      undefined,
      'administration',
      { visibility: 'private', privateOwnerUserId: f.actor.userId }
    );
    const codeTurn = await f.store.createTurn(
      codeWorkspace.id,
      codeThread.id,
      'Wrong Workspace kind',
      { kind: 'user', id: f.actor.userId },
      null,
      { agentId: 'assistant' }
    );

    await shutdownTestStoreWorker();
    f.coreDb.sqlite.close();

    const reopened = await reopenAdministrationRoot(f.dataRoot, f.actor, f.workspaceId);
    await recoverWorkspaceAssistantTurns(reopened.store);

    for (const untouched of [
      prepareTurn,
      activateTurn,
      draftTurn,
      differentOwnerTurn,
      sessionBoundTurn,
      securityRoleTurn,
      configTurn,
      triggeredTurn,
      codeTurn,
    ]) {
      expect(reopened.store.getTurnById(untouched.id)).toMatchObject({
        id: untouched.id,
        status: 'running',
        error: null,
      });
      expect(
        reopened.store
          .getTurnEvents(untouched.id)
          .filter((event) => event.event === 'turn.completed')
      ).toHaveLength(0);
    }
  });
});
