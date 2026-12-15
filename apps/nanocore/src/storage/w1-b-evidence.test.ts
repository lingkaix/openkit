// openkit-test-platform: posix
// SUP-W1-TESTS-B-1215 B-5 / R10. Change durable evidence, never the delivery input.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  acquire,
  build,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { commandInputHash } from './control-store-input.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { substituteFact } from './w1-b-facts.fixture.js';

type Session = Awaited<ReturnType<typeof open>>;
type Delivery = Parameters<typeof settlePreparedNanoHostImage>[2];
const alternate = `sha256:${'c'.repeat(64)}`;
const otherId = '2'.repeat(64);
const otherArtifact = 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b6';

function outbox(f: Session) {
  return f.core.sqlite
    .prepare('SELECT * FROM host_native_handoff_outbox WHERE object_id=?')
    .get(objectId) as
    | {
        state: string;
        projection_json: string;
        completed_at: string | null;
        original_key: string;
      }
    | undefined;
}
function pump(f: Session) {
  return getControlStoreWorkerClient().pumpNativeHandoffOutbox({
    databaseKey: `core:${f.core.sqlite.name}`,
    targetId,
    objectId,
    handoffKind: 'image-prepared',
  });
}
function pending(f: Session) {
  expect(outbox(f)).toMatchObject({
    state: 'pending',
    completed_at: null,
    original_key: objectId,
  });
  const row = f.object(objectId)!;
  expect(row.want).not.toBe('forget');
  expect(row.forgottenAt).toBeNull();
  expect(row.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
  expect(row.settlementMeta).not.toHaveProperty('completedNativeHandoff');
}
function deliver(f: Session, input: Delivery) {
  return settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input);
}
async function settlement(f: Session) {
  const owner = currentAdmittedTestNanoHostOwner(f.core) ?? f.storage.owner;
  const settled = await owner.readSnapshot('nanohost.image-settlement', {
    requestId: objectId,
  });
  if (settled.state !== 'ready') {
    throw new Error(`NanoHost image settlement read is ${settled.state}`);
  }
  return settled.value;
}
function coreProjectionStage(field: string): string {
  if (
    field === 'paired outbox binding loss' ||
    field === 'operation' ||
    field === 'authoredArtifactVersion'
  ) {
    return 'projection_json is invalid';
  }
  if (field === 'requestId' || field === 'resultDigest') {
    return 'projection disagrees with row keys';
  }
  if (field === 'acquisitionDecisionDigest') {
    return 'bound Core execution step is not verified terminal';
  }
  return 'disagrees with desired image metadata';
}

