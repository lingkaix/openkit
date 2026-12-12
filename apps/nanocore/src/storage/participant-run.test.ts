import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';

import {
  createWorkerStorageBinding,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import {
  allocateSandboxInTransaction,
  settleAllocatedSandboxInTransaction,
} from './sandbox-allocation-native.js';
import {
  bindIdleParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  settleParticipantRun,
} from './sandbox-participant-native.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const now = '2026-11-21T00:00:00.000Z';
const settleAt = '2026-11-21T00:00:01.000Z';
const storageRef = 'original-volume';
const sandboxBindingRef = 'original-sandbox-binding';

async function allocation(seed: string, maxActiveTurns = 1) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-sandbox-stop-'));
  const core = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  let admitted = await openAdmittedTestNanoHost(core);
  const owner = {
    setup: (write: (sqlite: Database.Database) => void) => mutateAdmittedTestNanoHost(core, write),
    read: <T>(query: (sqlite: Database.Database) => T) => readAdmittedTestNanoHost(core, query),
    async reopen() {
      await shutdownControlStoreWorkerClient();
      admitted = await openAdmittedTestNanoHost(core);
    },
  };
  const sandboxRuntimeId = testEntityId('sbxi', seed);
  const target = {
    targetId: 'target',
    identityId: 'host',
    deploymentId: 'deployment',
    observedAt: now,
  };
  await expect(
    transitionAdmittedNanoHostRuntimeTarget(admitted.value, { ...target, kind: 'allocate' })
  ).resolves.toMatchObject({ state: 'ready' });
  await expect(
    transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
      ...target,
      kind: 'ready',
      connectionGeneration: 1,
      physicalEpoch: epoch,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      receiptStoreId: 'b'.repeat(64),
    })
  ).resolves.toMatchObject({ state: 'ready', value: { ready: true } });
  owner.setup((sqlite) => {
    const facts = {
      storageRef,
      workspaceId: 'workspace',
      runtimeTargetId: target.targetId,
      deploymentId: target.deploymentId,
      now,
      threadId: 'thread',
      responsibleUserId: 'principal',
      purpose: 'work' as const,
      layout: {
        family: 'fixture',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
    };
    const volume = createWorkerStorageBinding({ sqlite }, facts);
    reserveWorkerStorageAttachment(
      { sqlite },
      {
        ...facts,
        sandboxBindingRef,
        agentSessionId: 'session',
        expectedRevision: volume.revision,
        authorizeContributor: () => true,
      }
    );
    allocateSandboxInTransaction(sqlite, {
      sandboxRuntimeId,
      sandboxBindingRef,
      runtimeTargetId: target.targetId,
      originPhysicalEpoch: epoch,
      sandboxIntegrationBindingRef: 'integration',
      sandboxCompatibilityKey: 'compatibility',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      createRequestId: 'original-create',
      allocDeadlineAt: '2026-11-21T00:05:00.000Z',
      maxActiveTurns,
      timestamp: now,
    });
  });

  owner.setup((sqlite) => {
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: now,
    });
    for (const id of ['one', 'two'])
      sqlite
        .prepare(`INSERT INTO harness_instance_records
      (harness_instance_id,sandbox_runtime_id,harness_binding_ref,harness_compatibility_key,runtime_family,adapter_id,adapter_version,protocol_version,capabilities_json,max_open_sessions,max_active_turns,open_session_count,active_turn_count,lifecycle_state,drain_state,next_sequence,operation_state,created_at,updated_at)
      VALUES (?,?,?,?,'opencode','opencode','1',1,'{}',2,2,0,0,'open','accepting',1,'idle',?,?)`)
        .run(id, sandboxRuntimeId, id, id, now, now);
  });
  return { owner, sandboxRuntimeId };
}
function spec(f: Awaited<ReturnType<typeof allocation>>, id: string) {
  const key = 'launch-' + id;
  const input = {
    workspaceId: 'workspace',
    dbGeneration: 1,
    sandboxRuntimeId: f.sandboxRuntimeId,
    participantId: testEntityId('sp', id),
    agentSessionId: id,
    agentId: 'agent',
    threadId: 'thread',
    turnId: 'turn-' + id,
    runOccurrenceId: 'run-' + id,
    principalId: 'principal',
    role: 'worker',
    sharingGroup: 'group',
    exposureDigest: 'digest',
    exposureVersion: '1',
    physicalGroupId: 'group-original',
    originalLaunchRef: key,
    launchSpecDigest: 'original-spec',
    originalPlacementRef: 'placement',
    attemptId: 'run-' + id,
    agentSessionRuntimeBindingId: id,
    harnessInstanceId: id,
    harnessSequence: 1,
    timestamp: settleAt,
  };

  return input;
}
it.each(['claimed', 'closing'])(
  'rejects a second resident for the same Thread while its first participant is %s',
  async (state) => {
    const f = await allocation('same-thread-' + state, 2);
    const join = (id: string) =>
      f.owner.setup((sqlite) => joinSandboxParticipantInTransaction(sqlite, spec(f, id)));
    join('one');
    join('one');
    if (state === 'closing')
      f.owner.setup((sqlite) => {
        sqlite
          .prepare("UPDATE sandbox_participants SET state='closing' WHERE participant_id=?")
          .run(spec(f, 'one').participantId);
      });
    expect(() => join('two')).toThrow(/resident/);
    expect(
      f.owner.read((sqlite) =>
        sqlite.prepare('SELECT count(*) FROM sandbox_participants').pluck().get()
      )
    ).toBe(1);
  }
);

