import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOperationInvocation } from '../operation-composition.js';
import { createNanoHostHarnessRuntime as createHarnessAtOwner } from '../runtime/nanohost-harness-records.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import {
  enrollAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { disposeTestStore } from '../test-support/store.js';
import { createAdministrationNanoHostRuntimeTargetTool } from './nanohost-runtime-target-tool.js';

it('Harness creation accepts the canonical runtime epoch before SQL and rejects legacy or foreign epochs', () => {
  const boundary = new Error('Original owner reached its first SQL boundary');
  const prepare = vi.fn(() => {
    throw boundary;
  });
  const owner = { sqlite: { prepare } } as unknown as Parameters<typeof createHarnessAtOwner>[0];
  const input = {
    runtimeTargetId: 'target',
    sandboxRuntimeId: 'sandbox',
    sandboxBindingRef: 'sandbox-binding',
    sandboxIntegrationBindingRef: 'integration-binding',
    sandboxCompatibilityKey: `sha256:${'a'.repeat(64)}`,
    harnessInstanceId: 'harness',
    harnessBindingRef: 'harness-binding',
    harnessCompatibilityKey: 'b'.repeat(64),
    adapterId: 'codex' as const,
    adapterVersion: 'fixture',
    imageDigest: `sha256:${'c'.repeat(64)}`,
    originPhysicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
    timestamp: '2026-11-29T00:00:00.000Z',
  };
  expect(() => createHarnessAtOwner(owner, input)).toThrow(boundary);
  expect(prepare).toHaveBeenCalledTimes(1);
  for (const epoch of [
    'a'.repeat(64),
    input.originPhysicalEpoch.replace('hepoch_', 'host_'),
    input.originPhysicalEpoch.replace('-7abc-', '-4abc-'),
    input.originPhysicalEpoch.replace('-8123-', '-c123-'),
    input.originPhysicalEpoch.toUpperCase(),
  ]) {
    prepare.mockClear();
    expect(() => createHarnessAtOwner(owner, { ...input, originPhysicalEpoch: epoch })).toThrow(
      'physical Epoch origin is invalid'
    );
    expect(prepare).not.toHaveBeenCalled();
  }
});