// Drive the real owner to one of two durable boundaries. The test interrupt never
// supplies a synthetic receipt, settlement result, or committed flag.
async function interrupt(afterNative: boolean, failedBuild = false) {
  const deliveries: Delivery[] = [];
  const f = await open(async (input) => {
    deliveries.push(input);
    if (afterNative) await deliver(f, input);
    throw new Error('stop before Core completion');
  });
  const a = failedBuild ? undefined : await acquire(f);
  if (a) await a.send();
  else await build(f);
  const terminal = failedBuild
    ? {
        id: objectId,
        kind: 'image',
        attempt: 1,
        phase: 'failed',
        cause: 'effect_failed',
        residue: 'present',
      }
    : success({ digest: imageDigest });
  const emitted = await f.sync(1, 0);
  expect(deliveries).toHaveLength(0);
  await expect(f.sync(2, emitted.revision, terminal)).rejects.toThrow(
    'stop before Core completion'
  );
  expect(deliveries).toHaveLength(1);
  const input = deliveries[0]!;
  if (a) expect(a.steps()).toMatchObject([{ state: 'completed', work: a.turn.id }]);
  pending(f);
  const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
    requestId: objectId,
  });
  if (settled.state !== 'ready') {
    throw new Error(`NanoHost image settlement read is ${settled.state}`);
  }
  expect(settled.value).toEqual(afterNative ? input.settlement : null);
  return { f, input };
}
function completed(f: Session) {
  expect(outbox(f)).toMatchObject({
    state: 'completed',
    completed_at: expect.any(String),
    original_key: objectId,
  });
  const row = f.object(objectId)!;
  expect(row.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
  expect(row.settlementMeta).not.toHaveProperty('completedNativeHandoff');
}

it('[B-5] no caller execution echo crosses the Main to Native delivery boundary', async () => {
  const { input } = await interrupt(false);
  expect(input).not.toHaveProperty('originalExecution');
});

const substitutions = [
  ['operation', 'image.build'],
  ['requestId', otherId],
  ['authoredArtifactId', otherArtifact],
  ['authoredArtifactVersion', 2],
  ['authoredContentDigest', alternate],
  ['inputDigest', alternate],
  ['resultDigest', alternate],
  ['acquisitionDecisionDigest', 'c'.repeat(64)],
  ['originalExecutionRef.executionId', randomUUID()],
  ['originalExecutionRef.stepId', randomUUID()],
  ['paired outbox binding loss', null],
] as const;
const projections = (['Native admission', 'Core completion'] as const).flatMap((boundary) =>
  substitutions.map(([field, value]) => ({ boundary, field, value }))
);

it.each(projections)(
  '[B-5] $boundary rejects a changed committed projection: $field',
  async ({ boundary, field, value }) => {
    const afterNative = boundary === 'Core completion';
    const { f, input } = await interrupt(afterNative);
    const original = outbox(f)!.projection_json;
    const projection = JSON.parse(original);

    const update = f.core.sqlite.prepare(
      'UPDATE host_native_handoff_outbox SET projection_json=? WHERE object_id=?'
    );
    let changed: unknown;
    if (field === 'paired outbox binding loss') {
      // Lose both fields in the outbox alone. The committed desired binding
      // still exists. Neither owner may treat this as a step-free acquire.
      const { originalExecutionRef, acquisitionDecisionDigest, ...unbound } = projection;
      const meta = f.object(objectId)?.settlementMeta;
      const bound = f.core.sqlite
        .prepare(
          "SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?"
        )
        .get(objectId);
      expect(originalExecutionRef).toEqual(bound);
      expect(meta?.originalExecutionRef).toEqual(bound);
      expect(acquisitionDecisionDigest).toBe(
        commandInputHash({
          authoredArtifactId: meta?.authoredArtifactId,
          authoredArtifactVersion: meta?.authoredArtifactVersion,
          authoredContentDigest: meta?.authoredContentDigest,
          inputDigest: meta?.inputDigest,
          requestId: objectId,
          operation: meta?.operation,
          outcome: { kind: 'success', imageDigest },
        })
      );
      changed = JSON.stringify(unbound);
    } else {
      const [key, child] = field.split('.');
      expect(child ? projection[key!][child] : projection[key!]).toBeDefined();
      expect(child ? projection[key!][child] : projection[key!]).not.toBe(value);
      changed = f.core.sqlite
        .prepare('SELECT json_set(?, ?, ?)')
        .pluck()
        .get(original, `$.${field}`, value);
    }
    expect(update.run(changed, objectId).changes).toBe(1);
    const before = structuredClone(input);
    const rawBefore = f.core.sqlite
      .prepare(
        'SELECT want, forgotten_at, settlement_meta_json, last_status_json FROM host_desired_objects WHERE object_id=?'
      )
      .get(objectId);
    const outboxBefore = outbox(f);
    if (afterNative) {
      const result = await observe(pump(f));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({
          code: 'precondition',
          commit: 'not-committed',
          domain: {
            reasonCode: 'nanohost_object_protocol_fault',
            message: expect.stringContaining(coreProjectionStage(field)),
          },
        });
      }
    } else {
      const result = await observe(deliver(f, input));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatchObject({ code: 'recovery_required' });
      const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
        requestId: objectId,
      });
      expect(settled).toMatchObject({ state: 'ready', value: null });
    }
    expect(
      f.core.sqlite
        .prepare(
          'SELECT want, forgotten_at, settlement_meta_json, last_status_json FROM host_desired_objects WHERE object_id=?'
        )
        .get(objectId)
    ).toEqual(rawBefore);
    expect(outbox(f)).toStrictEqual(outboxBefore);
    expect(input).toStrictEqual(before);
    pending(f);
    expect(update.run(original, objectId).changes).toBe(1);
    if (!afterNative) await deliver(f, input);
    await pump(f);
    completed(f);
  }
);