it('charges only a successful start, preserves a dirty or interrupted run and cannot release its successor on replay', async () => {
  const f = await allocation('run');
  const first = spec(f, 'one');
  f.owner.setup((sqlite) => joinSandboxParticipantInTransaction(sqlite, first));
  const inspect = () =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(
          `SELECT turn_occupied,active_turn_count FROM sandbox_participants JOIN harness_instance_records USING(harness_instance_id)`
        )
        .get()
    );
  const occupied = { turn_occupied: 1, active_turn_count: 1 },
    idle = { turn_occupied: 0, active_turn_count: 0 };
  const settle = (
    sequence: number,
    result: Extract<Parameters<typeof settleParticipantRun>[1], { harnessId: string }>['result']
  ) =>
    f.owner.setup((sqlite) =>
      sqlite.transaction(() =>
        settleParticipantRun(sqlite, {
          incarnationId: f.sandboxRuntimeId,
          timestamp: settleAt,
          originalKey: 'p3-' + sequence,
          harnessId: 'one',
          handleId: 'one',
          sequence,
          result,
        })
      )()
    );
  const rebind = () =>
    f.owner.setup((sqlite) =>
      bindIdleParticipantInTransaction(sqlite, {
        ...first,
        turnId: 'next',
        attemptId: 'second',
        runOccurrenceId: 'second',
        harnessSequence: 6,
      })
    );
  expect(inspect()).toEqual(idle);
  expect(() =>
    settle(2, { operation: 'turn.start', turnId: first.turnId, attemptId: 'foreign' })
  ).toThrow();
  settle(2, { operation: 'turn.start', turnId: first.turnId, attemptId: first.attemptId });
  expect(inspect()).toEqual(occupied);
  expect(rebind).toThrow();
  settle(3, { operation: 'turn.interrupt' });
  settle(4, { operation: 'session.inspect', state: 'failed', cleanupState: 'unknown' });
  expect(inspect()).toEqual(occupied);
  const clean = { operation: 'session.inspect', state: 'open', cleanupState: 'clean' } as const;
  settle(5, clean);
  expect(inspect()).toEqual(idle);
  rebind();
  expect(inspect()).toEqual(idle);
  settle(7, { operation: 'turn.start', turnId: 'next', attemptId: 'second' });
  settle(5, clean);
  expect(inspect()).toEqual(occupied);
  settle(8, { operation: 'session.close' });
  settle(8, { operation: 'session.close' });
  await f.owner.reopen();
  expect(inspect()).toEqual(idle);
  expect(
    f.owner.read((sqlite) =>
      sqlite
        .prepare(
          `SELECT request_id,committed_at FROM lifecycle_original_commits WHERE original_key GLOB 'participant-run-end:*' ORDER BY request_id`
        )
        .all()
    )
  ).toEqual(
    [first.attemptId, 'second'].map((request_id) => ({ request_id, committed_at: settleAt }))
  );
});
