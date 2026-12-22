import { describe, expect, it } from 'vitest';

import { actorFromRequest, actorFromSession, isDeploymentAdminActor } from './identity.js';

describe('actorFromRequest', () => {
  it('returns the recorded canonical User in local mode', () => {
    const actor = actorFromRequest(
      new Request('http://localhost/api/meta'),
      'local',
      'usr_00000000-0000-7000-8000-000000000001'
    );

    expect(actor).toEqual({ userId: 'usr_00000000-0000-7000-8000-000000000001', kind: 'local' });
  });
});

describe('actorFromSession', () => {
  it('preserves the canonical non-secret authentication session record id', () => {
    const id = 'usr_01890f3e-0000-7000-8000-000000000001';
    const sessionId = 'auth_01890f3e-0000-7000-8000-000000000001';
    expect(actorFromSession({ user: { id }, session: { id: sessionId } })).toEqual({
      userId: id,
      kind: 'session',
      sessionId,
    });
  });
  it('keeps the exact canonical recorded User and refuses another identity kind', () => {
    const id = 'usr_01890f3e-0000-7000-8000-000000000001';
    expect(actorFromSession({ user: { id } })).toEqual({ userId: id, kind: 'session' });
    for (const invalid of [
      'user_local',
      'usr_01890f3e-0000-4000-8000-000000000001',
      'auth_01890f3e-0000-7000-8000-000000000001',
    ]) {
      expect(() => actorFromSession({ user: { id: invalid } })).toThrow(
        'Canonical session User authority is unavailable.'
      );
    }
  });
});

describe('isDeploymentAdminActor', () => {
  it('allows the local actor, server-admin bearer tokens, and sessions with a resolved admin token id', () => {
    expect(
      isDeploymentAdminActor({ userId: 'usr_00000000-0000-7000-8000-000000000001', kind: 'local' })
    ).toBe(true);
    expect(
      isDeploymentAdminActor({
        userId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        kind: 'token',
        tokenScope: 'server-admin',
      })
    ).toBe(true);
    expect(
      isDeploymentAdminActor({
        userId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        kind: 'session',
        adminTokenId: 'tok_00000000-0000-75c5-b4dc-6661b8eac629',
      })
    ).toBe(true);
    expect(
      isDeploymentAdminActor({
        userId: 'usr_00000000-0000-7d56-82f8-ec994b63859b',
        kind: 'session',
      })
    ).toBe(false);
    expect(
      isDeploymentAdminActor({
        userId: 'usr_00000000-0000-7d56-82f8-ec994b63859b',
        kind: 'token',
        tokenScope: 'workspace',
      })
    ).toBe(false);
    expect(
      isDeploymentAdminActor({
        userId: 'usr_00000000-0000-7d56-82f8-ec994b63859b',
        kind: 'token',
        tokenScope: 'workspace-readonly',
      })
    ).toBe(false);
    expect(isDeploymentAdminActor(undefined)).toBe(false);
  });
});
