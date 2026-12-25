// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INLINE_ARTIFACT_MAX_BYTES,
  type JsonOperationId,
  OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { readReleaseIdentity } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  expectMessageToolsOffered,
  lastMessageTextOf,
} from '../test-support/internal-agent-prompts.js';
import {
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import { downloadFile, importFile, page } from '../test-support/workspace-content.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

/*
 * Machine-facing texts that Core sends to agents match the real Tools and surfaces Core offers
 * (machine-text-truth-1224). Each case names the historical fault class it would have caught.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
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
  expect(authoringTools.length).toBeGreaterThan(0);

  const maintenanceReminder = lastMessageTextOf(maintenanceRequests[1]!, 'user');
  const reminderTools = expectMessageToolsOffered(maintenanceRequests[1]!, [maintenanceReminder]);
  expect(reminderTools.length).toBeGreaterThan(0);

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
  expect(
    expectMessageToolsOffered(questionRequests[1]!, [questionReminder]).length
  ).toBeGreaterThan(0);

  const searchFirstGuidance = lastMessageTextOf(questionRequests[2]!, 'tool');
  expect(
    expectMessageToolsOffered(questionRequests[2]!, [searchFirstGuidance]).length
  ).toBeGreaterThan(0);

  const unofferedPageGuidance = lastMessageTextOf(questionRequests[3]!, 'tool');
  expect(
    expectMessageToolsOffered(questionRequests[3]!, [unofferedPageGuidance]).length
  ).toBeGreaterThan(0);
});

function composeUnavailableOperations(): readonly JsonOperationId[] {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-text-truth-compose-'));
  ensureConfigTemplateSurface(dataRoot);
  const bootId = createBootId();
  const stopping = new AbortController();
  const vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot });
  try {
    const composed = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_123e4567-e89b-57d3-a456-426614174000',
        mode: 'local',
        bootId,
        releaseIdentity: readReleaseIdentity(),
        runtimeConfig: createRuntimeConfigManager({ dataRoot }),
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        shutdown: stopping.signal,
      },
      {}
    );
    return composed.unavailable;
  } finally {
    vault.lock();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

it('unwired JSON operations mark themselves unavailable in OPERATION_DEFINITIONS instead of claiming live execution (catches OD1)', () => {
  // Fault caught: OD1 — action.read had no implementation yet its published description claimed
  // "Run one pinned read without side effects."
  const unavailable = composeUnavailableOperations();
  expect(unavailable.length).toBeGreaterThan(0);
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
  const families = new Set(Object.keys(OPERATION_DEFINITIONS).map((id) => id.split('.')[0]!));
  const verifiedOperations: string[] = [];

  for (const [code, { message }] of Object.entries(APPROVED_STORAGE_REFUSALS)) {
    for (const [id, family] of message.matchAll(
      /\b([a-z][a-z-]*)\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*\b/g
    )) {
      if (!families.has(family!)) continue;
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
      expect(
        route.startsWith('/api/app/operations/') || route === '/api/openapi.json',
        `APPROVED_STORAGE_REFUSALS.${code} names unexpected API route ${route}`
      ).toBe(true);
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
