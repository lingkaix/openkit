import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import fixture from '../containers/worker-runtimes/smoke-package.json' with { type: 'json' };
import { createSmokeSession } from '../containers/worker-runtimes/smoke-session.mjs';

const digest = (text) => createHash('sha256').update(text).digest('hex');

function finalReport(status = 'completed') {
  return {
    operation: 'final_status',
    lineage: { ...fixture.scope, packageSnapshotId: fixture.snapshotId },
    body: { status },
  };
}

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
          return { disposition: 'succeeded', body: { state: 'open', cleanupState: 'clean' } };
        },
      };
      const session = createSmokeSession(harness, runtime, fixture.scope, 60_000);
      await session.open();
      const run = async () =>
        session.runTurn(fixture.snapshotId, records, Promise.resolve(finalReport()));
      if (change === 'none') await run();
      else await assert.rejects(run, /input\.consumed/, change);
      await session.close();
    }
  });
}

test('image smoke inspects only after the matching completed Turn has been acknowledged', async () => {
  for (const change of ['failed', 'other-turn', 'none']) {
    const final = Promise.withResolvers();
    const records = [];
    const operations = [];
    const harness = {
      handle({ operation, body }) {
        operations.push(operation);
        if (operation === 'turn.start') {
          records.push({
            lineage: { turnId: body.turnId },
            event: {
              type: 'input.consumed',
              data: { submissionId: digest(body.leaseId), inputDigest: digest(session.turnInput) },
            },
          });
        }
        return { disposition: 'succeeded', body: { state: 'open', cleanupState: 'clean' } };
      },
    };
    const session = createSmokeSession(harness, 'pi', fixture.scope, 60_000);
    const report = finalReport(change === 'failed' ? 'failed' : 'completed');
    if (change === 'other-turn') report.lineage.turnId = 'other';
    const run = session.runTurn(fixture.snapshotId, records, final.promise);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(operations, ['turn.start']);
    final.resolve(report);
    if (change === 'none') {
      await run;
      assert.deepEqual(operations, ['turn.start', 'session.inspect']);
    } else {
      await assert.rejects(run, /final status/);
      assert.deepEqual(operations, ['turn.start']);
    }
  }
});
