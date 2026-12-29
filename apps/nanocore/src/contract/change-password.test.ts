// openkit-test-platform: posix
import { ApiCallError, createCoreClient } from '@openkit/core-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  openSession,
  PASSWORD,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';
import { copyTeam } from '../test-support/stopped-team.js';

async function configureAuthProxyHop(core: Core, signupEnabled: boolean): Promise<void> {
  const administrator = await openSession(core, 'administrator', 'sign-in');
  const current = await readStandingConfig(core, administrator.session, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    administrator.session,
    SERVER_RUNTIME_KEY,
    {
      ...current.document,
      auth: {
        ...current.document?.auth,
        signup: { enabled: signupEnabled },
        trustedProxyHops: 1,
      },
    },
    current,
    'Enable sign-up and trust one proxy hop for password-change limits.'
  );
}

function positiveRetryAfter(response: Response): number {
  const value = Number(response.headers.get('retry-after'));
  expect(
    Number.isFinite(value) && value > 0,
    `retry-after=${response.headers.get('retry-after')}`
  ).toBe(true);
  return value;
}

/*
 * Real-server contract for `change-password-rc8`:
 * - Wrong current password is refused with INVALID_PASSWORD (400), leaves existing password and
 *   other sessions intact, and leaks no password.
 * - Registration password length bounds (8..128) are enforced by both the shared client and server.
 * - Valid password change with `revokeOtherSessions: true` refuses the old password, admits the
 *   new password, ends every other browser session and the pre-rotation cookie, rotates and keeps
 *   the current browser session active, keeps Access Tokens active, and leaks zero password bytes
 *   in logs, Audit entries, or error responses.
 */

function makeBrowserClient(core: Core, initialCookie: string) {
  let cookie = initialCookie;
  const capturedErrorBodies: string[] = [];
  const client = createCoreClient({
    baseUrl: core.baseUrl,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('origin', WEB_ORIGIN);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookies = response.headers.getSetCookie();
      if (setCookies.length > 0) {
        cookie = setCookies.map((value) => value.split(';')[0]).join('; ');
      }
      if (!response.ok) {
        capturedErrorBodies.push(await response.clone().text());
      }
      return response;
    },
  });
  return {
    client,
    cookie: () => cookie,
    capturedErrorBodies,
  };
}

