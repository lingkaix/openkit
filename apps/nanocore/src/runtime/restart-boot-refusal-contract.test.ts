// openkit-test-platform: posix
/**
 * Proves docs/core/fault-tolerance.md "Continue committed work without replaying unknown effects"
 * from the refusal side across the real entry point: when restart recovery cannot prove an
 * attempt's absence of effects, the attempt is held and Core may keep serving; when the required
 * hold write itself fails, Boot stops — nonzero exit, neither listener serving.
 *
 * Expected failure if that rule were absent (V-3): in the contradictory-evidence case the attempt
 * would close or vanish instead of staying closing with cause restart-interrupted, or the boot
 * would refuse to serve; in the hold-write-failure case the process would bind a listener or exit
 * zero despite the hold never committing, serving work whose interrupted state was never
 * persisted.
 *
 * W-12: boot follows boot/b5-attributed-boot-recovery-b.test.ts (the real src/index.ts in a child
 * process on a seeded root, the boot decision observed through the child output and its real exit,
 * never a signal alone). The hold-write failure uses the same boot-walk fault fixture, scoped to
 * the Core database and the exact write statement of the required hold.
 */
import { join } from 'node:path';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { currentAdmittedTestNanoHostOwner } from '../test-support/admitted-nanohost.js';
import {
  type BootWalkFault,
  cleanupB5BootRecovery,
  runUntilBootDecision,
  seedRoot,
  startServer,
  stopServer,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { closeFixtureCore, recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb } from '../test-support/store.js';
import { requireSchedulerExecutionAttempt } from './execution-attempts.js';

describe('restart_boot_refusal', () => {
  afterEach(cleanupB5BootRecovery);

  it('holds an attempt whose evidence contradicts the no-effect proof and keeps serving', async () => {
    const root = await seedRoot(['Contradictory evidence']);
    const [workspaceId] = root.workspaceIds as [string];
    // The stranded state production reaches when a crash kills a running Worker mid-execution:
    // the full submission chain (retained submission, backend session, submit operation id,
    // durable grant) plus one canonical Worker event record accepted through the real admission
    // path — the write below is itself the reachability proof, because the production admission
    // binding refuses any state the chain cannot support. Restart recovery cannot prove this
    // attempt's absence of effects — the Worker verifiably accepted execution evidence — so the
    // attempt must be held, neither closed as effect-free nor lost.
    const seeded = await seedSubmittedEvidenceAttempt(root, workspaceId);

    const server = await startServer(root);
    expect(server.listening, server.output()).toBe(true);
    // The deciding observation is the held attempt. Boot settles recovery before either
    // listener binds, so at listen time the retained row is final; attempt phase and cause are
    // plain retained SELECTs no owner channel mediates, valid on the live root.
    const coreDb = createTestCoreDb(root.dataRoot);
    try {
      expect(requireSchedulerExecutionAttempt(coreDb, seeded.attemptId)).toMatchObject({
        phase: 'closing',
        terminalCause: 'restart-interrupted',
      });
    } finally {
      closeFixtureCore(coreDb);
      await shutdownControlStoreWorkerClient();
    }
    // Core keeps serving: the two readiness lines at listen time prove each listener bound;
    // the read below exercises the App endpoint only — the NanoHost listener is proven by its
    // own readiness line, not by this read. The interrupted Turn answering with 200 also
    // proves the retained publication.
    const turn = await operation(server.baseUrl, 'turn.read', {
      workspaceId,
      threadId: seeded.threadId,
      turnId: seeded.turnId,
    });
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(turn.body).toMatchObject({ id: seeded.turnId, status: 'interrupted' });
    await stopServer(server);
  }, 240_000);

  it('stops boot without serving when the required hold write fails', async () => {
    const root = await seedRoot(['Hold write failure']);
    const [workspaceId] = root.workspaceIds as [string];
    // An effected attempt (an operation was submitted) reaches the required hold write
    // directly: no absence-of-effects proof is even attempted for it.
    await seedOpenAttempt(root, workspaceId, { effected: true });
    const fault: BootWalkFault = {
      database: join(root.dataRoot, 'server', 'db', 'core.sqlite'),
      writer: 'busy',
      writerSqlIncludes: "SET phase = 'closing', terminal_cause = COALESCE",
      writerWithin: 'markSchedulerExecutionAttemptClosing',
      label: 'hold-write',
    };
    const outcome = await runUntilBootDecision(root, fault);
    // The deciding observations: the write was actually attempted (the fault hit), the process
    // never served, and it exited nonzero on its own — no signal ended it.
    expect(outcome.output).toContain('[boot-walk-fault] hit hold-write');
    expect(outcome.running).toBe(false);
    // The test requires an observed positive exit: a signal death carries a null code (and
    // the signal here), and a zero exit fails the second assertion.
    expect(outcome.signal).toBeNull();
    expect(outcome.exitCode).toBeGreaterThan(0);
    expect(outcome.output).toContain(
      'NanoCore boot failed during critical phase "scheduler-restart-recovery"'
    );
    expect(outcome.output).not.toContain('App server is running');
    expect(outcome.output).not.toContain('NanoHost server is running');
  }, 240_000);
});

interface OpenAttemptSeed {
  readonly attemptId: string;
  readonly inputRef: string;
  readonly launchId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * Seeds one open scheduler attempt through the fixture owner: the rows a crash strands. With
 * `effected` the attempt carries a submitted operation; otherwise it stays a not-accepted
 * pre-effect candidate. Shape follows restart-interrupt-hold-contract.test.ts.
 */
async function seedOpenAttempt(
  root: Awaited<ReturnType<typeof seedRoot>>,
  workspaceId: string,
  input: { readonly effected: boolean }
): Promise<OpenAttemptSeed> {
  const turnId = allocateEntityId('tu');
  const attemptId = allocateEntityId('attempt');
  const launchId = testEntityId('launch', `boot-refusal-${turnId}`);
  const inputRef = `aepsnap_${turnId}_refusal`;
  const seeded = await withSeedStore(root, async (store, coreDb) => {
    if (!input.effected) await recordTestNativeRuntimeTarget(coreDb);
    const thread = await store.createThread(workspaceId, 'Restart refusal work');
    await store.createTurn(
      workspaceId,
      thread.id,
      'Restart refusal preparation',
      { kind: 'user', id: root.ownerUserId },
      null,
      { turnId }
    );
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: ensureLocalUser(coreDb) },
      queueEntryId: `queue_boot_refusal_${turnId}`,
      requestId: `request_boot_refusal_${turnId}`,
      requestedAgentId: 'agent_codex_host',
      threadId: thread.id,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Recover refusal'),
      workspaceId,
      now: () => '2026-07-05T00:00:01.000Z',
    });
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      launchId,
      inputRef,
      bindingRef: `binding_${turnId}`,
      now: () => '2026-07-05T00:00:02.000Z',
      ...(input.effected ? { operationId: `operation_${turnId}` } : {}),
    });
    return { threadId: thread.id };
  });
  return {
    attemptId,
    inputRef,
    launchId,
    threadId: seeded.threadId,
    turnId,
  };
}

