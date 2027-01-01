import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ListAuthorizedWorkspacesResponseSchema,
  SubmitConversationResponseSchema,
  ThreadTimelineResponseSchema,
} from '@openkit/app-api-schemas';
import { ThreadSchema, workspaceIdForOwner } from '@openkit/protocol';
import { expect, test } from '@playwright/test';
import { completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoHorizontalOverflow, ownerOperations } from './_lib/person-operations.js';
import {
  holdTurn,
  type IsolatedWebStack,
  signInStandInOwner,
  startIsolatedWebStack,
  startWorkerWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  const current = stack;
  stack = null;
  await current?.stop();
});

/** Exercises the browser selection and actual public carriage, not a mocked attachment upload. */
test('keeps files as local drafts and publishes exact originals only on the receiving Turn', async ({
  page,
}) => {
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const runtimeErrors: string[] = [];
  const artifactImports: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/app/operations/artifact.import')
      artifactImports.push(request.method());
  });
  const workspaces = await fetch(`${stack.coreUrl}/api/app/operations/workspace.list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(workspaces.status).toBe(200);
  const workspace = ListAuthorizedWorkspacesResponseSchema.parse(
    await workspaces.json()
  ).items.find(({ workspace }) => workspace.id === stack.demo?.workspaceId)?.workspace;
  expect(workspace).toBeTruthy();
  const workspaceId = workspace!.id;
  const artifactInventory = async () => {
    const response = await fetch(`${stack!.coreUrl}/api/app/operations/artifact.list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const before = await artifactInventory();
  await page.goto(`${stack.webUrl}/new`);
  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  const originals = [
    {
      name: 'exact-original.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from([0, 0xff, 0x80, 13, 10]),
    },
    { name: 'empty-original.data', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
  ];
  // The Assistant composer offers no Worker target, so shared Worker work starts from New Task.
  // B2: New Task lives in the Workspace group's ⋯ menu until the B3 Composer.
  await navigation.getByRole('button', { name: `${workspace!.name} options`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'New Task', exact: true }).click();
  const newTask = page.getByRole('dialog', { name: 'New Task' });
  await newTask
    .getByRole('textbox', { name: 'Brief' })
    .fill('Inspect the attached exact originals.');
  await newTask.getByLabel('Task files').setInputFiles(originals);
  expect(artifactImports).toEqual([]);
  expect(await artifactInventory()).toEqual(before);

  await newTask.getByRole('button', { name: 'Start Task', exact: true }).click();
  const disclosure = page.getByRole('dialog', { name: 'Share selected files with Worker' });
  await expect(disclosure.getByLabel('Work brief')).toHaveText(
    'Inspect the attached exact originals.'
  );
  for (const file of originals)
    await expect(disclosure.getByText(file.name, { exact: true })).toBeVisible();
  expect(await artifactInventory()).toEqual(before);
  const provisionalThread = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/thread.create' &&
      response.request().method() === 'POST'
  );
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/conversation.submit' &&
      response.request().headers()['content-type'] === 'application/vnd.openkit.conversation-files'
  );
  await disclosure.getByRole('button', { name: 'Share files and send' }).click();
  const createdResponse = await provisionalThread;
  expect(createdResponse.request().postDataJSON()).toMatchObject({
    name: 'Inspect the attached exact originals.',
    visibility: 'workspace',
  });
  expect(ThreadSchema.parse(await createdResponse.json()).visibility).toBe('workspace');
  const response = await accepted;
  expect(response.status(), await response.text()).toBe(202);
  const result = SubmitConversationResponseSchema.parse(await response.json());
  expect(result.turn.owner.kind).toBe('workspace');
  expect(result.turn.owner.workspaceId).toBe(workspaceId);
  const turnWorkspaceId = workspaceIdForOwner(result.turn.owner);
  expect(result.turn.fileInputs).toEqual(
    originals.map((file) => ({
      name: file.name,
      mediaType: file.mimeType,
      sizeBytes: file.buffer.length,
      contentDigest: `sha256:${createHash('sha256').update(file.buffer).digest('hex')}`,
    }))
  );
  for (const [ordinal, file] of originals.entries()) {
    const payload = await readFile(
      join(
        stack.dataRoot,
        'workspaces',
        turnWorkspaceId,
        'threads',
        result.turn.threadId,
        'turns',
        result.turn.id,
        'inputs',
        String(ordinal),
        'payload'
      )
    );
    expect(payload).toEqual(file.buffer);
  }
  expect(artifactImports).toEqual([]);
  expect(runtimeErrors).toEqual([]);
});

