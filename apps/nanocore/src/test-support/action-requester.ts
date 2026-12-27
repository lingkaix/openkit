import { isEntityId } from '@openkit/protocol';
import { seedTeam, startCore } from './core-process.js';

/** Re-enter the operation engine with the canonical record IDs of the signed-in test users. */
export async function seedActionRequesters() {
  const team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  try {
    const actors = new Map<string, { kind: 'session'; userId: string; sessionId: string }>();
    for (const { session, userId } of [team.member, team.owner]) {
      const response = await core.send('/api/auth/get-session', { method: 'GET' }, session);
      if (!response.ok)
        throw new Error(`Test session identity is unavailable (${response.status}).`);
      const identity = (await response.json()) as {
        session?: { id?: string };
        user?: { id?: string };
      };
      const sessionId = identity.session?.id;
      if (!sessionId || !isEntityId('auth', sessionId) || identity.user?.id !== userId)
        throw new Error('Missing Action requester identity.');
      actors.set(userId, { kind: 'session', userId, sessionId });
    }
    return {
      ...team,
      requester(userId: string) {
        const actor = actors.get(userId);
        if (!actor) throw new Error('Unknown Action requester.');
        return { kind: 'public' as const, actor };
      },
    };
  } finally {
    await core.stop();
  }
}
