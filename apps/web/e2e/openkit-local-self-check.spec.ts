import { createHash, randomUUID } from 'node:crypto';
import {
  StartTaskModeResponseSchema,
  SubmitConversationResponseSchema,
  ThreadDashboardResponseSchema,
} from '@openkit/app-api-schemas';
import { createCoreClient, createRequestId } from '@openkit/core-client';
import {
  ItemStatusSchema,
  ItemTypeSchema,
  ThreadSchema,
  TurnReadProjectionSchema,
  TurnStatusSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import type { ArtifactReviewView } from '@openkit/protocol/retained';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
  accepted,
  toolResult,
  type WorkerScript,
} from '../../nanocore/src/test-support/outside-host.js';
import { postWhenCaptureAllows } from './_lib/capture-fence.js';
import { isQuestionAnswerResponse } from './_lib/question-answer-response.js';
import {
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startIsolatedWebStack,
  startWorkerWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;

/** Demo Workspace created by the local stack through a running Core. */
function demoWorkspaceId(): string {
  const workspaceId = stack?.demo?.workspaceId;
  if (!workspaceId) throw new Error('The local stack created no Demo Workspace.');
  return workspaceId;
}

test.afterEach(async () => {
  const current = stack;
  stack = null;

  if (current) {
    await current.stop();
  }
});

/**
 * Verifies private Assistant reuse, member navigation, refused undisclosed handoff, and safe Diagnostics inspection.
 *
 * Contract: legacy:docs/specs/20260529-test_strategy.md
 */
test('completes the local Workspace self-check', async ({ page }) => {
  const browserRuntimeErrors: string[] = [];
  page.on('pageerror', (error) => browserRuntimeErrors.push(error.message));

  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  await page.goto(stack.webUrl);
  expect(browserRuntimeErrors, 'browser startup must not raise runtime errors').toEqual([]);

  await page.getByRole('button', { name: /^Settings$/ }).click();
  await page.getByRole('button', { name: /^New workspace$/ }).click();
  await page.getByLabel('Name').fill('Story Workspace');
  const workspaceCreation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/workspace.create' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: /^Create workspace$/ }).click();
  const workspaceResponse = await workspaceCreation;
  expect(
    workspaceResponse.ok(),
    `Workspace creation returned HTTP ${workspaceResponse.status()}.`
  ).toBe(true);
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();

  let threadCreates = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/app/operations/thread.create') threadCreates += 1;
  });
  const firstOpening = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/thread.create' && response.ok()
  );
  await page.getByRole('button', { name: /^Personal Assistant$/ }).click();
  const assistant = ThreadSchema.parse(await (await firstOpening).json());
  expect(assistant.visibility).toBe('private');
  const assistantWorkspaceId = workspaceIdForOwner(assistant.owner);
  const selector = { workspaceId: assistantWorkspaceId, threadId: assistant.id };
  const client = createCoreClient({ baseUrl: stack.coreUrl });
  expect((await client.operations['thread.dashboard'](selector)).turns).toEqual([]);

  await page.getByRole('button', { name: /^Settings$/ }).click();
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await page.getByRole('button', { name: /^Back to app$/ }).click();
  // The opener runs on each visit and returns the same private Timeline.
  const secondOpening = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/thread.create' && response.ok()
  );
  await page.getByRole('button', { name: /^Personal Assistant$/ }).click();
  expect(ThreadSchema.parse(await (await secondOpening).json()).id).toBe(assistant.id);
  await expect(page).toHaveURL(new RegExp(`/w/[^/]+/t/${assistant.id}$`));
  expect(threadCreates).toBe(2);
  expect((await client.operations['thread.dashboard'](selector)).turns).toEqual([]);
  await page.getByRole('textbox', { name: 'Message' }).fill('Story thread');
  // The accepted Assistant composer offers no Worker target and never falls back to one.
  await expect(page.getByRole('button', { name: /Conversation agent$/ })).toHaveCount(0);
  await expect(page.getByText('The Assistant is not available.', { exact: true })).toHaveCount(0);
  // The browser can no longer address the private Thread as Worker work, so the same public
  // operation proves the refused undisclosed handoff directly against the isolated server.
  const targets = await client.operations['conversation.targets']({
    workspaceId: assistantWorkspaceId,
    threadId: assistant.id,
  });
  expect(
    targets.targets.find(
      (target) => target.kind === 'assistant' && target.availability === 'available'
    ),
    'The isolated stack must offer an available Assistant target.'
  ).toBeTruthy();
  const worker = targets.targets.find(
    (target) => target.kind === 'new-task-worker' && target.availability === 'available'
  );
  expect(worker, 'The isolated stack must offer an available Worker target.').toBeTruthy();
  await expect(
    client.operations['conversation.submit']({
      workspaceId: assistantWorkspaceId,
      threadId: assistant.id,
      input: 'Story thread',
      targetRef: worker!.targetRef,
      requestId: createRequestId(),
    })
  ).rejects.toMatchObject({
    status: 403,
    code: 'file_handoff_confirmation_required',
    message:
      'The whole Workspace can see a Task. Confirm that this message may leave your private conversation.',
  });
  await expect(page.getByRole('heading', { name: assistant.name })).toBeVisible();
  expect(
    (await client.operations['thread.list']({ workspaceId: assistantWorkspaceId })).items.map(
      (thread) => ({ id: thread.id, visibility: thread.visibility })
    )
  ).toEqual([{ id: assistant.id, visibility: 'private' }]);

  // B2: the Personal Assistant lives in the personal Workspace, so opening it selected that
  // Workspace. The Story Workspace group's ⋯ menu opens its settings.
  await page
    .getByRole('navigation', { name: 'Primary workspace navigation' })
    .getByRole('button', { name: 'Story Workspace options', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'General' })).toBeVisible();
  // The heading renders before the separate Workspace read supplies the form.
  await expect(page.getByLabel('Display name')).toHaveValue('Story Workspace', {
    timeout: 15_000,
  });
  await page.getByRole('button', { name: /^Diagnostics$/ }).click();
  await expect(page.getByRole('heading', { name: 'Diagnostics' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Runtime evidence' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('sk-openkit');
});

/** Minimal Material identity read only to route the browser to its new record. */
interface MaterialSummary {
  /** Workspace-owned Material identity. */
  materialId: string;
  /** User-visible title used to find the browser-created record. */
  title: string;
  /** Current immutable revision selected by the Material owner. */
  currentRevisionId: string | null;
}

/** Minimal immutable revision identity needed by the visible projection assertion. */
interface MaterialRevision {
  /** Workspace-owned immutable revision identity. */
  revisionId: string;
  /** Digest of the exact immutable original used by range feedback. */
  contentDigest: string;
}

/** Minimal pending proposal identity used only to route visible review actions. */
interface ProposalArtifactSummary {
  /** Artifact identity exposed by the browser review route. */
  id: string;
  /** Immutable version selected for the exact original download. */
  version: number;
  /** Digest of the proposal original, independent of its storage form. */
  contentDigest: string;
}

/** Minimal Review projection needed to select the exact revision-2 proposals. */
interface ProposalReviewSummary {
  /** Immutable Material base recorded by the version-keyed Review. */
  materialProposal: { baseRevisionId: string } | null;
}

/** Exact immutable revision read used only for post-conflict preservation assertions. */
interface MaterialRevisionView extends MaterialRevision {
  /** Canonical immutable revision bytes. */
  content: string;
}

/** Minimal bound Thread Material projection needed for exact recovery assertions. */
interface ThreadMaterialSummary {
  /** Bound Workspace Material owner. */
  resource: MaterialSummary;
  /** Current immutable revision projected for the bound Material. */
  currentRevision: MaterialRevision | null;
  /** Automatic next-turn inclusion choice. */
  inclusionState: 'included' | 'excluded';
  /** Exact revision queued for the next worker Turn. */
  latestQueuedRevisionId: string | null;
  /** Latest revision proven available to a worker. */
  lastWorkerSeenRevisionId: string | null;
  /** Revision selected by the current non-terminal worker Turn. */
  currentTurnRevisionId: string | null;
}

/**
 * Reads one successful controlled-setup response from the isolated Core.
 *
 * @param path App API path below the isolated Core URL.
 * @param input Optional definition-derived operation input.
 * @returns Parsed response body.
 * @throws When the stack is absent, the request fails, the status is not 200, or JSON is invalid.
 */
function sessionHeaders(): Record<string, string> {
  return stack?.owner ? ownerCookie(stack) : {};
}

async function getJson<T>(path: string, input?: Record<string, unknown>): Promise<T> {
  if (!stack) throw new Error('The isolated Web stack is not running.');
  const response = await fetch(
    `${stack.coreUrl}${path}`,
    input
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...sessionHeaders() },
          body: JSON.stringify(input),
        }
      : { headers: sessionHeaders() }
  );
  const body = await response.text();
  expect(response.status, `${input ? 'POST' : 'GET'} ${path}: ${body}`).toBe(200);
  return JSON.parse(body) as T;
}

