import { expect, onTestFinished } from 'vitest';
import { readCoreIdleDeleteReceipt } from '../runtime/core-journal-records.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import type { CoreDb } from './db.js';

/** Refuse only the linked idle Delete receipt, after the worker has updated the original step. */
export function refuseIdleReceipt(core: CoreDb, deleteRequestId: string) {
  if (!/^[a-f0-9]{64}$/.test(deleteRequestId)) throw new Error('Unexpected idle Delete request ID');
  const executionId = `idle-cleanup:${deleteRequestId}`;
  const stepId = `effect:${deleteRequestId}`;
  const ref = { execution: { owner: { kind: 'server' as const }, executionId }, stepId };
  core.sqlite.exec(`CREATE TRIGGER refuse_idle_receipt BEFORE INSERT ON control_execution_steps
   WHEN NEW.execution_id='${executionId}' AND NEW.step_id='${stepId}:consume'
   BEGIN SELECT RAISE(ABORT,'idle Delete receipt refused'); END`);
  const release = () => {
    core.sqlite.exec('DROP TRIGGER refuse_idle_receipt');
  };
  const attempts = observeReceiptPump();
  const read = () => readExecutionJournalInvocation(core, ref);
  const count = () =>
    core.sqlite
      .prepare('SELECT count(*) FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .pluck()
      .get(executionId, stepId + ':consume');
  function pending() {
    expect(attempts()).toBeGreaterThan(0);
    const step = read();
    expect(step.state).toBe('intent');
    expect(readCoreIdleDeleteReceipt(core, step)).toBeNull();
    expect(count()).toBe(0);
  }
  function settled() {
    const step = read();
    expect(step.state).toBe('completed');
    const receipt = readCoreIdleDeleteReceipt(core, step);
    expect(receipt).toMatchObject({
      result: { requestId: deleteRequestId, state: 'deleted', proofKind: 'exact' },
    });
    expect(count()).toBe(1);
    return receipt;
  }
  return {
    release,
    pending,
    settled,
    attempts,
    async reject(reply: Promise<unknown>) {
      await expect(reply).rejects.toBeInstanceOf(ControlStoreWorkerError);
      await expect(reply).rejects.toMatchObject({ commit: 'not-committed' });
    },
  };
}

export function observeReceiptPump() {
  let attempts = 0;
  // The pump posts a keyless journal entry. Host Sync has its own original key.
  onTestFinished(
    observeCoreWriteEntry((e) => {
      if (
        e.kind === 'post' &&
        e.operation === 'core-journal' &&
        e.originalKey.key.startsWith('core-journal:')
      )
        attempts++;
    })
  );
  return () => attempts;
}
