import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJsonText } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  createNanoHostEffectRequest,
  stableNanoHostEffectJson,
} from './nanohost-effect-identity.js';

const vectors: { value: unknown; bytes: string }[] = JSON.parse(
  readFileSync(new URL('../../../nanohost/src/receipt-json-vectors.json', import.meta.url), 'utf8')
);

it.each(vectors)('matches the Rust receipt bytes: $bytes', ({ value, bytes }) => {
  expect(canonicalJsonText(value)).toBe(bytes);
  expect(stableNanoHostEffectJson(value)).toBe(bytes);
  expect(commandInputHash(value)).toBe(
    `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  );
});

it('preserves the three retained encodings for an undefined object member', () => {
  const value = { present: 'kept', optional: undefined };
  const absent = '{"present":"kept"}';
  expect(canonicalJsonText(value)).toBe(absent);
  expect(commandInputHash(value)).toBe(
    `sha256:${createHash('sha256').update(absent).digest('hex')}`
  );
  expect(stableNanoHostEffectJson(value)).toBe('{"optional":null,"present":"kept"}');
});

it.each([0.5, 2 ** 53, -(2 ** 53), NaN, Infinity])('refuses %s in a nested effect input', (n) => {
  expect(() =>
    createNanoHostEffectRequest(
      {
        backendSessionId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
        packageSnapshotId: 'package',
      },
      'attempt',
      'sandbox.create',
      { storage: { targets: [{ generation: n }] } }
    )
  ).toThrow('safe integers');
});
