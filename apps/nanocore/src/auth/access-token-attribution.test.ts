import { afterAll, afterEach, expect, it } from 'vitest';
import {
  disposeCores,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';

afterEach(stopCaseCores);

afterAll(disposeCores);

it('records the administrator that issued a Token to another User', async () => {
  // A-IDN-27: the audit names the person who issued the Token, not the User who owns it.
  const team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const issued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        ownerUserId: team.member.userId,
        expiresAt: '2999-01-01T00:00:00.000Z',
      },
      team.administrator.session
    )
  );
  const events: {
    action?: string;
    resource?: string;
    actor?: { id?: string };
    authentication?: { credentialKind?: string; credentialId?: string | null };
  }[] = [];
  let cursor: string | undefined;
  do {
    const page = ok(
      await core.call(
        'audit.server-list',
        { limit: 100, ...(cursor ? { cursor } : {}) },
        team.administrator.session
      )
    );
    events.push(...page.auditEvents);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  const event = events.find(
    (item) =>
      item.action === 'auth.token.issue' && item.resource === `auth-token:${issued.record.tokenId}`
  );
  expect(event).toMatchObject({
    actor: { kind: 'user', id: team.administrator.userId },
    resource: `auth-token:${issued.record.tokenId}`,
    authentication: { credentialKind: 'session' },
    outcome: 'succeeded',
  });
  if (!event?.actor?.id || typeof event.authentication?.credentialId !== 'string') {
    throw new Error('the issue has no audit');
  }
  expect(event.actor.id).not.toBe(team.member.userId);
  expect(JSON.stringify(event)).not.toContain(issued.token);
});
