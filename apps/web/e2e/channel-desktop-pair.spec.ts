import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  completeServerBootstrap,
  type IsolatedWebStack,
  startIsolatedWebStack,
} from './_lib/servers.js';

const PASSWORD = 'OpenKit-channel-pair-2026!';
const ADMIN = { email: 'pair-admin@example.test', name: 'Pair Administrator' };
const ALICE = { email: 'pair-alice@example.test', name: 'Alice Member' };
const BOB = { email: 'pair-bob@example.test', name: 'Bob Member' };
const CHARLIE = { email: 'pair-charlie@example.test', name: 'Charlie Member' };
const WORKSPACE_NAME = 'Agent Pair Workspace';

let stack: IsolatedWebStack | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
});

async function signUp(page: Page, account: { email: string; name: string }): Promise<string> {
  await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign up' }).click();
  await page.getByRole('textbox', { name: 'Display name' }).fill(account.name);
  await page.getByRole('textbox', { name: 'Email' }).fill(account.email);
  await page.getByLabel('Password').fill(PASSWORD);
  const response = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/auth/sign-up/email' &&
      candidate.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Sign up' }).last().click();
  const body = (await (await response).json()) as { user: { id: string } };
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  return body.user.id;
}

async function createWorkspace(page: Page, webUrl: string): Promise<string> {
  await page.goto(`${webUrl}/settings/workspaces/new`);
  await page.getByRole('textbox', { name: 'Name' }).fill(WORKSPACE_NAME);
  const response = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/app/operations/workspace.create' &&
      candidate.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Create workspace' }).click();
  const body = (await (await response).json()) as { id: string };
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  return body.id;
}

async function inviteFromAccount(page: Page, email: string): Promise<void> {
  const invitations = page.getByRole('region', { name: 'Workspace invitations' });
  await invitations.getByRole('textbox', { name: 'Invitee email' }).fill(email);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/app/operations/workspace.invitation-create'
  );
  await invitations.getByRole('button', { name: 'Create invitation' }).click();
  const response = await responsePromise;
  expect(response.ok(), `Invitation failed (${response.status()}): ${await response.text()}`).toBe(
    true
  );
}

async function acceptInvitation(page: Page, webUrl: string): Promise<void> {
  await page.goto(`${webUrl}/settings/account`);
  const invitations = page.getByRole('region', { name: 'My invitations' });
  const row = invitations.getByRole('row', { name: /pending/i }).first();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Accept' }).click();
  await page
    .getByRole('dialog', { name: 'Confirm acceptance' })
    .getByRole('button', { name: 'Confirm', exact: true })
    .click();
  await expect(invitations.getByRole('row', { name: /accepted/i })).toBeVisible({
    timeout: 20_000,
  });
}

async function signInCookie(coreUrl: string, email: string): Promise<string> {
  const response = await fetch(`${coreUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: coreUrl },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(response.ok, `Sign-in failed for ${email} (${response.status})`).toBe(true);
  const cookies = response.headers.getSetCookie();
  const cookieHeader = cookies.map((entry) => entry.split(';')[0]).join('; ');
  expect(cookieHeader.length).toBeGreaterThan(0);
  return cookieHeader;
}

async function callAppOperation<T>(
  coreUrl: string,
  cookie: string,
  operation: string,
  payload: Record<string, unknown>
): Promise<T> {
  const response = await fetch(`${coreUrl}/api/app/operations/${operation}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: coreUrl,
      'x-openkit-request-id': randomUUID(),
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  expect(response.ok, `${operation} failed (${response.status}): ${text}`).toBe(true);
  return JSON.parse(text) as T;
}

async function archiveWorkspace(
  coreUrl: string,
  cookie: string,
  workspaceId: string
): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const result = await callAppOperation<{ state: string }>(coreUrl, cookie, 'workspace.archive', {
      workspaceId,
    });
    if (result.state === 'archived') return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Workspace ${workspaceId} did not reach archived state in time.`);
}

async function issueDesktopGrant(
  coreUrl: string,
  adminCookie: string,
  ownerUserId: string,
  workspaceId: string
): Promise<{ token: string; tokenId: string }> {
  const response = await fetch(`${coreUrl}/api/app/operations/token.create`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: coreUrl,
    },
    body: JSON.stringify({
      ownerUserId,
      scope: 'workspace',
      workspaceIds: [workspaceId],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  const text = await response.text();
  expect(response.ok, `token.create failed (${response.status}): ${text}`).toBe(true);
  const parsed = JSON.parse(text) as { token: string; record: { tokenId: string } };
  return { token: parsed.token, tokenId: parsed.record.tokenId };
}

/** Calls one native `/mcp` Tool directly over stateless Streamable HTTP with a desktop grant. */
async function callMcpTool<T>(
  coreUrl: string,
  bearerToken: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; body: T; rawText: string }> {
  const response = await fetch(`${coreUrl}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bearerToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  expect(response.ok, `/mcp ${toolName} HTTP ${response.status}`).toBe(true);
  const raw = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let rpcPayload: {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (contentType.includes('text/event-stream')) {
    const dataLine = raw
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('data:'));
    expect(dataLine, `Missing SSE data frame from /mcp: ${raw}`).toBeTruthy();
    rpcPayload = JSON.parse(dataLine!.slice('data:'.length).trim());
  } else {
    rpcPayload = JSON.parse(raw);
  }
  expect(
    rpcPayload.error,
    `/mcp JSON-RPC error: ${JSON.stringify(rpcPayload.error)}`
  ).toBeUndefined();
  const rawText = rpcPayload.result?.content?.[0]?.text ?? '';
  let body: unknown = rawText;
  try {
    body = JSON.parse(rawText);
  } catch {
    // Plain-text refusal stays as string.
  }
  return { isError: rpcPayload.result?.isError === true, body: body as T, rawText };
}

