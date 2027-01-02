// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INLINE_ARTIFACT_MAX_BYTES,
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  operationToolName,
} from '@openkit/app-api-schemas';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { ADMINISTRATION_TOOL_NAMES } from '../administration/administration-tools.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  assembleBuiltInSystemPrompt,
  BUILT_IN_SYSTEM_PROMPTS,
} from '../internal-agents/builtin-prompts.js';
import { internalContextSummaryMessage } from '../internal-agents/rolling-context.js';
import { INTENTIONALLY_UNWIRED_OPERATIONS } from '../operation-invocation.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import {
  expectMessageToolsOffered,
  lastMessageTextOf,
} from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import { downloadFile, importFile, page } from '../test-support/workspace-content.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

/*
 * A-MED-25 (docs/core/mediation.md, Internal Role Tool Identity And Admission): machine-facing
 * texts that Core sends to agents match the real Tools and surfaces Core offers
 * (machine-text-truth-1224). Each case names the historical fault class it would have caught.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  const { notebookRevision: baseRevision } = ok(
    await core.call(
      'knowledge.notebook.list',
      { workspaceId: team.workspaceId },
      team.owner.session
    )
  );
  ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId: team.workspaceId,
        baseRevision,
        path: 'ferry.md',
        summary: 'Add ferry',
        content: page('Ferry timetable', 'The ferry leaves at nine.', {
          kind: 'workspace',
          workspaceId: team.workspaceId,
        }),
      },
      team.owner.session
    )
  );
});

beforeEach(async () => {
  core = await runningCore(core);
  provider.requests.length = 0;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);

const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });

function play(...steps: ((request: ModelRequest) => object)[]) {
  provider.answer = (request) =>
    // biome-ignore lint/suspicious/noExplicitAny: Stand-in replies match the stub contract.
    steps.shift()!(request) as any;
}

it('Knowledge Manager server messages and Tool guidance name only Tools offered on the wire (catches IA1)', async () => {
  // Fault caught: IA1 — Knowledge Manager authoring guidance, retry reminders, and Tool-error
  // guidance previously taught dotted names (knowledge.notebook.edit, knowledge.notebook.update,
  // knowledge.retrieval, knowledge.result) while the Provider wire offers only underscored names.

  // 1. Maintenance run: checks authoring guidance (turn 1) and hand-in reminder (turn 2).
  const maintenanceRequests: ModelRequest[] = [];
  play(
    (request) => {
      maintenanceRequests.push(request);
      return { text: 'Plain text without calling the update Tool.' };
    },
    (request) => {
      maintenanceRequests.push(request);
      return use('knowledge_notebook_update', { summary: 'No changes needed.' });
    }
  );
  ok(await call('knowledge.tell', { content: 'The harbour clock strikes at noon.' }));
  expect(maintenanceRequests).toHaveLength(2);
  const maintenancePayload = JSON.parse(lastMessageTextOf(maintenanceRequests[0]!, 'user')) as {
    authoring: string;
  };
  const authoringTools = expectMessageToolsOffered(maintenanceRequests[0]!, [
    maintenancePayload.authoring,
  ]);
  expect(authoringTools).toEqual(['knowledge_notebook_edit', 'knowledge_notebook_update']);

  const maintenanceReminder = lastMessageTextOf(maintenanceRequests[1]!, 'user');
  const reminderTools = expectMessageToolsOffered(maintenanceRequests[1]!, [maintenanceReminder]);
  expect(reminderTools).toEqual(['knowledge_notebook_update']);

  // 2. Question run: checks hand-in reminder (turn 2), search-before-empty guidance (turn 3),
  //    and unoffered-page guidance (turn 4) — never inspecting user questions or page prose.
  const questionRequests: ModelRequest[] = [];
  play(
    (request) => {
      questionRequests.push(request);
      return { text: 'Plain text without calling the result Tool.' };
    },
    (request) => {
      questionRequests.push(request);
      return use('knowledge_result', {
        answer: 'No evidence.',
        citationIds: [],
        uncertainty: 'Nothing checked yet.',
      });
    },
    (request) => {
      questionRequests.push(request);
      return use('knowledge_page_read', { pageId: 'openkit:workspace/not-offered' });
    },
    (request) => {
      questionRequests.push(request);
      return { text: 'Done inspecting guidance.' };
    }
  );
  const questionReply = await call('knowledge.ask', { question: 'When does the ferry leave?' });
  expect(questionReply).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
  expect(questionRequests).toHaveLength(4);

  const questionReminder = lastMessageTextOf(questionRequests[1]!, 'user');
  expect(expectMessageToolsOffered(questionRequests[1]!, [questionReminder])).toEqual([
    'knowledge_result',
  ]);

  const searchFirstGuidance = lastMessageTextOf(questionRequests[2]!, 'tool');
  expect(expectMessageToolsOffered(questionRequests[2]!, [searchFirstGuidance])).toEqual([
    'knowledge_retrieval',
  ]);

  const unofferedPageGuidance = lastMessageTextOf(questionRequests[3]!, 'tool');
  expect(expectMessageToolsOffered(questionRequests[3]!, [unofferedPageGuidance])).toEqual([
    'knowledge_retrieval',
  ]);

  // Cross-family unoffered Tools from OPERATION_DEFINITIONS must fail closed too.
  expect(() =>
    expectMessageToolsOffered(questionRequests[0]!, ['Call memory.tell or memory_tell instead.'])
  ).toThrow();
});

it('rolling context summaries and built-in role prompts name only wire Tools offered to each role (catches IA2, IA3)', async () => {
  // Faults caught:
  // IA2 — internalContextSummaryMessage previously taught dotted "thread.history.read" instead of
  // wire "thread_history_read" and emitted that instruction even for roles without the Tool.
  // IA3 — quick-chat prompt unconditionally taught memory_ask / memory_tell without qualifying
  // private conversations, and policy-agent-gate carried internal milestone code "I16".
  const requestWithTools = (canonicalTools: readonly string[]): ModelRequest => ({
    authorization: undefined,
    raw: '',
    body: {
      tools: canonicalTools.map((name) => ({
        type: 'function',
        function: { name: operationToolName(name) },
      })),
    },
  });

  const digest = `sha256:${'a'.repeat(64)}`;
  const summary = {
    id: 'it_019957ff-2000-7000-8000-000000000001',
    owner: { kind: 'workspace' as const, workspaceId: team.workspaceId },
    threadId: 'th_019957ff-2000-7000-8000-000000000001',
    turnId: 'tu_019957ff-2000-7000-8000-000000000001',
    type: 'context-summary' as const,
    ingress: 'provider' as const,
    strategy: 'rolling' as const,
    logicalModelId: 'general',
    status: 'completed' as const,
    text: 'Earlier summary.',
    environmentDigest: digest,
    sourceRange: {
      firstItemId: 'it_019957ff-2000-7000-8000-000000000002',
      lastItemId: 'it_019957ff-2000-7000-8000-000000000003',
      itemCount: 2,
      sourceDigest: digest,
      evidenceDigest: digest,
    },
    createdAt: '2026-12-25T00:00:00.000Z',
    completedAt: '2026-12-25T00:00:00.000Z',
  };

  const withHistory = internalContextSummaryMessage(summary, true);
  const withHistoryText =
    withHistory.content[0]?.type === 'text' ? withHistory.content[0].text : '';
  expect(
    expectMessageToolsOffered(requestWithTools(['thread.history.read']), [withHistoryText])
  ).toEqual(['thread_history_read']);

  const withoutHistory = internalContextSummaryMessage(summary, false);
  const withoutHistoryText =
    withoutHistory.content[0]?.type === 'text' ? withoutHistory.content[0].text : '';
  expect(
    expectMessageToolsOffered(requestWithTools(ADMINISTRATION_TOOL_NAMES), [withoutHistoryText])
  ).toEqual([]);
  expect(withoutHistoryText).not.toContain('thread_history_read');
  expect(withoutHistoryText).not.toContain('thread.history.read');

  // Built-in prompts match each role's offered wire Tool set.
  const adminPrompt = assembleBuiltInSystemPrompt('administration', {
    workspaceId: team.workspaceId,
    threadId: summary.threadId,
    workspaceKind: 'personal',
  });
  expect(
    expectMessageToolsOffered(requestWithTools(ADMINISTRATION_TOOL_NAMES), [adminPrompt])
  ).toEqual(['administration_configuration_dispatch', 'nanohost_runtime-target']);

  const goalRequests: ModelRequest[] = [];
  provider.answer = (request) => {
    goalRequests.push(request);
    return { text: 'Nothing to do.' };
  };
  const goalReqId = randomUUID();
  const goalId = `g_${goalReqId}`;
  const createdGoal = ok(
    await core.call(
      'goal.create',
      {
        workspaceId: team.workspaceId,
        intent: 'Verify Coordinator wire tools match prompt',
        delegation: workerDelegation(team.workspaceId, goalId),
      },
      team.owner.session,
      goalReqId
    )
  );
  await expect.poll(() => goalRequests.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  expect(
    expectMessageToolsOffered(goalRequests[0]!, [assembleBuiltInSystemPrompt('goal-orchestrator')])
  ).toEqual([
    'goal_change_propose',
    'goal_graph',
    'agent_list',
    'goal_task_dispatch',
    'goal_entry_add',
    'knowledge_ask',
    'knowledge_tell',
    'goal_completion_accept',
  ]);
  await expect
    .poll(
      async () => {
        const latest = ok(await call('goal.read', { threadId: createdGoal.goal.threadId, goalId }));
        const cancelReply = await call('goal.cancel', {
          threadId: createdGoal.goal.threadId,
          goalId,
          expectedRevision: latest.goal.changeRevision,
          reason: 'Done inspecting Coordinator tools.',
        });
        return cancelReply.status;
      },
      { timeout: 30_000 }
    )
    .toBe(200);

  const quickChatBase = ['workspace.dashboard', 'thread.history.read', 'knowledge.ask'] as const;
  const quickChatPrompt = BUILT_IN_SYSTEM_PROMPTS['quick-chat'];
  expect(
    expectMessageToolsOffered(
      requestWithTools([...quickChatBase, 'memory.ask', 'memory.tell']),
      [quickChatPrompt],
      { conditionalTools: new Set(['knowledge_tell']) }
    )
  ).toEqual(['memory_ask', 'memory_tell', 'knowledge_ask']);
  expect(
    expectMessageToolsOffered(
      requestWithTools([...quickChatBase, 'knowledge.tell']),
      [quickChatPrompt],
      { conditionalTools: new Set(['memory_ask', 'memory_tell']) }
    )
  ).toEqual(['knowledge_ask', 'knowledge_tell']);
  expect(quickChatPrompt).toMatch(/private conversation.*memory_ask.*memory_tell/i);

  const policyGatePrompt = BUILT_IN_SYSTEM_PROMPTS['policy-agent-gate'];
  expect(
    expectMessageToolsOffered(requestWithTools(['policy.gate-result']), [policyGatePrompt])
  ).toEqual(['policy_gate-result']);
  expect(policyGatePrompt).not.toMatch(/\bI16\b/);
});

function composeUnavailableOperations(): readonly JsonOperationId[] {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-text-truth-compose-'));
  ensureLayout(dataRoot);
  const bootId = createBootId();
  const stopping = new AbortController();
  const vault = createVaultUnlockState({ dataRoot });
  const startup = loadStartupBootAndConfig({
    dataRoot,
    env: { OPENKIT_CORE_MODE: 'local' },
  });
  try {
    const composed = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_123e4567-e89b-57d3-a456-426614174000',
        mode: 'local',
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig: startup.runtimeConfig,
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      {}
    );
    return composed.unavailable;
  } finally {
    stopping.abort();
    vault.lock();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

it('unwired JSON operations mark themselves unavailable in OPERATION_DEFINITIONS instead of claiming live execution (catches OD1)', () => {
  // Fault caught: OD1 — an unwired operation must not claim live execution in OPERATION_DEFINITIONS,
  // and now that action.read is wired its description must describe live read execution.
  const unavailable = composeUnavailableOperations();
  expect([...unavailable].sort()).toEqual(Object.keys(INTENTIONALLY_UNWIRED_OPERATIONS).sort());
  expect(unavailable).not.toContain('action.read');
  expect(OPERATION_DEFINITIONS['action.read'].description).not.toMatch(
    /\b(?:reserved|no .* implementation|unavailable|not implemented)\b/i
  );
  for (const id of unavailable) {
    const description = OPERATION_DEFINITIONS[id].description;
    expect(description, `${id} has no implementation but its description claims live use`).toMatch(
      /\b(?:reserved|no .* implementation|unavailable|not implemented)\b/i
    );
  }
});

it('every operation or API route named in APPROVED_STORAGE_REFUSALS exists and is implemented (catches RS1)', () => {
  // Fault caught: RS1 — a fixed refusal message naming a renamed, deleted, or unwired operation
  // or a non-existent /api/... route misleads operators and agents.
  const unavailable = new Set<string>(composeUnavailableOperations());
  const nonOperationDotted = new Set(['server.jsonc']);
  const verifiedOperations: string[] = [];

  for (const [code, { message }] of Object.entries(APPROVED_STORAGE_REFUSALS)) {
    const withoutRoutes = message.replace(/\/api\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9_-]+)*/g, ' ');
    for (const [id] of withoutRoutes.matchAll(
      /\b([a-z][a-z-]*\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*)\b/g
    )) {
      if (nonOperationDotted.has(id)) continue;
      expect(
        Object.hasOwn(OPERATION_DEFINITIONS, id),
        `APPROVED_STORAGE_REFUSALS.${code} names unknown operation ${id}`
      ).toBe(true);
      expect(
        unavailable.has(id),
        `APPROVED_STORAGE_REFUSALS.${code} names unwired operation ${id}`
      ).toBe(false);
      verifiedOperations.push(id);
    }
    for (const [route] of message.matchAll(/\/api\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9_-]+)*/g)) {
      if (route.startsWith('/api/app/operations/')) {
        const opId = route.slice('/api/app/operations/'.length);
        expect(
          Object.hasOwn(OPERATION_DEFINITIONS, opId),
          `APPROVED_STORAGE_REFUSALS.${code} names unknown operation route ${route}`
        ).toBe(true);
        expect(
          unavailable.has(opId),
          `APPROVED_STORAGE_REFUSALS.${code} names unwired operation route ${route}`
        ).toBe(false);
        verifiedOperations.push(opId);
      } else {
        expect(
          route === '/api/openapi.json',
          `APPROVED_STORAGE_REFUSALS.${code} names unexpected API route ${route}`
        ).toBe(true);
      }
    }
  }
  expect(verifiedOperations).toContain('administration.cleanup-read');
});