describe('Real-server password change contract (change-password-rc8)', () => {
  let core: Core;
  let team: Awaited<ReturnType<typeof copyTeam>>;

  beforeAll(async () => {
    team = await copyTeam();
    core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
    });
  });

  afterAll(async () => {
    await disposeCores();
  });

  it('requires current password, enforces registration bounds, revokes other sessions while keeping the present session and Tokens active, and leaks no password', async () => {
    const { workspaceId, member, administrator } = team;
    const wrongPassword = 'wrong-current-password-sentinel-91';
    const newPassword = 'fresh-replacement-password-sentinel-73';
    const shortPassword = 'tiny-7!';
    const longPassword = `too-long-sentinel-${'z'.repeat(120)}`;

    // Open two independent browser sessions for `member`, plus an Access Token (MCP / API client).
    const sessionA = await openSession(core, 'member', 'sign-in');
    const sessionB = await openSession(core, 'member', 'sign-in');
    const preRotationCookieA = sessionA.session.cookie!;
    const { token: accessToken } = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const browserA = makeBrowserClient(core, preRotationCookieA);

    // 1. Wrong current password is refused with INVALID_PASSWORD (400) and changes nothing.
    const wrongAttempt = await browserA.client.auth.email
      .changePassword({
        currentPassword: wrongPassword,
        newPassword,
        revokeOtherSessions: true,
      })
      .catch((error: unknown) => error);
    expect(wrongAttempt).toBeInstanceOf(ApiCallError);
    expect(wrongAttempt).toMatchObject({
      status: 400,
      code: 'INVALID_PASSWORD',
    });
    // Session B still works after a failed attempt.
    ok(await core.call('workspace.list', {}, sessionB.session));

    // 2. Registration length bounds (< 8 and > 128) are refused by both the typed client and server.
    await expect(
      browserA.client.auth.email.changePassword({
        currentPassword: PASSWORD,
        newPassword: shortPassword,
        revokeOtherSessions: true,
      })
    ).rejects.toThrow();
    await expect(
      browserA.client.auth.email.changePassword({
        currentPassword: PASSWORD,
        newPassword: longPassword,
        revokeOtherSessions: true,
      })
    ).rejects.toThrow();

    const shortHttp = await core.send(
      '/api/auth/change-password',
      {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: shortPassword,
          revokeOtherSessions: true,
        }),
      },
      sessionA.session
    );
    expect(shortHttp.status).toBe(400);
    const shortHttpBody = await shortHttp.text();

    const longHttp = await core.send(
      '/api/auth/change-password',
      {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: longPassword,
          revokeOtherSessions: true,
        }),
      },
      sessionA.session
    );
    expect(longHttp.status).toBe(400);
    const longHttpBody = await longHttp.text();

    // 3. Valid change through the typed shared client revokes other sessions and keeps this browser signed in.
    const changed = await browserA.client.auth.email.changePassword({
      currentPassword: PASSWORD,
      newPassword,
      revokeOtherSessions: true,
    });
    expect(changed.user.id).toBe(member.userId);
    expect(typeof changed.token).toBe('string');
    expect(browserA.cookie()).not.toBe(preRotationCookieA);

    // 4. Old password is refused; new password signs in cleanly.
    const oldSignIn = await core.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: member.email, password: PASSWORD }),
    });
    expect(oldSignIn.status).toBe(401);
    const oldSignInBody = await oldSignIn.text();

    const newSignIn = await core.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: member.email, password: newPassword }),
    });
    expect(newSignIn.status).toBe(200);

    // 5. Other browser session (Session B) and pre-rotation cookie A are ended (401).
    expect((await core.call('workspace.list', {}, sessionB.session)).status).toBe(401);
    expect((await core.call('workspace.list', {}, { cookie: preRotationCookieA })).status).toBe(
      401
    );

    // 6. Present browser session (rotated cookie A) continues working and lists active sessions cleanly.
    const workspacesViaPresentSession = await browserA.client.operations['workspace.list']({});
    expect(workspacesViaPresentSession.items.some((w) => w.workspace.id === workspaceId)).toBe(
      true
    );

    // 7. Existing Access Token stays active (matching the Account page disclosure).
    ok(await core.call('workspace.list', {}, { authorization: `Bearer ${accessToken}` }));

    // 8. Zero password leakage in logs, Audit events, or error responses.
    const serverAudit = ok(await core.call('audit.server-list', {}, administrator.session));
    const workspaceAudit = ok(
      await core.call('audit.workspace-list', { workspaceId }, administrator.session)
    );
    const surfacesToInspect = [
      core.output(),
      JSON.stringify(serverAudit),
      JSON.stringify(workspaceAudit),
      shortHttpBody,
      longHttpBody,
      oldSignInBody,
      ...browserA.capturedErrorBodies,
      String(wrongAttempt),
    ].join('\n');
    for (const secret of [PASSWORD, wrongPassword, newPassword, shortPassword, longPassword]) {
      expect(surfacesToInspect).not.toContain(secret);
    }
  });

  it('limits password change per verified account across multiple sources, keeps sign-in separate, ignores unauthenticated calls, and writes threshold Audit without secrets or IP', async () => {
    expect(process.env.NODE_ENV).not.toBe('production');
    const limitTeam = await copyTeam();
    const limitCore = await startCore({
      dataRoot: limitTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    await configureAuthProxyHop(limitCore, true);
    const adminSession = await openSession(limitCore, 'administrator', 'sign-in');
    const memberSessionA = await openSession(limitCore, 'member', 'sign-in');
    const memberSessionB = await openSession(limitCore, 'member', 'sign-in');
    const wrongAttemptPassword = 'wrong-account-limit-sentinel-10';
    const blockedNewPassword = 'blocked-after-account-limit-sentinel-11';
    const sourceA = '198.51.100.11';
    const sourceB = '198.51.100.12';
    const sourceC = '198.51.100.13';

    // Unauthenticated requests (and requests carrying bogus cookie or body email) count for no account.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const unauth = await limitCore.send('/api/auth/change-password', {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': sourceA,
          cookie: 'better-auth.session_token=forged-token.invalid',
        },
        body: JSON.stringify({
          email: limitTeam.member.email,
          currentPassword: wrongAttemptPassword,
          newPassword: blockedNewPassword,
          revokeOtherSessions: true,
        }),
      });
      expect(unauth.status).toBe(401);
    }

    // Split 10 wrong attempts across two distinct client sources and two sessions of the same account.
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const fromA = attempt <= 5;
      const response = await limitCore.send(
        '/api/auth/change-password',
        {
          headers: {
            'content-type': 'application/json',
            origin: WEB_ORIGIN,
            'x-forwarded-for': fromA ? sourceA : sourceB,
          },
          body: JSON.stringify({
            currentPassword: wrongAttemptPassword,
            newPassword: blockedNewPassword,
            revokeOtherSessions: true,
          }),
        },
        fromA ? memberSessionA.session : memberSessionB.session
      );
      expect(response.status, `attempt ${attempt} should reach password check`).toBe(400);
    }

    // Attempt 11 from a third distinct source with the right password is refused with 429.
    const limited = await limitCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': sourceC,
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: blockedNewPassword,
          revokeOtherSessions: true,
        }),
      },
      memberSessionA.session
    );
    expect(limited.status).toBe(429);
    positiveRetryAfter(limited);

    // Nothing changed, sign-in for this account remains open, and another account is unaffected.
    const blockedSignIn = await limitCore.send('/api/auth/sign-in/email', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': sourceC,
      },
      body: JSON.stringify({ email: limitTeam.member.email, password: blockedNewPassword }),
    });
    expect(blockedSignIn.status).toBe(401);

    const existingSignIn = await limitCore.send('/api/auth/sign-in/email', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': sourceC,
      },
      body: JSON.stringify({ email: limitTeam.member.email, password: PASSWORD }),
    });
    expect(existingSignIn.status).toBe(200);

    const otherAccountAttempt = await limitCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': sourceA,
        },
        body: JSON.stringify({
          currentPassword: wrongAttemptPassword,
          newPassword: blockedNewPassword,
          revokeOtherSessions: false,
        }),
      },
      adminSession.session
    );
    expect(otherAccountAttempt.status).toBe(400);

    // Threshold Audit is emitted once for the account crossing without password, IP, or account ID.
    const serverAudit = ok(
      await limitCore.call('audit.server-list', { limit: 100 }, adminSession.session)
    );
    const thresholdEvents = (
      serverAudit.auditEvents as Array<{
        action: string;
        actor: unknown;
        outcome: string;
        severity: string;
        summary: string;
      }>
    ).filter((item) => item.action === 'auth.failure-threshold');
    expect(thresholdEvents).toHaveLength(1);
    expect(thresholdEvents[0]).toMatchObject({
      action: 'auth.failure-threshold',
      actor: null,
      outcome: 'failed',
      severity: 'warning',
    });
    expect(JSON.parse(thresholdEvents[0]!.summary)).toEqual({
      kind: 'change-password',
      keyKind: 'account',
      window: 15 * 60 * 1000,
      count: 10,
    });

    const auditJson = JSON.stringify(thresholdEvents);
    for (const secret of [
      PASSWORD,
      wrongAttemptPassword,
      blockedNewPassword,
      sourceA,
      sourceB,
      sourceC,
      limitTeam.member.userId,
      limitTeam.member.email,
    ]) {
      expect(auditJson).not.toContain(secret);
    }
    expect(limitCore.output()).not.toContain(wrongAttemptPassword);
    expect(limitCore.output()).not.toContain(blockedNewPassword);
  });

  it('bounds concurrent password-change bursts to 10 per account and counts successful changes as attempts', async () => {
    const burstTeam = await copyTeam();
    const burstCore = await startCore({
      dataRoot: burstTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    await configureAuthProxyHop(burstCore, true);
    const adminSession = await openSession(burstCore, 'administrator', 'sign-in');
    const memberSession = await openSession(burstCore, 'member', 'sign-in');
    const burstSources = ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24'];

    // 16 concurrent attempts across 4 distinct sources: exactly 10 reach verification and 6 return 429.
    const replies = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        burstCore.send(
          '/api/auth/change-password',
          {
            headers: {
              'content-type': 'application/json',
              origin: WEB_ORIGIN,
              'x-forwarded-for': burstSources[index % burstSources.length]!,
            },
            body: JSON.stringify({
              currentPassword: 'wrong-burst-sentinel-16',
              newPassword: 'blocked-burst-sentinel-16',
              revokeOtherSessions: false,
            }),
          },
          memberSession.session
        )
      )
    );
    const statuses = replies.map((response) => response.status);
    expect(statuses.filter((status) => status === 400)).toHaveLength(10);
    const rateLimited = replies.filter((response) => response.status === 429);
    expect(rateLimited).toHaveLength(6);
    for (const response of rateLimited) positiveRetryAfter(response);

    // Every attempt counts on an account, including a right password; non-POST does not consume budget.
    const rotatedPassword = 'rotated-admin-password-sentinel-1';
    const blockedAfterRight = 'blocked-after-right-sentinel-11';
    const getProbe = await burstCore.send(
      '/api/auth/change-password',
      {
        method: 'GET',
        headers: { origin: WEB_ORIGIN, 'x-forwarded-for': '198.51.100.31' },
      },
      adminSession.session
    );
    expect(getProbe.status).toBe(404);

    const validChange = await burstCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': '198.51.100.31',
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: rotatedPassword,
          revokeOtherSessions: false,
        }),
      },
      adminSession.session
    );
    expect(validChange.status).toBe(200);

    for (let attempt = 2; attempt <= 10; attempt += 1) {
      const wrong = await burstCore.send(
        '/api/auth/change-password',
        {
          headers: {
            'content-type': 'application/json',
            origin: WEB_ORIGIN,
            'x-forwarded-for': attempt % 2 === 0 ? '198.51.100.31' : '198.51.100.32',
          },
          body: JSON.stringify({
            currentPassword: 'wrong-after-valid-sentinel-9',
            newPassword: blockedAfterRight,
            revokeOtherSessions: false,
          }),
        },
        adminSession.session
      );
      expect(wrong.status, `attempt ${attempt} should reach password check`).toBe(400);
    }

    const eleventh = await burstCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': '198.51.100.33',
        },
        body: JSON.stringify({
          currentPassword: rotatedPassword,
          newPassword: blockedAfterRight,
          revokeOtherSessions: false,
        }),
      },
      adminSession.session
    );
    expect(eleventh.status).toBe(429);
    positiveRetryAfter(eleventh);

    // Only the member crossing (10 failures) emitted auth.failure-threshold; admin had 9 failures.
    const serverAudit = ok(
      await burstCore.call('audit.server-list', { limit: 100 }, adminSession.session)
    );
    const thresholdEvents = (
      serverAudit.auditEvents as Array<{ action: string; summary: string }>
    ).filter((item) => item.action === 'auth.failure-threshold');
    expect(thresholdEvents).toHaveLength(1);
    expect(JSON.parse(thresholdEvents[0]!.summary)).toMatchObject({
      kind: 'change-password',
      keyKind: 'account',
      count: 10,
    });
  });

  it('enforces 50/15m source limits on password change, sign-up, and registration completion and keeps get-session clear for a 50-person team behind one proxy', async () => {
    expect(process.env.NODE_ENV).not.toBe('production');
    const sourceTeam = await copyTeam();
    const sourceCore = await startCore({
      dataRoot: sourceTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    await configureAuthProxyHop(sourceCore, true);
    const adminSession = await openSession(sourceCore, 'administrator', 'sign-in');
    const memberSession = await openSession(sourceCore, 'member', 'sign-in');

    // 1. Per-source 50/15m limit on /change-password across unauthenticated calls, leaving other sources open.
    const cpSourceA = '198.51.100.41';
    const cpSourceB = '198.51.100.42';
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const response = await sourceCore.send('/api/auth/change-password', {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': cpSourceA,
        },
        body: JSON.stringify({
          currentPassword: 'wrong-source-cp-sentinel',
          newPassword: 'blocked-source-cp-sentinel',
          revokeOtherSessions: false,
        }),
      });
      expect(response.status, `change-password source attempt ${attempt}`).toBe(401);
    }
    const cpBlocked = await sourceCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': cpSourceA,
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: 'rotated-via-other-source-sentinel',
          revokeOtherSessions: false,
        }),
      },
      memberSession.session
    );
    expect(cpBlocked.status).toBe(429);
    positiveRetryAfter(cpBlocked);

    const cpOtherSource = await sourceCore.send(
      '/api/auth/change-password',
      {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': cpSourceB,
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: 'rotated-via-other-source-sentinel',
          revokeOtherSessions: false,
        }),
      },
      memberSession.session
    );
    expect(cpOtherSource.status).toBe(200);

    // 2. Per-source 50/15m limit on /sign-up/email regardless of NODE_ENV.
    const signUpSourceA = '198.51.100.51';
    const signUpSourceB = '198.51.100.52';
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const response = await sourceCore.send('/api/auth/sign-up/email', {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': signUpSourceA,
        },
        body: JSON.stringify({
          email: `signup-${attempt}@example.invalid`,
          name: `Signup ${attempt}`,
          password: 'short',
        }),
      });
      expect(response.status, `sign-up attempt ${attempt}`).toBe(400);
    }
    const signUpBlocked = await sourceCore.send('/api/auth/sign-up/email', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': signUpSourceA,
      },
      body: JSON.stringify({
        email: 'blocked-signup@example.invalid',
        name: 'Blocked Signup',
        password: PASSWORD,
      }),
    });
    expect(signUpBlocked.status).toBe(429);
    positiveRetryAfter(signUpBlocked);

    const signUpOtherSource = await sourceCore.send('/api/auth/sign-up/email', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': signUpSourceB,
      },
      body: JSON.stringify({
        email: 'allowed-signup@example.invalid',
        name: 'Allowed Signup',
        password: PASSWORD,
      }),
    });
    expect(signUpOtherSource.status).toBe(200);

    // 3. Per-source 50/15m limit on /registration/complete regardless of NODE_ENV.
    const inviteCode = ok(
      await sourceCore.call(
        'user.registration-invite',
        {
          email: 'invited-limit@example.invalid',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        adminSession.session
      )
    ).code as string;
    const regSourceA = '198.51.100.61';
    const regSourceB = '198.51.100.62';
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const response = await sourceCore.send('/api/auth/registration/complete', {
        headers: {
          'content-type': 'application/json',
          origin: WEB_ORIGIN,
          'x-forwarded-for': regSourceA,
        },
        body: JSON.stringify({
          code: 'B'.repeat(43),
          name: `Reg ${attempt}`,
          password: PASSWORD,
        }),
      });
      expect(response.status, `registration attempt ${attempt}`).toBeGreaterThanOrEqual(400);
      expect(response.status, `registration attempt ${attempt} not 429`).not.toBe(429);
    }
    const regBlocked = await sourceCore.send('/api/auth/registration/complete', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': regSourceA,
      },
      body: JSON.stringify({
        code: inviteCode,
        name: 'Invited Member',
        password: PASSWORD,
      }),
    });
    expect(regBlocked.status).toBe(429);
    positiveRetryAfter(regBlocked);

    const regOtherSource = await sourceCore.send('/api/auth/registration/complete', {
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        'x-forwarded-for': regSourceB,
      },
      body: JSON.stringify({
        code: inviteCode,
        name: 'Invited Member',
        password: PASSWORD,
      }),
    });
    expect(regOtherSource.status).toBe(200);

    // 4. Read-only /get-session stays clear up to 300/10s per source (50-person team behind one proxy) and bounds above that.
    const sessionSourceA = '198.51.100.71';
    const sessionSourceB = '198.51.100.72';
    for (let batch = 0; batch < 12; batch += 1) {
      const batchReplies = await Promise.all(
        Array.from({ length: 25 }, () =>
          sourceCore.send(
            '/api/auth/get-session',
            {
              method: 'GET',
              headers: { origin: WEB_ORIGIN, 'x-forwarded-for': sessionSourceA },
            },
            adminSession.session
          )
        )
      );
      for (const reply of batchReplies) expect(reply.status).toBe(200);
    }
    const sessionBlocked = await sourceCore.send(
      '/api/auth/get-session',
      {
        method: 'GET',
        headers: { origin: WEB_ORIGIN, 'x-forwarded-for': sessionSourceA },
      },
      adminSession.session
    );
    expect(sessionBlocked.status).toBe(429);
    positiveRetryAfter(sessionBlocked);

    const sessionOtherSource = await sourceCore.send(
      '/api/auth/get-session',
      {
        method: 'GET',
        headers: { origin: WEB_ORIGIN, 'x-forwarded-for': sessionSourceB },
      },
      adminSession.session
    );
    expect(sessionOtherSource.status).toBe(200);
  });
});
