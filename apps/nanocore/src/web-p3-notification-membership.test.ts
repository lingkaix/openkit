import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { createNotificationMembershipFixture } from './test-support/web-p3-notification-membership-fixture.js';

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
});

// Owner: docs/core/policy.md (current user authority per effect), plan row web-p3-steer-notify-1216 (row 51).
describe('WEB-P3 witness (row 51: production Main-thread notification enqueue and list)', () => {
  it('enqueues via attentionRaised and returns via notification.list for an active Workspace owner without a Main sync reader', async () => {
    const fixture = await createNotificationMembershipFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const pending = await fixture.raiseUserInputQuestion(fixture.ownerUserId);

      await fixture.services.attentionRaised(pending);

      const stored = await fixture.attention.readSnapshot('communication.recipient-page', [
        fixture.ownerUserId,
        { limit: 10 },
      ]);
      expect(stored.state).toBe('ready');
      if (stored.state !== 'ready') throw new Error('Communication snapshot unavailable.');
      expect(
        stored.value.items.some(
          (delivery) =>
            delivery.source.workspaceId === fixture.workspace.id &&
            delivery.source.threadId === pending.threadId &&
            delivery.source.requestId === pending.requestId &&
            delivery.source.kind === 'user-input-request'
        )
      ).toBe(true);

      const listed = await fixture.invoke(
        'notification.list',
        { limit: 50 },
        { kind: 'public', actor: fixture.ownerActor }
      );
      expect(
        listed.items.some(
          (delivery) =>
            delivery.source.workspaceId === fixture.workspace.id &&
            delivery.source.threadId === pending.threadId &&
            delivery.source.requestId === pending.requestId &&
            delivery.source.kind === 'user-input-request'
        )
      ).toBe(true);
    } finally {
      await fixture.dispose();
    }
  });

  it('lists an already-enqueued pending user-input-request via notification.list without a Main sync reader', async () => {
    const fixture = await createNotificationMembershipFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const pending = await fixture.raiseUserInputQuestion(fixture.ownerUserId);

      const enqueued = await fixture.enqueueAttention({
        source: {
          workspaceId: pending.workspaceId,
          threadId: pending.threadId,
          requestId: pending.requestId,
          kind: 'user-input-request',
        },
        recipientUserId: fixture.ownerUserId,
      });
      expect(enqueued.state).toBe('ready');

      const listed = await fixture.invoke(
        'notification.list',
        { limit: 50 },
        { kind: 'public', actor: fixture.ownerActor }
      );
      expect(
        listed.items.some(
          (delivery) =>
            delivery.source.workspaceId === fixture.workspace.id &&
            delivery.source.threadId === pending.threadId &&
            delivery.source.requestId === pending.requestId &&
            delivery.source.kind === 'user-input-request'
        )
      ).toBe(true);
    } finally {
      await fixture.dispose();
    }
  });

  it('control: refuses enqueue and hides notifications for a user removed from the Workspace', async () => {
    const fixture = await createNotificationMembershipFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const invited = await fixture.invoke(
        'workspace.invitation-create',
        {
          workspaceId: fixture.workspace.id,
          inviteeEmail: fixture.memberEmail,
          requestId: randomUUID(),
        },
        { kind: 'public', actor: fixture.ownerActor }
      );
      const accepted = await fixture.invoke(
        'workspace.my-invitation-accept',
        {
          invitationId: invited.invitation.invitationId,
          expectedRevision: invited.invitation.revision,
          requestId: randomUUID(),
        },
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(accepted.invitation.effectiveStatus).toBe('accepted');

      const pending = await fixture.raiseUserInputQuestion(fixture.memberUserId);
      const enqueuedBeforeRemoval = await fixture.enqueueAttention({
        source: {
          workspaceId: pending.workspaceId,
          threadId: pending.threadId,
          requestId: pending.requestId,
          kind: 'user-input-request',
        },
        recipientUserId: fixture.memberUserId,
      });
      expect(enqueuedBeforeRemoval.state).toBe('ready');

      const removed = await fixture.invoke(
        'workspace.member-remove',
        {
          workspaceId: fixture.workspace.id,
          targetUserId: fixture.memberUserId,
          expectedRevision: 1,
          requestId: randomUUID(),
        },
        { kind: 'public', actor: fixture.ownerActor }
      );
      expect(removed.member.status).toBe('removed');

      const pendingAfterRemoval = await fixture.raiseUserInputQuestion(fixture.memberUserId);
      await fixture.services.attentionRaised(pendingAfterRemoval);

      const storedAfterRemoval = await fixture.attention.readSnapshot(
        'communication.recipient-page',
        [fixture.memberUserId, { limit: 10 }]
      );
      expect(storedAfterRemoval.state).toBe('ready');
      if (storedAfterRemoval.state !== 'ready')
        throw new Error('Communication snapshot unavailable.');
      expect(
        storedAfterRemoval.value.items.some(
          (delivery) => delivery.source.requestId === pendingAfterRemoval.requestId
        )
      ).toBe(false);

      const listed = await fixture.invoke(
        'notification.list',
        { limit: 50 },
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(listed.items).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });
});