test('an unanswered Task keeps its file and message together when the Worker can take a note', async ({
  page,
}) => {
  test.setTimeout(180_000);
  stack = await startWorkerWebStack();
  const { demo, host, webUrl, dataRoot } = stack;
  if (!demo || !host) throw new Error('Expected a Workspace and Worker.');
  const { workspaceId } = demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);
  const { id: threadId } = ThreadSchema.parse(
    await operation('thread.create', { workspaceId, name: 'Review notes', visibility: 'workspace' })
  );
  host.worker = completeTurn;
  const { turn } = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Prepare the review.',
  })) as { turn: { id: string } };
  await expect
    .poll(
      async () => (await operation('turn.read', { workspaceId, threadId, turnId: turn.id })).status,
      { timeout: 30_000 }
    )
    .toBe('completed');

  const run = holdTurn();
  host.worker = run.worker;
  try {
    const requests: string[] = [];
    const steers: string[] = [];
    const path = '/api/app/operations/conversation.submit';
    const binary = 'application/vnd.openkit.conversation-files';
    page.on('request', (request) => {
      if (request.url().endsWith(path)) requests.push(request.headers()['x-openkit-request-id']!);
      if (request.url().endsWith('/task.steer')) steers.push(request.method());
    });
    // Let the server receive the original bytes before losing the reply.
    await page.route(`**${path}`, async (route) => {
      if (route.request().headers()['content-type'] !== binary) return route.continue();
      const response = await route.fetch();
      expect(response.status(), await response.text()).toBe(202);
      await route.abort();
    });
    await page.goto(`${webUrl}/w/${workspaceId}/t/${threadId}`);
    const message = page.getByRole('textbox', { name: 'Message' });
    const text = 'Review the attached notes.';
    const buffer = Buffer.from([0, 128, 255, 10]);
    await message.fill(text);
    await page.getByRole('button', { name: 'Add artifact or upload attachment' }).click();
    await page
      .getByLabel('Attach files')
      .setInputFiles({ name: 'notes.bin', mimeType: 'application/octet-stream', buffer });
    await page.getByRole('button', { name: 'Send message' }).click();
    const confirm = page.getByRole('button', { name: 'Share files and send' });
    const unknown = page.getByText("We don't know if your message arrived.");
    await expect(confirm.or(unknown)).toBeVisible();
    if (await confirm.isVisible()) await confirm.click();
    await expect(unknown).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBeTruthy();
    const original = requests[0]!;
    const scope = { workspaceId, threadId };
    await expect
      .poll(
        async () => {
          const catalog = await operation('conversation.targets', scope);
          return (catalog.targets as { steerAvailability?: string }[]).some(
            (t) => t.steerAvailability === 'available'
          );
        },
        { timeout: 30_000 }
      )
      .toBe(true);
    const look = page.getByRole('button', { name: 'Look again' });
    await look.click();
    await expect(page.getByText(/Check the conversation above/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Steer', exact: true })).toHaveCount(0);
    await expect(message).toHaveValue(text);
    await expect(message).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Remove file notes.bin' })).toHaveCount(0);
    await expect(page.getByText('notes.bin', { exact: true }).last()).toBeVisible();
    expect(requests).toEqual([original, original]);

    const capture = async (state: string) => {
      const shots = process.env.OPENKIT_E2E_SHOTS_DIR;
      if (!shots) return;
      for (const [size, width, height] of [
        ['wide', 1280, 850],
        ['phone', 390, 844],
      ] as const) {
        await page.setViewportSize({ width, height });
        if (await look.isVisible()) await look.scrollIntoViewIfNeeded();
        await expectNoHorizontalOverflow(page);
        await page.screenshot({ path: join(shots, `${state}-${size}.png`) });
      }
    };
    await capture('unanswered');
    const repeat = page.getByRole('button', { name: 'Send the same again' });
    await page.route(`**${path}`, (route) => route.abort(), { times: 1 });
    await repeat.click();
    await expect(page.getByText(/Couldn't check just now/)).toBeVisible();
    await capture('could-not-check');
    const replay = page.waitForResponse(
      (response) => response.url().endsWith(path) && response.status() === 202
    );
    await repeat.click();
    const result = SubmitConversationResponseSchema.parse(await (await replay).json());
    await expect(unknown).toHaveCount(0);
    await expect(message).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible();
    await capture('confirmed');
    expect(steers).toEqual([]);
    expect(requests).toEqual([original, original, original, original]);
    const timeline = ThreadTimelineResponseSchema.parse(
      await operation('thread.timeline', { ...scope, anchor: { kind: 'latest' } })
    );
    expect(timeline.runs.map((run) => run.id)).toEqual([turn.id, result.turn.id]);
    expect(
      await readFile(
        join(
          dataRoot,
          'workspaces',
          workspaceId,
          'threads',
          threadId,
          'turns',
          result.turn.id,
          'inputs',
          '0',
          'payload'
        )
      )
    ).toEqual(buffer);
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.route('**/api/app/operations/thread.update', (route) => route.abort(), {
      times: 1,
    });
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Rename thread' }).click();
    await page.getByRole('textbox', { name: 'Thread name' }).fill('Review meeting notes');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText("We don't know if the thread was renamed.")).toBeVisible();
    await expect(repeat).toHaveCount(0);
    await capture('rename');
  } finally {
    run.release();
  }
});
