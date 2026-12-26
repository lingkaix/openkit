// openkit-test-platform: posix
import { ApiCallError, createCoreClient } from '@openkit/core-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  openSession,
  PASSWORD,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';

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
  let team: Awaited<ReturnType<typeof seedTeam>>;

  beforeAll(async () => {
    team = await seedTeam();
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

  it('limits password change attempts like sign-in regardless of NODE_ENV, refuses the 51st even with the right password, and keeps sign-in separate', async () => {
    const limitTeam = await seedTeam();
    const limitCore = await startCore({
      dataRoot: limitTeam.dataRoot,
      mode: 'server',
      identified: true,
    });
    const session = await openSession(limitCore, 'member', 'sign-in');
    const wrongAttemptPassword = 'wrong-limit-attempt-sentinel-50';
    const blockedNewPassword = 'blocked-after-limit-sentinel-51';

    // Exhaust the 50-attempt source allowance for /change-password.
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const response = await limitCore.send(
        '/api/auth/change-password',
        {
          headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
          body: JSON.stringify({
            currentPassword: wrongAttemptPassword,
            newPassword: blockedNewPassword,
            revokeOtherSessions: true,
          }),
        },
        session.session
      );
      expect(response.status, `attempt ${attempt} should still reach password check`).toBe(400);
    }

    // Attempt 51 is refused with 429 and a positive Retry-After, even with the right current password.
    const limited = await limitCore.send(
      '/api/auth/change-password',
      {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: blockedNewPassword,
          revokeOtherSessions: true,
        }),
      },
      session.session
    );
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);

    // Nothing changed: the blocked new password does not sign in, and sign-in with the existing password still works.
    const blockedSignIn = await limitCore.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: limitTeam.member.email, password: blockedNewPassword }),
    });
    expect(blockedSignIn.status).toBe(401);

    const existingSignIn = await limitCore.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: limitTeam.member.email, password: PASSWORD }),
    });
    expect(existingSignIn.status).toBe(200);

    expect(limitCore.output()).not.toContain(wrongAttemptPassword);
    expect(limitCore.output()).not.toContain(blockedNewPassword);
  });
});