it('runtime pairing fixture reads the saved epoch through the authenticated original App API route', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-pair-public-'));
  const db = openCoreDb(root);
  try {
    applyMigrations(db);
    const storage = await openAdmittedTestNanoHost(db);
    const issued = await enrollAdmittedTestNanoHost(db, storage);
    const identity = {
      targetId: issued.identityId,
      identityId: issued.identityId,
      deploymentId: issued.deploymentId,
    };
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'allocate',
      ...identity,
      observedAt: '2026-11-29T00:00:00.000Z',
    });
    if (allocated.state !== 'ready' || !allocated.value)
      throw Error('Pair fixture allocation unavailable');
    const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
    const published = await transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'ready',
      ...identity,
      connectionGeneration: allocated.value.connectionGeneration,
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
      physicalEpoch: epoch,
      observedAt: '2026-11-29T00:00:01.000Z',
    });
    expect(published.state).toBe('ready');
    await expect(issued.readRuntimeTarget()).resolves.toMatchObject({
      identityId: issued.identityId,
      deploymentId: issued.deploymentId,
      connectionGeneration: allocated.value.connectionGeneration,
      ready: true,
      physicalEpoch: epoch,
    });
  } finally {
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const identityId = 'integration_nanohost_primary';
const deploymentId = testEntityId('dep', 'deploy_primary');
const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';

function toolFor(
  coreDb: ReturnType<typeof openCoreDb> | undefined,
  readNanoHostTarget?: NanoHostCoreReads['readTarget']
) {
  return createAdministrationNanoHostRuntimeTargetTool({
    coreDb,
    createOperationInvocation: (dependencies) =>
      createOperationInvocation({
        ...dependencies,
        ...(readNanoHostTarget ? { readNanoHostTarget } : {}),
      }),
    actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
    lineage: {
      workspaceId: 'ws_00000000-0000-7385-aa6f-e0db858f78e5',
      threadId: 'th_00000000-0000-7bde-9ab2-7d21d4186dff',
      turnId: 'tu_00000000-0000-7e13-bcb6-acb21b36a45c',
    },
    mode: 'server',
    nanoHostConfig: { deploymentId, identityId },
  });
}

describe('administration nanohost.runtime-target Tool', () => {
  it('reports a held NanoHost owner with current Core administrator authority', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-admin-nanohost-tool-held-')));
    onTestFinished(() => disposeTestStore(coreDb.dataRoot, coreDb));
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const held = await toolFor(coreDb, () => ({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'disabled',
    })).execute(
      {},
      { callId: 'call_storage', toolOccurrence: 1, signal: new AbortController().signal }
    );
    expect(held.isError).toBe(true);
    expect(JSON.parse((held.content[0] as { text: string }).text)).toMatchObject({
      code: 'nanohost_transport_storage_unavailable',
    });
  });

  it('returns ready, unready, and missing observations with stored physicalEpoch and no host selection', async () => {
    const missing = await toolFor(undefined).execute(
      {},
      { callId: 'call_storage', toolOccurrence: 1, signal: new AbortController().signal }
    );
    expect(missing).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringContaining('nanohost_transport_storage_unavailable'),
        },
      ],
    });

    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-admin-nanohost-tool-')));
    onTestFinished(() => disposeTestStore(coreDb.dataRoot, coreDb));
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const storage = await openAdmittedTestNanoHost(coreDb);
    const tool = toolFor(coreDb, createNanoHostCoreReads(storage.value.owner).readTarget);
    const context = {
      callId: 'call_target',
      toolOccurrence: 1,
      signal: new AbortController().signal,
    };

    const absent = await tool.execute({}, context);
    expect(JSON.parse((absent.content[0] as { text: string }).text)).toMatchObject({
      code: 'nanohost_runtime_target_not_found',
    });
    expect(absent.isError).toBe(true);

    const allocated = await transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'allocate',
      deploymentId,
      identityId,
      observedAt: '2026-08-15T01:02:02.000Z',
      targetId: identityId,
    });
    expect(allocated).toMatchObject({ state: 'ready', value: { connectionGeneration: 1 } });
    const unready = await tool.execute({}, context);
    expect(JSON.parse((unready.content[0] as { text: string }).text)).toEqual({
      connectionGeneration: 1,
      deploymentId,
      freshEmpty: false,
      identityId,
      observedAt: '2026-08-15T01:02:02.000Z',
      physicalEpoch: null,
      predecessorFenced: false,
      ready: false,
    });
    expect(unready.isError).toBeUndefined();
    expect(JSON.stringify(unready)).toContain('physicalEpoch');
    expect(JSON.stringify(unready)).not.toContain(physicalEpoch);

    await expect(
      transitionAdmittedNanoHostRuntimeTarget(storage.value, {
        kind: 'ready',
        connectionGeneration: 1,
        deploymentId,
        freshEmpty: true,
        identityId,
        observedAt: '2026-08-15T01:02:03.000Z',
        physicalEpoch,
        predecessorFenced: true,
        ready: true,
        targetId: identityId,
      })
    ).resolves.toMatchObject({ state: 'ready', value: { physicalEpoch } });
    const ready = await tool.execute({}, context);
    expect(JSON.parse((ready.content[0] as { text: string }).text)).toEqual({
      connectionGeneration: 1,
      deploymentId,
      freshEmpty: true,
      identityId,
      observedAt: '2026-08-15T01:02:03.000Z',
      physicalEpoch,
      predecessorFenced: true,
      ready: true,
    });
    expect(JSON.stringify(ready)).toContain('physicalEpoch');
    expect(JSON.stringify(ready)).toContain(physicalEpoch);

    const scoped = await tool.execute({ identityId: 'integration_nanohost_other' }, context);
    expect(JSON.parse((scoped.content[0] as { text: string }).text)).toMatchObject({
      code: 'nanohost_runtime_target_scope_rejected',
    });
    expect(scoped.isError).toBe(true);
  });
});
