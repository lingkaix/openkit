import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorRefSchema, allocateEntityId, deriveEntityId } from '@openkit/protocol';
import type {
  CreateLightAppResponse,
  LightAppRecord,
  LightAppSchemaInput,
} from '@openkit/protocol/retained';
import { expect, test } from '@playwright/test';
import { shutdownControlStoreWorkerClient } from '../../nanocore/dist/storage/control-store-worker-client.js';
import {
  readFixtureNanoHost,
  seedDemoWorkspaceDataRoot,
  seedSyntheticLocalSchedulerTarget,
} from './_lib/demo-data.js';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;
let fixtureRoot: string | null = null;
let previousSimulatorFlag: string | undefined;

test.beforeEach(() => {
  previousSimulatorFlag = process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR;
  process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR = '1';
});

test.afterEach(async () => {
  try {
    await stack?.stop();
    stack = null;
    await shutdownControlStoreWorkerClient();
    if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = null;
  } finally {
    if (previousSimulatorFlag === undefined)
      delete process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR;
    else process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR = previousSimulatorFlag;
  }
});

/** Native browser actions must use the retained exact source and preserve drafts on local failure. */
test('edits and refreshes native Kernel data, reopens after restart and groups an independent Tool source', async ({
  page,
}) => {
  test.setTimeout(180_000);
  fixtureRoot = await mkdtemp(join(tmpdir(), 'openkit-generative-browser-'));
  await seedDemoWorkspaceDataRoot(fixtureRoot);
  const [
    { FsStore },
    { openCoreDb, openWorkspaceDb },
    { applyScopedMigrations },
    ui,
    { createHash },
  ] = await Promise.all([
    import('../../nanocore/dist/lib/store.js'),
    import('../../nanocore/dist/storage/db.js'),
    import('../../nanocore/dist/storage/migrate.js'),
    import('../../nanocore/dist/generative-ui/commands.js'),
    import('node:crypto'),
  ]);
  const store = new FsStore({ dataRoot: fixtureRoot });
  const workspaceId = store.listWorkspaces().find((workspace) => workspace.kind === 'code')!.id;
  const threadId = store.listThreads(workspaceId)[0]!.id;
  const coreDb = openCoreDb(fixtureRoot);
  const users = coreDb.sqlite.prepare("SELECT id FROM users WHERE kind = 'local'").all() as Array<{
    id: string;
  }>;
  expect(users).toHaveLength(1);
  const { readTestEvidence } = await import(
    '../../nanocore/dist/test-support/admitted-nanohost.js'
  );
  const readImageEvidence = async (dataRoot: string) => {
    await readFixtureNanoHost(dataRoot, async (readSnapshot) => {
      const ready = await readSnapshot('nanohost.available', []);
      if (ready.state !== 'ready') throw new Error(`Web e2e NanoHost image read: ${ready.reason}.`);
    });
    return readTestEvidence({ dataRoot }, (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_image_settlements').all()
    );
  };
  const imageEvidence = await readImageEvidence(fixtureRoot);
  expect(imageEvidence).toHaveLength(1);
  await seedDemoWorkspaceDataRoot(fixtureRoot);
  expect(await readImageEvidence(fixtureRoot)).toEqual(imageEvidence);
  const workspaceDb = openWorkspaceDb(fixtureRoot, workspaceId);
  applyScopedMigrations(workspaceDb);
  const actor = { kind: 'user' as const, id: users[0]!.id };
  // requiredTaskTurn only accepts a durable native cause. An ordinary user-input
  // Turn uses the same id startProductTurn derives, so policy context stays null
  // and the Worker call is not mistaken for a Goal Task.
  const admissionRequestId = randomUUID();
  const triggerActor = ActorRefSchema.parse(actor);
  const turnInput = 'Update the retained local note.';
  let turn: Awaited<ReturnType<typeof store.createTurn>>;
  const context = {
    store,
    workspaceDb,
    actor,
    dataRoot: fixtureRoot,
    workspaceId,
    requestId: randomUUID(),
    inflightCommands: new WeakMap(),
  };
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
  let appId: string;
  let recordId: string;
  let notePresentationId: string;
  const finish = Promise.withResolvers<void>();
  let execution: Promise<void> | undefined;
  try {
    const schema: LightAppSchemaInput = {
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
    };
    let app: CreateLightAppResponse;
    let record: LightAppRecord;
    // Production admission uses the native Simulator; no Provider or physical Host runs.
    const requireCore = createRequire(new URL('../../nanocore/package.json', import.meta.url));
    const [
      { Hono },
      { loadRuntimeConfig },
      { resolveAgentSetup },
      { resolveAgentEnvironmentPackageMetadataAsync, resolveSessionCompatibilityKey },
      { requireAgentEnvironmentPackageSnapshot },
      { SimulatedTurnExecutor },
      { createTestQueueEntry },
      attempts,
      { dispatchOpenkitGenerativeTool },
      { createDefaultWorkerControlGateway },
      { createDefaultWorkerMcpGateway },
      { registerWorkerMcpRoutes },
    ] = await Promise.all([
      import(requireCore.resolve('hono')),
      import('../../nanocore/dist/config/runtime-config.js'),
      import('../../nanocore/dist/agents/setup-resolver.js'),
      import('../../nanocore/dist/runtime/agent-environment.js'),
      import('../../nanocore/dist/runtime/aep-snapshot-ledger.js'),
      import('../../nanocore/dist/lib/simulator.js'),
      import('../../nanocore/dist/test-support/scheduler-admissions.js'),
      import('../../nanocore/dist/runtime/execution-attempt-records.js'),
      import('../../nanocore/dist/runtime/openkit-generative-mcp.js'),
      import('../../nanocore/dist/app.js'),
      import('../../nanocore/dist/runtime/worker-mcp-gateway.js'),
      import('../../nanocore/dist/worker-mcp-routes.js'),
    ]);
    const runtime = loadRuntimeConfig(fixtureRoot);
    const resolved = resolveAgentSetup(runtime.agentManifests[0]!, runtime);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.setup).not.toBeNull();
    const launchId = allocateEntityId('launch');
    const createdAt = new Date().toISOString();
    const agentId = resolved.setup!.manifest.id;
    turn = await store.createTurn(workspaceId, threadId, turnInput, triggerActor, null, {
      turnId: deriveEntityId('tu', [
        JSON.stringify(triggerActor),
        workspaceId,
        threadId,
        admissionRequestId,
        null,
      ]),
      agentId,
      triggerSource: { kind: 'user-input', summary: 'User started a worker turn.' },
    });
    const preparation = {
      coreDb,
      agentSetup: resolved.setup!,
      launchId,
      backend: { kind: 'openshell' as const },
      createdAt,
      requestId: admissionRequestId,
      triggerActor,
      turn,
      turnInput,
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    };
    const { preparedPackage, sessionCompatibilityKey } = await readFixtureNanoHost(
      fixtureRoot,
      async (readNanoHostEnvironment) => {
        const input = { ...preparation, readNanoHostEnvironment };
        return {
          preparedPackage: await resolveAgentEnvironmentPackageMetadataAsync(input),
          sessionCompatibilityKey: await resolveSessionCompatibilityKey(input),
        };
      }
    );
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `generative-browser-${randomUUID()}`,
      requestId: admissionRequestId,
      triggerActor,
      workspaceId,
      threadId,
      turnId: turn.id,
      text: turnInput,
      requestedAgentId: agentId,
    });
    const attempt = attempts.createSchedulerExecutionAttempt(coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    attempts.bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: attempt.attemptId,
      launchId,
    });
    const sandboxBindingRef = `generative-browser-${randomUUID()}`;
    attempts.finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId: attempt.attemptId,
      inputRef: preparedPackage.snapshotId,
      bindingRef: sandboxBindingRef,
    });
    await seedSyntheticLocalSchedulerTarget(fixtureRoot);
    const { reopenAdmittedTestNanoHost } = await import(
      '../../nanocore/dist/test-support/admitted-nanohost.js'
    );
    const nanoHostStorage = await reopenAdmittedTestNanoHost(coreDb);
    const entered = Promise.withResolvers<void>();
    const simulator = new SimulatedTurnExecutor({ coreDb });
    const submit = simulator.submit.bind(simulator);
    // Hold only continuation after the original native producer accepts this exact attempt.
    simulator.submit = async (request) => {
      const observation = await submit(request);
      expect(attempts.acceptSchedulerExecutionObservation(coreDb, observation)?.disposition).toBe(
        'accepted'
      );
      entered.resolve();
      await finish.promise;
      return observation;
    };
    execution = simulator.startTurn(store, turn.id, 'Update the retained local note.', {
      agentSetup: resolved.setup!,
      launchId,
      attemptId: attempt.attemptId,
      requestId: preparedPackage.scope.requestId,
      sessionCompatibilityKey,
      triggerActor: actor,
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    await Promise.race([entered.promise, execution]);
    expect(store.getTurnLineage(store.getTurnById(turn.id))?.launchId).toBe(launchId);
    const current = attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
    const environmentPackage = requireAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceId,
      current.inputRef!
    ).snapshot;
    expect(environmentPackage.observability.captureCoverage).toEqual({
      scope: 'server',
      value: 'on',
    });
    const workerControlGateway = createDefaultWorkerControlGateway(
      coreDb,
      undefined,
      nanoHostStorage
    );
    await workerControlGateway.waitForRestore();
    // The simulator supplies a package but no physical route lease.
    // Check bearer rejection at the relay, then exercise the actual Tool projection at its trusted entry.
    const registration = workerControlGateway.registerSession(environmentPackage, {
      sandboxBindingRef,
    });
    const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
    try {
      const route = new Hono();
      registerWorkerMcpRoutes({
        app: route,
        coreDb,
        store,
        runtimeConfig: () => runtime,
        workerControlGateway,
        workerMcpGateway,
      });
      const deniedWorker = await route.request('/api/worker-capabilities/mcp/openkit-generative', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${registration.workerCapabilityToken}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      expect(deniedWorker.status).toBe(401);
      const invokeTool = (name: string, args: Record<string, unknown>) =>
        dispatchOpenkitGenerativeTool(
          {
            ...context,
            coreDb,
            packageSnapshotId: environmentPackage.snapshotId,
            scope: environmentPackage.scope,
            protocolRequestId: randomUUID(),
          },
          name,
          args
        );
      const createdApp = await invokeTool('kernel_apps_create', { ...schema });
      app = createdApp.structuredContent as CreateLightAppResponse;
      appId = app.appId;
      const createdRecord = await invokeTool('kernel_records_create', {
        appId,
        collection: 'notes',
        schemaRevision: app.schemaRevision,
        data: { note: 'Before Worker update' },
      });
      record = createdRecord.structuredContent as LightAppRecord;
      recordId = record.id;
      expect(record).toMatchObject({ revision: 1, schemaRevision: app.schemaRevision });
      const updated = await invokeTool('kernel_records_update', {
        appId,
        collection: 'notes',
        recordId,
        schemaRevision: app.schemaRevision,
        expectedRecordRevision: record.revision,
        data: { note: 'Original local note' },
      });
      expect(updated.structuredContent).toMatchObject({
        id: recordId,
        schemaRevision: app.schemaRevision,
        revision: 2,
        data: { note: 'Original local note' },
      });
    } finally {
      workerControlGateway.unregisterSession(environmentPackage.snapshotId);
      await workerMcpGateway.close();
    }
    const collection = app.schema!.collections[0]!;
    const notePresentation = await ui.publishGenerativePresentation(
      { ...context, requestId: randomUUID() },
      {
        threadId,
        turnId: turn.id,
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
          schemaRevision: app.schemaRevision,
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
      }
    );
    notePresentationId = notePresentation.id;
    const text = 'External source observation: 3 matches.';
    const source = await store.createItem({
      id: 'it_00000000-0000-7000-8000-000000000059',
      owner: { kind: 'workspace', workspaceId: workspaceId },
      threadId,
      turnId: turn.id,
      type: 'tool-call',
      status: 'completed',
      tool: 'selected-source-query',
      server: 'local-test',
      arguments: {},
      result: text,
      error: null,
      durationMs: 1,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    await ui.publishGenerativePresentation(
      { ...context, requestId: randomUUID() },
      {
        threadId,
        turnId: turn.id,
        title: 'Independent observation',
        fallbackText: text,
        messages: messages('independent-observation', [
          { id: 'root', component: 'Text', text: { path: '/text' } },
        ]),
        source: {
          kind: 'item',
          itemId: source.id,
          contentDigest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
        },
        actions: [],
      }
    );
    finish.resolve();
    await execution;
    expect(store.getTurnById(turn.id).status).toBe('completed');
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase).toBe(
      'closed'
    );
  } finally {
    finish.resolve();
    try {
      // The original promise is checked before MCP and on normal completion; keep primary failures.
      await execution?.catch(() => {
        console.error('generative-native-execution-drain-refusal');
      });
    } finally {
      try {
        workspaceDb.sqlite.close();
      } finally {
        coreDb.sqlite.close();
      }
    }
  }

  await shutdownControlStoreWorkerClient();
  stack = await startIsolatedWebStack({ mode: 'local', dataRoot: fixtureRoot, useSimulator: true });
  const coreUrl = stack.coreUrl;
  const operation = async (name: string, input: unknown) => {
    const response = await fetch(`${coreUrl}/api/app/operations/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
      body: JSON.stringify(input),
    });
    // Node fetch is absent from the Playwright trace, so a non-2xx must keep status and body.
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
    return JSON.parse(bodyText) as unknown;
  };
  // The server can answer HTTP before Light App read authority is acknowledged.
  // Until then the timeline hides the Kernel presentation and the note field never mounts.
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
          await operation('kernel.records.get', {
            workspaceId,
            appId,
            collection: 'notes',
            recordId,
            schemaRevision: 1,
          })
        ).data.note
    )
    .toBe('Browser committed note');
  // The server row can commit before the browser applies the Save response to its surface.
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

  // A distinct owner write makes the displayed compare-and-set revision stale.
  await operation('kernel.records.update', {
    workspaceId,
    appId,
    collection: 'notes',
    recordId,
    schemaRevision: 1,
    expectedRecordRevision: 3,
    data: { note: 'Concurrent owner note' },
  });
  await page.getByRole('button', { name: 'Save local note', exact: true }).click();
  await expect(page.getByText('Record revision is stale.', { exact: true })).toBeVisible();
  await expect(note).toHaveValue('Keep this unsaved draft');
  expect(
    (
      await operation('kernel.records.get', {
        workspaceId,
        appId,
        collection: 'notes',
        recordId,
        schemaRevision: 1,
      })
    ).data.note
  ).toBe('Concurrent owner note');
  await expect(
    page.getByText('Source history · selected-source-query', { exact: true })
  ).toBeVisible();
  await expect(
    page
      .getByText('External source observation: 3 matches.', { exact: true })
      .filter({ visible: true })
  ).toHaveCount(1);

  await stack.restartCore();
  await waitForBothPresentations();
  // Reload must reach this presentation's native read before its content assertion starts.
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
      await operation('kernel.records.get', {
        workspaceId,
        appId,
        collection: 'notes',
        recordId,
        schemaRevision: 1,
      })
    ).revision
  ).toBe(4);
});
