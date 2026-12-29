import { createHash, randomUUID } from 'node:crypto';
import { createCoreClient } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import { postWhenCaptureAllows } from './_lib/capture-fence.js';
import {
  bindTeamEcho,
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startIsolatedWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;
let echo: { close(): Promise<void> } | null = null;

test.afterEach(async () => {
  await echo?.close();
  echo = null;
  await stack?.stop();
  stack = null;
});

/** Native browser actions must use the retained exact source and preserve drafts on local failure. */
test('edits and refreshes native Kernel data, reopens after restart and groups an independent Tool source', async ({
  page,
}) => {
  test.setTimeout(180_000);
  stack = await startIsolatedWebStack({
    mode: 'server',
    useSimulator: true,
    withWorkers: true,
  });
  const demo = stack.demo;
  if (!demo) throw new Error('The server stack created no Demo Workspace.');
  const host = stack.host;
  if (!host) throw new Error('The server stack prepared no stand-in Host.');
  let releaseTurn = (): void => undefined;
  const turnHeld = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const session = ownerCookie(stack);
  const { workspaceId, threadId } = demo;
  const coreUrl = stack.coreUrl;
  if (!stack.owner) throw new Error('The server stack created no owner session.');
  echo = await bindTeamEcho(coreUrl, workspaceId, stack.owner.token);
  const adminClient = createCoreClient({
    baseUrl: coreUrl,
    headers: { authorization: `Bearer ${stack.owner.token}` },
  });
  const catalog = await adminClient.operations['catalog.read']({ workspaceId });
  const echoEntry = catalog.mcp.find((server) => server.id === 'echo');
  if (!echoEntry?.currentVersionDigest) throw new Error('Expected bound echo MCP entry.');
  const echoPreview = await adminClient.operations['administration.mcp-discovery-preview']({
    catalogScope: { kind: 'workspace', workspaceId },
    mcpId: echoEntry.id,
    versionDigest: echoEntry.currentVersionDigest,
    expectedRevision: catalog.revision,
    expectedBindingRevision: echoEntry.bindingRevision || null,
    credentialBindings: [],
    timeoutMs: 10_000,
  });
  const echoDef = echoPreview.tools.find((tool) => tool.name === 'echo');
  if (!echoDef) throw new Error('Expected discovered echo tool definition.');
  await adminClient.operations['catalog.mcp-binding']({
    workspaceId,
    mcpId: echoEntry.id,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 10_000,
    credentialBindings: [],
    bindingRevision: echoEntry.bindingRevision,
    expectedRevision: catalog.revision,
    personActions: {
      tools: [{ name: 'echo', effect: 'read', definition: echoDef }],
      credentialBindings: [],
    },
    requestId: randomUUID(),
  });

  const operation = async (name: string, input: unknown) => {
    const body = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const requestId =
      typeof body.requestId === 'string' && body.requestId.length > 0
        ? body.requestId
        : randomUUID();
    const response = await fetch(`${coreUrl}/api/app/operations/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': requestId,
        ...session,
      },
      body: JSON.stringify(input),
    });
    const bodyText = await response.text();
    expect(
      response.ok,
      [
        `operation ${name} HTTP ${response.status} ${response.statusText}: ${bodyText}`,
        stack?.coreLog() ? `Core HTTP and error lines:\n${stack.coreLog()}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    ).toBe(true);
    return JSON.parse(bodyText) as Record<string, unknown>;
  };

  const createdApp = await operation('kernel.apps.create', {
    workspaceId,
    requestId: randomUUID(),
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Native browser notes',
    purpose: 'Preserve local-only annotations without copying external records.',
    collections: [
      {
        name: 'notes',
        type: 'base',
        description: 'Local annotations.',
        indexes: [],
        fields: [
          {
            name: 'note',
            type: 'text',
            required: true,
            description: 'A local annotation owned by this Kernel.',
          },
        ],
      },
    ],
  });
  const appId = createdApp.appId as string;
  const createdRecord = await operation('kernel.records.create', {
    workspaceId,
    appId,
    collection: 'notes',
    schemaRevision: 1,
    requestId: randomUUID(),
    data: { note: 'Before Worker update' },
  });
  const recordId = createdRecord.id as string;
  await operation('kernel.records.update', {
    workspaceId,
    appId,
    collection: 'notes',
    recordId,
    schemaRevision: 1,
    expectedRecordRevision: createdRecord.revision,
    requestId: randomUUID(),
    data: { note: 'Original local note' },
  });
  const app = await operation('kernel.apps.get', { workspaceId, appId });
  const collection = (
    app.schema as { collections: Array<{ id: string; fields: Array<{ id: string }> }> }
  ).collections[0]!;

  host.worker = async (turn) => {
    await turn.start();
    toolResult(await turn.tool('echo', 'echo', { message: 'independent observation' }));
    await turnHeld;
    turn.say('The work is done.');
    accepted(await turn.finish());
  };
  const requestId = randomUUID();
  const started = await postWhenCaptureAllows(
    page.request,
    `${coreUrl}/api/app/operations/task.start`,
    {
      headers: { 'x-openkit-request-id': requestId, ...session },
      data: {
        workspaceId,
        threadId,
        input: 'Update the retained local note.',
        requestId,
      },
    }
  );
  const startedBody = await started.text();
  expect(started.status(), `Task start: ${startedBody}`).toBe(202);
  const turnId = (JSON.parse(startedBody) as { turn: { id: string } }).turn.id;

  await expect
    .poll(
      async () => {
        const turn = await operation('turn.read', { workspaceId, threadId, turnId });
        return turn.status;
      },
      { timeout: 30_000, message: 'The Task Turn must stay running long enough to publish.' }
    )
    .toBe('running');

  const messages = (surfaceId: string, components: unknown[]) => [
    {
      version: 'v0.9',
      createSurface: {
        surfaceId,
        catalogId: 'urn:openkit:a2ui:catalog:native:v1',
        sendDataModel: false,
      },
    },
    { version: 'v0.9', updateComponents: { surfaceId, components } },
  ];
  const notePresentation = await operation('generative-ui.publish', {
    workspaceId,
    threadId,
    turnId,
    requestId: randomUUID(),
    title: 'Edit local note',
    fallbackText: 'Local note editor',
    messages: messages('native-note', [
      { id: 'root', component: 'Column', children: ['note', 'save', 'refresh'] },
      {
        id: 'note',
        component: 'TextField',
        label: 'Local note',
        value: { path: '/records/0/data/note' },
      },
      {
        id: 'save',
        component: 'Button',
        child: 'save-label',
        action: {
          event: {
            name: 'save',
            context: {
              expectedRecordRevision: { path: '/records/0/revision' },
              values: { path: '/records/0/data' },
            },
          },
        },
      },
      { id: 'save-label', component: 'Text', text: 'Save local note' },
      {
        id: 'refresh',
        component: 'Button',
        child: 'refresh-label',
        action: { event: { name: 'refresh' } },
      },
      { id: 'refresh-label', component: 'Text', text: 'Refresh local note' },
    ]),
    source: {
      kind: 'kernel-records',
      appId,
      collectionId: collection.id,
      schemaRevision: 1,
      query: {
        page: 1,
        perPage: 1,
        filter: `id = ${JSON.stringify(recordId)}`,
        fields: 'note',
      },
    },
    actions: [
      {
        name: 'save',
        componentId: 'save',
        kind: 'kernel-record-update',
        recordId,
        writableFieldIds: [collection.fields[0]!.id],
      },
      { name: 'refresh', componentId: 'refresh', kind: 'refresh' },
    ],
  });
  const notePresentationId = notePresentation.id as string;

  let source: { id: string; type?: string; tool?: string; result?: string } | undefined;
  await expect
    .poll(
      async () => {
        if (host.failure) throw host.failure;
        const items = (await operation('thread.items', { workspaceId, threadId, limit: 100 })) as {
          items?: Array<{ id: string; type?: string; tool?: string; result?: string }>;
        };
        source = items.items?.find((item) => item.type === 'tool-call' && item.tool === 'echo');
        return source?.id;
      },
      { timeout: 20_000, message: 'The Thread must show the independent Tool source.' }
    )
    .toBeTruthy();
  const sourceText = source!.result ?? '';
  await operation('generative-ui.publish', {
    workspaceId,
    threadId,
    turnId,
    requestId: randomUUID(),
    title: 'Independent observation',
    fallbackText: sourceText,
    messages: messages('independent-observation', [
      { id: 'root', component: 'Text', text: { path: '/text' } },
    ]),
    source: {
      kind: 'item',
      itemId: source!.id,
      contentDigest: `sha256:${createHash('sha256').update(sourceText).digest('hex')}`,
    },
    actions: [],
  });

  const waitForBothPresentations = async () => {
    await expect
      .poll(
        async () =>
          ((await operation('kernel.apps.get', { workspaceId, appId })) as { lifecycle?: string })
            .lifecycle
      )
      .toBe('active');
    await expect
      .poll(async () => {
        const timeline = (await operation('thread.timeline', {
          workspaceId,
          threadId,
          anchor: { kind: 'latest' },
        })) as { runs?: Array<{ narrative?: Array<{ type?: string }> }> };
        return (timeline.runs ?? []).reduce(
          (count, run) =>
            count +
            (run.narrative ?? []).filter((item) => item.type === 'generative-ui-reference').length,
          0
        );
      })
      .toBe(2);
  };
  await waitForBothPresentations();
  await signInStandInOwner(stack, page);
  await page.goto(`${stack.webUrl}/chat/${workspaceId}/${threadId}`);
  const note = page.getByRole('textbox', { name: 'Local note', exact: true });
  const noteCard = page.locator('.ok-card').filter({ has: note }).last();
  await expect(note).toHaveValue('Original local note');
  await note.fill('Browser committed note');
  await page.getByRole('button', { name: 'Save local note', exact: true }).click();
  await expect
    .poll(
      async () =>
        (
          (await operation('kernel.records.get', {
            workspaceId,
            appId,
            collection: 'notes',
            recordId,
            schemaRevision: 1,
          })) as { data: { note: string } }
        ).data.note
    )
    .toBe('Browser committed note');
  await expect(noteCard.getByText('Refreshed', { exact: true })).toBeVisible();
  await expect(noteCard.getByText('Unsaved changes', { exact: true })).toBeHidden();
  await note.fill('Keep this unsaved draft');
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/app/operations/generative-ui.refresh') &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Refresh local note', exact: true }).click();
  await refreshed;
  await expect(noteCard.getByText('Refreshed', { exact: true })).toBeVisible();
  await expect(noteCard.locator('[data-observed-state="fresh"]')).toBeVisible();
  await expect(note).toHaveValue('Keep this unsaved draft');

  await operation('kernel.records.update', {
    workspaceId,
    appId,
    collection: 'notes',
    recordId,
    schemaRevision: 1,
    expectedRecordRevision: 3,
    requestId: randomUUID(),
    data: { note: 'Concurrent owner note' },
  });
  await page.getByRole('button', { name: 'Save local note', exact: true }).click();
  await expect(page.getByText('Operation conflict.', { exact: true })).toBeVisible();
  await expect(note).toHaveValue('Keep this unsaved draft');
  expect(
    (
      (await operation('kernel.records.get', {
        workspaceId,
        appId,
        collection: 'notes',
        recordId,
        schemaRevision: 1,
      })) as { data: { note: string } }
    ).data.note
  ).toBe('Concurrent owner note');
  await expect(page.getByText('Source history · echo', { exact: true })).toBeVisible();
  await expect(page.getByText(sourceText, { exact: true }).filter({ visible: true })).toHaveCount(
    1
  );

  await stack.restartCore();
  await waitForBothPresentations();
  const historicalPresentation = page.waitForResponse((response) => {
    const request = response.request();
    if (
      !response.url().endsWith('/api/app/operations/generative-ui.get') ||
      request.method() !== 'POST'
    )
      return false;
    const selectors = request.postDataJSON() as {
      workspaceId?: string;
      presentationId?: string;
    };
    return selectors.workspaceId === workspaceId && selectors.presentationId === notePresentationId;
  });
  await page.reload();
  expect((await historicalPresentation).ok()).toBe(true);
  await expect(note).toHaveValue('Original local note');
  const currentObservation = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/app/operations/generative-ui.refresh') &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Refresh local note', exact: true }).click();
  expect((await currentObservation).ok()).toBe(true);
  await expect(noteCard.getByText('Refreshed', { exact: true })).toBeVisible();
  await expect(noteCard.locator('[data-observed-state="fresh"]')).toBeVisible();
  await expect(note).toHaveValue('Concurrent owner note');
  expect(
    (
      (await operation('kernel.records.get', {
        workspaceId,
        appId,
        collection: 'notes',
        recordId,
        schemaRevision: 1,
      })) as { revision: number }
    ).revision
  ).toBe(4);
  releaseTurn();
});
