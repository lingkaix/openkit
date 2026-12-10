import { describe, expect, it } from 'vitest';
import { type PortReadBackKey, settle } from '../index.js';

class OwnerPrePostRefusal extends Error {}

const classify = (error: unknown) =>
  error instanceof OwnerPrePostRefusal
    ? ({ code: 'not-admitted', owner: 'database', message: 'Request was not admitted.' } as const)
    : undefined;

const readBackKey: PortReadBackKey = {
  owner: 'database',
  scope: { kind: 'server' },
  operation: 'test-operation',
  requestId: 'original-request',
};

describe('S-5 port outcomes', () => {
  it('returns the value only on acknowledgement', async () => {
    await expect(settle(async () => 'ack', null, classify)).resolves.toEqual({
      status: 'committed',
      value: 'ack',
    });
  });

  it('uses the owner’s typed pre-post proof', async () => {
    await expect(
      settle(
        async () => {
          throw new OwnerPrePostRefusal('private diagnostic');
        },
        readBackKey,
        classify
      )
    ).resolves.toEqual({
      status: 'refused-before-post',
      refusal: { code: 'not-admitted', owner: 'database', message: 'Request was not admitted.' },
    });
  });

  it.each([readBackKey, null])('leaves an unproved acknowledgement unknown (%j)', async (key) => {
    await expect(
      settle(
        async () => {
          throw new Error('private diagnostic');
        },
        key,
        classify
      )
    ).resolves.toEqual({
      status: 'unknown-after-post',
      readBackKey: key,
      reason: 'The effect acknowledgement is unproved.',
    });
  });
});
