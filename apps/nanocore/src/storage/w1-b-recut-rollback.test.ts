// openkit-test-platform: posix
// Install the SQLite attempt counter before any owner imports Worker.
import './w1-b-store.fixture.js';

import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  identity,
  imageDigest,
  objectId,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { commandInputHash } from './control-store-input.js';
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { type Journal, openJournal, snapshot } from './w1-b-recut.fixture.js';
import { countWrites, removeCounters } from './w1-b-store.fixture.js';

// w1-b-exact-rows.test.ts already arms the object, revision, blob, outbox, and step-update
// probes. w1-a-rules.test.ts A-F2 (55aade2e3) arms receipt insert, ack, prune, and horizon.
// image-intent does not insert idempotency_requests. These probes add the Core rows it does
// insert, and they re-check the desired object and revision through the journal entry.
const events = [
  'INSERT ON control_executions',
  'INSERT ON control_execution_steps',
  'INSERT ON host_desired_objects',
  'INSERT ON host_desired_revisions',
] as const;

function imageIntent(f: Journal) {
  const actor = { kind: 'user' as const, id: ensureLocalUser(f.core) };
  const { physicalEpoch, identityId, deploymentId, connectionGeneration } = f.readiness;
  return f.journal({
    kind: 'image-intent',
    actor,
    workId: allocateEntityId('tu'),
    objectId,
    imageReference: imageDigest,
    target: { targetId, physicalEpoch, identityId, deploymentId, connectionGeneration },
    settlementMeta: {
      ...identity,
      operation: 'image.acquire',
      inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
    },
  });
}

it.each(events)('[B-3] journal image-intent rolls back a short %s', async (event) => {
  const f = await openJournal();
  const before = snapshot(f.db);
  const hits = countWrites(f.db, [event], true);
  try {
    const result = await observe(imageIntent(f));
    expect(hits(), event).toBeGreaterThan(0);
    expect(result.ok, event).toBe(false);
    expect(snapshot(f.db)).toStrictEqual(before);
  } finally {
    removeCounters(f.db, [event]);
  }
});
