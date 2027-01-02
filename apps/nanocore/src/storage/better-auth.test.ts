import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ServerRuntimeConfigV1 } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';

import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { verifyOpenKitAccessTokenRecord } from '../auth/access-token-verification.js';
import { type InitialBrowserOriginSummary, runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { createBetterAuth, resolveBetterAuthSecret } from '../auth/better-auth.js';
import { ensureServerBootstrapTokenForStartup } from '../auth/bootstrap-ensure.js';
import {
  consumeServerBootstrapToken,
  writeServerBootstrapTokenEmission,
} from '../auth/bootstrap-token.js';
import { applyAccessTokenLifecycleOffMain } from '../auth/identity-storage.js';
import { createSignInLimiter } from '../auth/sign-in-limiter.js';
import { acquireDataRootLock, dataRootLockPath } from '../bootstrap/lock.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { bootConfigPath } from '../config/boot-config.js';
import { serverRuntimeKindDescriptor } from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { INITIAL_BROWSER_ORIGIN_KEY } from '../policy/config-publication-authority.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { admitDataRootForBoot, openCoreDb } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { applyMigrations } from './migrate.js';
import { coreTarget } from './workspace-target.js';

describe('createBetterAuth', () => {
  it.each([
    'boundary',
    'name-overflow',
    'email-overflow',
    'password-minimum',
    'password-maximum',
    'password-underflow',
    'password-overflow',
  ] as const)(
    'enforces common Human creation bounds through actual server signup after bootstrap: %s',
    async (scenario) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-signup-boundary-'));
      const coreDb = openCoreDb(dataRoot);
      try {
        applyMigrations(coreDb);
        const issue = (await ensureServerBootstrapTokenForStartup(coreDb))!;
        const owner = await consumeServerBootstrapToken(coreDb, {
          token: issue.token,
          ownerUserId: allocateEntityId('usr'),
          displayName: 'Initial owner',
          email: 'initial-owner@example.test',
          password: 'synthetic-owner-password',
          tokenExpiresAt: '2999-01-01T00:00:00.000Z',
        });
        expect(owner.status).toBe('consumed');
        const auth = createBetterAuth(coreDb, {
          mode: 'server',
          env: {
            BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
            BETTER_AUTH_URL: 'http://127.0.0.1:3000',
          },
          openKitConfig: { auth: { signup: { enabled: true } } },
        });
        const context = await auth.$context;
        vi.spyOn(context.logger, 'error').mockImplementation(() => {});
        vi.spyOn(context.logger, 'warn').mockImplementation(() => {});
        const name = '😀'.repeat(scenario === 'name-overflow' ? 257 : 256);
        const email = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(scenario === 'email-overflow' ? 62 : 61)}`;
        // SDK creation limits count UTF-16 units: four astral scalars are eight units.
        const password =
          scenario === 'password-minimum'
            ? '🧪'.repeat(4)
            : scenario === 'password-maximum'
              ? '🧪'.repeat(64)
              : scenario === 'password-underflow'
                ? `${'🧪'.repeat(3)}x`
                : scenario === 'password-overflow'
                  ? `${'🧪'.repeat(64)}x`
                  : 'synthetic-signup-password';
        const response = await auth.handler(
          new Request('http://127.0.0.1:3000/api/auth/sign-up/email', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email, name, password }),
          })
        );
        const text = await response.text();
        const admitted = ['boundary', 'password-minimum', 'password-maximum'].includes(scenario);
        expect.soft(response.status).toBe(admitted ? 200 : 400);
        expect.soft(text.includes(password)).toBe(false);
        expect.soft(text.includes(issue.token)).toBe(false);
        if (!admitted) {
          expect.soft(response.headers.getSetCookie().length).toBe(0);
          expect.soft(text.includes(email)).toBe(false);
          expect
            .soft(
              text
                .toLowerCase()
                .includes(
                  scenario === 'name-overflow'
                    ? 'name'
                    : scenario === 'email-overflow'
                      ? 'email'
                      : 'password'
                )
            )
            .toBe(true);
        }
        const counts = ['users', 'account', 'session'].map((table) =>
          coreDb.sqlite.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()
        );
        expect.soft(counts).toEqual(admitted ? [2, 2, 1] : [1, 1, 0]);
        if (admitted) {
          const stored = coreDb.sqlite
            .prepare('SELECT display_name FROM users WHERE email = ?')
            .pluck()
            .get(email);
          expect(stored === name).toBe(true);
        }
      } finally {
        coreDb.sqlite.close();
        await shutdownAllCoreStorageClients();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('keeps real browser auth admission on configured origins despite environment overrides', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-origin-'));
    const coreDb = openCoreDb(dataRoot);
    const baseURL = 'http://127.0.0.1:3000';
    const configuredOrigin = 'https://console.openkit.example';
    const ambientOrigin = 'https://ambient-origin.example.test';
    const suppliedOrigin = 'https://supplied-origin.example.test';
    vi.stubEnv('BETTER_AUTH_TRUSTED_ORIGINS', ambientOrigin);
    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_URL: baseURL, BETTER_AUTH_TRUSTED_ORIGINS: suppliedOrigin },
        openKitConfig: { server: { cors: { origins: [configuredOrigin] } } },
      });
      // The SDK skips origin checks under its test environment by default. Use
      // its production check here without changing any other environment key.
      (await auth.$context).skipOriginCheck = false;
      for (const { name, origin, status } of [
        { name: 'configured', origin: configuredOrigin, status: 200 },
        { name: 'same-origin', origin: baseURL, status: 200 },
        { name: 'ambient override', origin: ambientOrigin, status: 403 },
        { name: 'supplied override', origin: suppliedOrigin, status: 403 },
        { name: 'unconfigured', origin: 'https://unconfigured-origin.example.test', status: 403 },
      ]) {
        const response = await auth.handler(
          new Request(`${baseURL}/api/auth/sign-out`, {
            body: '{}',
            headers: { 'content-type': 'application/json', cookie: '', origin },
            method: 'POST',
          })
        );
        // Cookie presence activates the real browser origin boundary; no
        // account, session credential or secret input is needed for sign-out.
        expect.soft(response.status, name).toBe(status);
      }
    } finally {
      vi.unstubAllEnvs();
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('keeps concurrent browser auth admission isolated from another request origin refresh', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-concurrent-origin-'));
    const coreDb = openCoreDb(dataRoot);
    const baseURL = 'http://127.0.0.1:3000';
    const ambientOrigin = 'https://ambient-origin.example.test';
    const bodyRead = Promise.withResolvers<void>();
    const releaseBody = Promise.withResolvers<void>();
    const providerRead = Promise.withResolvers<void>();
    const releaseProvider = Promise.withResolvers<void>();
    const pending: Promise<Response>[] = [];
    vi.stubEnv('BETTER_AUTH_TRUSTED_ORIGINS', ambientOrigin);
    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_URL: baseURL },
        openKitConfig: { server: { cors: { origins: ['https://console.openkit.example'] } } },
      });
      const context = await auth.$context;
      context.skipOriginCheck = false;
      const authOptions = context.options as {
        account?: { accountLinking?: { trustedProviders?: () => Promise<string[]> } };
      };
      const originalAccount = authOptions.account;
      try {
        const init: RequestInit & { duplex: 'half' } = {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: '', origin: ambientOrigin },
          duplex: 'half',
          body: new ReadableStream(
            {
              async pull(controller) {
                bodyRead.resolve();
                await releaseBody.promise;
                controller.enqueue(new TextEncoder().encode('{}'));
                controller.close();
              },
            },
            { highWaterMark: 0 }
          ),
        };
        const first = auth.handler(new Request(`${baseURL}/api/auth/sign-out`, init));
        pending.push(first);
        // Body consumption follows SDK onRequest hooks. Early refusal is also valid.
        const earlyResponse = await Promise.race([bodyRead.promise.then(() => null), first]);
        if (!earlyResponse) {
          // Pause only external provider resolution, after the second request's
          // SDK origin refresh but before its router and onRequest hooks.
          authOptions.account = {
            ...originalAccount,
            accountLinking: {
              ...originalAccount?.accountLinking,
              trustedProviders: async () => {
                providerRead.resolve();
                await releaseProvider.promise;
                return [];
              },
            },
          };
        }
        const second = auth.handler(
          new Request(`${baseURL}/api/auth/sign-out`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: '', origin: baseURL },
            body: '{}',
          })
        );
        pending.push(second);
        if (!earlyResponse) await providerRead.promise;
        releaseBody.resolve();
        expect.soft((await first).status, 'unconfigured concurrent origin').toBe(403);
        releaseProvider.resolve();
        expect((await second).status, 'same-origin concurrent control').toBe(200);
      } finally {
        releaseBody.resolve();
        releaseProvider.resolve();
        await Promise.allSettled(pending);
        if (originalAccount === undefined) delete authOptions.account;
        else authOptions.account = originalAccount;
      }
    } finally {
      vi.unstubAllEnvs();
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it.each(
    [
      { signup: 'default', enabled: undefined },
      { signup: 'enabled', enabled: true },
      { signup: 'disabled', enabled: false },
    ].flatMap((policy) =>
      (['expired', 'revoked'] as const).map((tokenState) => ({ ...policy, tokenState }))
    )
  )(
    'protects bootstrap and retains $signup signup after the administrator Token is $tokenState',
    async ({ enabled, tokenState }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-bootstrap-'));
      const coreDb = openCoreDb(dataRoot);
      const now = new Date();
      const tokenExpiresAt = new Date(now.getTime() + 60_000);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      try {
        applyMigrations(coreDb);
        const issued = await ensureServerBootstrapTokenForStartup(coreDb);
        expect(issued !== null).toBe(true);
        writeServerBootstrapTokenEmission(dataRoot, issued!);
        const baseURL = 'https://core.openkit.example';
        const auth = createBetterAuth(coreDb, {
          env: { BETTER_AUTH_SECRET: randomBytes(32).toString('hex') },
          mode: 'server',
          openKitConfig: {
            server: { publicBaseUrl: baseURL },
            ...(enabled === undefined ? {} : { auth: { signup: { enabled } } }),
          },
        });
        const signUp = () =>
          auth.handler(
            new Request(`${baseURL}/api/auth/sign-up/email`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                email: `${randomUUID()}@example.test`,
                name: 'Signup fixture',
                password: randomBytes(24).toString('base64url'),
              }),
            })
          );
        const userCount = () =>
          (
            coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as {
              count: number;
            }
          ).count;

        const before = await signUp();
        // #542: an incomplete ceremony refuses signup without making its issued bootstrap unusable.
        expect.soft(before.status >= 400 && before.status < 500).toBe(true);
        expect.soft(userCount()).toBe(0);
        for (const table of ['account', 'session']) {
          const row = coreDb.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
            count: number;
          };
          expect.soft(row.count).toBe(0);
        }
        const ownerUserId = allocateEntityId('usr');
        const consumed = await consumeServerBootstrapToken(coreDb, {
          token: issued!.token,
          ownerUserId,
          displayName: 'Bootstrap owner',
          email: `${randomUUID()}@example.test`,
          password: randomBytes(24).toString('base64url'),
          tokenExpiresAt: tokenExpiresAt.toISOString(),
          now,
        });
        expect(consumed.status).toBe('consumed');
        if (consumed.status !== 'consumed') throw new Error('Bootstrap consumption failed.');
        expect(userCount()).toBe(1);
        expect(
          (await verifyOpenKitAccessTokenRecord(coreDb, consumed.secret, { now })) !== null
        ).toBe(true);

        const permitted = enabled === true;
        const after = await signUp();
        expect(after.status === 200).toBe(permitted);
        if (!permitted) expect(after.status >= 400 && after.status < 500).toBe(true);
        expect(userCount()).toBe(permitted ? 2 : 1);

        if (tokenState === 'expired') vi.setSystemTime(tokenExpiresAt.getTime() + 1);
        else {
          const revoked = await applyAccessTokenLifecycleOffMain(dataRoot, {
            kind: 'revoke',
            actor: {
              kind: 'session',
              userId: ownerUserId,
              adminTokenId: consumed.record.tokenId,
            },
            tokenId: consumed.record.tokenId,
          });
          expect(revoked.kind).toBe('revoke');
        }
        expect(
          (await verifyOpenKitAccessTokenRecord(coreDb, consumed.secret, { now: new Date() })) ===
            null
        ).toBe(true);
        // Ceremony completion survives credential lifecycle changes on this same auth instance.
        const afterCredentialEnds = await signUp();
        expect(afterCredentialEnds.status === 200).toBe(permitted);
        if (!permitted)
          expect(afterCredentialEnds.status >= 400 && afterCredentialEnds.status < 500).toBe(true);
        expect(userCount()).toBe(permitted ? 3 : 1);
      } finally {
        vi.useRealTimers();
        coreDb.sqlite.close();
        await shutdownAllCoreStorageClients();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('resolves the local fallback and validates server secrets without opening storage', () => {
    expect(resolveBetterAuthSecret({}, 'local')).toContain('local-development-secret');
    expect(() => resolveBetterAuthSecret({}, 'server')).toThrow('BETTER_AUTH_SECRET');
    expect(
      resolveBetterAuthSecret(
        { BETTER_AUTH_SECRET: 'server-secret-that-is-at-least-32-characters' },
        'server'
      )
    ).toBe('server-secret-that-is-at-least-32-characters');
  });

  it('uses listener port validation for the local fallback URL', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-port-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);

      expect(() => createBetterAuth(coreDb, { env: { PORT: 'invalid' } })).toThrow('PORT');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('requires an explicit strong secret in server mode', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-secret-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);

      expect(() => createBetterAuth(coreDb, { env: {}, mode: 'server' })).toThrow(
        'BETTER_AUTH_SECRET'
      );
      expect(() =>
        createBetterAuth(coreDb, {
          env: { BETTER_AUTH_SECRET: 'too-short' },
          mode: 'server',
        })
      ).toThrow('BETTER_AUTH_SECRET');
      expect(() =>
        createBetterAuth(coreDb, {
          env: { BETTER_AUTH_SECRET: '                                        ' },
          mode: 'server',
        })
      ).toThrow('BETTER_AUTH_SECRET');
      const auth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_SECRET: 'server-secret-that-is-at-least-32-characters' },
        mode: 'server',
        openKitConfig: { server: { bind: { host: '10.0.0.8', port: 4310 } } },
      });

      expect(auth.options.baseURL).toBe('http://10.0.0.8:4310');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('returns the incomplete bootstrap refusal while sign-up is disabled, then keeps sign-up disabled', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-signup-disabled-'));
    const coreDb = openCoreDb(dataRoot);
    const now = new Date('2026-10-30T00:00:00.000Z');

    try {
      applyMigrations(coreDb);
      const issued = await ensureServerBootstrapTokenForStartup(coreDb);
      expect(issued).not.toBeNull();
      if (!issued) throw new Error('Bootstrap token was not issued.');
      const baseURL = 'https://core.openkit.example';
      const auth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_SECRET: randomBytes(32).toString('hex') },
        mode: 'server',
        openKitConfig: {
          auth: { signup: { enabled: false } },
          server: { publicBaseUrl: baseURL },
        },
      });
      const signUp = () =>
        auth.handler(
          new Request(`${baseURL}/api/auth/sign-up/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              email: `${randomUUID()}@example.test`,
              name: 'Signup fixture',
              password: randomBytes(24).toString('base64url'),
            }),
          })
        );
      const userCount = () =>
        (coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number })
          .count;

      const pending = await signUp();
      expect(pending.status).toBe(403);
      expect(((await pending.json()) as { message?: string }).message).toBe(
        'Server bootstrap is incomplete.'
      );
      expect(userCount()).toBe(0);

      const consumed = await consumeServerBootstrapToken(coreDb, {
        token: issued.token,
        ownerUserId: allocateEntityId('usr'),
        displayName: 'Bootstrap owner',
        email: `${randomUUID()}@example.test`,
        password: randomBytes(24).toString('base64url'),
        tokenExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
        now,
      });
      expect(consumed.status).toBe('consumed');
      expect(userCount()).toBe(1);

      const disabled = await signUp();
      const disabledBody = (await disabled.json()) as { code?: string; message?: string };
      expect(disabled.status).toBe(400);
      expect(disabledBody.code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
      expect(disabledBody.message).toBe('Email and password sign up is not enabled');
      expect(userCount()).toBe(1);
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('derives base URL, trusted origins, and sign-up policy from server config', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-config-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_SECRET: 'server-secret-that-is-at-least-32-characters' },
        mode: 'server',
        openKitConfig: {
          auth: { signup: { enabled: false } },
          server: {
            cors: { origins: ['https://console.openkit.example'] },
            publicBaseUrl: 'https://core.openkit.example',
          },
        },
      });
      const response = await auth.handler(
        new Request('https://core.openkit.example/api/auth/sign-up/email', {
          body: JSON.stringify({
            email: 'disabled@example.com',
            name: 'Disabled User',
            password: 'password123456',
          }),
          headers: {
            'content-type': 'application/json',
            origin: 'https://console.openkit.example',
          },
          method: 'POST',
        })
      );

      expect(auth.options.baseURL).toBe('https://core.openkit.example');
      expect(auth.options.trustedOrigins).toEqual(['https://console.openkit.example']);
      expect(auth.options.emailAndPassword?.disableSignUp).toBe(true);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { message?: string }).message).toBe(
        'Server bootstrap is incomplete.'
      );
      expect(
        coreDb.sqlite.prepare('SELECT id FROM users WHERE email = ?').get('disabled@example.com')
      ).toBeUndefined();
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
    }
  });

  it('stores signed-up Better Auth users in the canonical OpenKit users table', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-users-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        openKitConfig: { auth: { signup: { enabled: true } } },
      });
      const response = await auth.handler(
        new Request('http://127.0.0.1:3000/api/auth/sign-up/email', {
          body: JSON.stringify({
            email: 'canonical@example.com',
            name: 'Canonical User',
            password: 'password123456',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        })
      );
      const row = coreDb.sqlite
        .prepare(
          `SELECT display_name, email, email_verified, kind
           FROM users
           WHERE email = ?`
        )
        .get('canonical@example.com') as
        | { display_name: string; email: string; email_verified: number; kind: string }
        | undefined;

      expect(response.status).toBe(200);
      expect(row).toEqual({
        display_name: 'Canonical User',
        email: 'canonical@example.com',
        email_verified: 0,
        kind: 'human',
      });
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
    }
  });

  it('keeps lifecycle fields server-owned and blocks new sessions for disabled users', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-disabled-user-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        openKitConfig: { auth: { signup: { enabled: true } } },
      });
      const rejectedOverride = await auth.handler(
        new Request('http://127.0.0.1:3000/api/auth/sign-up/email', {
          body: JSON.stringify({
            disabledAt: 'caller-owned',
            email: 'lifecycle@example.com',
            name: 'Lifecycle User',
            password: 'password123456',
            status: 'disabled',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        })
      );
      const signUp = await auth.handler(
        new Request('http://127.0.0.1:3000/api/auth/sign-up/email', {
          body: JSON.stringify({
            email: 'lifecycle@example.com',
            name: 'Lifecycle User',
            password: 'password123456',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        })
      );
      const user = coreDb.sqlite
        .prepare('SELECT id, status, disabled_at AS disabledAt FROM users WHERE email = ?')
        .get('lifecycle@example.com') as {
        id: string;
        status: string;
        disabledAt: string | null;
      };

      expect(rejectedOverride.status).toBe(400);
      expect(signUp.status).toBe(200);
      expect(user).toMatchObject({ disabledAt: null, status: 'active' });
      expect(auth.options.user?.additionalFields?.status?.input).toBe(false);
      expect(auth.options.user?.additionalFields?.disabledAt?.input).toBe(false);

      coreDb.sqlite.prepare('DELETE FROM session WHERE user_id = ?').run(user.id);
      coreDb.sqlite
        .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
        .run('2026-07-19T01:02:03.000Z', user.id);

      const signIn = await auth.handler(
        new Request('http://127.0.0.1:3000/api/auth/sign-in/email', {
          body: JSON.stringify({
            email: 'lifecycle@example.com',
            password: 'password123456',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        })
      );

      expect(signIn.status).toBe(403);
      expect(
        coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM session WHERE user_id = ?')
          .get(user.id)
      ).toEqual({ count: 0 });
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
    }
  });

  it('tells a fault of the server and a busy source apart from a wrong password', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-refusals-'));
    const coreDb = openCoreDb(dataRoot);
    let fails = false;
    try {
      applyMigrations(coreDb);
      const signInLimiter = createSignInLimiter(coreDb);
      const auth = createBetterAuth(coreDb, {
        openKitConfig: { auth: { signup: { enabled: true } } },
        signInLimiter,
        onActiveUserSession: async () => {
          if (fails) throw new Error('Injected fault before the session is stored.');
        },
      });
      vi.spyOn((await auth.$context).logger, 'error').mockImplementation(() => {});
      const send = (entry: 'sign-up' | 'sign-in', email: string, password = 'password123456') =>
        auth.handler(
          new Request(`http://127.0.0.1:3000/api/auth/${entry}/email`, {
            body: JSON.stringify({
              email,
              password,
              ...(entry === 'sign-up' ? { name: 'P' } : {}),
            }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }),
          '198.51.100.7'
        );
      expect((await send('sign-up', 'person@example.test')).status).toBe(200);
      fails = true;
      expect((await send('sign-in', 'person@example.test')).status).toBe(500);
      expect(signInLimiter.recent(' Person@Example.test ')).toMatchObject({
        waitSeconds: null,
        lastRefusal: { reason: 'server-fault' },
      });
      fails = false;
      for (let count = 1; count < 50; count += 1)
        expect((await send('sign-in', `other-${count}@example.test`)).status).toBe(401);
      expect((await send('sign-in', 'person@example.test')).status).toBe(429);
      expect(signInLimiter.recent('person@example.test')).toMatchObject({
        waitSeconds: null,
        lastRefusal: { reason: 'too-many-tries' },
      });
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('keeps steady traffic below the stated interval rate available and recovers bursts on fixed windows with a simulated clock', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-window-'));
    const coreDb = openCoreDb(dataRoot);
    const startMs = Date.parse('2026-12-26T15:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(startMs);
    try {
      applyMigrations(coreDb);
      const baseURL = 'http://127.0.0.1:3000';
      const auth = createBetterAuth(coreDb, {
        mode: 'server',
        env: {
          BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
          BETTER_AUTH_URL: baseURL,
        },
        openKitConfig: {
          auth: { signup: { enabled: false }, trustedProxyHops: 1 },
        },
      });
      const sendFrom = (
        source: string,
        path: string,
        method: 'GET' | 'POST',
        body?: Record<string, unknown>
      ) =>
        auth.handler(
          new Request(`${baseURL}${path}`, {
            method,
            headers: {
              'x-forwarded-for': source,
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
          '127.0.0.1'
        );

      // 1. Steady /get-session traffic: 1 req/s for 310s stays well under 300/10s and never hits 429.
      for (let sec = 0; sec < 310; sec += 1) {
        vi.setSystemTime(startMs + sec * 1_000);
        const res = await sendFrom('198.51.100.81', '/api/auth/get-session', 'GET');
        expect(res.status, `steady get-session at ${sec}s`).toBe(200);
      }

      // 2. Steady /registration/complete, /sign-up/email, and /sign-in/email traffic: 1 req/min for 55m stays under 50/15m.
      for (let min = 0; min < 55; min += 1) {
        vi.setSystemTime(startMs + min * 60_000);
        const reg = await sendFrom('198.51.100.82', '/api/auth/registration/complete', 'POST', {
          code: 'C'.repeat(43),
          name: 'Steady',
          password: 'short',
        });
        expect(reg.status, `steady registration at ${min}m`).not.toBe(429);
        const signUp = await sendFrom('198.51.100.83', '/api/auth/sign-up/email', 'POST', {
          email: `steady-${min}@example.invalid`,
          name: 'Steady',
          password: 'short',
        });
        expect(signUp.status, `steady sign-up at ${min}m`).not.toBe(429);
        const signIn = await sendFrom('198.51.100.86', '/api/auth/sign-in/email', 'POST', {
          email: `steady-${min}@example.invalid`,
          password: 'wrong-steady-password',
        });
        expect(signIn.status, `steady sign-in at ${min}m`).not.toBe(429);
      }

      // 3. Burst on /get-session refuses at 301 within 10s and recovers right at 10s elapsed.
      const burstStart = startMs + 10 * 3_600_000;
      vi.setSystemTime(burstStart);
      for (let i = 1; i <= 300; i += 1) {
        const res = await sendFrom('198.51.100.84', '/api/auth/get-session', 'GET');
        expect(res.status, `burst get-session ${i}`).toBe(200);
      }
      const sessionLimited = await sendFrom('198.51.100.84', '/api/auth/get-session', 'GET');
      expect(sessionLimited.status).toBe(429);
      expect(Number(sessionLimited.headers.get('retry-after'))).toBe(10);

      vi.setSystemTime(burstStart + 9_000);
      const stillLimited = await sendFrom('198.51.100.84', '/api/auth/get-session', 'GET');
      expect(stillLimited.status).toBe(429);
      expect(Number(stillLimited.headers.get('retry-after'))).toBe(1);

      vi.setSystemTime(burstStart + 10_000);
      const recoveredSession = await sendFrom('198.51.100.84', '/api/auth/get-session', 'GET');
      expect(recoveredSession.status).toBe(200);

      // 4. Burst on /registration/complete refuses at 51 within 15m and recovers right at 15m elapsed.
      vi.setSystemTime(burstStart);
      for (let i = 1; i <= 50; i += 1) {
        const res = await sendFrom('198.51.100.85', '/api/auth/registration/complete', 'POST', {
          code: 'C'.repeat(43),
          name: 'Burst',
          password: 'short',
        });
        expect(res.status, `burst registration ${i}`).not.toBe(429);
      }
      const regLimited = await sendFrom(
        '198.51.100.85',
        '/api/auth/registration/complete',
        'POST',
        {
          code: 'C'.repeat(43),
          name: 'Burst',
          password: 'short',
        }
      );
      expect(regLimited.status).toBe(429);
      expect(Number(regLimited.headers.get('retry-after'))).toBe(900);

      vi.setSystemTime(burstStart + 899_000);
      const regStillLimited = await sendFrom(
        '198.51.100.85',
        '/api/auth/registration/complete',
        'POST',
        {
          code: 'C'.repeat(43),
          name: 'Burst',
          password: 'short',
        }
      );
      expect(regStillLimited.status).toBe(429);
      expect(Number(regStillLimited.headers.get('retry-after'))).toBe(1);

      vi.setSystemTime(burstStart + 900_000);
      const regRecovered = await sendFrom(
        '198.51.100.85',
        '/api/auth/registration/complete',
        'POST',
        {
          code: 'C'.repeat(43),
          name: 'Burst',
          password: 'short',
        }
      );
      expect(regRecovered.status).not.toBe(429);
    } finally {
      vi.useRealTimers();
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('counts a registration lookup with completion and keeps the open read off that budget', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-registration-lookup-'));
    const coreDb = openCoreDb(dataRoot);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-31T12:00:00.000Z'));
    try {
      applyMigrations(coreDb);
      const baseURL = 'http://127.0.0.1:3000';
      const secret = randomBytes(32).toString('hex');
      const sendFrom = (
        auth: ReturnType<typeof createBetterAuth>,
        source: string,
        path: string,
        method: 'GET' | 'POST',
        body?: Record<string, unknown>
      ) =>
        auth.handler(
          new Request(`${baseURL}${path}`, {
            method,
            headers: {
              'x-forwarded-for': source,
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
          '127.0.0.1'
        );
      const closed = createBetterAuth(coreDb, {
        mode: 'server',
        env: { BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: baseURL },
        openKitConfig: { auth: { signup: { enabled: false }, trustedProxyHops: 1 } },
      });
      const openAnswer = await sendFrom(
        closed,
        '198.51.100.10',
        '/api/auth/registration/open',
        'GET'
      );
      expect(openAnswer.status).toBe(200);
      expect(await openAnswer.json()).toEqual({ open: false });

      const local = createBetterAuth(coreDb, {
        mode: 'local',
        env: { BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: baseURL },
      });
      const forbidden = await sendFrom(
        local,
        '198.51.100.11',
        '/api/auth/registration/lookup',
        'POST',
        {
          code: 'A'.repeat(43),
        }
      );
      expect(forbidden.status).toBe(403);

      const malformed = await sendFrom(
        closed,
        '198.51.100.12',
        '/api/auth/registration/lookup',
        'POST',
        { code: 'short' }
      );
      expect(malformed.status).toBe(400);
      const malformedBody: unknown = await malformed.json();
      expect(JSON.stringify(malformedBody)).not.toContain(
        'Registration invitation is invalid or expired.'
      );

      const source = '198.51.100.13';
      const lookupBody = { code: 'B'.repeat(43) };
      const completeBody = { code: 'C'.repeat(43), name: 'Burst', password: 'short' };
      for (let i = 1; i <= 25; i += 1) {
        const completed = await sendFrom(
          closed,
          source,
          '/api/auth/registration/complete',
          'POST',
          completeBody
        );
        expect(completed.status, `complete ${i}`).not.toBe(429);
        const looked = await sendFrom(
          closed,
          source,
          '/api/auth/registration/lookup',
          'POST',
          lookupBody
        );
        expect(looked.status, `lookup ${i}`).not.toBe(429);
      }
      const blocked = await sendFrom(
        closed,
        source,
        '/api/auth/registration/lookup',
        'POST',
        lookupBody
      );
      expect(blocked.status).toBe(429);
      const stillOpen = await sendFrom(closed, source, '/api/auth/registration/open', 'GET');
      expect(stillOpen.status).toBe(200);
      expect(await stillOpen.json()).toEqual({ open: false });
      const otherSource = await sendFrom(
        closed,
        '198.51.100.14',
        '/api/auth/registration/complete',
        'POST',
        completeBody
      );
      expect(otherSource.status).not.toBe(429);

      const opened = createBetterAuth(coreDb, {
        mode: 'server',
        env: { BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: baseURL },
        openKitConfig: { auth: { signup: { enabled: true }, trustedProxyHops: 1 } },
      });
      const yes = await sendFrom(opened, '198.51.100.15', '/api/auth/registration/open', 'GET');
      expect(yes.status).toBe(200);
      expect(await yes.json()).toEqual({ open: true });
    } finally {
      vi.useRealTimers();
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('serves fresh sources when a route table is full, keeps over-limit sources blocked, isolates session checks from floods on other routes, and preserves the per-account password-change limit', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-better-auth-pool-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      const issue = (await ensureServerBootstrapTokenForStartup(coreDb))!;
      const owner = await consumeServerBootstrapToken(coreDb, {
        token: issue.token,
        ownerUserId: allocateEntityId('usr'),
        displayName: 'Pool Owner',
        email: 'pool-owner@example.test',
        password: 'pool-owner-password-2026',
        tokenExpiresAt: '2999-01-01T00:00:00.000Z',
      });
      expect(owner.status).toBe('consumed');

      const baseURL = 'http://127.0.0.1:3000';
      const auth = createBetterAuth(coreDb, {
        mode: 'server',
        env: {
          BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
          BETTER_AUTH_URL: baseURL,
        },
        openKitConfig: {
          auth: { signup: { enabled: false }, trustedProxyHops: 1 },
        },
        maxRouteEntries: 4,
      });
      const sendFrom = (
        source: string,
        path: string,
        method: 'GET' | 'POST',
        body?: Record<string, unknown>,
        cookie?: string
      ) =>
        auth.handler(
          new Request(`${baseURL}${path}`, {
            method,
            headers: {
              'x-forwarded-for': source,
              ...(body ? { 'content-type': 'application/json' } : {}),
              ...(cookie ? { cookie } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
          '127.0.0.1'
        );

      // Sign in the owner to obtain a verified session cookie.
      const signedIn = await sendFrom('198.51.100.1', '/api/auth/sign-in/email', 'POST', {
        email: 'pool-owner@example.test',
        password: 'pool-owner-password-2026',
      });
      expect(signedIn.status).toBe(200);
      const sessionCookie = signedIn.headers
        .getSetCookie()
        .map((part) => part.split(';')[0])
        .join('; ');

      // 1. Saturate one source on /sign-up/email (50/15m), then flood past maxRouteEntries (4) with
      // distinct IPv6 sources: the over-limit source stays blocked while new sources are served.
      const saturatedSource = '2001:db8::1';
      for (let i = 1; i <= 50; i += 1) {
        const res = await sendFrom(saturatedSource, '/api/auth/sign-up/email', 'POST', {
          email: `sat-${i}@example.invalid`,
          name: 'Saturated',
          password: 'short',
        });
        expect(res.status).not.toBe(429);
      }
      expect(
        (
          await sendFrom(saturatedSource, '/api/auth/sign-up/email', 'POST', {
            email: 'sat-51@example.invalid',
            name: 'Saturated',
            password: 'short',
          })
        ).status
      ).toBe(429);

      for (let i = 2; i <= 15; i += 1) {
        const flood = await sendFrom(
          `2001:db8::${i.toString(16)}`,
          '/api/auth/sign-up/email',
          'POST',
          {
            email: `flood-${i}@example.invalid`,
            name: 'Flood',
            password: 'short',
          }
        );
        expect(flood.status, `fresh source ${i} should be served despite small table`).not.toBe(
          429
        );
      }
      // Saturated source cannot free itself via its own requests or other-source flood entries.
      expect(
        (
          await sendFrom(saturatedSource, '/api/auth/sign-up/email', 'POST', {
            email: 'sat-after-flood@example.invalid',
            name: 'Saturated',
            password: 'short',
          })
        ).status
      ).toBe(429);

      // 2. Flooding /sign-up/email and unknown routes does not block /get-session for fresh or active sources.
      for (let i = 1; i <= 12; i += 1) {
        await sendFrom(`2001:db8:1::${i.toString(16)}`, `/api/auth/unknown-route-${i}`, 'GET');
      }
      for (let i = 1; i <= 8; i += 1) {
        const sessionRes = await sendFrom(
          `2001:db8:2::${i.toString(16)}`,
          '/api/auth/get-session',
          'GET',
          undefined,
          sessionCookie
        );
        expect(sessionRes.status, `session check from fresh source ${i}`).toBe(200);
      }

      // 3. Even when /change-password's source table (maxRouteEntries = 4) rolls over across 11
      // distinct sources, the per-account 10/15m limit still refuses the 11th attempt.
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const res = await sendFrom(
          `2001:db8:3::${attempt.toString(16)}`,
          '/api/auth/change-password',
          'POST',
          {
            currentPassword: 'wrong-pool-password',
            newPassword: 'fresh-pool-password-2026',
            revokeOtherSessions: false,
          },
          sessionCookie
        );
        expect(res.status, `account attempt ${attempt} should reach password check`).toBe(400);
      }
      const eleventh = await sendFrom(
        '2001:db8:3::b',
        '/api/auth/change-password',
        'POST',
        {
          currentPassword: 'pool-owner-password-2026',
          newPassword: 'fresh-pool-password-2026',
          revokeOtherSessions: false,
        },
        sessionCookie
      );
      expect(eleventh.status).toBe(429);
    } finally {
      coreDb.sqlite.close();
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  async function initFreshS2ServerRoot(
    prefix: string,
    options?: { bootMode?: 'server' | 'local' }
  ) {
    const dataRoot = mkdtempSync(join(tmpdir(), prefix));
    if (options?.bootMode) {
      const bootPath = bootConfigPath(dataRoot);
      mkdirSync(dirname(bootPath), { recursive: true });
      writeFileSync(
        bootPath,
        `${JSON.stringify({ schemaVersion: 1, mode: options.bootMode }, null, 2)}\n`,
        'utf8'
      );
    }
    const fresh = await admitDataRootForBoot(dataRoot);
    expect(fresh).toBe(true);
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      initializeShippedConfigDefaults: true,
    });
    const issued = await ensureServerBootstrapTokenForStartup({ dataRoot });
    expect(issued).not.toBeNull();
    await shutdownAllCoreStorageClients();
    return { dataRoot, issued: issued! };
  }

  async function withCoreModeEnv<T>(mode: string | undefined, fn: () => Promise<T>): Promise<T> {
    const previousMode = process.env.OPENKIT_CORE_MODE;
    const previousSecret = process.env.BETTER_AUTH_SECRET;
    if (mode === undefined) delete process.env.OPENKIT_CORE_MODE;
    else process.env.OPENKIT_CORE_MODE = mode;
    delete process.env.BETTER_AUTH_SECRET;
    await shutdownAllCoreStorageClients();
    try {
      return await fn();
    } finally {
      await shutdownAllCoreStorageClients();
      if (previousMode === undefined) delete process.env.OPENKIT_CORE_MODE;
      else process.env.OPENKIT_CORE_MODE = previousMode;
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = previousSecret;
    }
  }

  function countServerRuntimeRows(dataRoot: string) {
    const db = openCoreDb(dataRoot);
    try {
      const revisions = (
        db.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM config_revisions WHERE scope_kind = 'server' AND kind = 'server.runtime'"
          )
          .get() as { count: number }
      ).count;
      const decisions = (
        db.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM permission_decisions WHERE action = 'config.initial-browser-origin.set'"
          )
          .get() as { count: number }
      ).count;
      const audits = (
        db.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE category = 'system' AND action = 'config.apply' AND resource = 'server:server:server.runtime:default'"
          )
          .get() as { count: number }
      ).count;
      return { revisions, decisions, audits };
    } finally {
      db.sqlite.close();
    }
  }

  function buildComposedServerApp(
    dataRoot: string,
    runtimeConfig: RuntimeConfigManager,
    secret: string
  ) {
    const bootId = createBootId();
    const stopping = new AbortController();
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000099',
        mode: 'server',
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
        vault: createVaultUnlockState({ dataRoot }),
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      {}
    );
    const auth = createBetterAuth(
      { dataRoot },
      {
        mode: 'server',
        env: { BETTER_AUTH_SECRET: secret },
        openKitConfig: runtimeConfig.current().openKitConfig,
        currentOpenKitConfig: () => runtimeConfig.current().openKitConfig,
      }
    );
    return { app: createApp({ composition, betterAuth: auth }), auth, stopping };
  }

  it('sets, corrects, and replays the initial server browser origin across explicit and fileless server roots and completes bootstrap through the composed app', async () => {
    const { dataRoot, issued } = await initFreshS2ServerRoot('openkit-initial-origin-boot-', {
      bootMode: 'server',
    });
    const { dataRoot: localRoot } = await initFreshS2ServerRoot('openkit-initial-origin-local-', {
      bootMode: 'local',
    });
    const { dataRoot: filelessRoot } = await initFreshS2ServerRoot(
      'openkit-initial-origin-fileless-'
    );
    try {
      const secret = randomBytes(32).toString('hex');
      const runtimeConfig = await openRuntimeConfig({
        dataRoot,
        env: { BETTER_AUTH_SECRET: secret },
      });
      await shutdownAllCoreStorageClients();

      const bootstrapBody = JSON.stringify({
        token: issued.token,
        ownerUserId: allocateEntityId('usr'),
        displayName: 'Browser Bootstrap Owner',
        email: 'browser-owner@example.test',
        password: 'browser-owner-password-2026',
        tokenExpiresAt: '2999-01-01T00:00:00.000Z',
      });

      // Missing origin before bootstrap refuses bootstrap.consume with secret-free operator guidance.
      const beforeOrigin = buildComposedServerApp(dataRoot, runtimeConfig, secret);
      const missingRes = await beforeOrigin.app.request(
        'http://127.0.0.1:3000/api/app/operations/bootstrap.consume',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://first.example.test',
          },
          body: bootstrapBody,
        }
      );
      expect(missingRes.status).toBe(403);
      expect(missingRes.headers.get('access-control-allow-origin')).toBeNull();
      const missingBody = (await missingRes.json()) as { code: string; message: string };
      expect(missingBody.code).toBe('cors_origin_forbidden');
      expect(missingBody.message).toContain('openkit-operator bootstrap set-browser-origin');
      expect(missingBody.message).not.toContain(dataRoot);
      expect(missingBody.message).not.toContain(issued.token);
      await shutdownAllCoreStorageClients();

      const initialCounts = countServerRuntimeRows(dataRoot);
      expect(initialCounts).toEqual({ revisions: 1, decisions: 0, audits: 0 });

      // Unknown mode (fileless without OPENKIT_CORE_MODE) and local mode (fileless or explicit Boot) refuse with zero writes.
      await withCoreModeEnv(undefined, async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              filelessRoot,
              '--origin',
              'https://fileless.example.test',
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'bootstrap_unavailable' });
      });
      await withCoreModeEnv('local', async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              filelessRoot,
              '--origin',
              'https://fileless.example.test',
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'bootstrap_unavailable' });
      });
      await withCoreModeEnv('server', async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              localRoot,
              '--origin',
              'https://local.example.test',
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'bootstrap_unavailable' });
      });
      expect(countServerRuntimeRows(filelessRoot)).toEqual(initialCounts);
      expect(countServerRuntimeRows(localRoot)).toEqual(initialCounts);

      // Malformed and wildcard origins are refused with zero writes.
      for (const badOrigin of [
        '*',
        'http://*',
        'https://*',
        'https://*.example.test',
        'https://first.example.test/',
        'https://first.example.test/app',
        `https://${['user', 'placeholder'].join(':')}@first.example.test`,
        'https://first.example.test:443',
        'ftp://first.example.test',
      ]) {
        await expect(
          runOpenKitOperatorCli(
            ['bootstrap', 'set-browser-origin', '--data-root', dataRoot, '--origin', badOrigin],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'invalid_request' });
      }
      expect(countServerRuntimeRows(dataRoot)).toEqual(initialCounts);

      // Unlocked write, forged metadata-only lock without kernel flock, live boot lock, and unrelated field edits all refuse.
      const head0 = await withCoreModeEnv(undefined, async () => {
        const current = await getCoreStorageClient(dataRoot).read(
          coreTarget(dataRoot),
          configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
          { key: INITIAL_BROWSER_ORIGIN_KEY }
        );
        await expect(
          getCoreStorageClient(dataRoot).write(
            coreTarget(dataRoot),
            configStorageOperations.ops.applyInitialBrowserOriginCore,
            { requestId: randomUUID(), origin: 'https://first.example.test' }
          )
        ).rejects.toMatchObject({ code: 'forbidden' });

        // Forged nanocore.lock metadata matching current PID/hostname without holding a kernel flock refuses.
        const lockPath = dataRootLockPath(dataRoot);
        mkdirSync(dirname(lockPath), { recursive: true });
        writeFileSync(
          lockPath,
          `${JSON.stringify({
            schemaVersion: 1,
            bootId: `operator-${randomUUID()}`,
            pid: process.pid,
            hostname: hostname(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })}\n`,
          'utf8'
        );
        try {
          await expect(
            getCoreStorageClient(dataRoot).write(
              coreTarget(dataRoot),
              configStorageOperations.ops.applyInitialBrowserOriginCore,
              { requestId: randomUUID(), origin: 'https://first.example.test' }
            )
          ).rejects.toMatchObject({ code: 'forbidden' });
        } finally {
          rmSync(lockPath, { force: true });
        }

        const liveLock = acquireDataRootLock(dataRoot, { bootId: `boot_${randomUUID()}` });
        try {
          await expect(
            getCoreStorageClient(dataRoot).write(
              coreTarget(dataRoot),
              configStorageOperations.ops.applyInitialBrowserOriginCore,
              { requestId: randomUUID(), origin: 'https://first.example.test' }
            )
          ).rejects.toMatchObject({ code: 'forbidden' });
        } finally {
          liveLock.release();
        }

        const opLock = acquireDataRootLock(dataRoot, { bootId: `operator-${randomUUID()}` });
        try {
          const widenedText = serverRuntimeKindDescriptor.formatExportText(
            serverRuntimeKindDescriptor.parseDocument(
              {
                ...(current.selected!.document as ServerRuntimeConfigV1),
                auth: { signup: { enabled: true } },
                server: { publicBaseUrl: 'https://first.example.test' },
              },
              INITIAL_BROWSER_ORIGIN_KEY
            ).document
          );
          await expect(
            getCoreStorageClient(dataRoot).write(
              coreTarget(dataRoot),
              configStorageOperations.ops.applyInitialBrowserOriginCore,
              {
                requestId: randomUUID(),
                origin: 'https://first.example.test',
                text: widenedText,
              }
            )
          ).rejects.toMatchObject({ code: 'forbidden' });
        } finally {
          opLock.release();
        }
        return current;
      });
      expect(countServerRuntimeRows(dataRoot)).toEqual(initialCounts);

      // Explicit config/boot.jsonc (mode: server) works through real CLI with NO BETTER_AUTH_SECRET and NO OPENKIT_CORE_MODE.
      const req1 = randomUUID();
      const lines: string[] = [];
      const first = await withCoreModeEnv(
        undefined,
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://first.example.test',
              '--request-id',
              req1,
            ],
            { write: (line) => lines.push(line) }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(first).toMatchObject({
        status: 'completed',
        origin: 'https://first.example.test',
        previousOrigin: null,
        predecessorId: head0.selected!.revisionId,
        replayed: false,
      });
      expect(JSON.parse(lines[0]!)).toEqual(first);
      expect(countServerRuntimeRows(dataRoot)).toEqual({ revisions: 2, decisions: 1, audits: 1 });

      // Real CLI exact retry after lost reply returns original decision/revision with zero new rows.
      const firstReplay = await withCoreModeEnv(
        undefined,
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://first.example.test',
              '--request-id',
              req1,
            ],
            { write: () => {} }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(firstReplay).toEqual({ ...first, replayed: true });
      expect(countServerRuntimeRows(dataRoot)).toEqual({ revisions: 2, decisions: 1, audits: 1 });

      // Correct origin before bootstrap via real CLI: chains revision, second decision, and second system Audit.
      const second = await withCoreModeEnv(
        undefined,
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://final.example.test',
            ],
            { write: () => {} }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(second).toMatchObject({
        status: 'completed',
        origin: 'https://final.example.test',
        previousOrigin: 'https://first.example.test',
        predecessorId: first.revisionId,
        replayed: false,
      });
      expect(countServerRuntimeRows(dataRoot)).toEqual({ revisions: 3, decisions: 2, audits: 2 });

      // Real CLI retry of req1 AFTER later correction returns req1's original result without rolling back head.
      const lateReplay = await withCoreModeEnv(
        undefined,
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://first.example.test',
              '--request-id',
              req1,
            ],
            { write: () => {} }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(lateReplay).toEqual({ ...first, replayed: true });
      expect(countServerRuntimeRows(dataRoot)).toEqual({ revisions: 3, decisions: 2, audits: 2 });

      // Real CLI retry of req1 with changed origin returns exact idempotency_key_conflict (not generic conflict).
      await withCoreModeEnv(undefined, async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://tampered.example.test',
              '--request-id',
              req1,
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
      });
      expect(countServerRuntimeRows(dataRoot)).toEqual({ revisions: 3, decisions: 2, audits: 2 });

      // Hydrate into runtimeConfig and prove composed app refuses other origins and completes bootstrap.consume on the selected origin.
      await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
      expect(runtimeConfig.current().openKitConfig.server?.publicBaseUrl).toBe(
        'https://final.example.test'
      );
      expect(runtimeConfig.current().openKitConfig.defaults?.defaultAgentId).toBe('agent_pi');
      const afterOrigin = buildComposedServerApp(dataRoot, runtimeConfig, secret);
      expect(afterOrigin.auth.options.baseURL).toBe('https://final.example.test');

      for (const disallowedOrigin of ['https://first.example.test', 'https://other.example.test']) {
        const denied = await afterOrigin.app.request(
          'https://final.example.test/api/app/operations/bootstrap.consume',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: disallowedOrigin,
            },
            body: bootstrapBody,
          }
        );
        expect(denied.status).toBe(403);
        expect(denied.headers.get('access-control-allow-origin')).toBeNull();
        expect(await denied.json()).toMatchObject({
          code: 'cors_origin_forbidden',
          message: 'Browser origin is not allowed.',
        });
      }

      const consumedRes = await afterOrigin.app.request(
        'https://final.example.test/api/app/operations/bootstrap.consume',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://final.example.test',
          },
          body: bootstrapBody,
        }
      );
      expect(consumedRes.status).toBe(201);
      expect(consumedRes.headers.get('access-control-allow-origin')).toBe(
        'https://final.example.test'
      );
      const consumedJson = (await consumedRes.json()) as {
        record: { scope: string; ownerUserId: string };
        token: string;
      };
      expect(consumedJson.record.scope).toBe('server-admin');
      expect(consumedJson.token.length).toBeGreaterThan(20);

      // Fileless Server root with OPENKIT_CORE_MODE=server succeeds and damaged decision evidence returns recovery_required.
      const filelessReq = randomUUID();
      const filelessFirst = await withCoreModeEnv(
        'server',
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              filelessRoot,
              '--origin',
              'https://fileless.example.test',
              '--request-id',
              filelessReq,
            ],
            { write: () => {} }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(filelessFirst).toMatchObject({
        status: 'completed',
        origin: 'https://fileless.example.test',
        previousOrigin: null,
        replayed: false,
      });

      const filelessDb = openCoreDb(filelessRoot);
      try {
        filelessDb.sqlite
          .prepare('DELETE FROM permission_decisions WHERE decision_id = ?')
          .run(filelessFirst.decisionId);
      } finally {
        filelessDb.sqlite.close();
      }
      await withCoreModeEnv('server', async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              filelessRoot,
              '--origin',
              'https://fileless.example.test',
              '--request-id',
              filelessReq,
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'recovery_required' });
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              filelessRoot,
              '--origin',
              'https://other-fileless.example.test',
              '--request-id',
              filelessReq,
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'recovery_required' });
      });
    } finally {
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(localRoot, { recursive: true, force: true });
      rmSync(filelessRoot, { recursive: true, force: true });
    }
  });

  it('refuses host-operator browser origin changes, replays, and late races once an administrator exists while keeping ordinary admin publication working', async () => {
    const { dataRoot, issued } = await initFreshS2ServerRoot('openkit-origin-post-admin-', {
      bootMode: 'server',
    });
    try {
      const req1 = randomUUID();
      const first = await withCoreModeEnv(
        undefined,
        () =>
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://initial.example.test',
              '--request-id',
              req1,
            ],
            { write: () => {} }
          ) as Promise<InitialBrowserOriginSummary>
      );
      expect(first.status).toBe('completed');

      // Race bootstrap consumption against an operator origin write on the same serialized Core writer.
      let consumed: Awaited<ReturnType<typeof consumeServerBootstrapToken>> | undefined;
      let raceOriginOutcome:
        | PromiseSettledResult<{
            readonly value: { readonly revision: { readonly auditEventId: string } };
          }>
        | undefined;
      await withCoreModeEnv(undefined, async () => {
        const raceLock = acquireDataRootLock(dataRoot, { bootId: `operator-${randomUUID()}` });
        try {
          const [consumeResult, originResult] = await Promise.allSettled([
            consumeServerBootstrapToken(
              { dataRoot },
              {
                token: issued.token,
                ownerUserId: allocateEntityId('usr'),
                displayName: 'Initial Administrator',
                email: 'admin-race@example.test',
                password: 'initial-admin-password-2026',
                tokenExpiresAt: '2999-01-01T00:00:00.000Z',
              }
            ),
            getCoreStorageClient(dataRoot).write(
              coreTarget(dataRoot),
              configStorageOperations.ops.applyInitialBrowserOriginCore,
              {
                requestId: randomUUID(),
                origin: 'https://raced.example.test',
              }
            ),
          ]);
          expect(consumeResult.status).toBe('fulfilled');
          consumed = (
            consumeResult as PromiseFulfilledResult<
              Awaited<ReturnType<typeof consumeServerBootstrapToken>>
            >
          ).value;
          expect(consumed.status).toBe('consumed');
          raceOriginOutcome = originResult;
        } finally {
          raceLock.release();
        }
      });

      const countsAfterBootstrap = countServerRuntimeRows(dataRoot);
      if (raceOriginOutcome!.status === 'rejected') {
        expect(raceOriginOutcome!.reason).toMatchObject({ code: 'forbidden' });
        expect(countsAfterBootstrap).toEqual({ revisions: 2, decisions: 1, audits: 1 });
      } else {
        // When both succeed, SQLite audit commit order must prove the operator write committed strictly before bootstrap.
        expect(countsAfterBootstrap).toEqual({ revisions: 3, decisions: 2, audits: 2 });
        const db = openCoreDb(dataRoot);
        try {
          const originAudit = db.sqlite
            .prepare('SELECT rowid FROM audit_events WHERE audit_event_id = ?')
            .get(raceOriginOutcome!.value.value.revision.auditEventId) as { rowid: number };
          const bootstrapAudit = db.sqlite
            .prepare("SELECT rowid FROM audit_events WHERE action = 'auth.bootstrap.consume'")
            .get() as { rowid: number };
          expect(originAudit.rowid).toBeLessThan(bootstrapAudit.rowid);
        } finally {
          db.sqlite.close();
        }
      }

      // Post-admin operator command and post-admin replay of req1 both refuse with zero writes.
      await withCoreModeEnv(undefined, async () => {
        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://after-admin.example.test',
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'bootstrap_unavailable' });

        await expect(
          runOpenKitOperatorCli(
            [
              'bootstrap',
              'set-browser-origin',
              '--data-root',
              dataRoot,
              '--origin',
              'https://initial.example.test',
              '--request-id',
              req1,
            ],
            { write: () => {} }
          )
        ).rejects.toMatchObject({ code: 'bootstrap_unavailable' });
      });
      expect(countServerRuntimeRows(dataRoot)).toEqual(countsAfterBootstrap);

      // Ordinary administrator config.apply continues seamlessly from the operator-committed head.
      if (!consumed || consumed.status !== 'consumed') {
        throw new Error('Expected consumed bootstrap.');
      }
      const currentHead = await getCoreStorageClient(dataRoot).read(
        coreTarget(dataRoot),
        configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
        { key: INITIAL_BROWSER_ORIGIN_KEY }
      );
      const adminNextText = serverRuntimeKindDescriptor.formatExportText(
        serverRuntimeKindDescriptor.parseDocument(
          {
            ...(currentHead.selected!.document as ServerRuntimeConfigV1),
            server: { publicBaseUrl: 'https://admin-updated.example.test' },
          },
          INITIAL_BROWSER_ORIGIN_KEY
        ).document
      );
      const adminWrite = await getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        configStorageOperations.ops.applyTextCore,
        {
          actor: {
            kind: 'token',
            userId: consumed.record.ownerUserId,
            tokenId: consumed.tokenId,
            tokenScope: 'server-admin',
            tokenWorkspaceIds: [],
          },
          actorRef: {
            kind: 'integration',
            id: consumed.tokenId,
            responsibleUserId: consumed.record.ownerUserId,
          },
          caller: {
            kind: 'user',
            userId: consumed.record.ownerUserId,
            isDeploymentAdministrator: true,
          },
          serverMode: true,
          requestId: randomUUID(),
          key: INITIAL_BROWSER_ORIGIN_KEY,
          expectedReadSet: currentHead.readSet,
          text: adminNextText,
          remove: false,
          reason: 'Administrator updated server.publicBaseUrl after bootstrap.',
        }
      );
      expect(adminWrite.replayed).toBe(false);
      expect(adminWrite.value.revision.predecessorId).toBe(currentHead.selected!.revisionId);
      expect(
        (adminWrite.value.revision.document as ServerRuntimeConfigV1).server?.publicBaseUrl
      ).toBe('https://admin-updated.example.test');
    } finally {
      await shutdownAllCoreStorageClients();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