/**
 * Seeds the exact crash-stranded state production reaches when a running Worker dies
 * mid-execution — through the real submission path, never a synthetic shortcut: the admitted
 * NanoHost owner allocates and readies the real RuntimeTarget, the lease fixture records the
 * attempt's finalized input, its submit operation id and the durable grant through the real
 * Core owner operations and lays down the acknowledged Native session, and the Worker's one
 * canonical event record is written through the production admission path itself. The
 * admission write resolving is the reachability proof: the production binding verification
 * refuses any state whose submission chain is absent or inconsistent.
 */
async function seedSubmittedEvidenceAttempt(
  root: Awaited<ReturnType<typeof seedRoot>>,
  workspaceId: string
): Promise<OpenAttemptSeed> {
  const turnId = allocateEntityId('tu');
  const attemptId = allocateEntityId('attempt');
  const launchId = testEntityId('launch', `boot-refusal-${turnId}`);
  const inputRef = `aepsnap_${turnId}_refusal`;
  const bindingRef = `binding_${turnId}`;
  const seeded = await withSeedStore(root, async (store, coreDb) => {
    const thread = await store.createThread(workspaceId, 'Restart refusal work');
    await store.createTurn(
      workspaceId,
      thread.id,
      'Restart refusal preparation',
      { kind: 'user', id: root.ownerUserId },
      null,
      { turnId }
    );
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: ensureLocalUser(coreDb) },
      queueEntryId: `queue_boot_refusal_${turnId}`,
      requestId: `request_boot_refusal_${turnId}`,
      requestedAgentId: 'agent_codex_host',
      threadId: thread.id,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Recover refusal'),
      workspaceId,
    });
    const target = await recordTestNativeRuntimeTarget(coreDb);
    const tokenHash = {
      workerControlTokenHash: 'a'.repeat(64),
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    };
    await submitTestNanoHostWorkerLease(
      coreDb,
      entry,
      bindingRef,
      { launchId, packageSnapshotId: inputRef, ...tokenHash },
      { attemptId, readyTarget: target }
    );
    // The Worker's accepted event append, written through the production admission path in
    // its real order — the sequence fingerprint, then the record — exactly as the Core
    // control-plane publisher writes both for a live Worker.
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (!owner) throw new Error('The admitted NanoHost owner is required for the evidence write.');
    const lineage = {
      workspaceId,
      threadId: thread.id,
      turnId,
      launchId,
      packageSnapshotId: inputRef,
      requestId: entry.requestId,
    };
    const append = {
      schemaVersion: 1 as const,
      kind: 'event' as const,
      lineage,
      sequence: 1,
      event: {
        type: 'item.delta' as const,
        data: {
          itemId: testEntityId('it', `refusal-${turnId}`),
          delta: 'worker output before the crash',
        },
      },
    };
    const accepted = await owner.workerControlRecord({
      lineage,
      sandboxBindingRef: bindingRef,
      tokenHash: tokenHash.workerControlTokenHash,
      payload: {
        kind: 'sequence',
        operation: 'event_append',
        sequence: 1,
        fingerprint: canonicalJsonText(append),
      },
    });
    expect(accepted).toMatchObject({ kind: 'sequence', duplicate: false });
    await owner.workerControlRecord({
      lineage,
      sandboxBindingRef: bindingRef,
      tokenHash: tokenHash.workerControlTokenHash,
      payload: {
        kind: 'record',
        operation: 'event_append',
        recordKey: '1',
        sequence: 1,
        record: append,
        acceptedAt: new Date().toISOString(),
      },
    });
    return { threadId: thread.id };
  });
  return {
    attemptId,
    inputRef,
    launchId,
    threadId: seeded.threadId,
    turnId,
  };
}

async function operation(
  baseUrl: string,
  id: string,
  body: Record<string, unknown>
): Promise<{ body: unknown; status: number }> {
  const response = await fetch(`${baseUrl}/api/app/operations/${id}`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = { raw: text };
  }
  return { body: parsed, status: response.status };
}
