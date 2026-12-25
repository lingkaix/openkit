import { readFileSync } from 'node:fs';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it } from 'vitest';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  createNanoHostEffectRequest,
  stableNanoHostEffectJson,
} from './nanohost-effect-identity.js';

/*
 * Core and NanoHost compare JSON by its bytes, so both have to write the same ones. NanoHost checks the
 * same vectors in `boundary_tests/core_command_tests.rs`.
 */
const vectors: { value: unknown; bytes: string }[] = JSON.parse(
  readFileSync(
    new URL('../../../nanohost/src/canonical-json-vectors.json', import.meta.url),
    'utf8'
  )
);

it.each(vectors)('writes the bytes that NanoHost writes: $bytes', ({ value, bytes }) => {
  expect(canonicalJsonText(value)).toBe(bytes);
  expect(stableNanoHostEffectJson(value)).toBe(bytes);
  expect(commandInputHash(value)).toBe(`sha256:${sha256Hex(bytes)}`);
});

it('keeps the encodings of an undefined member that stored digests were made with', () => {
  const value = { present: 'kept', optional: undefined };
  const absent = '{"present":"kept"}';
  expect(canonicalJsonText(value)).toBe(absent);
  expect(commandInputHash(value)).toBe(`sha256:${sha256Hex(absent)}`);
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
