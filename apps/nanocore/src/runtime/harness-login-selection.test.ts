import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { nextNativeThreadLogin } from '../storage/native-thread-login.js';
import {
  type HarnessLoginThreadRead,
  readHarnessLoginDeparture,
} from './harness-login-selection.js';

describe('acknowledged predecessor Login departure', () => {
  const departedAt = '2026-12-07T00:00:00.000Z';
  const nextTurnAt = '2026-12-07T00:00:01.000Z';
  const referenceId = allocateEntityId('vault');
  const previousReferenceId = allocateEntityId('vault');
  const before: HarnessLoginThreadRead = {
    workspaceId: allocateEntityId('ws'),
    threadId: allocateEntityId('th'),
    databasePath: '/data/workspace-generation-1.sqlite',
    revision: 8,
    login: { referenceId, lastLeftAt: { [previousReferenceId]: departedAt } },
  };
  const postLogin = {
    referenceId: null,
    lastLeftAt: { [referenceId]: departedAt, [previousReferenceId]: departedAt },
  };
  const after = { ...before, revision: 9, login: postLogin };

  it('accepts the complete immediate postimage of the acknowledged close', () => {
    expect(readHarnessLoginDeparture(before, after, departedAt)).toEqual({
      preLogin: before.login,
      postLogin,
      postRevision: 9,
    });
  });

  it('refuses a later revision even when the Login has returned to the acknowledged postimage', () => {
    expect(
      readHarnessLoginDeparture(before, { ...after, revision: 11 }, departedAt)
    ).toBeUndefined();
  });

  it('refuses a changed departure map or a different Workspace database generation', () => {
    expect(
      readHarnessLoginDeparture(
        before,
        { ...after, login: { referenceId: null, lastLeftAt: { [referenceId]: departedAt } } },
        departedAt
      )
    ).toBeUndefined();
    expect(
      readHarnessLoginDeparture(
        before,
        { ...after, databasePath: '/data/workspace-generation-2.sqlite' },
        departedAt
      )
    ).toBeUndefined();
  });

  it('allows direct same-reference continuation and keeps the cooldown on a switched reference', () => {
    const departure = readHarnessLoginDeparture(before, after, departedAt);
    const continuation = departure?.preLogin.referenceId ?? undefined;
    expect(nextNativeThreadLogin(postLogin, referenceId, nextTurnAt, continuation)).toEqual({
      ...postLogin,
      referenceId,
    });
    expect(() => nextNativeThreadLogin(postLogin, referenceId, nextTurnAt)).toThrow(
      'Thread Login departure cooldown is still effective.'
    );
    expect(() =>
      nextNativeThreadLogin(postLogin, previousReferenceId, nextTurnAt, continuation)
    ).toThrow('Thread Login departure cooldown is still effective.');
  });
});
