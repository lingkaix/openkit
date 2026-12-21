import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { readTestEvidence } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  createJoinFixture,
  digest,
  threadId,
  workspaceId,
} from '../test-support/join-r1-acceptance.js';
import { prepareSandboxFixtureWorker, sandboxFixture } from '../test-support/sandbox-fixture.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceDb } from './db.js';
import { readSandboxTurnSession } from './sandbox-turn-admission-reads.js';
import { readThreadContinuitySnapshot } from './work-turn-admission-read.js';

async function fixture() {
  const f = await createJoinFixture();
  const binding = () =>
    f.read((db) => readThreadContinuitySnapshot(db, workspaceId, threadId).binding!);
  return { ...f, binding };
}

it('P6: control-loop p99 during queued JOIN, slow AEP and Vault and concurrent reports is at most 20 ms', async () => {
  const f = await fixture();
  const { r: first, h } = await f.first();
  await prepareSandboxFixtureWorker();
  // Test evidence feeds only the modeled peer's own report below.
  const proof = readTestEvidence(f.coreDb, (db) =>
    readSandboxTurnSession(db, h.reservation, digest)
  )!;
  expect(proof).toBeDefined();
  f.changeImage();
  const next = await f.publish('measured');
  const db = openWorkspaceDb(f.root, workspaceId);
  const owner = getControlStoreWorkerClient();
  let reports = 0;
  let vault = 0;
  let reads = 0;
  let running = true;
  const elapsed: number[] = [];
  const receive = Promise.withResolvers<void>();
  // A separate clock source keeps posting while the control loop is blocked.
  const clock = new Worker(
    `
      const { parentPort } = require('node:worker_threads');
      const timer = setInterval(() => parentPort.postMessage(performance.now()), 5);
      parentPort.once('message', () => {
        clearInterval(timer);
        parentPort.close();
      });
    `,
    { eval: true }
  );
  clock.once('error', receive.reject);
  clock.on('message', (sent: number) => {
    elapsed.push(performance.now() - sent);
    receive.resolve();
  });
  const fileRead = fs.readFileSync;
  const delay = new Int32Array(new SharedArrayBuffer(4));

  let opened: unknown;
  const slowRead = vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
    if (running && String(path).includes(`/${first.launchId}/aep-snapshots/`)) {
      reads++;
      Atomics.wait(delay, 0, 0, 45);
    }
    return fileRead(path, options);
  });
  syncBuiltinESMExports();
  try {
    await receive.promise;
    const load = (async () => {
      while (running) {
        const referenceId = testEntityId('vault', `join-load-${vault}`);
        // Replay the original Workspace-only report before submitting each Vault write.
        sandboxFixture(db.sqlite.name)('reportSession', {
          reservation: h.reservation,
          participantId: proof.participantId,
          sessionRef: `sha256:${digest}`,
          nativeReceipt: proof.receiptDigest,
          timestamp: new Date().toISOString(),
        });
        reports++;
        await new Promise<void>((resolve) => setTimeout(resolve, 45));
        await owner.vault(f.coreDb, 'reference-create', {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'JOIN control-loop load',
          secretKind: 'github-token',
          backendKind: 'encrypted-file',
          backendLocator: `synthetic-join-${vault}`,
        });
        vault++;
      }
    })();

    f.at((point) => {
      if (point === 'publish') {
        opened = f.binding();
        running = false;
        clock.postMessage('done');
      }
    });
    const completed = await Promise.allSettled([
      load,
      f.start(next).finally(() => {
        running = false;
      }),
    ]);
    for (const result of completed) if (result.status === 'rejected') throw result.reason;
  } finally {
    running = false;
    slowRead.mockRestore();
    syncBuiltinESMExports();
    await clock.terminate();
    db.sqlite.close();
  }
  expect(opened).toMatchObject({ currentRun: next.attemptId });
  expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
    { resume: { locator: first.launchId, digest } },
  ]);
  expect(vault).toBeGreaterThan(0);
  expect(reports).toBe(vault);
  expect(elapsed.length).toBeGreaterThanOrEqual(100);
  elapsed.sort((a, b) => a - b);
  const p99 = elapsed[Math.ceil(elapsed.length * 0.99) - 1]!;
  console.info(
    'P6',
    JSON.stringify({ reads, reports, vault, n: elapsed.length, p99Ms: p99, maxMs: elapsed.at(-1) })
  );
  expect(p99).toBeLessThanOrEqual(20);
});
