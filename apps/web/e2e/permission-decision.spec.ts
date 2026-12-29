import { createCoreClient } from '@openkit/core-client';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, test } from '@playwright/test';
import { ok } from '../../nanocore/src/test-support/core-process.js';
import { proposePolicy } from '../../nanocore/src/test-support/model-provider-stub.js';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoSeriousAxeViolations } from './_lib/axe.js';
import { expectNoHorizontalOverflow, ownerOperations } from './_lib/person-operations.js';
import {
  bindTeamEcho,
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';
import { publicCore } from './_lib/stand-in-workers.js';

let stack: IsolatedWebStack | null = null;
let echo: { url: string; close(): Promise<void> } | null = null;
test.afterEach(async () => {
  await echo?.close();
  echo = null;
  await stack?.stop();
  stack = null;
});

test('a person goes from a Tool call to why it was allowed and back, on a desktop and a phone', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startWorkerWebStack();
  const { demo, host, owner, provider } = stack;
  if (!demo || !host || !owner || !provider) {
    throw new Error('Expected Demo Workspace, Host, owner and stand-in model provider.');
  }
  const { workspaceId, threadId } = demo;
  echo = await bindTeamEcho(stack.coreUrl, workspaceId, owner.token);
  const operation = ownerOperations(stack);
  const { userId } = (await operation('user.lookup', { selector: { email: owner.email } })) as {
    userId: string;
  };
  const adminClient = createCoreClient({
    baseUrl: stack.coreUrl,
    headers: { authorization: `Bearer ${owner.token}` },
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
  const connectionId = `sha256:${sha256CanonicalJson({
    id: 'echo',
    enabled: true,
    transport: { kind: 'http', endpoint: echo.url, headers: {} },
    credentialBindings: [],
    allowedTools: ['echo'],
    timeoutMs: 10_000,
    schemaPolicy: 'tracking',
    pinnedSchemaSnapshotId: null,
    packageRootDigest: null,
  })}`;
  const actionVersion = `sha256:${sha256CanonicalJson([
    {
      inputSchema: echoDef.inputSchema,
      name: echoDef.name,
      ...(echoDef.description !== undefined ? { description: echoDef.description } : {}),
    },
  ])}`;
  // Author an exact A-POL-102 external-action write exception via public administration operations
  // so Policy governs this unmarked Tool call and records an inspectable PermissionDecision.
  const liveCore = publicCore(stack.coreUrl, stack.dataRoot);
  const adminPerson = { userId, email: owner.email, session: ownerCookie(stack) };
  const proposal = await proposePolicy(liveCore, provider, adminPerson, (document) => ({
    ...document,
    statements: [
      ...document.statements,
      {
        id: 'allow-echo-write',
        kind: 'permission',
        state: 'active',
        effect: 'allow',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: userId },
        authority: { kind: 'human', userId },
        authoredAt: '2026-12-27T00:00:00.000Z',
        lifetime: {
          anchor: {
            owner: { kind: 'workspace', workspaceId },
            kind: 'workspace',
            id: workspaceId,
          },
        },
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['action.execute'],
          resources: [
            {
              kind: 'external-action',
              workspaceId,
              actionOrigin: 'mcp',
              connectionId,
              actionId: 'echo',
              actionVersion,
            },
          ],
        },
      },
    ],
  }));
  ok(await liveCore.call('administration.configuration-apply', proposal, adminPerson.session));
  await signInStandInOwner(stack, page);
  host.worker = async (turn) => {
    await turn.start();
    toolResult(await turn.tool('echo', 'echo', { message: 'hello' }));
    turn.say('The work is done.');
    accepted(await turn.finish());
  };
  const { turn } = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Check the notes.',
  })) as { turn: { id: string } };
  await expect
    .poll(
      async () => {
        if (host.failure) throw host.failure;
        return (await operation('turn.read', { workspaceId, threadId, turnId: turn.id })).status;
      },
      { timeout: 30_000 }
    )
    .toBe('completed');

  const run = `${stack.webUrl}/w/${workspaceId}/t/${threadId}?turn=${turn.id}&turnId=${turn.id}`;
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(run);
    if (viewport.width < 800) {
      await expect(
        page.getByRole('article').getByText('The work is done.', { exact: true })
      ).toBeVisible();
      await page.getByRole('button', { name: 'Timeline view: Summary' }).click();
      await page.getByRole('menuitem', { name: 'All activity' }).click();
      await expect(page.getByRole('dialog', { name: 'Steps', exact: true })).toBeVisible();
    } else {
      await page.getByRole('button', { name: 'All activity' }).last().click();
    }
    await page.getByRole('link', { name: 'Allowed by policy' }).click({ timeout: 20_000 });

    await expect(
      page.getByRole('heading', { level: 1, name: 'Permission decision' })
    ).toBeVisible();
    const decision = page.getByRole('region', { name: 'Decision' });
    await expect(decision.getByText('Allowed', { exact: true })).toBeVisible();
    await expect(
      decision.getByText('The role of the person in the Workspace allows it.')
    ).toBeVisible();
    await expect(decision.getByText('echo (echo)')).toBeVisible();
    // The owner asked for the run directly, and also answers for the Agent.
    await expect(decision.getByText('Browser owner')).toHaveCount(2);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page, `permission decision ${viewport.width}`);
    await page.screenshot({
      path: test.info().outputPath(`permission-decision-${viewport.width}.png`),
      fullPage: true,
    });

    await page.getByRole('link', { name: /^From: / }).click();
    await expect(page).toHaveURL(run);
  }

  // The list of the Workspace leads to the same page.
  await page.goto(`${stack.webUrl}/workspace/usage`);
  await page.getByRole('button', { name: 'Records' }).click();
  await page.getByRole('link', { name: 'tool.use' }).first().click({ timeout: 20_000 });
  await expect(page.getByRole('heading', { level: 1, name: 'Permission decision' })).toBeVisible();

  // A decision that does not exist says nothing about itself.
  await page.goto(page.url().replace(/.$/, (last) => (last === '0' ? '1' : '0')));
  await expect(page.getByText("This decision can't be shown")).toBeVisible();
});