test('connects two desktop agents in My channels, handles lost confirm reply, exchanges messages over /mcp, enforces pending-message renewal holds, independent pauses, and archived-Workspace close while hiding from a third member', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  await completeServerBootstrap(stack, { ...ADMIN, password: PASSWORD });
  const adminCookie = await signInCookie(stack.coreUrl, ADMIN.email);

  const aliceContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const bobContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const charlieContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const alicePage = await aliceContext.newPage();
  const bobPage = await bobContext.newPage();
  const charliePage = await charlieContext.newPage();
  const pageErrors: string[] = [];
  for (const page of [alicePage, bobPage, charliePage]) {
    page.on('pageerror', (error) => pageErrors.push(error.message));
  }

  try {
    await alicePage.goto(stack.webUrl);
    const aliceId = await signUp(alicePage, ALICE);
    const workspaceId = await createWorkspace(alicePage, stack.webUrl);

    await bobPage.goto(stack.webUrl);
    const bobId = await signUp(bobPage, BOB);
    await charliePage.goto(stack.webUrl);
    const charlieId = await signUp(charliePage, CHARLIE);
    expect(new Set([aliceId, bobId, charlieId]).size).toBe(3);

    // Alice invites Bob and Charlie to the shared Workspace, and both accept.
    await alicePage.goto(`${stack.webUrl}/settings/account`);
    await expect(alicePage.getByRole('region', { name: 'Workspace members' })).toBeVisible();
    await inviteFromAccount(alicePage, BOB.email);
    await inviteFromAccount(alicePage, CHARLIE.email);
    await acceptInvitation(bobPage, stack.webUrl);
    await acceptInvitation(charliePage, stack.webUrl);

    // Issue Alice's desktop agent grant first; leave Bob without an agent to verify guidance.
    const grantA = await issueDesktopGrant(stack.coreUrl, adminCookie, aliceId, workspaceId);

    // 1. Alice proposes a pair on My channels with a typed send limit (no preset).
    await alicePage.goto(`${stack.webUrl}/settings/channels`);
    await expect(alicePage.getByRole('heading', { name: 'My channels' })).toBeVisible();
    await expect(alicePage.getByRole('heading', { name: 'Channels', exact: true })).toHaveCount(1);
    await alicePage.getByRole('button', { name: 'Connect two desktop agents' }).click();

    const aliceDialog = alicePage.getByRole('dialog');
    await expect(aliceDialog).toBeVisible();
    const limitField = aliceDialog.getByLabel('Total sends before renewal');
    await expect(limitField).toHaveValue('');
    await expect(aliceDialog.getByRole('button', { name: 'Propose pair' })).toBeDisabled();

    const workspaceRadio = aliceDialog.getByRole('radio', {
      name: `${WORKSPACE_NAME} (${workspaceId})`,
    });
    await workspaceRadio.locator('xpath=ancestor::label[1]').click();
    await expect(workspaceRadio).toBeChecked();

    const peerRadio = aliceDialog.getByRole('radio', { name: bobId });
    await peerRadio.locator('xpath=ancestor::label[1]').click();
    await expect(peerRadio).toBeChecked();

    await limitField.fill('2');
    await aliceDialog.getByRole('button', { name: 'Propose pair' }).click();

    await expect(
      alicePage.getByText('Pair proposal sent. Waiting for the other member to accept.')
    ).toBeVisible();
    await expect(alicePage.getByText('Total sends before renewal: 2.')).toBeVisible();
    await expect(alicePage.getByText(grantA.tokenId)).toBeVisible();

    // 2. Bob sees the proposal AND guidance leading to Credentials because he has no agent yet.
    await bobPage.goto(`${stack.webUrl}/settings/channels`);
    await expect(bobPage.getByText('Total sends before renewal: 2.')).toBeVisible();
    await expect(bobPage.getByText(/You do not have a desktop agent connected yet/)).toBeVisible();
    await expect(bobPage.getByRole('link', { name: 'Open Credentials' })).toHaveAttribute(
      'href',
      '/settings/access-tokens'
    );

    // Issue Bob's desktop agent grant, then Bob accepts the exact pair.
    const grantB = await issueDesktopGrant(stack.coreUrl, adminCookie, bobId, workspaceId);
    await bobPage.getByRole('button', { name: 'Refresh' }).click();
    await bobPage.getByRole('button', { name: /^Accept pair:/ }).click();
    const bobAcceptDialog = bobPage.getByRole('dialog');
    await expect(bobAcceptDialog.getByText(aliceId)).toBeVisible();
    await expect(bobAcceptDialog.getByText(grantA.tokenId)).toBeVisible();
    await expect(bobAcceptDialog.getByText('Total sends before renewal: 2.')).toBeVisible();
    await bobAcceptDialog.getByRole('button', { name: 'Accept pair' }).click();
    await expect(
      bobPage.getByText('Pair accepted. Waiting for the other member to confirm.')
    ).toBeVisible();

    // 3. Charlie (a third active Workspace member) sees nothing of the proposal.
    await charliePage.goto(`${stack.webUrl}/settings/channels`);
    await expect(charliePage.getByText('No channels yet')).toBeVisible();
    await expect(charliePage.locator('body')).not.toContainText(grantA.tokenId);
    await expect(charliePage.locator('body')).not.toContainText(grantB.tokenId);
    await expect(charliePage.locator('body')).not.toContainText('Desktop agent pair');

    // 4. Lost reply at confirm: forward to Core (commits once), drop HTTP reply to browser.
    let confirmCalls = 0;
    let confirmedPairId = '';
    let confirmedBinding = '';
    await alicePage.route('**/api/app/operations/channel.pair-confirm', async (route) => {
      confirmCalls += 1;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const body = (await response.json()) as { pair: { id: string; binding: string } };
      confirmedPairId = body.pair.id;
      confirmedBinding = body.pair.binding;
      await route.abort('failed');
    });

    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await alicePage.getByRole('button', { name: /^Confirm this pair:/ }).click();
    const aliceConfirmDialog = alicePage.getByRole('dialog');
    await expect(aliceConfirmDialog.getByText(grantA.tokenId)).toBeVisible();
    await expect(aliceConfirmDialog.getByText(grantB.tokenId)).toBeVisible();
    await expect(aliceConfirmDialog.getByText('Total sends before renewal: 2.')).toBeVisible();
    await aliceConfirmDialog.getByRole('button', { name: 'Confirm this pair' }).click();

    const notice = alicePage.getByText(
      `We don't know if the pair in ${WORKSPACE_NAME} was confirmed.`
    );
    await expect(notice).toBeVisible();
    await expect(alicePage.getByText('Sends remaining: 2 of 2.')).toBeVisible();
    await expect(alicePage.getByRole('button', { name: /^Confirm this pair:/ })).toHaveCount(0);
    expect(confirmCalls).toBe(1);
    await alicePage.getByRole('button', { name: 'Look again' }).click();
    await expect(alicePage.getByText('Pair status: Open.')).toBeVisible();
    await expect(notice).toBeVisible();
    expect(confirmCalls).toBe(1);
    await alicePage.getByRole('button', { name: 'Leave it' }).click();
    await expect(notice).toHaveCount(0);
    await expect(alicePage.getByText('Sends remaining: 2 of 2.')).toBeVisible();
    expect(confirmCalls).toBe(1);
    expect(confirmedPairId.length).toBeGreaterThan(0);
    expect(confirmedBinding.length).toBeGreaterThan(0);
    await alicePage.unroute('**/api/app/operations/channel.pair-confirm');

    // Charlie still sees nothing after the pair is open.
    await charliePage.getByRole('button', { name: 'Refresh' }).click();
    await expect(charliePage.getByText('No channels yet')).toBeVisible();
    await expect(charliePage.locator('body')).not.toContainText(grantA.tokenId);
    await expect(charliePage.locator('body')).not.toContainText(grantB.tokenId);

    // 5. Both agents discover their current pair and binding via channel_receive({ list: true }),
    // then exchange one message each way over /mcp using the discovered binding.
    const initialDiscoverA = await callMcpTool<{
      pairs: Array<{
        channelId: string;
        binding: string;
        workspaceId: string;
        peerUserId: string;
        remaining: number;
        state: 'open' | 'paused';
      }>;
    }>(stack.coreUrl, grantA.token, 'channel_receive', { list: true });
    expect(initialDiscoverA.isError, initialDiscoverA.rawText).toBe(false);
    expect(initialDiscoverA.body.pairs).toEqual([
      {
        channelId: confirmedPairId,
        binding: confirmedBinding,
        workspaceId,
        peerUserId: bobId,
        remaining: 2,
        state: 'open',
      },
    ]);

    const sendA = await callMcpTool<{
      messageId: string;
      state: string;
      used: number;
      remaining: number;
    }>(stack.coreUrl, grantA.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
      text: 'Hello from Alice desktop agent',
      requestId: randomUUID(),
    });
    expect(sendA.isError, sendA.rawText).toBe(false);
    expect(sendA.body.remaining).toBe(1);

    const recvB1 = await callMcpTool<{
      cursor: string | null;
      messages: Array<{ messageId: string; text: string; trust: string }>;
    }>(stack.coreUrl, grantB.token, 'channel_receive', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
    });
    expect(recvB1.isError, recvB1.rawText).toBe(false);
    expect(recvB1.body.messages).toHaveLength(1);
    expect(recvB1.body.messages[0]!.text).toBe('Hello from Alice desktop agent');
    expect(recvB1.body.messages[0]!.trust).toBe('untrusted-channel-text');
    expect(recvB1.body.cursor).toBeTruthy();

    const ackB = await callMcpTool<{ acknowledged: string[] }>(
      stack.coreUrl,
      grantB.token,
      'channel_receive',
      {
        channelId: confirmedPairId,
        binding: confirmedBinding,
        ackCursor: recvB1.body.cursor!,
      }
    );
    expect(ackB.isError, ackB.rawText).toBe(false);
    expect(ackB.body.acknowledged).toContain(sendA.body.messageId);

    const sendB = await callMcpTool<{
      messageId: string;
      state: string;
      used: number;
      remaining: number;
    }>(stack.coreUrl, grantB.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
      text: 'Reply from Bob desktop agent',
      requestId: randomUUID(),
    });
    expect(sendB.isError, sendB.rawText).toBe(false);
    expect(sendB.body.remaining).toBe(0);

    // Third send is refused because the limit is used up (even while Bob's message waits for collection).
    const blockedSend = await callMcpTool(stack.coreUrl, grantA.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
      text: 'Over the limit',
      requestId: randomUUID(),
    });
    expect(blockedSend.isError).toBe(true);

    // 6. Alice proposes renewal (limit 4), cancels that proposal safely (existing pair unchanged),
    // then proposes limit 3, Bob accepts, 409 channel_messages_pending blocks while waiting AND claimed,
    // and succeeds after Alice's agent collects and acknowledges Bob's message.
    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await expect(alicePage.getByText('Sends remaining: 0 of 2.')).toBeVisible();
    await expect(
      alicePage.getByText(
        /The agents have used all the sends\. Both members must confirm a new limit/
      )
    ).toBeVisible();

    await alicePage.getByRole('button', { name: /^Renew limit:/ }).click();
    const cancelableRenewDialog = alicePage.getByRole('dialog');
    await cancelableRenewDialog.getByLabel('Total sends before renewal').fill('4');
    await cancelableRenewDialog.getByRole('button', { name: 'Propose new limit' }).click();
    await expect(alicePage.getByText('Total sends before renewal: 4.')).toBeVisible();
    await alicePage.getByRole('button', { name: /^Cancel proposal:/ }).click();
    const cancelRenewalDialog = alicePage.getByRole('dialog');
    await expect(
      cancelRenewalDialog.getByText(
        'Cancelling this renewal proposal ends the proposal only. The existing pair is unchanged.'
      )
    ).toBeVisible();
    await cancelRenewalDialog.getByRole('button', { name: 'Cancel proposal' }).click();
    await expect(alicePage.getByText('Proposal cancelled.')).toBeVisible();
    await expect(alicePage.getByText('Sends remaining: 0 of 2.')).toBeVisible();

    await alicePage.getByRole('button', { name: /^Renew limit:/ }).click();
    const renewDialog = alicePage.getByRole('dialog');
    const renewLimitField = renewDialog.getByLabel('Total sends before renewal');
    await expect(renewLimitField).toHaveValue('');
    await renewLimitField.fill('3');
    await renewDialog.getByRole('button', { name: 'Propose new limit' }).click();
    await expect(
      alicePage.getByText('Renewal proposed. Waiting for the other member to accept.')
    ).toBeVisible();

    await bobPage.getByRole('button', { name: 'Refresh' }).click();
    await expect(bobPage.getByText('Total sends before renewal: 3.')).toBeVisible();
    await bobPage.getByRole('button', { name: /^Accept pair:/ }).click();
    await bobPage.getByRole('dialog').getByRole('button', { name: 'Accept pair' }).click();
    await expect(
      bobPage.getByText('Pair accepted. Waiting for the other member to confirm.')
    ).toBeVisible();

    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await alicePage.getByRole('button', { name: /^Confirm this pair:/ }).click();
    const renewConfirmDialog = alicePage.getByRole('dialog');
    const confirmRenewButton = renewConfirmDialog.getByRole('button', {
      name: 'Confirm this pair',
    });

    // While waiting (uncollected: 1, unknown: 0): 409 channel_messages_pending blocks renewal.
    await confirmRenewButton.click();
    await expect(
      renewConfirmDialog.getByText(
        'Messages not collected: 1. Deliveries with unknown outcomes: 0. Collect and acknowledge the messages, or close this pair and set it up again.'
      )
    ).toBeVisible();
    await expect(
      renewConfirmDialog.getByRole('button', { name: 'Close and set up again' })
    ).toBeVisible();

    // A used-up send limit never blocks collection: Alice's agent claims Bob's message (not yet acked).
    const recvA1 = await callMcpTool<{
      cursor: string | null;
      messages: Array<{ messageId: string; text: string }>;
    }>(stack.coreUrl, grantA.token, 'channel_receive', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
    });
    expect(recvA1.isError, recvA1.rawText).toBe(false);
    expect(recvA1.body.messages).toHaveLength(1);
    expect(recvA1.body.messages[0]!.text).toBe('Reply from Bob desktop agent');
    expect(recvA1.body.cursor).toBeTruthy();

    // While claimed (uncollected: 0, unknown: 1): 409 channel_messages_pending still blocks renewal.
    await expect(confirmRenewButton).toBeEnabled();
    await confirmRenewButton.click();
    await expect(
      renewConfirmDialog.getByText(
        'Messages not collected: 0. Deliveries with unknown outcomes: 1. Collect and acknowledge the messages, or close this pair and set it up again.'
      )
    ).toBeVisible();

    // After acknowledgement, renewal confirmation succeeds cleanly.
    const ackA = await callMcpTool<{ acknowledged: string[] }>(
      stack.coreUrl,
      grantA.token,
      'channel_receive',
      {
        channelId: confirmedPairId,
        binding: confirmedBinding,
        ackCursor: recvA1.body.cursor!,
      }
    );
    expect(ackA.isError, ackA.rawText).toBe(false);
    expect(ackA.body.acknowledged).toContain(sendB.body.messageId);

    await expect(confirmRenewButton).toBeEnabled();
    await confirmRenewButton.click();
    await expect(alicePage.getByText('Sends remaining: 3 of 3.')).toBeVisible();

    // Old binding is refused and instructs the agent to rediscover; both agents rediscover via list: true.
    const staleSend = await callMcpTool(stack.coreUrl, grantA.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: confirmedBinding,
      text: 'Old binding after renewal',
      requestId: randomUUID(),
    });
    expect(staleSend.isError).toBe(true);
    expect(staleSend.rawText).toContain(
      'Look up your current pairs with channel_receive and list: true.'
    );

    const discoverA = await callMcpTool<{
      pairs: Array<{
        channelId: string;
        binding: string;
        workspaceId: string;
        peerUserId: string;
        remaining: number;
        state: 'open' | 'paused';
      }>;
    }>(stack.coreUrl, grantA.token, 'channel_receive', { list: true });
    const discoverB = await callMcpTool<{
      pairs: Array<{
        channelId: string;
        binding: string;
        workspaceId: string;
        peerUserId: string;
        remaining: number;
        state: 'open' | 'paused';
      }>;
    }>(stack.coreUrl, grantB.token, 'channel_receive', { list: true });
    expect(discoverA.isError, discoverA.rawText).toBe(false);
    expect(discoverB.isError, discoverB.rawText).toBe(false);
    expect(discoverA.body.pairs).toHaveLength(1);
    expect(discoverB.body.pairs).toHaveLength(1);
    const renewedBinding = discoverA.body.pairs[0]!.binding;
    expect(renewedBinding).not.toBe(confirmedBinding);
    expect(discoverB.body.pairs[0]!.binding).toBe(renewedBinding);

    // Send works again on the renewed limit using the rediscovered binding.
    const renewedSend = await callMcpTool<{ messageId: string; remaining: number }>(
      stack.coreUrl,
      grantA.token,
      'channel_send',
      {
        channelId: confirmedPairId,
        binding: renewedBinding,
        text: 'First send after renewal',
        requestId: randomUUID(),
      }
    );
    expect(renewedSend.isError, renewedSend.rawText).toBe(false);
    expect(renewedSend.body.remaining).toBe(2);

    // 7. Independent pauses: Bob pauses, Alice adds her own pause (both), Bob lifts only his hold,
    // sending/collecting/renewal stay stopped until Alice lifts hers too.
    await bobPage.getByRole('button', { name: 'Refresh' }).click();
    await bobPage.getByRole('button', { name: /^Actions for desktop pair/ }).click();
    await bobPage.getByRole('menuitem', { name: 'Pause' }).click();
    await expect(bobPage.getByText('Paused by you. Resume to lift your pause.')).toBeVisible();
    await expect(
      bobPage.getByText(/Sending, collecting messages, and changes are stopped while paused\./)
    ).toBeVisible();

    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await expect(
      alicePage.getByText('Paused by the other member. Only they can lift their pause.')
    ).toBeVisible();

    // Neither sending nor collecting works while paused.
    const pausedSend = await callMcpTool(stack.coreUrl, grantA.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: renewedBinding,
      text: 'Blocked while paused',
      requestId: randomUUID(),
    });
    expect(pausedSend.isError).toBe(true);
    const pausedRecv = await callMcpTool(stack.coreUrl, grantB.token, 'channel_receive', {
      channelId: confirmedPairId,
      binding: renewedBinding,
    });
    expect(pausedRecv.isError).toBe(true);

    // Alice cannot Resume Bob's pause or Renew while paused, and can add her own Pause.
    await alicePage.getByRole('button', { name: /^Actions for desktop pair/ }).click();
    await expect(alicePage.getByRole('menuitem', { name: 'Resume' })).toHaveCount(0);
    await expect(alicePage.getByRole('menuitem', { name: 'Renew limit' })).toHaveCount(0);
    await alicePage.getByRole('menuitem', { name: 'Pause' }).click();
    await expect(
      alicePage.getByText(
        'Paused by both you and the other member. Each member can lift only their own pause.'
      )
    ).toBeVisible();

    // Bob sees both paused and lifts only his own pause; Alice's pause still blocks collection.
    await bobPage.getByRole('button', { name: 'Refresh' }).click();
    await expect(
      bobPage.getByText(
        'Paused by both you and the other member. Each member can lift only their own pause.'
      )
    ).toBeVisible();
    await bobPage.getByRole('button', { name: /^Actions for desktop pair/ }).click();
    await expect(bobPage.getByRole('menuitem', { name: 'Pause' })).toHaveCount(0);
    await bobPage.getByRole('menuitem', { name: 'Resume' }).click();
    await expect(
      bobPage.getByText('Your pause was lifted. The other member still has this pair paused.')
    ).toBeVisible();
    await expect(bobPage.getByText('Pair resumed.')).toHaveCount(0);
    await expect(
      bobPage.getByText('Paused by the other member. Only they can lift their pause.')
    ).toBeVisible();

    const stillPausedRecv = await callMcpTool(stack.coreUrl, grantB.token, 'channel_receive', {
      channelId: confirmedPairId,
      binding: renewedBinding,
    });
    expect(stillPausedRecv.isError).toBe(true);

    // Alice lifts her pause -> pair opens and Bob collects the pending message.
    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await expect(alicePage.getByText('Paused by you. Resume to lift your pause.')).toBeVisible();
    await alicePage.getByRole('button', { name: /^Actions for desktop pair/ }).click();
    await alicePage.getByRole('menuitem', { name: 'Resume' }).click();
    await expect(alicePage.getByText('Pair resumed.')).toBeVisible();

    const recvB2 = await callMcpTool<{
      cursor: string | null;
      messages: Array<{ messageId: string; text: string }>;
    }>(stack.coreUrl, grantB.token, 'channel_receive', {
      channelId: confirmedPairId,
      binding: renewedBinding,
    });
    expect(recvB2.isError, recvB2.rawText).toBe(false);
    expect(recvB2.body.messages).toHaveLength(1);
    expect(recvB2.body.messages[0]!.text).toBe('First send after renewal');
    const ackB2 = await callMcpTool<{ acknowledged: string[] }>(
      stack.coreUrl,
      grantB.token,
      'channel_receive',
      {
        channelId: confirmedPairId,
        binding: renewedBinding,
        ackCursor: recvB2.body.cursor!,
      }
    );
    expect(ackB2.isError, ackB2.rawText).toBe(false);
    expect(ackB2.body.acknowledged).toContain(renewedSend.body.messageId);

    // Stage one pending message so the Workspace holds kept text when archived.
    const keptTextSend = await callMcpTool<{ remaining: number }>(
      stack.coreUrl,
      grantA.token,
      'channel_send',
      {
        channelId: confirmedPairId,
        binding: renewedBinding,
        text: 'Kept text before archive',
        requestId: randomUUID(),
      }
    );
    expect(keptTextSend.isError, keptTextSend.rawText).toBe(false);
    expect(keptTextSend.body.remaining).toBe(1);

    // 8. Archived Workspace with kept text refuses close until reopened, then Bob closes the pair;
    // both members see it gone and /mcp stops immediately.
    const aliceCookie = await signInCookie(stack.coreUrl, ALICE.email);
    await archiveWorkspace(stack.coreUrl, aliceCookie, workspaceId);

    await bobPage.getByRole('button', { name: 'Refresh' }).click();
    await bobPage.getByRole('button', { name: /^Actions for desktop pair/ }).click();
    await bobPage.getByRole('menuitem', { name: 'Close this pair' }).click();
    const closeDialog = bobPage.getByRole('dialog');
    const closeButton = closeDialog.getByRole('button', { name: 'Close this pair' });
    await expect(
      closeDialog.getByText(
        'Closing removes all remaining text, including messages whose delivery is unknown.'
      )
    ).toBeVisible();
    await closeButton.click();
    await expect(
      closeDialog.getByText(
        'This Workspace is archived and still holds message text. Open the Workspace again, then close the pair.'
      )
    ).toBeVisible();

    await callAppOperation(stack.coreUrl, aliceCookie, 'workspace.unarchive', { workspaceId });
    await expect(closeButton).toBeEnabled();
    await closeButton.click();
    await expect(bobPage.getByText('Pair closed.')).toBeVisible();
    await expect(bobPage.getByText('No channels yet')).toBeVisible();

    await alicePage.getByRole('button', { name: 'Refresh' }).click();
    await expect(alicePage.getByText('No channels yet')).toBeVisible();

    const closedSend = await callMcpTool(stack.coreUrl, grantA.token, 'channel_send', {
      channelId: confirmedPairId,
      binding: renewedBinding,
      text: 'After close',
      requestId: randomUUID(),
    });
    expect(closedSend.isError).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await aliceContext.close();
    await bobContext.close();
    await charlieContext.close();
  }
});
