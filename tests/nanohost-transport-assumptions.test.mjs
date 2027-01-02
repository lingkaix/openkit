import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../apps/nanohost/openshell/', import.meta.url));

/** Checks release identity and finite queue arithmetic; does not prove live memory bounds. */
function verifyAssumptions(evidence, release) {
  assert.equal(evidence.schemaVersion, 1);
  assert.equal(
    evidence.sourceCommit,
    release.source.commit,
    'transport-assumptions: candidate commit changed; review and rebind transport-assumptions.json'
  );
  assert.deepEqual(
    evidence.assumptions.map((entry) => entry.name),
    ['forward-response-queue', 'relay-queues', 'gateway-pairing-buffer']
  );
  for (const entry of evidence.assumptions) {
    assert.ok(entry.reason.length > 0);
    for (const value of Object.values(entry).filter((value) => typeof value === 'number')) {
      assert.ok(Number.isSafeInteger(value) && value > 0, 'invalid finite contribution');
    }
  }
  const [forward, relay, pairing] = evidence.assumptions;
  assert.equal(forward.queuedBytes, forward.chunkBytes * forward.queueFrames);
  assert.equal(relay.queuedBytesPerEndpoint, relay.chunkBytes * relay.queueFramesPerEndpoint);
  assert.equal(relay.endpoints, 2);
  assert.equal(relay.totalQueuedBytes, relay.queuedBytesPerEndpoint * relay.endpoints);
  assert.equal(pairing.directions, 2);
  assert.equal(pairing.totalBytes, pairing.bytesPerDirection * pairing.directions);
}

test('OpenShell transport assumptions match pinned release identity and finite queue arithmetic', () => {
  const release = JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
  const evidence = JSON.parse(readFileSync(join(root, 'transport-assumptions.json'), 'utf8'));
  verifyAssumptions(evidence, release);
  const stale = structuredClone(evidence);
  stale.sourceCommit = '0'.repeat(40);
  assert.throws(() => verifyAssumptions(stale, release), /candidate commit changed/u);
  const wrongCount = structuredClone(evidence);
  wrongCount.assumptions[0].queueFrames += 1;
  assert.throws(() => verifyAssumptions(wrongCount, release), assert.AssertionError);
});
