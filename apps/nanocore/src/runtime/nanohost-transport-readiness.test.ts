import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DEFAULT_HOST_LEASE_TTL_MS } from './nanohost-transport-readiness.js';

/** NanoHost checks its own limits against the same value, so the two sides cannot drift apart. */
it('waits for a silent Host as long as the shared Host contract says', () => {
  const contract = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/nanohost-object-contract.json', import.meta.url),
      'utf8'
    )
  );
  expect(DEFAULT_HOST_LEASE_TTL_MS).toBe(contract.bounds.leaseTtlMs);
});
