import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { openMaterial, sealKeyCheck, sealMaterial, verifyKeyCheck } from './vault-material.js';

it('opens arbitrary bytes only for the original scope, owner, reference and version', () => {
  // A-VLT-2
  const key = randomBytes(32);
  const input = randomBytes(1024);
  const item = {
    ownerScope: 'workspace',
    workspaceId: 'first',
    referenceId: 'item',
    version: 1,
  } as const;
  const sealed = sealMaterial(key, item, input);
  expect(openMaterial(key, item, sealed).equals(input)).toBe(true);
  for (const other of [
    { ...item, workspaceId: 'other' },
    { ...item, referenceId: 'other' },
    { ...item, version: 2 },
    { ownerScope: 'user', userId: 'first', referenceId: 'item', version: 1 },
  ] as const) {
    expect(() => openMaterial(key, other, sealed)).toThrow();
  }
  expect(() => openMaterial(key, item, { ...sealed, formatVersion: 2 } as never)).toThrow();
  const check = sealKeyCheck(key);
  verifyKeyCheck(key, check);
  expect(() => verifyKeyCheck(randomBytes(32), check)).toThrow();
  expect(() => openMaterial(key, item, check)).toThrow();
});

it('binds the provider and account slot to the saved bytes', () => {
  const key = randomBytes(32);
  const identity = { ownerScope: 'server', referenceId: 'account', version: 1 } as const;
  const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' } as const;
  const saved = sealMaterial(
    key,
    { ...identity, providerSubscriptionAccount: pair },
    randomBytes(147)
  );
  for (const other of [
    { ...pair, accountSlotId: 'second' },
    { ...pair, subscriptionProviderId: 'xai' },
  ] as const)
    expect(() =>
      openMaterial(key, { ...identity, providerSubscriptionAccount: other }, saved)
    ).toThrow();
});
