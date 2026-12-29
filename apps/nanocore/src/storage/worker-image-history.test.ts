// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  activateImage,
  configureNewHost,
  enrollHost,
  prepareImage,
  WORKER_AGENT,
} from '../test-support/outside-host.js';
import { activeWorkerDigest } from '../worker-environments/worker-environment-activation.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { workerImageSelections } from '../worker-environments/worker-environment-storage-ops.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
});

const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: WORKER_AGENT,
};

it('recovers the platform selection at startup and proves a human digest pin from the Host settlement and Core request', async () => {
  const { administrator, dataRoot } = await seedTeam();
  const ref = `ghcr.io/example/openkit-worker-runtimes@sha256:${'1'.repeat(64)}`;
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const { core, host } = await configureNewHost(await start(), 'selection-test');
  const current = await readStandingConfig(core, administrator.session, AGENT_KEY);
  if (!current.currentRevisionId || !current.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const originalImage = { kind: 'reference', pullPolicy: 'if-not-present', ref };
  await applyStandingConfig(
    core,
    administrator.session,
    AGENT_KEY,
    {
      ...current.document,
      runtime: { ...current.document.runtime, image: originalImage },
    },
    current,
    'Pin the Worker image to a digest reference.'
  );
  const agent = (await readStandingConfig(core, administrator.session, AGENT_KEY)).document;
  try {
    await enrollHost(core, administrator);
    await host.connect();
    const prepared = await prepareImage(core, host, administrator);
    expect(prepared.state).toBe('resolved');
    ok(await activateImage(core, administrator, prepared.result));
  } finally {
    await host.disconnect();
    await core.stop();
  }
  const selected = (await (async () => {
    const next = await start();
    try {
      return (await readStandingConfig(next, administrator.session, AGENT_KEY)).document.runtime
        .image;
    } finally {
      await next.stop();
    }
  })()) as { kind: 'reference'; pullPolicy: 'never'; ref: string };
  const digest = selected.ref;
  expect(selected).toEqual({
    kind: 'reference',
    pullPolicy: 'never',
    ref: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });
  expect(commandInputHash(materializeRuntimeImage(selected))).not.toBe(
    commandInputHash(materializeRuntimeImage(agent.runtime.image))
  );
  expect(await activeWorkerDigest(dataRoot, agent.runtime.image, null)).toBe(digest);
  expect(await activeWorkerDigest(dataRoot, selected, null)).toBe(digest);
  const history = workerImageSelections(dataRoot);
  expect(await history.has(agent.id, digest)).toBe(true);
  expect(await history.has(agent.id, ref.split('@')[1]!)).toBe(false);
  expect(await history.sources(digest)).toEqual([ref]);
  await shutdownAllCoreStorageClients();
  // Simulate a stop after the Agent file was saved but before the new selection was recorded.
  const db = new Database(coreDbPath(dataRoot));
  try {
    expect(
      db
        .prepare('DELETE FROM server_settings WHERE key = ?')
        .run(`execution.worker_image_selected:${agent.id}:${digest}`).changes
    ).toBe(1);
  } finally {
    db.close();
  }
  const restarted = await start();
  await restarted.stop();
  expect(await history.has(agent.id, digest)).toBe(true);
  const withoutRequest = new Database(coreDbPath(dataRoot));
  try {
    withoutRequest.prepare("DELETE FROM host_desired_objects WHERE kind = 'image'").run();
  } finally {
    withoutRequest.close();
  }
  expect(await history.sources(digest)).toEqual([]);
});
