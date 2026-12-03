import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { z } from 'zod';
import {
  parseBreakingList,
  readBreakingAllowances,
  semanticDigest,
  validateRegistry,
} from '../scripts/validate-operation-stability.mjs';

/** Checks the product's current logical projection without requiring checkout history. */
function assertPublishedRuntimeTarget(current, registry, rows) {
  const id = 'nanohost.runtime-target';
  assert.deepEqual(
    Object.keys(registry).filter((key) => key.startsWith(id)),
    [id]
  );
  assert.notEqual(current.operations[id].state, 'retired');
  const own = [...rows]
    .map((row) => row.split('\0'))
    .filter(([operation]) => operation === id)
    .map(([, before, after]) => ({ before, after }));
  assert(own.length > 0);
  assert.equal(
    own[0].before,
    'sha256:538ff5f1e60d81e991bd363a0a64aac1bbc7687ba6f0ec4f23a28eb5592ff9d2'
  );
  for (let index = 1; index < own.length; index++)
    assert.equal(own[index].before, own[index - 1].after);
  assert.equal(own.at(-1).after, current.operations[id].digest);
  validateRegistry(current, registry);
  const stale = {
    ...registry,
    [id]: {
      ...registry[id],
      outputSchema: z
        .object({
          ...registry[id].outputSchema.shape,
          physicalEpoch: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
        })
        .strict(),
    },
  };
  assert.throws(() => validateRegistry(current, stale), /Settled semantic contract differs/);
}

test('C1.6 checks current published rows without checkout-history assumptions', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const current = JSON.parse(
    readFileSync(new URL('../scripts/operation-stability.json', import.meta.url), 'utf8')
  );
  assertPublishedRuntimeTarget(current, OPERATION_REGISTRY, readBreakingAllowances(root));
});

test('BREAKING-020 current projection accepts a legal next in-place replacement', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const current = JSON.parse(
    readFileSync(new URL('../scripts/operation-stability.json', import.meta.url), 'utf8')
  );
  const [id, before] = Object.entries(current.operations).find(
    ([id, entry]) =>
      id !== 'nanohost.runtime-target' && entry.stability === 'settled' && entry.state !== 'retired'
  );
  const replacement = {
    ...OPERATION_REGISTRY[id],
    description: `${OPERATION_REGISTRY[id].description} Next fixture meaning.`,
  };
  const after = semanticDigest(replacement);
  const oldDigest = before.digest;
  current.operations[id].digest = after;
  const allowance = readBreakingAllowances(root);
  const next = parseBreakingList(
    `- \`${id}\` \`${oldDigest}\` → \`${after}\` — Next fixture replacement.`
  );
  assertPublishedRuntimeTarget(
    current,
    { ...OPERATION_REGISTRY, [id]: replacement },
    new Set([...allowance, ...next])
  );
});
