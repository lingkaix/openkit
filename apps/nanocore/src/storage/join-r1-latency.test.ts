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

// This observation follows the stop signal and reads an intact Thread through its owner.
async function fixture() {
  const f = await createJoinFixture();
  const binding = () =>
    f.read((db) => readThreadContinuitySnapshot(db, workspaceId, threadId).binding!);
  return { ...f, binding };
}

// The timed interval is admission through publication entry. Fixture setup, later
// peer work and teardown never dilute the tail. Drain the clock through its ACK.
async function measureJoin(samples: number[]) {
  const f = await fixture();
  const { r: first, h } = await f.first();
  await prepareSandboxFixtureWorker();
  // Test evidence feeds only the modeled peer's own report below.
  const proof = readTestEvidence(f.coreDb, (db) =>
    readSandboxTurnSession(db, h.reservation, digest)
  )!;
  expect(proof).toBeDefined();
  f.changeImage();
  const next = await f.publish('slow-aep');
  const db = openWorkspaceDb(f.root, workspaceId);
  const owner = getControlStoreWorkerClient();
  const fileRead = fs.readFileSync;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  let oldReads = 0;
  let newReads = 0;
  let reports = 0;
  let vault = 0;
  let start = Infinity;
  let end = Infinity;
  const armed = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const clock = new Worker(
    `
    const { parentPort } = require('node:worker_threads');
    const timer=setInterval(()=>parentPort.postMessage(performance.now()),2);
    parentPort.once('message',()=>{
      clearInterval(timer);
      parentPort.postMessage('drained');
      parentPort.close();
    });
  `,
    { eval: true }
  );
  clock.on('error', (e) => {
    armed.reject(e);
    drained.reject(e);
  });
  clock.on('message', (sent: number | 'drained') => {
    if (sent === 'drained') {
      drained.resolve();
      return;
    }
    armed.resolve();
    if (sent >= start && sent <= end) samples.push(performance.now() - sent);
  });
  const slow = vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
    const name = String(path);
    if (start !== Infinity && end === Infinity && name.includes('/aep-snapshots/')) {
      if (name.includes(`/${first.launchId}/`)) oldReads++;
      if (name.includes(`/${next.launchId}/`)) newReads++;
      Atomics.wait(delay, 0, 0, 45);
    }
    return fileRead(path, options);
  });
  syncBuiltinESMExports();
  try {
    await armed.promise;
    let published = false;
    const stop = () => {
      if (end !== Infinity) return;
      end = performance.now();
      clock.postMessage('stop');
    };
    f.at((point) => {
      if (point !== 'publish') return;
      stop();
      published = true;
      expect(f.binding().currentRun).toBe(next.attemptId);
    });
    start = performance.now();
    const load = (async () => {
      while (end === Infinity) {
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
          referenceId: testEntityId('vault', `join-load-${vault}`),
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
    const results = await Promise.allSettled([load, f.start(next).finally(stop), drained.promise]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    expect(published).toBe(true);
    expect(f.wires.filter((w) => w.operation === 'session.open')).toMatchObject([
      { launchId: next.launchId, resume: { locator: first.launchId, digest } },
    ]);
    expect(vault).toBeGreaterThan(0);
    expect(reports).toBe(vault);
    return { oldReads, newReads, vault };
  } finally {
    slow.mockRestore();
    syncBuiltinESMExports();
    await clock.terminate();
    db.sqlite.close();
    await f.close();
  }
}

it('A4: all AEP snapshot reads under concurrent Vault and report load keep p99 <= 20 ms and p99.9 <= 50 ms', async () => {
  // Nearest-rank p99.9 requires n >= 6000 so index ceil(n * 0.999) - 1 leaves at least 6 samples
  // strictly above the asserted rank (keeping a 5-sample burst under 0.1%).
  const MIN_JOIN_SAMPLES = 6000;
  const samples: number[] = [];
  const rounds = [];
  while (rounds.length < 5 || samples.length < MIN_JOIN_SAMPLES) {
    const before = samples.length;
    const observation = await measureJoin(samples);
    expect(samples.length).toBeGreaterThan(before);
    rounds.push({ ...observation, n: samples.length - before });
  }
  expect(samples.length).toBeGreaterThanOrEqual(MIN_JOIN_SAMPLES);
  samples.sort((a, b) => a - b);
  const quantileIndex = (p: number) => Math.ceil(samples.length * p) - 1;
  const p99Index = quantileIndex(0.99);
  const p999Index = quantileIndex(0.999);
  const p99 = samples[p99Index]!;
  const p999 = samples[p999Index]!;
  console.info(
    'A4 JOIN clock',
    JSON.stringify({
      rounds,
      n: samples.length,
      p99Index,
      p99,
      p999Index,
      p999,
      max: samples.at(-1),
    })
  );
  expect.soft(p99, 'JOIN p99 (ms)').toBeLessThanOrEqual(20);
  expect(p999, 'JOIN p99.9 (ms)').toBeLessThanOrEqual(50);
}, 240000);
