import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import * as policyKernel from '@openkit/policy-kernel';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listServerAuditEvents } from './audit-events.js';
import { createBetterAuth } from './auth/better-auth.js';
import { registerWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import {
  closeWorkspaceMembershipReaderHandle,
  readWorkspaceMembershipSnapshotInWorker,
} from './auth/workspace-membership-native.js';
import { quickChatWorkspaceIdForUser } from './lib/store.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { workspaceDbPath } from './storage/fs-layout.js';
import { users } from './storage/schema/index.js';
import { createApp, createLoopbackAppFetch } from './test-support/app.js';
import { testEntityId } from './test-support/entity-ids.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestOperationsAdministrator } from './test-support/operations-delegation.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { readMembershipLocationRows } from './test-support/workspace-membership-location.js';
import { ensureUserQuickChatWorkspace } from './workspace-membership.js';

interface McpToolCallResult {
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}

interface ParsedMcpResult {
  readonly isError: boolean;
  readonly data: unknown;
}

/**
 * Contract tests for Workspace invitation links through /mcp and keeping administrator
 * onboarding outside /mcp (HUB-U1-1221; docs/core/identity.md:71,83, docs/core/policy.md:83).
 */
async function createInvitationLinkFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-invite-link-mcp-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));

  const store = createTestStore({ dataRoot });
  const operator = await createTestOperationsAdministrator(coreDb);
  const ownerId = testEntityId('usr', 'invite-link-owner');
  const inviteeId = testEntityId('usr', 'invite-link-invitee');
  const outsiderId = testEntityId('usr', 'invite-link-outsider');
  const now = new Date();
  const nowIso = now.toISOString();

  for (const [id, displayName, email] of [
    [ownerId, 'Owner Member', 'owner@example.test'],
    [inviteeId, 'Invited Member', 'invitee@example.test'],
    [outsiderId, 'Outsider Member', 'outsider@example.test'],
  ] as const) {
    coreDb.db
      .insert(users)
      .values({
        id,
        kind: 'human',
        displayName,
        email,
        emailVerified: false,
        image: null,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: nowIso,
      })
      .run();
  }

  const workspaceA = await store.createWorkspace('Shared Hub A');
  const workspaceB = await store.createWorkspace('Shared Hub B');
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: ownerId, workspaceId: workspaceA.id });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: ownerId, workspaceId: workspaceB.id });

  const baseUrl = 'http://127.0.0.1';
  const betterAuth = createBetterAuth(coreDb, {
    mode: 'server',
    openKitConfig: { auth: { signup: { enabled: false } } },
    env: { BETTER_AUTH_SECRET: randomUUID(), BETTER_AUTH_URL: baseUrl },
  });
  const auth = {
    handler: betterAuth.handler,
    api: {
      ...betterAuth.api,
      getSession: async ({ headers }: { headers: Headers }) => {
        const testUserId = headers.get('x-test-session-user');
        if (testUserId) return { user: { id: testUserId } };
        return betterAuth.api.getSession({ headers });
      },
    },
  };
  const app = createApp({
    mode: 'server',
    coreDb,
    dataRoot,
    auth,
    store,
  });

  const transport = { baseUrl, fetch: createLoopbackAppFetch(app) };
  const adminClient = createCoreClient({
    ...transport,
    headers: { authorization: `Bearer ${operator.token.secret}` },
  }).operations;
  const ownerSessionClient = createCoreClient({
    ...transport,
    headers: { 'x-test-session-user': ownerId },
  }).operations;
  const emailAuth = createCoreClient(transport).auth.email;

  const tokenExpiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const issueUserToken = async (userId: string) =>
    adminClient['token.create']({
      scope: 'user',
      ownerUserId: userId,
      forMcpClient: true,
      expiresAt: tokenExpiresAt,
    });

  const ownerToken = await issueUserToken(ownerId);
  const ownerReadOnlyToken = await adminClient['token.create']({
    scope: 'workspace-readonly',
    ownerUserId: ownerId,
    workspaceIds: [workspaceA.id],
    forMcpClient: true,
    expiresAt: tokenExpiresAt,
  });
  const inviteeToken = await issueUserToken(inviteeId);
  const outsiderToken = await issueUserToken(outsiderId);
  const ownerWorkspaceToken = await adminClient['token.create']({
    scope: 'workspace',
    ownerUserId: ownerId,
    workspaceIds: [workspaceA.id],
    forMcpClient: true,
    expiresAt: tokenExpiresAt,
  });

  const mcpMessage = (method: string, params: Record<string, unknown>, secret: string) =>
    app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });

  const mcpCall = async (
    name: string,
    args: Record<string, unknown>,
    secret: string
  ): Promise<ParsedMcpResult> => {
    const response = await mcpMessage('tools/call', { name, arguments: args }, secret);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as {
      error?: unknown;
      result?: McpToolCallResult;
    };
    expect(body.error).toBeUndefined();
    const result = body.result!;
    const rawText = result.content?.[0]?.text;
    const data =
      result.structuredContent ?? (typeof rawText === 'string' ? JSON.parse(rawText) : undefined);
    return { isError: Boolean(result.isError), data };
  };

  const mcpOperation = (operation: string, input: Record<string, unknown>, secret: string) =>
    mcpCall('openkit_call', { operation, input }, secret);
  const mcpRead = (operation: string, input: Record<string, unknown>, secret: string) =>
    mcpCall('openkit_read', { operation, input }, secret);

  return {
    app,
    coreDb,
    dataRoot,
    store,
    operator,
    adminClient,
    ownerSessionClient,
    emailAuth,
    ownerId,
    inviteeId,
    outsiderId,
    workspaceA,
    workspaceB,
    ownerToken,
    ownerReadOnlyToken,
    inviteeToken,
    outsiderToken,
    ownerWorkspaceToken,
    tokenExpiresAt,
    issueUserToken,
    mcpMessage,
    mcpCall,
    mcpOperation,
    mcpRead,
  };
}

