import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import fixture from '../containers/worker-runtimes/smoke-package.json' with { type: 'json' };
import { createSmokeSession } from '../containers/worker-runtimes/smoke-session.mjs';

const digest = (text) => createHash('sha256').update(text).digest('hex');

for (const runtime of ['codex', 'opencode', 'pi']) {
  test(`${runtime} image smoke requires consumption of the submitted Turn batch`, async () => {
    for (const change of ['missing', 'turnId', 'submissionId', 'inputDigest', 'none']) {
      const records = [];
      const harness = {
        handle({ operation, body }) {
          if (operation === 'turn.start') {
            const submissionId = digest(body.leaseId);
            assert.equal(body.turnId, fixture.scope.turnId);
            assert.ok(session.turnInput.endsWith(`OpenKit submission ${submissionId}`));
            const lineage = { turnId: body.turnId };
            const data = { submissionId, inputDigest: digest(session.turnInput) };
            if (change === 'turnId') lineage.turnId = 'other';
            if (change === 'submissionId' || change === 'inputDigest')
              data[change] = digest('other');
            if (change !== 'missing')
              records.push({ lineage, event: { type: 'input.consumed', data } });
          }
          return { disposition: 'succeeded', body: { state: 'open' } };
        },
      };
      const session = createSmokeSession(harness, runtime, fixture.scope, 60_000);
      await session.open();
      const run = async () => session.runTurn(fixture.snapshotId, records);
      if (change === 'none') await run();
      else await assert.rejects(run, /input\.consumed/, change);
      await session.close();
    }
  });
}
