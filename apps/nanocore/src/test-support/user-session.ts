import { randomUUID } from 'node:crypto';
import { createBetterAuth } from '../auth/better-auth.js';
import type { CoreDb } from '../storage/db.js';

/** Sign in an existing fixture User with no credential account through Better Auth. */
export async function signInTestUser(coreDb: CoreDb, userId: string) {
  const auth = createBetterAuth(coreDb, { env: {} });
  const context = await auth.$context;
  const user = await context.internalAdapter.findUserById(userId);
  if (!user) throw new Error('The test session requires an existing User.');
  const password = randomUUID();
  await context.internalAdapter.linkAccount({
    userId,
    accountId: userId,
    providerId: 'credential',
    password: await context.password.hash(password),
  });
  return signInFixtureAccount(auth, userId, user.email, password);
}

/** Sign in the exact account created by a test's owner ceremony. */
export async function signInFixtureAccount(
  auth: ReturnType<typeof createBetterAuth>,
  userId: string,
  email: string,
  password: string
) {
  const response = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  if (!response.ok) throw new Error('The fixture User could not sign in.');
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const signedIn = await auth.api.getSession({ headers: new Headers({ cookie }) });
  if (signedIn?.user.id !== userId) throw new Error('The fixture User has no matching session.');
  return {
    auth,
    headers: { cookie },
    actor: { kind: 'session' as const, userId, sessionId: signedIn.session.id },
  };
}