const receiptFaults = [
  ['missing', 'DELETE FROM worker_image_settlements'],
  ['requestId', `UPDATE worker_image_settlements SET request_id='${otherId}'`],
  ['operation', "UPDATE worker_image_settlements SET operation='image.build'"],
  [
    'authoredArtifactId',
    `UPDATE worker_image_settlements SET authored_artifact_id='${otherArtifact}'`,
  ],
  [
    'authoredContentDigest',
    `UPDATE worker_image_settlements SET authored_content_digest='${alternate}'`,
  ],
  ['inputDigest', `UPDATE worker_image_settlements SET input_digest='${alternate}'`],
  [
    'outcome',
    "UPDATE worker_image_settlements SET outcome='failure',image_digest=NULL,failure_code='effect_failed'",
  ],
  ['imageDigest', `UPDATE worker_image_settlements SET image_digest='${alternate}'`],
] as const;
// Native DDL fixes version=1 and failure_code=effect_failed. The version mismatch is
// injected on the Core projection above, without disabling Native CHECK constraints.
it.each(receiptFaults)('[B-5] Native fact %s cannot authorize completion', async (_name, sql) => {
  const { f } = await interrupt(true);
  const prior = outbox(f);
  await mutateAdmittedTestNanoHost(f.core, (db) => expect(db.prepare(sql).run().changes).toBe(1));
  await observe(pump(f));
  pending(f);
  expect(outbox(f)).toStrictEqual(prior);
});

const stepFaults = ['Native admission', 'Core completion'].flatMap((boundary) =>
  ['missing', 'requestId', 'operation', 'target', 'definition', 'work', 'terminal state'].map(
    (fault) => ({ boundary, fault })
  )
);

it.each(stepFaults)(
  '[B-5] $boundary requires the bound Core step: $fault',
  async ({ boundary, fault }) => {
    const afterNative = boundary === 'Core completion';
    const { f, input } = await interrupt(afterNative);
    const db = f.core.sqlite;
    switch (fault) {
      case 'missing':
        expect(db.prepare('DELETE FROM control_execution_steps').run().changes).toBe(1);
        break;
      case 'definition':
        substituteFact(
          db,
          'control_executions',
          'definition_version',
          () => 'core-idle-cleanup/v1'
        );
        break;
      case 'work':
        substituteFact(
          db,
          'control_executions',
          'work_id',
          () => 'tu_01950000-0000-7000-8000-000000000301'
        );
        break;
      case 'terminal state':
        substituteFact(db, 'control_execution_steps', 'state', () => 'failed');
        break;
      case 'target':
        substituteFact(db, 'control_execution_steps', 'control_json', (value) => {
          const control = JSON.parse(value);
          control.target.targetId = 'host-other';
          return JSON.stringify(control);
        });
        break;
      default:
        substituteFact(db, 'control_execution_steps', 'invocation_json', (value) => {
          const invocation = JSON.parse(value);
          invocation.carriage[fault] = fault === 'operation' ? 'image.build' : otherId;
          return JSON.stringify(invocation);
        });
    }
    if (afterNative) await observe(pump(f));
    else {
      const attempt = await observe(deliver(f, input));
      expect.soft(attempt.ok).toBe(false);
      expect.soft(await settlement(f)).toBeNull();
    }
    pending(f);
  }
);

it('[B-5] Native cannot fall back to caller metadata with no committed outbox', async () => {
  const { f, input } = await interrupt(false);
  expect(
    f.core.sqlite.prepare('DELETE FROM host_native_handoff_outbox WHERE object_id=?').run(objectId)
      .changes
  ).toBe(1);
  const attempt = await observe(deliver(f, input));
  expect.soft(attempt.ok).toBe(false);
  expect(await settlement(f)).toBeNull();
  expect(outbox(f)).toBeUndefined();
  expect(f.object(objectId)?.want).not.toBe('forget');
  expect(f.object(objectId)?.settlementMeta).not.toHaveProperty('pendingNativeHandoff');
});

it.each([false, true])(
  '[B-5] writer restart consumes the exact Native receipt once; failed build=$0',
  async (failed) => {
    const { f } = await interrupt(true, failed);
    const read = () => settlement(f);
    const original = await read();
    expect(original).not.toBeNull();
    const client = getControlStoreWorkerClient();
    await f.authority.closeAllPhysicalConnections();
    await shutdownTestStoreWorker();
    await openAdmittedTestNanoHost(f.core);
    expect(getControlStoreWorkerClient()).not.toBe(client);
    await pump(f);
    completed(f);
    const record = async () => [
      outbox(f),
      f.object(objectId),
      await read(),
      f.core.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
    ];
    const once = await record();
    expect(once[2]).toStrictEqual(original);
    await pump(f);
    expect(await record()).toStrictEqual(once);
    expect(f.object(objectId)?.want).toBe(failed ? 'absent' : 'forget');
  }
);