it('a user bearer Token hitting file_too_large on artifact.file-read is told about artifact.download and can use it (catches AR1)', async () => {
  // Fault caught: AR1 — artifact.file-read refused oversized files telling API/agent callers only
  // "Download it in the Web App.", omitting artifact.download even though user bearer Tokens can
  // call artifact.download directly.
  const { token } = await issueToken(core, team.administrator, team.owner, { scope: 'user' });
  const bearer = { authorization: `Bearer ${token}` };
  const payload = `oversized-artifact-${'x'.repeat(INLINE_ARTIFACT_MAX_BYTES)}`;
  expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(INLINE_ARTIFACT_MAX_BYTES);

  const imported = ok(
    await importFile(
      core,
      team.workspaceId,
      { title: 'Oversized report.txt', bytes: payload },
      bearer
    )
  ) as { artifactId: string; artifactVersion: number };

  const tooLarge = await core.call(
    'artifact.file-read',
    {
      workspaceId: team.workspaceId,
      artifactId: imported.artifactId,
      artifactVersion: imported.artifactVersion,
    },
    bearer
  );
  expect(tooLarge).toMatchObject({ status: 413, body: { code: 'file_too_large' } });
  expect(tooLarge.body.message).toContain('Web App');
  expect(tooLarge.body.message).toContain('artifact.download');

  const downloaded = await downloadFile(
    core,
    {
      workspaceId: team.workspaceId,
      artifactId: imported.artifactId,
      artifactVersion: imported.artifactVersion,
    },
    bearer
  );
  expect(downloaded.status).toBe(200);
  expect(downloaded.raw).toContain(`x-openkit-byte-length: ${Buffer.byteLength(payload, 'utf8')}`);
  expect(downloaded.raw.endsWith(payload)).toBe(true);
});
