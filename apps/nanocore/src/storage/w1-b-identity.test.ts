// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { localCoreJournalIntent } from '../runtime/core-journal-records.js';
import { CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION } from '../runtime/execution-journal.js';
import { NANOHOST_SANDBOX_OBJECT_OPERATIONS } from '../runtime/nanohost-effect-identity.js';
import {
  identity,
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { commandInputHash } from './control-store-input.js';
import { targetId } from './core-write-witness-host.fixture.js';
import {
  acquireInput,
  admitImageIntent,
  buildInput,
  owner,
  sandboxSpec,
} from './w1-b-owner.fixture.js';

function advance(settlementMetaPatch: object) {
  return {
    kind: 'advance-want',
    targetId,
    objectId,
    want: 'run',
    advanceRequestId: randomUUID(),
    settlementMetaPatch,
  };
}
it('[B-F8] Run metadata cannot turn an ordinary acquire into a prepared build', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const before = f.object(objectId);
  const changed = await f.request(advance(buildInput.settlementMeta));
  const reply = await f.sync(0, success({ digest: imageDigest }));
  expect.soft(changed.ok).toBe(false);
  expect.soft(f.object(objectId)?.spec).toEqual(before?.spec);
  expect.soft(f.object(objectId)?.settlementMeta?.operation).toBeUndefined();
  expect(reply.pendingNativeHandoffs).toBeUndefined();
});

it.each(['stale upsert', 'stale advance', 'identity in stage', 'valid stage'])(
  '[B-F8] existing transfer Run: %s',
  async (fault) => {
    const f = await owner();
    const spec = sandboxSpec();
    const input = {
      kind: 'upsert',
      targetId,
      object: {
        id: objectId,
        kind: 'transfer',
        want: 'run',
        spec: {
          operation: 'export',
          incarnationId: spec.incarnationId,
          sandboxId: spec.sandboxId,
          slot: 'workspace',
          relativePath: 'out.txt',
          presence: 'required',
          purpose: 'terminal',
          terminalBarrierProved: true,
          maxByteLength: 1024,
        },
      },
    };
    await f.send(input);
    const before = f.object(objectId);
    const stage = { stagedExport: { stagingPath: 'out.txt', byteLength: 1, sha256: imageDigest } };
    const extra = fault === 'identity in stage' ? buildInput.settlementMeta : {};
    const request =
      fault === 'stale advance'
        ? advance(stage)
        : { ...input, settlementMeta: { ...stage, ...extra } };
    const result = await f.request(request, { stalePin: fault.startsWith('stale') });
    if (fault === 'valid stage') {
      expect(result.ok, result.error).toBe(true);
      expect(f.object(objectId)?.settlementMeta).toMatchObject(stage);
      return;
    }
    expect.soft(result.ok).toBe(false);
    expect(f.object(objectId)).toStrictEqual(before);
  }
);

it('[B-F9] inspect carrying a prepared acquire identity cannot publish Run', async () => {
  const f = await owner();
  const result = await f.request({
    ...acquireInput,
    object: { ...acquireInput.object, spec: { operation: 'inspect', imageDigest } },
    settlementMeta: { ...identity, operation: 'image.acquire' },
  });
  expect.soft(result.ok).toBe(false);
  expect(f.object(objectId)).toBeNull();
});

it.each(['imageReference', 'inputRefs', 'matching'])(
  '[B-F9] exact acquisition intent: %s',
  async (fault) => {
    const f = await owner();
    const meta = await admitImageIntent(f);
    const db = f.core.sqlite;
    // Retain the real admitted journal root + intent and retry the B owner alone.
    expect(
      db.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId).changes
    ).toBe(1);
    const input = structuredClone({ ...acquireInput, settlementMeta: meta });
    if (fault === 'imageReference') input.object.spec.imageReference = `sha256:${'9'.repeat(64)}`;
    if (fault === 'inputRefs')
      input.settlementMeta.authoredContentDigest = `sha256:${'c'.repeat(64)}`;
    const result = await f.request(input);
    if (fault === 'matching') {
      expect(result.ok, result.error).toBe(true);
      expect(f.object(objectId)?.want).toBe('run');
      return;
    }
    expect.soft(result.ok).toBe(false);
    expect(f.object(objectId)).toBeNull();
  }
);

it('[B-F10] allocation requires the scheduler attempt, not a synthesized step id', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  const result = await f.request({ kind: 'admit-sandbox-allocation', targetId, spec });
  expect.soft(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});

async function seedAllocation() {
  const f = await owner();
  const spec = sandboxSpec();
  const executionId = `sandbox-allocation:${spec.createRequestId}`;
  const stepId = `admit:${spec.incarnationId}`;
  const intent = localCoreJournalIntent({
    definitionVersion: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
    executionId,
    stepId,
    workId: spec.createRequestId,
    fingerprint: commandInputHash({
      definition: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
      targetId,
      spec,
    }),
    kind: 'materialize',
    actorId: 'system:nanohost-sandbox-allocation',
    inputRefs: [
      spec.attemptId,
      spec.incarnationId,
      spec.sandboxBindingRef,
      spec.originPhysicalEpoch,
      spec.storage.storageRef,
      String(spec.storage.attachmentGeneration),
      targetId,
    ],
    authorityRefs: [spec.attemptId, spec.sandboxBindingRef, spec.originPhysicalEpoch],
    carriage: {
      operation: NANOHOST_SANDBOX_OBJECT_OPERATIONS[0],
      requestId: spec.createRequestId,
      sequence: null,
      bindingRef: spec.sandboxBindingRef,
    },
    timestamp: new Date().toISOString(),
  });
  await f.send({ kind: 'seed-allocation', intent });
  return { f, spec, executionId, stepId };
}

it('[R5 B-F10] omitting the allocation ref cannot bypass the same scheduler attempt check', async () => {
  const { f, spec } = await seedAllocation();
  const result = await f.request({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  expect.soft(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});

it('[R4 B-F10] a matching create key cannot replace the missing scheduler attempt', async () => {
  const { f, spec, executionId, stepId } = await seedAllocation();
  const result = await f.request({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
    settlementMeta: { originalExecutionRef: { executionId, stepId } },
  });
  expect.soft(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});

it('[B-F10] an alternate allocation ref cannot borrow a different createRequestId', async () => {
  const { f, spec, executionId, stepId } = await seedAllocation();
  const other = 'e'.repeat(64);
  expect(other).not.toBe(spec.createRequestId);
  const result = await f.request({
    kind: 'upsert',
    targetId,
    object: {
      id: spec.incarnationId,
      kind: 'sandbox',
      want: 'run',
      spec: { ...spec, createRequestId: other },
    },
    settlementMeta: { originalExecutionRef: { executionId, stepId } },
  });
  expect.soft(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});