/** Downloads the exact authorized proposal original and verifies its digest before comparing applied Material bytes. */
async function proposalOriginal(artifact: ProposalArtifactSummary): Promise<string> {
  if (!stack) throw new Error('The isolated Web stack is not running.');
  const query = new URLSearchParams({
    workspaceId: demoWorkspaceId(),
    artifactId: artifact.id,
    artifactVersion: String(artifact.version),
  });
  const response = await fetch(`${stack.coreUrl}/api/app/operations/artifact.download?${query}`, {
    headers: sessionHeaders(),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-openkit-content-digest')).toBe(artifact.contentDigest);
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(artifact.contentDigest);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Creates and saves one Material through the visible route.
 *
 * @param page Browser page connected to the isolated Web app.
 * @param threadId Thread used by the registered Material route.
 * @param title User-visible Material title.
 * @param content Exact first revision bytes.
 * @returns Server-visible identity of the browser-created Material.
 * @throws When a browser action, visible assertion, or controlled setup read fails.
 */
async function createMaterial(
  page: Page,
  threadId: string,
  title: string,
  content: string
): Promise<MaterialSummary> {
  await page.goto(`${stack?.webUrl}/materials/${demoWorkspaceId()}/${threadId}`);
  await page
    .getByRole('button', { name: /^New Material$/ })
    .first()
    .click();
  await page.getByLabel('Title').fill(title);
  await page.getByRole('button', { name: /^Create Material$/ }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByLabel(title).fill(content);
  const materialId = new URL(page.url()).pathname.split('/').at(-1);
  const saveResponse = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'POST' ||
      new URL(response.url()).pathname !== '/api/app/operations/material.revision-save'
    )
      return false;
    const input = response.request().postDataJSON();
    return input.workspaceId === demoWorkspaceId() && input.materialId === materialId;
  });
  await page.getByRole('button', { name: /^Save$/ }).click();
  const saved = await saveResponse;
  expect(saved.ok(), `Material save response ${saved.status()}: ${await saved.text()}`).toBe(true);
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  const response = await getJson<{ materials: MaterialSummary[] }>(
    '/api/app/operations/material.list',
    { workspaceId: demoWorkspaceId() }
  );
  const material = response.materials.find((candidate) => candidate.title === title);
  expect(material, `Material ${title} must be server-visible after browser save`).toBeTruthy();
  return material!;
}

/**
 * Returns immutable revision summaries for one Material.
 *
 * @param materialId Workspace-owned Material identity.
 * @returns Immutable revisions in server order.
 * @throws When the controlled setup read fails or returns invalid JSON.
 */
async function materialRevisions(materialId: string): Promise<MaterialRevision[]> {
  return (
    await getJson<{ revisions: MaterialRevision[] }>('/api/app/operations/material.revision-list', {
      workspaceId: demoWorkspaceId(),
      materialId: materialId,
    })
  ).revisions;
}

/**
 * Reads one exact immutable Material revision after a visible product action.
 *
 * @param materialId Workspace-owned Material identity.
 * @param revisionId Immutable revision identity.
 * @returns Exact canonical revision view.
 */
async function materialRevision(
  materialId: string,
  revisionId: string
): Promise<MaterialRevisionView> {
  return (
    await getJson<{ revision: MaterialRevisionView }>(
      '/api/app/operations/material.revision-read',
      {
        workspaceId: demoWorkspaceId(),
        materialId: materialId,
        revisionId: revisionId,
      }
    )
  ).revision;
}

/**
 * Admits direct Task work in the explicitly bound Thread and observes its terminal question.
 *
 * @param page Browser page connected to the isolated Web app.
 * @param threadId Explicitly bound Thread that owns the Task Turn.
 * @param input Exact user-visible Task request.
 * @returns Resolves after a 202 response, visible question, and verified terminal Turn.
 * @throws When Task admission, question rendering, or terminal proof fails.
 */
async function startTaskTurn(page: Page, threadId: string, input: string): Promise<void> {
  if (!stack) throw new Error('The isolated Web stack is not running.');
  const workspaceId = demoWorkspaceId();
  const requestId = createRequestId();
  const response = await postWhenCaptureAllows(
    page.request,
    `${stack.coreUrl}/api/app/operations/task.start`,
    {
      headers: { 'x-openkit-request-id': requestId, ...sessionHeaders() },
      data: { workspaceId, threadId, input, requestId },
    }
  );
  const responseBody = await response.text();
  expect(response.status(), `Task Turn start response: ${responseBody}`).toBe(202);
  const submission = StartTaskModeResponseSchema.parse(JSON.parse(responseBody));
  expect(submission.turn).toMatchObject({ owner: { kind: 'workspace', workspaceId }, threadId });
  await page.goto(`${stack.webUrl}/tasks/${workspaceId}/${threadId}`);
  // 202 admits the Turn. The simulator question is published with the Context Package snapshot.
  await expect(async () => {
    const snapshot = await getJson<{ status: string; contextPackageDigest: string | null }>(
      '/api/app/operations/turn.read',
      { workspaceId, threadId, turnId: submission.turn.id }
    );
    // The question can be visible before the simulator's separate terminal commit.
    expect(snapshot.status).toBe('completed');
    expect(snapshot.contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
    expect(
      await page.getByRole('feed').getByText('Which summary tone should the simulator use?').count()
    ).toBeGreaterThan(0);
  }).toPass({ timeout: 15_000 });
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toBeVisible();
  await expect(page.getByText("Couldn't send that message. Try again.")).toHaveCount(0);
  const turn = await getJson<{ status: string; contextPackageDigest: string | null }>(
    '/api/app/operations/turn.read',
    { workspaceId, threadId, turnId: submission.turn.id }
  );
  expect(turn.status).toBe('completed');
  expect(turn.contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
}

/** Reads canonical Turn ids before this isolated fixture answers a pending question. */
async function threadTurnIds(threadId: string): Promise<Set<string>> {
  const dashboard = ThreadDashboardResponseSchema.parse(
    await getJson('/api/app/operations/thread.dashboard', {
      workspaceId: demoWorkspaceId(),
      threadId,
    })
  );
  return new Set(dashboard.turns.map((turn) => turn.id));
}

/** The answer acknowledgement resolves the question before its separate outcome-delivery Turn finishes. Wait for that real Turn before restarting Core or reading its outputs. */
async function waitForAnswerTurn(
  threadId: string,
  priorTurnIds: ReadonlySet<string>
): Promise<void> {
  await expect
    .poll(
      async () => {
        const dashboard = ThreadDashboardResponseSchema.parse(
          await getJson('/api/app/operations/thread.dashboard', {
            workspaceId: demoWorkspaceId(),
            threadId,
          })
        );
        const delivered = dashboard.turns.filter((turn) => !priorTurnIds.has(turn.id));
        return delivered.length === 1 && delivered[0]!.status === 'completed';
      },
      {
        timeout: 15_000,
        message: 'The answer must complete its separate canonical outcome-delivery Turn.',
      }
    )
    .toBe(true);
}

/** Bounds one failure attachment. Extra rows are counted, then dropped. */
const RETAINED_ROW_CAP = 8;
/** Stops a failure-path read from buffering an unbounded public document. */
const PUBLIC_BODY_CAP = 1_048_576;
/** One shared deadline for every failure-path read. It cannot extend the 150s harness. */
const PUBLIC_READ_TIMEOUT_MS = 1_000;
/** Closed protocol enums. A value outside the enum is withheld rather than copied. */
const RETAINED_TURN_STATUSES: ReadonlySet<string> = new Set(TurnStatusSchema.options);
const RETAINED_ITEM_TYPES: ReadonlySet<string> = new Set(ItemTypeSchema.options);
const RETAINED_ITEM_STATUSES: ReadonlySet<string> = new Set(ItemStatusSchema.options);
/** Operation ids, agent ids, and error codes. Free text, including spaces, is withheld. */
const PUBLIC_TOKEN = /^[A-Za-z0-9_.:-]{1,80}$/;
/** Timestamp characters only. The protocol schema accepts any nonempty string. */
const PUBLIC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{1,32}$/;

/**
 * Keeps one safe token, or a fixed withheld label when the value is not a token.
 *
 * @param value Field that the public schema may leave unbounded.
 * @param withheld Label stored instead of the original characters.
 * @returns The original token, or the withheld label.
 */
function retainedToken(value: string | null | undefined, withheld: string): string | null {
  if (value == null) return null;
  return PUBLIC_TOKEN.test(value) ? value : withheld;
}

/**
 * Keeps one ISO-shaped timestamp, or null when the field is any other text.
 *
 * @param value Public timestamp field.
 * @returns The timestamp, or null.
 */
function retainedTimestamp(value: string | null): string | null {
  return value != null && PUBLIC_TIMESTAMP.test(value) ? value : null;
}

/**
 * Reads at most the public-body cap, then cancels the rest.
 *
 * @param response Successful public operation response.
 * @returns Decoded text, or null when the cap is crossed.
 */
async function readBoundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const value = step.value;
    if (!value) continue;
    total += value.byteLength;
    if (total > PUBLIC_BODY_CAP) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Posts one existing public operation and returns parsed JSON, a status, or a cap.
 *
 * Non-success bodies are cancelled unread. No header, URL, or body is retained here.
 * This does not use getJson: that helper puts the response text into its assertion message.
 *
 * @param path Existing app operation path.
 * @param input Operation ids only.
 * @returns Parsed JSON, or a fixed failure/cap result.
 */
async function readPublicOperation(
  path: string,
  input: Record<string, string>,
  signal: AbortSignal
): Promise<
  | { kind: 'ok'; value: unknown }
  | { kind: 'public-read-failed'; status: number | null }
  | { kind: 'public-read-capped'; status: number | null }
> {
  if (!stack) return { kind: 'public-read-failed', status: null };
  let response: Response;
  try {
    response = await fetch(`${stack.coreUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...sessionHeaders() },
      body: JSON.stringify(input),
      signal,
    });
  } catch {
    return { kind: 'public-read-failed', status: null };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'public-read-failed', status: response.status };
  }
  let text: string | null;
  try {
    text = await readBoundedText(response);
  } catch {
    return { kind: 'public-read-failed', status: response.status };
  }
  if (text == null) return { kind: 'public-read-capped', status: response.status };
  try {
    return { kind: 'ok', value: JSON.parse(text) as unknown };
  } catch {
    return { kind: 'public-read-failed', status: response.status };
  }
}

/**
 * Retains the second outcome-delivery boundary on failure only.
 *
 * The dashboard projection supplies turn status, error code, and item identity. turn.read adds
 * only whether a context-package digest is present. Item text, error messages, account ids,
 * headers, and the digest value are not copied. Local telemetry files are not read: fixture
 * cleanup deletes them, and this public projection is the smaller record of the same boundary.
 *
 * @param threadId Fixed Thread that owns the outcome-delivery Turn.
 * @param priorTurnIds Turn ids observed before the second answer.
 * @param testInfo Playwright attachment sink. The attachment does not change the test result.
 */
async function retainOutcomeDeliveryFailure(
  threadId: string,
  priorTurnIds: ReadonlySet<string>,
  testInfo: TestInfo
): Promise<void> {
  const observation: {
    kind: 'outcome-delivery-observation';
    operation: 'thread.dashboard';
    workspaceId: string;
    threadId: string;
    deliveredTurnCount: number | null;
    truncated: boolean;
    turns: Array<{
      id: string;
      status: string;
      agentId: string | null;
      startedAt: string | null;
      completedAt: string | null;
      errorCode: string | null;
      itemCount: number;
      items: Array<{
        id: string;
        type: string;
        status: string;
        turnId: string;
        createdAt: string | null;
      }>;
    }>;
    turnReads: Array<{
      id: string;
      read: 'ok' | 'public-read-failed' | 'public-read-capped';
      httpStatus: number | null;
      status: string | null;
      errorCode: string | null;
      contextPackageDigestPresent: boolean | null;
    }>;
    publicRead: 'ok' | 'public-read-failed' | 'public-read-capped';
    publicReadStatus: number | null;
  } = {
    kind: 'outcome-delivery-observation',
    operation: 'thread.dashboard',
    workspaceId: demoWorkspaceId(),
    threadId: retainedToken(threadId, 'nonpublic-id') ?? 'nonpublic-id',
    deliveredTurnCount: null,
    truncated: false,
    turns: [],
    turnReads: [],
    publicRead: 'public-read-failed',
    publicReadStatus: null,
  };
  const signal = AbortSignal.timeout(PUBLIC_READ_TIMEOUT_MS);
  const dashboard = await readPublicOperation(
    '/api/app/operations/thread.dashboard',
    {
      workspaceId: demoWorkspaceId(),
      threadId,
    },
    signal
  );
  observation.publicRead = dashboard.kind === 'ok' ? 'ok' : dashboard.kind;
  observation.publicReadStatus = dashboard.kind === 'ok' ? null : dashboard.status;
  if (dashboard.kind === 'ok') {
    try {
      const parsed = ThreadDashboardResponseSchema.parse(dashboard.value);
      const delivered = parsed.turns.filter((turn) => !priorTurnIds.has(turn.id));
      observation.deliveredTurnCount = delivered.length;
      observation.truncated = delivered.length > RETAINED_ROW_CAP;
      for (const turn of delivered.slice(0, RETAINED_ROW_CAP)) {
        const items = turn.items.slice(0, RETAINED_ROW_CAP);
        if (turn.items.length > RETAINED_ROW_CAP) observation.truncated = true;
        observation.turns.push({
          id: retainedToken(turn.id, 'nonpublic-id') ?? 'nonpublic-id',
          status: RETAINED_TURN_STATUSES.has(turn.status) ? turn.status : 'nonpublic-status',
          agentId: retainedToken(turn.agentId, 'nonpublic-agent-id'),
          startedAt: turn.startedAt == null ? null : retainedTimestamp(turn.startedAt),
          completedAt: turn.completedAt == null ? null : retainedTimestamp(turn.completedAt),
          errorCode: retainedToken(turn.error?.code, 'nonpublic-error-code'),
          itemCount: turn.items.length,
          items: items.map((item) => ({
            id: retainedToken(item.id, 'nonpublic-id') ?? 'nonpublic-id',
            type: RETAINED_ITEM_TYPES.has(item.type) ? item.type : 'nonpublic-type',
            status: RETAINED_ITEM_STATUSES.has(item.status) ? item.status : 'nonpublic-status',
            turnId: retainedToken(item.turnId, 'nonpublic-id') ?? 'nonpublic-id',
            createdAt: retainedTimestamp(item.createdAt),
          })),
        });
      }
      for (const turn of observation.turns) {
        const read = await readPublicOperation(
          '/api/app/operations/turn.read',
          {
            workspaceId: demoWorkspaceId(),
            threadId,
            turnId: turn.id,
          },
          signal
        );
        if (read.kind !== 'ok') {
          observation.turnReads.push({
            id: turn.id,
            read: read.kind,
            httpStatus: read.status,
            status: null,
            errorCode: null,
            contextPackageDigestPresent: null,
          });
          continue;
        }
        try {
          const projection = TurnReadProjectionSchema.parse(read.value);
          observation.turnReads.push({
            id: turn.id,
            read: 'ok',
            httpStatus: null,
            status: RETAINED_TURN_STATUSES.has(projection.status)
              ? projection.status
              : 'nonpublic-status',
            errorCode: retainedToken(projection.error?.code, 'nonpublic-error-code'),
            contextPackageDigestPresent: projection.contextPackageDigest !== null,
          });
        } catch {
          observation.turnReads.push({
            id: turn.id,
            read: 'public-read-failed',
            httpStatus: null,
            status: null,
            errorCode: null,
            contextPackageDigestPresent: null,
          });
        }
      }
    } catch {
      observation.publicRead = 'public-read-failed';
      observation.turns = [];
      observation.turnReads = [];
      observation.deliveredTurnCount = null;
      observation.truncated = false;
    }
  }
  const body = JSON.stringify(observation);
  await testInfo.attach('outcome-delivery-observation.json', {
    body:
      body.length > 24_576
        ? JSON.stringify({
            kind: 'outcome-delivery-observation',
            operation: 'thread.dashboard',
            publicRead: 'public-read-capped',
            publicReadStatus: null,
            deliveredTurnCount: observation.deliveredTurnCount,
            truncated: true,
            turns: [],
            turnReads: [],
          })
        : body,
    contentType: 'application/json',
  });
}

/**
 * Proves the fixed visible Plane 1 handoff, restart, proposal, apply, and conflict sequence.
 *
 * Contract: legacy:docs/specs/20260713-work_resource_interaction_model.md, acceptance step 2.
 */
test('completes the fixed visible Material handoff and proposal-conflict sequence', async ({
  page,
}, testInfo) => {
  // Cold startup, two worker turns, two Core restarts, and post-202 Context Package acceptance share this bounded harness budget. Per-action and assertion timeouts still detect stalled progress.
  test.setTimeout(150_000);
  const browserRuntimeErrors: string[] = [];
  page.on('pageerror', (error) => browserRuntimeErrors.push(error.message));
  stack = await startWorkerWebStack();
  const threadId = stack.demo?.threadId;
  if (!threadId) throw new Error('The server stack created no Demo Thread.');
  const host = stack.host;
  if (!host) throw new Error('The server stack prepared no stand-in Host.');
  const proposeReceived = async (turn: Parameters<WorkerScript>[0]) => {
    const manifest = JSON.parse(
      turn.place.files
        .get(`context/${turn.lineage.launchId}/context/package.json`)
        ?.toString('utf8') ?? 'null'
    ) as {
      materialSelections?: Array<{
        materialId: string;
        revisionId: string;
        contentDigest: string;
      }>;
    } | null;
    const selected = manifest?.materialSelections?.[0];
    if (!selected) return;
    for (const name of ['report.md', 'summary.md']) {
      toolResult(
        await turn.tool('openkit-work', 'work_artifact_submit', {
          requestId: randomUUID(),
          path: `/openkit/sessions/${turn.lineage.launchId}/outputs/${name}`,
          kind: 'report',
          title: 'Release summary',
          mediaType: 'text/markdown',
          materialProposal: {
            materialId: selected.materialId,
            baseRevisionId: selected.revisionId,
            baseContentDigest: selected.contentDigest,
          },
        })
      );
    }
  };
  const finishReceived: WorkerScript = async (turn) => {
    await turn.start();
    await proposeReceived(turn);
    turn.say('The work is done.');
    accepted(await turn.finish());
  };
  const askTone: WorkerScript = async (turn) => {
    await turn.start();
    await proposeReceived(turn);
    toolResult(
      await turn.tool('openkit-work', 'work_input_request', {
        requestId: randomUUID(),
        prompt: 'Which summary tone should the simulator use?',
        questions: [
          {
            id: 'tone',
            header: 'Tone',
            question: 'Which summary tone should the simulator use?',
            options: null,
            isOther: false,
            isSecret: false,
          },
        ],
      })
    );
    turn.say('The work is done.');
    accepted(await turn.finish());
  };
  const proposalText = '# Release note\n\nProposed summary from the revision this Turn received.';
  const exportProposal = (path: string, turn: { transcript(path: string): Buffer }) =>
    path.endsWith('.md') ? Buffer.from(proposalText) : turn.transcript(path);
  host.exported = exportProposal;
  host.worker = askTone;
  await signInStandInOwner(stack, page);
  const revisionOneContent = '# Release note\n\nRevision one.';
  const revisionTwoContent =
    '# Release note\n\nRevision two, saved after revision one was delivered.';
  const primary = await createMaterial(page, threadId, 'Release Material', revisionOneContent);
  const [revisionOne] = await materialRevisions(primary.materialId);
  expect(revisionOne).toBeTruthy();

  await page.getByRole('button', { name: /^Bind Material$/ }).click();
  const threadMaterial = page.getByRole('region', { name: 'Thread Material' });
  await expect(threadMaterial.getByText('bound', { exact: true })).toBeVisible();
  await expect(
    threadMaterial.getByText('Current revision', { exact: true }).locator('..').locator('dd')
  ).toHaveText(revisionOne.revisionId);
  await expect(
    threadMaterial.getByText('Queued revision', { exact: true }).locator('..').locator('dd')
  ).toHaveText(revisionOne.revisionId);

  await startTaskTurn(page, threadId, 'Create a summary from the exact first release revision.');
  const materialProjectionResponse = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'POST' ||
      new URL(response.url()).pathname !== '/api/app/operations/material.thread-read'
    )
      return false;
    const input = response.request().postDataJSON();
    return input.workspaceId === demoWorkspaceId() && input.threadId === threadId;
  });
  await page.goto(
    `${stack.webUrl}/materials/${demoWorkspaceId()}/${threadId}/${primary.materialId}`
  );
  const projectionResponse = await materialProjectionResponse;
  const projectionBody = await projectionResponse.text();
  await expect(
    page
      .getByRole('region', { name: 'Thread Material' })
      .getByText('Worker-seen revision', { exact: true })
      .locator('..')
      .locator('dd'),
    `Thread Material response ${projectionResponse.status()}: ${projectionBody}`
  ).toHaveText(revisionOne.revisionId);
  // S16 acceptance step 2 proves delivery; a pending question does not keep its Turn non-terminal.
  await expect(
    page
      .getByRole('region', { name: 'Thread Material' })
      .getByText('Current-turn revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText('Unknown / none / not available');

  const editorRegion = page.getByRole('region', { name: 'Material editor' });
  const materialEditor = editorRegion.getByRole('textbox', { name: 'Release Material' });
  const save = editorRegion.getByRole('button', { name: /^Save$/ });
  await expect(materialEditor).toHaveValue(revisionOneContent);
  await materialEditor.fill(revisionTwoContent);
  await expect(save).toBeEnabled();
  const saveResponse = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'POST' ||
      new URL(response.url()).pathname !== '/api/app/operations/material.revision-save'
    )
      return false;
    const input = response.request().postDataJSON();
    return input.workspaceId === demoWorkspaceId() && input.materialId === primary.materialId;
  });
  await save.click();
  const revisionTwoSave = await saveResponse;
  expect(
    revisionTwoSave.ok(),
    `Revision two save response ${revisionTwoSave.status()}: ${await revisionTwoSave.text()}`
  ).toBe(true);
  const revisionsAfterSecondSave = await materialRevisions(primary.materialId);
  const revisionTwo = revisionsAfterSecondSave.find(
    (revision) => revision.revisionId !== revisionOne.revisionId
  );
  expect(revisionTwo, 'Revision two must be server-visible after the browser save').toBeTruthy();

  const updatedThreadMaterial = page.getByRole('region', { name: 'Thread Material' });
  await expect(
    updatedThreadMaterial.getByText('Current revision', { exact: true }).locator('..').locator('dd')
  ).toHaveText(revisionTwo!.revisionId);
  await expect(
    updatedThreadMaterial.getByText('Queued revision', { exact: true }).locator('..').locator('dd')
  ).toHaveText(revisionTwo!.revisionId);
  await expect(
    updatedThreadMaterial
      .getByText('Worker-seen revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText(revisionOne.revisionId);
  await expect(
    updatedThreadMaterial
      .getByText('Current-turn revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText('Unknown / none / not available');

  await page.goto(`${stack.webUrl}/tasks/${demoWorkspaceId()}/${threadId}`);
  await page.getByRole('textbox', { name: 'Tone' }).fill('Concise');
  // The Turn that receives the answer may get the queued revision. It proposes that revision and asks nothing more.
  host.worker = finishReceived;
  const beforeAnswer = await threadTurnIds(threadId);
  const answerResponse = page.waitForResponse(isQuestionAnswerResponse);
  await page.getByRole('button', { name: /^Submit answers$/ }).click();
  const answer = await answerResponse;
  expect(answer.ok(), `Worker user-input response ${answer.status()}: ${await answer.text()}`).toBe(
    true
  );
  // The answer response precedes the separate canonical Item refresh on a shared test host.
  await expect(page.getByText('You answered')).toHaveCount(1, { timeout: 15_000 });
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toHaveCount(0);

  await waitForAnswerTurn(threadId, beforeAnswer);
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toHaveCount(0);
  await stack.restartCore();
  if (stack.host) {
    stack.host.exported = exportProposal;
    stack.host.worker = askTone;
  }
  await startTaskTurn(page, threadId, 'Use the exact queued second release revision.');
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Tone' }).fill('Concise');
  if (stack.host) stack.host.worker = finishReceived;
  const beforeSecondAnswer = await threadTurnIds(threadId);
  const secondAnswerResponse = page.waitForResponse(isQuestionAnswerResponse);
  await page.getByRole('button', { name: /^Submit answers$/ }).click();
  const secondAnswer = await secondAnswerResponse;
  expect(
    secondAnswer.ok(),
    `Second worker user-input response ${secondAnswer.status()}: ${await secondAnswer.text()}`
  ).toBe(true);
  await expect(page.getByText('You answered')).toHaveCount(2, { timeout: 15_000 });
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toHaveCount(0);

  try {
    await waitForAnswerTurn(threadId, beforeSecondAnswer);
  } catch (error) {
    // Failure only. Retention cannot replace or complete the original outcome-delivery error.
    try {
      await retainOutcomeDeliveryFailure(threadId, beforeSecondAnswer, testInfo);
    } catch {
      // The attachment is optional. The original exception continues below.
    }
    throw error;
  }

  const artifacts = (
    await getJson<{ items: ProposalArtifactSummary[] }>('/api/app/operations/artifact.list', {
      workspaceId: demoWorkspaceId(),
    })
  ).items;
  const proposals = (
    await Promise.all(
      artifacts.map(async (artifact) => {
        const reviews = (
          await getJson<{ reviews: ProposalReviewSummary[] }>(
            '/api/app/operations/artifact.review-list',
            { workspaceId: demoWorkspaceId(), artifactId: artifact.id }
          )
        ).reviews;
        return reviews.some(
          (review) => review.materialProposal?.baseRevisionId === revisionTwo!.revisionId
        )
          ? artifact
          : null;
      })
    )
  ).filter((artifact): artifact is ProposalArtifactSummary => artifact !== null);
  expect(proposals).toHaveLength(2);
  const proposalTexts = await Promise.all(proposals.map(proposalOriginal));
  await page.goto(
    `${stack.webUrl}/goals/${demoWorkspaceId()}/${threadId}/artifacts/${proposals[0]!.id}`
  );
  await expect(page.getByRole('region', { name: /reviewed artifact proposal/i })).toBeVisible();
  await expect(page.getByRole('region', { name: /recorded base revision/i })).toContainText(
    revisionTwoContent
  );
  await expect(page.getByRole('complementary', { name: 'Provenance and review' })).toContainText(
    threadId
  );
  const chosenRange = {
    materialId: primary.materialId,
    revisionId: revisionTwo!.revisionId,
    contentDigest: revisionTwo!.contentDigest,
    start: revisionTwoContent.indexOf('Revision two'),
    end: revisionTwoContent.indexOf('Revision two') + 'Revision two'.length,
    originalText: 'Revision two',
  };
  await page
    .getByRole('textbox', { name: 'Range start', exact: true })
    .fill(String(chosenRange.start));
  await page.getByRole('textbox', { name: 'Range end', exact: true }).fill(String(chosenRange.end));
  await page.getByRole('button', { name: 'Use feedback range', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Review feedback', exact: true })
    .fill('Keep this exact wording.');
  const turnsBeforeChoice = await threadTurnIds(threadId);
  await page
    .getByRole('textbox', { name: 'Selection reason', exact: true })
    .fill('Use the first exact candidate.');
  await page.getByRole('button', { name: 'Select candidate', exact: true }).click();
  await expect(page.getByText('Candidate selected.', { exact: true })).toBeVisible();
  await expect(page.getByText('Awaiting decision.', { exact: true })).toBeVisible();
  expect(await threadTurnIds(threadId)).toEqual(turnsBeforeChoice);
  const previousViewport = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: 800, height: 600 });
  const overflow = await page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);
  await expect(page.getByRole('region', { name: /reviewed artifact proposal/i })).toBeVisible();
  const accept = page.getByRole('button', { name: /^Accept$/ });
  await accept.scrollIntoViewIfNeeded();
  await expect(accept).toBeVisible();
  await accept.click();
  await expect(page.getByRole('status', { name: 'Artifact review' })).toContainText('Approved');
  const decidedReview = (
    await getJson<{ reviews: ArtifactReviewView[] }>('/api/app/operations/artifact.review-list', {
      workspaceId: demoWorkspaceId(),
      artifactId: proposals[0]!.id,
    })
  ).reviews.find((review) => review.artifactVersion === proposals[0]!.version)!;
  expect(decidedReview.rangeFeedback).toEqual(chosenRange);
  expect(decidedReview.candidateSelections).toHaveLength(1);
  expect(decidedReview.candidateSelections[0]).toMatchObject({
    reason: 'Use the first exact candidate.',
  });
  await page.setViewportSize(previousViewport);

  await page.goto(
    `${stack.webUrl}/materials/${demoWorkspaceId()}/${threadId}/${primary.materialId}`
  );
  await expect(materialEditor).toHaveValue(proposalTexts[0]!);
  const revisionsAfterApply = await materialRevisions(primary.materialId);
  expect(revisionsAfterApply).toHaveLength(3);
  const appliedRevisions = revisionsAfterApply.filter(
    (revision) =>
      revision.revisionId !== revisionOne.revisionId &&
      revision.revisionId !== revisionTwo!.revisionId
  );
  expect(appliedRevisions).toHaveLength(1);
  const appliedRevision = appliedRevisions[0]!;
  await expect(materialRevision(primary.materialId, appliedRevision.revisionId)).resolves.toEqual(
    expect.objectContaining({
      revisionId: appliedRevision.revisionId,
      content: proposalTexts[0]!,
    })
  );
  const materialAfterApply = (
    await getJson<{ material: MaterialSummary }>('/api/app/operations/material.read', {
      workspaceId: demoWorkspaceId(),
      materialId: primary.materialId,
    })
  ).material;
  expect(materialAfterApply.currentRevisionId).toBe(appliedRevision.revisionId);
  const revisionThreeContent = '# Release note\n\nA newer user revision after proposal one.';
  await materialEditor.fill(revisionThreeContent);
  const revisionThreeSaveResponse = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'POST' ||
      new URL(response.url()).pathname !== '/api/app/operations/material.revision-save'
    )
      return false;
    const input = response.request().postDataJSON();
    return input.workspaceId === demoWorkspaceId() && input.materialId === primary.materialId;
  });
  await page.getByRole('button', { name: /^Save$/ }).click();
  const revisionThreeSave = await revisionThreeSaveResponse;
  expect(
    revisionThreeSave.ok(),
    `Revision three save response ${revisionThreeSave.status()}: ${await revisionThreeSave.text()}`
  ).toBe(true);
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  const revisionsAfterUserSave = await materialRevisions(primary.materialId);
  expect(revisionsAfterUserSave).toHaveLength(4);
  const userRevisions = revisionsAfterUserSave.filter(
    (revision) =>
      !revisionsAfterApply.some((candidate) => candidate.revisionId === revision.revisionId)
  );
  expect(userRevisions).toHaveLength(1);
  const userRevision = userRevisions[0]!;
  await expect(materialRevision(primary.materialId, userRevision.revisionId)).resolves.toEqual(
    expect.objectContaining({ revisionId: userRevision.revisionId, content: revisionThreeContent })
  );
  const materialAfterUserSave = (
    await getJson<{ material: MaterialSummary }>('/api/app/operations/material.read', {
      workspaceId: demoWorkspaceId(),
      materialId: primary.materialId,
    })
  ).material;
  expect(materialAfterUserSave.currentRevisionId).toBe(userRevision.revisionId);
  const revisionIdsAfterUserSave = revisionsAfterUserSave
    .map((revision) => revision.revisionId)
    .sort();

  await page.goto(
    `${stack.webUrl}/goals/${demoWorkspaceId()}/${threadId}/artifacts/${proposals[1]!.id}`
  );
  const reviewedProposal = page.getByRole('region', { name: /reviewed artifact proposal/i });
  const recordedBase = page.getByRole('region', { name: /recorded base revision/i });
  await expect(reviewedProposal).toBeVisible();
  await expect(reviewedProposal).toContainText(proposalTexts[1]!);
  await expect(recordedBase).toContainText(revisionTwoContent);
  await page.getByRole('button', { name: /^Accept$/ }).click();
  await expect(page.getByText(/conflict|changed since the proposal base/i)).toBeVisible();
  await expect(page.getByText('Awaiting decision.')).toBeVisible();
  const revisionsAfterConflict = await materialRevisions(primary.materialId);
  expect(revisionsAfterConflict.map((revision) => revision.revisionId).sort()).toEqual(
    revisionIdsAfterUserSave
  );
  const materialAfterConflict = (
    await getJson<{ material: MaterialSummary }>('/api/app/operations/material.read', {
      workspaceId: demoWorkspaceId(),
      materialId: primary.materialId,
    })
  ).material;
  expect(materialAfterConflict.currentRevisionId).toBe(userRevision.revisionId);
  const retainedProposal = (
    await getJson<{ items: ProposalArtifactSummary[] }>('/api/app/operations/artifact.list', {
      workspaceId: demoWorkspaceId(),
    })
  ).items.find((artifact) => artifact.id === proposals[1]!.id)!;
  expect(retainedProposal.version).toBe(proposals[1]!.version);
  expect(retainedProposal.contentDigest).toBe(proposals[1]!.contentDigest);
  expect(await proposalOriginal(retainedProposal)).toBe(proposalTexts[1]!);

  await stack.restartCore();
  if (stack.host) {
    stack.host.exported = exportProposal;
    stack.host.worker = finishReceived;
  }
  await page.reload();
  await expect(page.getByText('Awaiting decision.')).toBeVisible();
  await expect(page.getByRole('region', { name: /reviewed artifact proposal/i })).toContainText(
    proposalTexts[1]!
  );
  await expect(page.getByRole('region', { name: /recorded base revision/i })).toContainText(
    revisionTwoContent
  );
  await page.goto(
    `${stack.webUrl}/materials/${demoWorkspaceId()}/${threadId}/${primary.materialId}`
  );
  const recoveredRevisions = await materialRevisions(primary.materialId);
  expect(recoveredRevisions.map((revision) => revision.revisionId).sort()).toEqual(
    revisionIdsAfterUserSave
  );
  const recoveredRevisionViews = await Promise.all(
    recoveredRevisions.map((revision) => materialRevision(primary.materialId, revision.revisionId))
  );
  expect(
    Object.fromEntries(
      recoveredRevisionViews.map((revision) => [revision.revisionId, revision.content])
    )
  ).toEqual({
    [revisionOne.revisionId]: revisionOneContent,
    [revisionTwo!.revisionId]: revisionTwoContent,
    [appliedRevision.revisionId]: proposalTexts[0]!,
    [userRevision.revisionId]: revisionThreeContent,
  });
  const recoveredProjection = (
    await getJson<{ material: ThreadMaterialSummary | null }>(
      '/api/app/operations/material.thread-read',
      { workspaceId: demoWorkspaceId(), threadId: threadId }
    )
  ).material;
  expect(recoveredProjection).not.toBeNull();
  expect(recoveredProjection).toMatchObject({
    resource: {
      materialId: primary.materialId,
      currentRevisionId: userRevision.revisionId,
    },
    currentRevision: { revisionId: userRevision.revisionId },
    inclusionState: 'included',
    latestQueuedRevisionId: userRevision.revisionId,
    lastWorkerSeenRevisionId: revisionTwo!.revisionId,
    currentTurnRevisionId: null,
  });
  const recoveredThreadMaterial = page.getByRole('region', { name: 'Thread Material' });
  await expect(recoveredThreadMaterial.getByText('bound', { exact: true })).toBeVisible();
  await expect(recoveredThreadMaterial.getByText('included', { exact: true })).toBeVisible();
  await expect(
    recoveredThreadMaterial
      .getByText('Current revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText(userRevision.revisionId);
  await expect(
    recoveredThreadMaterial
      .getByText('Queued revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText(userRevision.revisionId);
  await expect(
    recoveredThreadMaterial
      .getByText('Worker-seen revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText(revisionTwo!.revisionId);
  await expect(
    recoveredThreadMaterial
      .getByText('Current-turn revision', { exact: true })
      .locator('..')
      .locator('dd')
  ).toHaveText('Unknown / none / not available');
  await page.goto(
    `${stack.webUrl}/goals/${demoWorkspaceId()}/${threadId}/artifacts/${proposals[0]!.id}`
  );
  await expect(page.getByRole('region', { name: 'Recorded feedback range' })).toContainText(
    chosenRange.originalText
  );
  await expect(page.getByText('Use the first exact candidate.', { exact: true })).toBeVisible();
  const recoveredReview = (
    await getJson<{ reviews: ArtifactReviewView[] }>('/api/app/operations/artifact.review-list', {
      workspaceId: demoWorkspaceId(),
      artifactId: proposals[0]!.id,
    })
  ).reviews.find((review) => review.artifactVersion === proposals[0]!.version)!;
  expect(recoveredReview.rangeFeedback).toEqual(chosenRange);
  expect(recoveredReview.candidateSelections).toEqual(decidedReview.candidateSelections);
  const beforeUse = await threadTurnIds(threadId);
  const sourceWorkspaceId = demoWorkspaceId();
  const projected = (
    await getJson<{
      items: Array<{
        thread: { id: string; owner: { kind: string; workspaceId?: string } };
        activity: string;
      }>;
    }>('/api/app/operations/conversation.navigation', { workspaceId: sourceWorkspaceId })
  ).items.find((row) => row.thread.id === threadId);
  expect(projected?.thread.owner).toEqual({ kind: 'workspace', workspaceId: sourceWorkspaceId });
  expect(projected?.activity).toBe('task');
  await page.getByRole('button', { name: 'Use in next Turn', exact: true }).click();
  await expect(page).toHaveURL(`${stack.webUrl}/w/${sourceWorkspaceId}/t/${threadId}`);
  await expect(page.getByRole('group', { name: 'Selected artifacts' })).toBeVisible();
  expect(await threadTurnIds(threadId)).toEqual(beforeUse);
  await expect(
    page.getByRole('feed').getByText('Which summary tone should the simulator use?')
  ).toHaveCount(0);
  await page
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill('Continue from this exact candidate.');
  const nextTurnResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/conversation.submit' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const nextResponse = await nextTurnResponse;
  expect(nextResponse.status(), await nextResponse.text()).toBe(202);
  const handoffPayload = nextResponse.request().postDataJSON();
  expect(handoffPayload.artifactRefs).toEqual([
    { artifactId: proposals[0]!.id, artifactVersion: proposals[0]!.version },
  ]);
  const nextTurn = SubmitConversationResponseSchema.parse(await nextResponse.json());
  // conversation.submit returns 202 while the Worker Turn is still queued or running.
  // The chosen target is available again only after that Turn ends.
  await expect
    .poll(
      async () => {
        if (stack?.host?.failure) throw stack.host.failure;
        const snapshot = await getJson<{ status: string }>('/api/app/operations/turn.read', {
          workspaceId: nextTurn.receivingWorkspaceId,
          threadId: nextTurn.receivingThreadId,
          turnId: nextTurn.turn.id,
        });
        return snapshot.status;
      },
      { timeout: 15_000 }
    )
    .toBe('completed');
  const handoffTargets = await getJson<{
    targets: Array<{ targetRef: string; kind: string; availability: string }>;
  }>('/api/app/operations/conversation.targets', {
    workspaceId: sourceWorkspaceId,
    threadId,
  });
  const admittedTarget = handoffTargets.targets.find(
    (target) => target.targetRef === handoffPayload.targetRef
  );
  expect(admittedTarget?.availability).toBe('available');
  expect(['new-task-worker', 'warm-worker', 'running-worker']).toContain(admittedTarget?.kind);
  let nextItems: Array<{
    id: string;
    type: string;
    turnId: string;
    artifactId?: string;
    artifactVersion?: number;
    text?: string;
  }> = [];
  // 202 and the Worker request Item precede accepted Context Package delivery.
  // S39's turn.read digest requires live proof and can be null while an owner is busy.
  await expect(async () => {
    const snapshot = await getJson<{ contextPackageDigest: string | null }>(
      '/api/app/operations/turn.read',
      {
        workspaceId: nextTurn.receivingWorkspaceId,
        threadId: nextTurn.receivingThreadId,
        turnId: nextTurn.turn.id,
      }
    );
    expect(snapshot.contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
  }).toPass({ timeout: 30_000 });
  await expect(async () => {
    nextItems = (
      await getJson<{ items: typeof nextItems }>('/api/app/operations/thread.items', {
        workspaceId: nextTurn.receivingWorkspaceId,
        threadId: nextTurn.receivingThreadId,
      })
    ).items.filter((item) => item.turnId === nextTurn.turn.id);
    expect(nextItems.find((item) => item.type === 'user-message')?.text).toBeTruthy();
  }).toPass({ timeout: 15_000 });
  expect(nextItems).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'artifact-reference',
        artifactId: proposals[0]!.id,
        artifactVersion: proposals[0]!.version,
      }),
    ])
  );
  const workerRequest = nextItems.find((item) => item.type === 'user-message');
  // The Thread keeps the person's words. The exact candidate is the artifact-reference Item of the same Turn.
  expect(workerRequest?.text).toBe('Continue from this exact candidate.');
  // Originals stay at their source: the selected version still downloads with the same text.
  expect(await proposalOriginal(proposals[0]!)).toBe(proposalTexts[0]!);
  expect(browserRuntimeErrors, 'Plane 1 browser flow must not raise runtime errors').toEqual([]);
  await expect(page.locator('body')).not.toContainText('sk-openkit');
});
