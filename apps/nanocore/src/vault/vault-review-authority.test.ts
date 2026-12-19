import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  setDefaultServerAdminTokenId,
} from '../auth/access-token-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { decision, fixture, prepare } from '../test-support/vault-grant-review.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';

// Core Policy, Administrator Eligibility. Approval is a human decision and never issues the grant.
it('offers a different human reviewer the exact pending Vault request on both reads', async () => {
  const reviewerId = allocateEntityId('usr');
  const f = fixture(reviewerId);
  try {
    const source = await prepare(f);
    const scope = { workspaceId: source.workspaceId, threadId: source.threadId };
    const raised = await f.send('vault.grant-request', { ...source, requestId: randomUUID() });
    expect(raised.status).toBe(200);
    const request = await raised.json();
    expect(request.responsibleUserId).toBe(FIXTURE_LOCAL_USER_ID);
    createPlacementTestAccount(f.coreDb, reviewerId);
    const reviewer = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: reviewerId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(setDefaultServerAdminTokenId(f.coreDb, reviewerId, reviewer.tokenId)).toBe(true);

    const read = async (id: string, input: Record<string, unknown>) => {
      const response = await f.sessionSend(id, input);
      expect(response.status).toBe(200);
      return response.json();
    };
    const listed = await read('vault.grant-request-list', scope);
    const observed = listed.items[0];
    expect(observed).toMatchObject({
      approvalRequestId: request.approvalRequestId,
      canApprove: true,
      effect: { status: 'available' },
    });
    const attention = await read('attention.list', { workspaceId: scope.workspaceId });
    const row = attention.items.find(
      (item: { id: string }) => item.id === 'approval:' + request.approvalRequestId
    );
    expect(row.source).toMatchObject({
      ...scope,
      turnId: request.raisingTurnId,
      approvalRequestId: request.approvalRequestId,
    });
    expect(
      row.actions
        .filter((action: { disabled?: boolean }) => !action.disabled)
        .map((action: { kind: string }) => action.kind)
    ).toEqual(expect.arrayContaining(['grant_approval', 'deny_approval']));
    const body = await read('thread.item-body', {
      ...scope,
      turnId: request.raisingTurnId,
      itemId: row.itemId,
    });
    expect(body.item).toMatchObject({
      type: 'approval-request',
      approvalRequestId: request.approvalRequestId,
    });
    const dashboard = await read('thread.dashboard', scope);
    expect(dashboard.pendingRequests).toContainEqual(
      expect.objectContaining({
        requestId: request.approvalRequestId,
        state: 'pending',
        canRespond: true,
        approvalEffect: observed.effect,
      })
    );
    const bearer = await f.serverSend('thread.dashboard', scope, reviewer.secret);
    expect(bearer.status).toBe(200);
    expect((await bearer.json()).pendingRequests).not.toContainEqual(
      expect.objectContaining({ requestId: request.approvalRequestId, canRespond: true })
    );
    const approved = await f.sessionSend('approval.respond', decision(request, 'granted'));
    expect(approved.status).toBe(200);
    const recorded = await read('vault.grant-request-list', scope);
    expect(recorded.items[0]).toMatchObject({
      responsibleUserId: FIXTURE_LOCAL_USER_ID,
      decidingActorId: reviewerId,
      resolution: 'granted',
      claim: 'unclaimed',
      grantId: null,
    });
  } finally {
    await f.cleanup();
  }
});