describe('Workspace invitation links through /mcp (HUB-U1-1221)', () => {
  it('A-IDN-20 previews the same offer over MCP and Web without deciding it or granting membership', async () => {
    const f = await createInvitationLinkFixture();
    const { inviteLink } = await f.ownerSessionClient['workspace.invitation-create']({
      delivery: 'link',
      workspaceId: f.workspaceA.id,
    });
    const code = inviteLink!.split('=')[1]!;
    const preview = await f.mcpRead('workspace.invitation-preview', { code }, f.inviteeToken.token);
    expect(preview.isError).toBe(false);
    expect(preview.data).toEqual({
      workspaceName: 'Shared Hub A',
      inviterName: 'Owner Member',
      membershipStatus: null,
    });
    expect(OPERATION_DEFINITIONS['workspace.invitation-preview'].inputSensitivity).toBe(
      'secret stdin'
    );
    const web = await f.app.request(
      ...operationRequest(
        'workspace.invitation-preview',
        { code },
        {
          headers: { 'x-test-session-user': f.inviteeId },
        }
      )
    );
    expect(web.status).toBe(200);
    expect(web.headers.get('cache-control')).toBe('no-store');
    expect(await web.json()).toEqual(preview.data);
    expect(await f.ownerSessionClient['workspace.invitation-preview']({ code })).toMatchObject({
      membershipStatus: 'active',
    });
    const scoped = await f.mcpRead(
      'workspace.invitation-preview',
      { code },
      f.ownerWorkspaceToken.token
    );
    expect(scoped.isError).toBe(true);
    expect(JSON.stringify(listServerAuditEvents(f.coreDb)).includes(code)).toBe(false);
    const redeemed = await f.mcpOperation(
      'workspace.invitation-redeem',
      { code, requestId: randomUUID() },
      f.inviteeToken.token
    );
    expect(redeemed.isError).toBe(false);
    expect(
      (await f.mcpRead('workspace.invitation-preview', { code }, f.inviteeToken.token)).isError
    ).toBe(true);
  });

  it('lets a member with membership.manage create a one-time link, refuses callers without it, preserves one-time secret hygiene, and admits the redeeming invitee', async () => {
    const f = await createInvitationLinkFixture();
    expect(OPERATION_DEFINITIONS['workspace.invitation-create'].returnsOneTimeSecret).toBe(false);
    expect(OPERATION_DEFINITIONS['workspace.invitation-redeem'].inputSensitivity).toBe(
      'secret stdin'
    );
    const requestId = randomUUID();

    // 1. Member with membership.manage creates an invitation link through /mcp.
    const created = await f.mcpOperation(
      'workspace.invitation-create',
      {
        workspaceId: f.workspaceA.id,
        requestId,
        delivery: 'link',
      },
      f.ownerToken.token
    );
    expect(created.isError).toBeFalsy();
    const createdData = created.data as {
      invitation: {
        invitationId: string;
        workspaceId: string;
        inviteeUserId: string | null;
        inviterUserId: string;
        effectiveStatus: string;
        revision: number;
      };
      inviteLink?: string;
    };
    expect(createdData.invitation).toMatchObject({
      workspaceId: f.workspaceA.id,
      inviteeUserId: null,
      inviterUserId: f.ownerId,
      effectiveStatus: 'pending',
      revision: 1,
    });
    expect('role' in createdData.invitation).toBe(false);
    expect(createdData.inviteLink).toMatch(/^\/invite\/workspace\?code=[A-Za-z0-9_-]{16,128}$/);
    const inviteLink = createdData.inviteLink!;
    const rawCode = new URL(inviteLink, 'https://invite.invalid').searchParams.get('code')!;

    // Unknown `role` input is rejected by strict schema validation.
    const rejectedRole = await f.mcpOperation(
      'workspace.invitation-create',
      {
        workspaceId: f.workspaceA.id,
        requestId: randomUUID(),
        delivery: 'link',
        role: 'member',
      },
      f.ownerToken.token
    );
    expect(rejectedRole.isError).toBe(true);
    expect(rejectedRole.data).toMatchObject({ code: 'invalid_request' });

    // HTTP create response carries Cache-Control: no-store and omits inviteLink on replay.
    const httpRequestId = randomUUID();
    const [httpPath, httpInit] = operationRequest(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id },
      {
        headers: { authorization: `Bearer ${f.ownerToken.token}` },
        body: JSON.stringify({ requestId: httpRequestId, delivery: 'link' }),
      }
    );
    const httpRes = await f.app.request(httpPath, httpInit);
    expect(httpRes.status).toBe(201);
    expect(httpRes.headers.get('cache-control')).toBe('no-store');
    const httpBody = (await httpRes.json()) as {
      invitation: { invitationId: string };
      inviteLink?: string;
    };
    expect(httpBody.inviteLink).toMatch(/^\/invite\/workspace\?code=[A-Za-z0-9_-]{16,128}$/);
    const httpRawCode = new URL(httpBody.inviteLink!, 'https://invite.invalid').searchParams.get(
      'code'
    )!;
    const httpReplayRes = await f.app.request(httpPath, httpInit);
    expect(httpReplayRes.status).toBe(201);
    expect(httpReplayRes.headers.get('cache-control')).toBe('no-store');
    const httpReplayBody = (await httpReplayRes.json()) as {
      invitation: { invitationId: string };
      inviteLink?: string;
    };
    expect(httpReplayBody).toEqual({ invitation: httpBody.invitation });
    expect(JSON.stringify(httpReplayBody)).not.toContain(httpRawCode);

    // Retained-record check: stored row carries only the domain-separated SHA-256 digest and
    // neither invitation rows nor idempotency receipts retain the raw code (report counts/booleans only).
    const expectedDigest = createHash('sha256')
      .update('openkit/workspace-invite-code/v1\0')
      .update(rawCode)
      .digest('hex');
    const wsDbFile = workspaceDbPath(f.dataRoot, f.workspaceA.id);
    const storedInvitations = readMembershipLocationRows(wsDbFile, 'workspace_invitations') ?? [];
    const storedRow = storedInvitations.find(
      (row) => row.invitation_id === createdData.invitation.invitationId
    );
    expect(Boolean(storedRow && storedRow.code_digest === expectedDigest)).toBe(true);
    const rawInInvitations = storedInvitations.filter((row) => {
      const text = JSON.stringify(row);
      return text.includes(rawCode) || text.includes(httpRawCode);
    }).length;
    expect(rawInInvitations).toBe(0);
    const storedReceipts = readMembershipLocationRows(wsDbFile, 'idempotency_requests') ?? [];
    expect(storedReceipts.length).toBeGreaterThanOrEqual(2);
    const rawInReceipts = storedReceipts.filter((row) => {
      const text = JSON.stringify(row);
      return text.includes(rawCode) || text.includes(httpRawCode);
    }).length;
    expect(rawInReceipts).toBe(0);

    // Raw codes never appear in server audit or invitation listing.
    const audit = listServerAuditEvents(f.coreDb);
    expect(JSON.stringify(audit)).not.toContain(rawCode);
    expect(JSON.stringify(audit)).not.toContain(httpRawCode);
    const listed = await f.mcpRead(
      'workspace.invitation-list',
      { workspaceId: f.workspaceA.id },
      f.ownerToken.token
    );
    expect(listed.isError, JSON.stringify(listed.data)).toBe(false);
    expect(JSON.stringify(listed.data)).not.toContain(rawCode);
    expect(JSON.stringify(listed.data)).not.toContain(httpRawCode);

    // Exact replay over /mcp returns the same invitation without re-emitting the one-time inviteLink.
    const replayed = await f.mcpOperation(
      'workspace.invitation-create',
      {
        workspaceId: f.workspaceA.id,
        requestId,
        delivery: 'link',
      },
      f.ownerToken.token
    );
    expect(replayed.isError).toBeFalsy();
    expect(replayed.data).toEqual({ invitation: createdData.invitation });
    expect(JSON.stringify(replayed.data)).not.toContain(rawCode);

    // 2. Callers without membership.manage are refused on /mcp.
    // 2a. Non-member User token.
    const nonMemberCreate = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.outsiderToken.token
    );
    expect(nonMemberCreate.isError).toBe(true);
    expect(nonMemberCreate.data).toMatchObject({ code: 'workspace_access_denied' });

    // 2b. Member with read-only User token.
    const readOnlyCreate = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.ownerReadOnlyToken.token
    );
    expect(readOnlyCreate.isError).toBe(true);
    expect(readOnlyCreate.data).toMatchObject({ code: 'workspace_access_denied' });

    // 3. Invitee cannot read Workspace A before redeeming, then redeems the link over /mcp.
    const beforeRedeemRead = await f.mcpRead(
      'workspace.read',
      { workspaceId: f.workspaceA.id },
      f.inviteeToken.token
    );
    expect(beforeRedeemRead.isError).toBe(true);
    expect(beforeRedeemRead.data).toMatchObject({ code: 'workspace_access_denied' });

    const redeemRequestId = randomUUID();
    const redeemed = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: redeemRequestId, link: inviteLink },
      f.inviteeToken.token
    );
    expect(redeemed.isError, JSON.stringify(redeemed.data)).toBe(false);
    expect(redeemed.data).toMatchObject({
      invitation: {
        invitationId: createdData.invitation.invitationId,
        workspaceId: f.workspaceA.id,
        inviteeUserId: f.inviteeId,
        inviterUserId: f.ownerId,
        effectiveStatus: 'accepted',
        revision: 2,
      },
    });

    // Idempotent retry with the same requestId succeeds cleanly.
    const replayedRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: redeemRequestId, link: inviteLink },
      f.inviteeToken.token
    );
    expect(replayedRedeem.isError, JSON.stringify(replayedRedeem.data)).toBe(false);
    expect(replayedRedeem.data).toEqual(redeemed.data);

    // Invitee now has active member access to Workspace A over /mcp.
    const afterRedeemRead = await f.mcpRead(
      'workspace.read',
      { workspaceId: f.workspaceA.id },
      f.inviteeToken.token
    );
    expect(afterRedeemRead.isError, JSON.stringify(afterRedeemRead.data)).toBe(false);
    expect(afterRedeemRead.data).toMatchObject({
      id: f.workspaceA.id,
      membershipStatus: 'active',
    });

    const members = await f.mcpRead(
      'workspace.member-list',
      { workspaceId: f.workspaceA.id },
      f.inviteeToken.token
    );
    expect(members.isError).toBeFalsy();
    expect(members.data).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          userId: f.inviteeId,
          status: 'active',
          isOwner: false,
          invitationId: createdData.invitation.invitationId,
        }),
      ]),
    });

    // 2c. Active member whose membership.manage is denied by Policy is refused.
    const actualEvaluate = policyKernel.evaluateAccess;
    const policySpy = vi
      .spyOn(policyKernel, 'evaluateAccess')
      .mockImplementation((policy, input) => {
        if (input.operation !== 'membership.manage' || input.user !== `user:${f.inviteeId}`) {
          return actualEvaluate(policy, input);
        }
        return actualEvaluate({ ...policy, associations: [] }, input);
      });
    try {
      const deniedMemberCreate = await f.mcpOperation(
        'workspace.invitation-create',
        { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
        f.inviteeToken.token
      );
      expect(deniedMemberCreate.isError).toBe(true);
      expect(deniedMemberCreate.data).toMatchObject({
        code: 'workspace_access_denied',
      });
    } finally {
      policySpy.mockRestore();
    }

    // Fixed-scope workspace token cannot call user-scoped workspace.invitation-redeem.
    const workspaceTokenRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: inviteLink },
      f.ownerWorkspaceToken.token
    );
    expect(workspaceTokenRedeem.isError).toBe(true);
    expect(workspaceTokenRedeem.data).toMatchObject({
      code: 'workspace_access_denied',
    });
  });

  it('refuses expired, used, revoked, wrong-Workspace, wrong-invitee, malformed, and revoked-inviter links with zero membership writes', async () => {
    const f = await createInvitationLinkFixture();

    const listMemberUserIds = async (workspaceId: string) => {
      const res = await f.mcpRead('workspace.member-list', { workspaceId }, f.ownerToken.token);
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
      return (res.data as { items: { userId: string; status: string }[] }).items
        .filter((item) => item.status === 'active')
        .map((item) => item.userId);
    };

    const preview = (link: string, credential = f.outsiderToken.token) =>
      f.mcpRead('workspace.invitation-preview', { code: link.split('=')[1] }, credential);
    const unavailable = await preview(`code=${randomUUID()}`);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.data).toMatchObject({ code: 'workspace_access_denied' });

    // 1. Expired link.
    const shortExpiry = new Date(Date.now() + 200).toISOString();
    const expiredCreate = await f.mcpOperation(
      'workspace.invitation-create',
      {
        workspaceId: f.workspaceA.id,
        requestId: randomUUID(),
        delivery: 'link',
        expiresAt: shortExpiry,
      },
      f.ownerToken.token
    );
    expect(expiredCreate.isError).toBeFalsy();
    const expiredLink = (expiredCreate.data as { inviteLink: string }).inviteLink;
    await wait(300);
    expect(await preview(expiredLink)).toEqual(unavailable);
    const expiredRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: expiredLink },
      f.outsiderToken.token
    );
    expect(expiredRedeem.isError).toBe(true);
    expect(expiredRedeem.data).toMatchObject({ code: 'workspace_access_denied' });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.ownerId]);

    // 2. Revoked link.
    const revocableCreate = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.ownerToken.token
    );
    expect(revocableCreate.isError).toBeFalsy();
    const revocableData = revocableCreate.data as {
      invitation: { invitationId: string; revision: number };
      inviteLink: string;
    };
    const revoked = await f.mcpOperation(
      'workspace.invitation-revoke',
      {
        workspaceId: f.workspaceA.id,
        invitationId: revocableData.invitation.invitationId,
        expectedRevision: revocableData.invitation.revision,
        requestId: randomUUID(),
      },
      f.ownerToken.token
    );
    expect(revoked.isError).toBeFalsy();
    expect(await preview(revocableData.inviteLink)).toEqual(unavailable);
    const revokedRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: revocableData.inviteLink },
      f.outsiderToken.token
    );
    expect(revokedRedeem.isError).toBe(true);
    expect(revokedRedeem.data).toMatchObject({ code: 'workspace_access_denied' });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.ownerId]);

    // 3. Malformed / extra-query-parameter link.
    const freshCreate = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.ownerToken.token
    );
    expect(freshCreate.isError).toBeFalsy();
    const freshLink = (freshCreate.data as { inviteLink: string }).inviteLink;
    const extraParamRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: `${freshLink}&secret=leaked` },
      f.outsiderToken.token
    );
    expect(extraParamRedeem.isError).toBe(true);
    expect(extraParamRedeem.data).toMatchObject({ code: 'invalid_request' });

    // 4. Wrong-Workspace link (link belongs to Workspace A, caller asserts Workspace B).
    const wrongWorkspaceRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), workspaceId: f.workspaceB.id, link: freshLink },
      f.outsiderToken.token
    );
    expect(wrongWorkspaceRedeem.isError).toBe(true);
    expect(wrongWorkspaceRedeem.data).toMatchObject({
      code: 'workspace_access_denied',
    });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.ownerId]);
    expect(await listMemberUserIds(f.workspaceB.id)).toEqual([f.ownerId]);

    // 5. Wrong-invitee targeted link (created for invitee@example.test, outsider tries first).
    const targetedCreate = await f.mcpOperation(
      'workspace.invitation-create',
      {
        workspaceId: f.workspaceA.id,
        requestId: randomUUID(),
        inviteeEmail: 'invitee@example.test',
        delivery: 'link',
      },
      f.ownerToken.token
    );
    expect(targetedCreate.isError).toBeFalsy();
    const targetedLink = (targetedCreate.data as { inviteLink: string }).inviteLink;
    expect(await preview(targetedLink)).toEqual(unavailable);
    const wrongInviteeRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: targetedLink },
      f.outsiderToken.token
    );
    expect(wrongInviteeRedeem.isError).toBe(true);
    expect(wrongInviteeRedeem.data).toMatchObject({
      code: 'workspace_access_denied',
    });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.ownerId]);

    const { invitation } = targetedCreate.data as {
      invitation: { invitationId: string; revision: number };
    };
    expect((await preview(targetedLink, f.inviteeToken.token)).data).toEqual({
      workspaceName: 'Shared Hub A',
      inviterName: 'Owner Member',
      membershipStatus: null,
      addressedInvitation: { invitationId: invitation.invitationId, revision: invitation.revision },
    });

    // Intended invitee CAN redeem the targeted link.
    const intendedRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: targetedLink },
      f.inviteeToken.token
    );
    expect(intendedRedeem.isError).toBeFalsy();
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.inviteeId, f.ownerId].sort());

    // 6. Already used link (outsider tries to reuse the already-redeemed link).
    expect(await preview(targetedLink)).toEqual(unavailable);
    const usedRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: targetedLink },
      f.outsiderToken.token
    );
    expect(usedRedeem.isError).toBe(true);
    expect(usedRedeem.data).toMatchObject({ code: 'workspace_access_denied' });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.inviteeId, f.ownerId].sort());

    // 7. Revoked inviter (invitee creates a link, owner removes invitee, outsider tries to redeem).
    const secondMemberLinkRes = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.inviteeToken.token
    );
    expect(secondMemberLinkRes.isError).toBeFalsy();
    const secondMemberLink = (secondMemberLinkRes.data as { inviteLink: string }).inviteLink;
    const memberRows = (
      await f.mcpRead('workspace.member-list', { workspaceId: f.workspaceA.id }, f.ownerToken.token)
    ).data as { items: { userId: string; revision: number }[] };
    const inviteeMemberRow = memberRows.items.find((m) => m.userId === f.inviteeId)!;
    const removed = await f.ownerSessionClient['workspace.member-remove']({
      workspaceId: f.workspaceA.id,
      targetUserId: f.inviteeId,
      expectedRevision: inviteeMemberRow.revision,
      requestId: randomUUID(),
    });
    expect(removed.member.status).toBe('removed');
    expect(await preview(secondMemberLink)).toEqual(unavailable);
    const revokedInviterRedeem = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: secondMemberLink },
      f.outsiderToken.token
    );
    expect(revokedInviterRedeem.isError).toBe(true);
    expect(revokedInviterRedeem.data).toMatchObject({
      code: 'workspace_access_denied',
    });
    expect(await listMemberUserIds(f.workspaceA.id)).toEqual([f.ownerId]);

    // 8. Personal / Quick Chat Workspace is refused for invitation link creation.
    await ensureUserQuickChatWorkspace({
      coreDb: f.coreDb,
      store: f.store,
      userId: f.ownerId,
    });
    const quickChatWorkspaceId = quickChatWorkspaceIdForUser(f.ownerId, f.dataRoot);
    const quickChatInvite = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: quickChatWorkspaceId, requestId: randomUUID(), delivery: 'link' },
      f.ownerToken.token
    );
    expect(quickChatInvite.isError).toBe(true);
    expect(quickChatInvite.data).toMatchObject({ code: 'quick_chat_not_shareable' });
  });

  it('keeps administrator operations off /mcp while onboarding a new User through the existing delegated admin path', async () => {
    const f = await createInvitationLinkFixture();

    // 1. Pre-handler /mcp refusals (missing identity, server-admin bearer, and disallowed CORS
    // preflight) keep their exact HTTP statuses and still carry Cache-Control: no-store.
    const unauthenticatedMcp = await f.app.request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauthenticatedMcp.status).toBe(401);
    expect(unauthenticatedMcp.headers.get('cache-control')).toBe('no-store');

    const refusedPreflight = await f.app.request('http://127.0.0.1/mcp', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://untrusted.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(refusedPreflight.status).toBe(403);
    expect(refusedPreflight.headers.get('cache-control')).toBe('no-store');

    const adminMcpList = await f.mcpMessage('tools/list', {}, f.operator.token.secret);
    expect(adminMcpList.status).toBe(403);
    expect(adminMcpList.headers.get('cache-control')).toBe('no-store');
    expect(await adminMcpList.json()).toMatchObject({
      error: { code: 'core.auth.scope_forbidden' },
    });

    // 2. Administrator operations are unreachable through /mcp even with a User token.
    const searchAdmin = await f.mcpCall(
      'openkit_search',
      { query: 'registration-invite' },
      f.ownerToken.token
    );
    expect(searchAdmin.isError).toBeFalsy();
    expect(JSON.stringify(searchAdmin.data)).not.toContain('user.registration-invite');

    for (const [operation, input] of [
      [
        'user.registration-invite',
        {
          email: 'new-person@example.test',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
      [
        'token.create',
        {
          scope: 'user',
          forMcpClient: true,
          expiresAt: f.tokenExpiresAt,
        },
      ],
      ['user.lookup', { selector: { email: 'owner@example.test' } }],
    ] as const) {
      const blocked = await f.mcpOperation(operation, input, f.ownerToken.token);
      expect(blocked.isError).toBe(true);
    }

    // 3. Existing delegated admin path outside /mcp onboards a new User and issues a User token.
    const newEmail = `new-${randomUUID()}@example.test`;
    const registration = await f.adminClient['user.registration-invite']({
      email: newEmail,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const completed = await f.emailAuth.completeRegistration({
      code: registration.code,
      name: 'New Collaborator',
      password: randomUUID(),
    });
    expect(completed).toEqual({ success: true });

    const newUser = await f.adminClient['user.lookup']({ selector: { email: newEmail } });
    const issuedToken = await f.adminClient['token.create']({
      scope: 'user',
      ownerUserId: newUser.userId,
      forMcpClient: true,
      expiresAt: f.tokenExpiresAt,
    });
    expect(issuedToken.record.scope).toBe('user');
    expect(issuedToken.record.ownerUserId).toBe(newUser.userId);

    // 4. Member creates an invitation link over /mcp; the onboarded User redeems it over /mcp.
    const created = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId: randomUUID(), delivery: 'link' },
      f.ownerToken.token
    );
    expect(created.isError).toBeFalsy();
    const inviteLink = (created.data as { inviteLink: string }).inviteLink;

    const redeemed = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: inviteLink },
      issuedToken.token
    );
    expect(redeemed.isError).toBeFalsy();
    expect(redeemed.data).toMatchObject({
      invitation: {
        workspaceId: f.workspaceA.id,
        inviteeUserId: newUser.userId,
        effectiveStatus: 'accepted',
      },
    });
  });

  it('returns the same usable invitation link to concurrent duplicate creates while durable replay omits it', async () => {
    const f = await createInvitationLinkFixture();
    const requestId = randomUUID();
    const client = getControlStoreWorkerClient();
    const originalCoreSharing = client.coreSharing.bind(client);

    let enteredFirstCreate!: () => void;
    const firstCreateEntered = new Promise<void>((resolve) => {
      enteredFirstCreate = resolve;
    });
    let releaseFirstCreate!: () => void;
    const firstCreateGate = new Promise<void>((resolve) => {
      releaseFirstCreate = resolve;
    });

    let createCalls = 0;
    const coreSharingSpy = vi
      .spyOn(client, 'coreSharing')
      .mockImplementation(async (database, input, assertCurrent) => {
        if (
          input.command === 'workspace.invitation.create' &&
          input.request.requestId === requestId
        ) {
          createCalls += 1;
          if (createCalls === 1) {
            enteredFirstCreate();
            await firstCreateGate;
          }
        }
        return originalCoreSharing(database, input, assertCurrent);
      });
    const restoreMembershipReader = () =>
      registerWorkspaceMembershipReader({
        readWorkspaceSnapshot: readWorkspaceMembershipSnapshotInWorker,
        closeHandle: closeWorkspaceMembershipReaderHandle,
      });
    onTestFinished(() => {
      restoreMembershipReader();
      releaseFirstCreate();
      coreSharingSpy.mockRestore();
    });

    const firstPromise = f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId, delivery: 'link' },
      f.ownerToken.token
    );
    let secondPromise: ReturnType<typeof f.mcpOperation> | undefined;
    try {
      await Promise.race([
        firstCreateEntered,
        firstPromise.then(() => {
          throw new Error('First invitation create completed before reaching coreSharing.');
        }),
      ]);

      let markSecondAdmitted!: () => void;
      const secondAdmitted = new Promise<void>((resolve) => {
        markSecondAdmitted = resolve;
      });
      let observedSecondRead = false;
      registerWorkspaceMembershipReader({
        readWorkspaceSnapshot: (dataRoot, workspaceId, generation, selection) => {
          if (!observedSecondRead && dataRoot === f.dataRoot && workspaceId === f.workspaceA.id) {
            observedSecondRead = true;
            markSecondAdmitted();
          }
          return readWorkspaceMembershipSnapshotInWorker(
            dataRoot,
            workspaceId,
            generation,
            selection
          );
        },
        closeHandle: closeWorkspaceMembershipReaderHandle,
      });

      secondPromise = f.mcpOperation(
        'workspace.invitation-create',
        { workspaceId: f.workspaceA.id, requestId, delivery: 'link' },
        f.ownerToken.token
      );
      await Promise.race([
        secondAdmitted,
        secondPromise.then(() => {
          throw new Error(
            'Duplicate invitation create settled before joining in-flight execution.'
          );
        }),
        wait(5_000).then(() => {
          throw new Error('Timed out waiting for duplicate invitation create to reach admission.');
        }),
      ]);
      // Drain microtasks after second admission so the duplicate enters inflight.get(key) and
      // confirm it is actively awaiting the first execution rather than settling independently.
      const secondState = await Promise.race([
        secondPromise.then(() => 'settled' as const),
        new Promise<'waiting'>((resolve) => setImmediate(() => resolve('waiting'))),
      ]);
      expect(secondState).toBe('waiting');
    } finally {
      restoreMembershipReader();
      releaseFirstCreate();
    }

    const [first, second] = await Promise.all([firstPromise, secondPromise!]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    const firstData = first.data as {
      invitation: { invitationId: string };
      inviteLink?: string;
    };
    const secondData = second.data as {
      invitation: { invitationId: string };
      inviteLink?: string;
    };
    expect(createCalls).toBe(1);
    expect(secondData.invitation.invitationId).toBe(firstData.invitation.invitationId);
    expect(typeof firstData.inviteLink).toBe('string');
    expect(secondData.inviteLink === firstData.inviteLink).toBe(true);

    // Exactly one invitation row was committed, and the link returned to the concurrent caller redeems cleanly.
    const listed = await f.mcpRead(
      'workspace.invitation-list',
      { workspaceId: f.workspaceA.id },
      f.ownerToken.token
    );
    expect(listed.isError).toBe(false);
    expect((listed.data as { items: unknown[] }).items).toHaveLength(1);

    const redeemed = await f.mcpOperation(
      'workspace.invitation-redeem',
      { requestId: randomUUID(), link: secondData.inviteLink! },
      f.inviteeToken.token
    );
    expect(redeemed.isError, JSON.stringify(redeemed.data)).toBe(false);
    expect(redeemed.data).toMatchObject({
      invitation: {
        invitationId: firstData.invitation.invitationId,
        workspaceId: f.workspaceA.id,
        inviteeUserId: f.inviteeId,
        effectiveStatus: 'accepted',
      },
    });

    // A later durable replay after completion omits the one-time inviteLink.
    const durableReplay = await f.mcpOperation(
      'workspace.invitation-create',
      { workspaceId: f.workspaceA.id, requestId, delivery: 'link' },
      f.ownerToken.token
    );
    expect(durableReplay.isError).toBe(false);
    expect('inviteLink' in (durableReplay.data as Record<string, unknown>)).toBe(false);
  });
});
