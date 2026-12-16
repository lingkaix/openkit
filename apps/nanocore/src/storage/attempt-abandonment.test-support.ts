import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Worker, WorkerOptions } from 'node:worker_threads';
import type { ExecutionJournalRef, ExecutionStepRef } from '../runtime/execution-step-journal.js';
import type { NanoHostRecoveryReleaseInput } from './core-journal-native.js';
import type { CoreDb, WorkspaceDb } from './db.js';

/** Instruments the actual worker boundary and witnesses the deliberately injected post-Audit SQL fault. */
export function attemptAbandonmentWorker(
  ActualWorker: typeof Worker,
  currentGate: () => SharedArrayBuffer | undefined
) {
  return class extends ActualWorker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const gate = currentGate();
      if (gate === undefined) {
        super(filename, options);
        return;
      }
      const prelude = `
        const { parentPort, workerData } = require('node:worker_threads');
        const gate = new Int32Array(workerData.attemptAbandonmentGate);
        const Database = require(workerData.databaseModule);
        const prepare = Database.prototype.prepare;
        Database.prototype.prepare = function(...args) {
          const statement = prepare.apply(this, args);
          const run = statement.run;
          statement.run = function(...params) {
            try { return run.apply(this, params); }
            catch (error) {
              if (error.message === 'injected abandonment interruption') {
                Atomics.store(gate, 3, 1);
                Atomics.notify(gate, 3);
              }
              throw error;
            }
          };
          return statement;
        };
        const originalOn = parentPort.on.bind(parentPort);
        let held = false;
        parentPort.on = function(event, listener) {
          if (event !== 'message') return originalOn(event, listener);
          return originalOn(event, value => {
            if (
              !held && Atomics.load(gate, 2) === 1 && value &&
              typeof value === 'object' && value.operation === 'nanohost-terminal-release'
            ) {
              held = true;
              Atomics.store(gate, 1, 1);
              Atomics.notify(gate, 1);
              Atomics.wait(gate, 0, 0);
            }
            listener(value);
          });
        };
      `;
      const entry = options?.eval
        ? String(filename)
        : `import(${JSON.stringify(String(filename))});`;
      super(prelude + entry, {
        ...options,
        eval: true,
        workerData: {
          ...options?.workerData,
          attemptAbandonmentGate: gate,
          databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
        },
      });
    }
  };
}

/** Owns physical fixture lifetime and explicit damage; route cases receive domain operations and snapshots. */
export async function createAttemptAbandonmentStorage(dataRoot: string) {
  // Loading owners only after mock installation avoids a Worker import cycle in the instrumentation factory.
  const { openCoreDb, openWorkspaceDb, openAdmittedWorkspaceReadDb } = await import('./db.js');
  const { applyMigrations, applyScopedMigrations } = await import('./migrate.js');
  const journal = await import('../runtime/execution-journal.js');
  const { recordCoreHarnessConsumption } = await import('../runtime/core-journal-records.js');
  const { releaseCoreNanoHostRecoveryInDb } = await import('./core-journal-native.js');
  const { matchesNanoHostCleanupInspection, readNanoHostRecoveryLease } = await import(
    './nanohost-recovery-native.js'
  );
  const {
    assertAdmittedNanoHostReady,
    mutateAdmittedTestNanoHost,
    readAdmittedNanoHostNamed,
    readAdmittedRecoveryLease,
    readTestEvidence,
  } = await import('../test-support/admitted-nanohost.js');
  const { shutdownControlStoreWorkerClient } = await import('./control-store-worker-client.js');
  const { sha256CanonicalJson } = await import('@openkit/protocol/digest');
  const { canonicalJsonText } = await import('@openkit/protocol');
  const sharing = await import('../workspace-sharing.js');
  const { evaluateProductAuthorization } = await import('../auth/operation-authorizer.js');
  let coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  coreDb.sqlite.pragma('journal_mode = WAL');
  let workspace: WorkspaceDb | undefined;
  return {
    /** Supplies the existing production owner context for fixture composition, never a SQLite connection. */
    get coreDb(): CoreDb {
      return coreDb;
    },
    openWorkspace(workspaceId: string): WorkspaceDb {
      workspace = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(workspace);
      return workspace;
    },
    async recoveryLease(lease: Parameters<typeof readNanoHostRecoveryLease>[1]) {
      return readAdmittedRecoveryLease(coreDb, lease);
    },
    async target(targetId: string) {
      return readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', { targetId });
    },
    /** Publishes retained journal facts through their record owner, without claiming a live Worker admission. */
    recordWorkspaceIntent(input: Parameters<typeof journal.writeExecutionJournalIntent>[1]) {
      if (!workspace) throw new Error('Workspace fixture is not open.');
      const owned = workspace;
      return owned.sqlite.transaction(() => journal.writeExecutionJournalIntent(owned, input))();
    },
    /** Settles the same retained occurrence through its existing revision-checked owner. */
    settleWorkspaceStep(input: Parameters<typeof journal.settleExecutionJournalStep>[1]) {
      if (!workspace) throw new Error('Workspace fixture is not open.');
      const owned = workspace;
      return owned.sqlite.transaction(() => journal.settleExecutionJournalStep(owned, input))();
    },
    /** Joins the existing consumption record owner inside its required Core transaction. */
    recordHarnessConsumption(
      key: Parameters<typeof recordCoreHarnessConsumption>[1],
      consumer: string,
      observedAt: string
    ) {
      coreDb.sqlite.transaction(() =>
        recordCoreHarnessConsumption(coreDb, key, consumer, observedAt)
      )();
    },
    /** Publishes an unresolved writer through the existing journal owners, not a manufactured SQL row. */
    recordVolumeWriter(execution: ExecutionJournalRef, actorId: string, scopeRef: string) {
      coreDb.sqlite.transaction(() => {
        const root = journal.readExecutionJournalRoot(coreDb, execution);
        const stepId = `write-unselected-volume-${randomUUID()}`;
        const spanId = sha256CanonicalJson(stepId).slice(0, 16);
        const intent = journal.writeExecutionJournalIntent(coreDb, {
          execution: {
            ...root,
            span: { ...root.span, endTimeUnixNano: null },
          },
          stepId,
          parentStepId: null,
          parent: null,
          inspectedStep: null,
          carriage: {
            operation: 'volume.write',
            requestId: sha256CanonicalJson(stepId),
            sequence: null,
            bindingRef: null,
          },
          control: {
            definitionVersion: root.definitionVersion,
            kind: 'materialize',
            target: { backendKind: 'nanohost', targetId: scopeRef, allocationRef: null },
            workId: root.workId,
            operationId: null,
            attemptId: null,
            invocationId: stepId,
            actor: { kind: 'user', id: actorId },
            inputRefs: [],
            outputRefs: [],
            fingerprint: root.fingerprint,
            permittingDecisionRef: null,
            authorityRefs: ['fixture:admitted-authority:v1'],
            retryDeclarationRef: null,
            retryPermitted: false,
            deadlineUnixNano: null,
            physicalFenceRefs: [],
          },
          span: { ...root.span, spanId, endTimeUnixNano: null },
        });
        const current = journal.readExecutionJournalRoot(coreDb, execution);
        journal.settleExecutionJournalStep(coreDb, {
          ref: intent.ref,
          expectedExecutionRevision: current.revision,
          state: 'unknown',
          outputRefs: [],
          span: {
            ...root.span,
            spanId,
            endTimeUnixNano: root.span.startTimeUnixNano,
            status: { code: 'ERROR' },
          },
          nextPhase: 'closing',
          terminalCause: current.terminalCause,
          exclusionRefs: current.exclusionRefs,
        });
      })();
    },
    cleanupInspection(
      workspaceId: string,
      proof: Parameters<typeof matchesNanoHostCleanupInspection>[1],
      session: Parameters<typeof matchesNanoHostCleanupInspection>[2]
    ) {
      const reader = openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
      try {
        return matchesNanoHostCleanupInspection(reader, proof, session, 'completed');
      } finally {
        reader.sqlite.close();
      }
    },
    /** Removes one already-published proof only for the explicit at-rest-loss regression. */
    removeWorkspaceStep(ref: ExecutionStepRef) {
      if (!workspace) throw new Error('Workspace fixture is not open.');
      const beforeCount = workspace.sqlite
        .prepare('SELECT count(*) FROM control_execution_steps WHERE execution_id=? AND step_id=?')
        .pluck()
        .get(ref.execution.executionId, ref.stepId);
      const deletedCount = workspace.sqlite
        .prepare('DELETE FROM control_execution_steps WHERE execution_id=? AND step_id=?')
        .run(ref.execution.executionId, ref.stepId).changes;
      return { beforeCount, deletedCount };
    },
    /** Removes the accepted final's companion event for the at-rest-loss regression. */
    async removeNativeTerminalEvent(turnId: string): Promise<number> {
      return await mutateAdmittedTestNanoHost(
        coreDb,
        (sqlite) =>
          sqlite
            .prepare(
              "DELETE FROM worker_control_records WHERE turn_id=? AND operation='event_append'"
            )
            .run(turnId).changes
      );
    },
    /** Damages only the retained cleanup generation, after a genuine acknowledged cleanup. */
    async mismatchCleanupGeneration(attemptId: string) {
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        const row = sqlite
          .prepare(
            'SELECT worker_recovery_json AS proofJson FROM worker_backend_sessions WHERE attempt_id=?'
          )
          .get(attemptId) as { proofJson: string };
        const proof = JSON.parse(row.proofJson) as {
          physicalCleanup: { connectionGeneration: number };
        };
        proof.physicalCleanup.connectionGeneration += 1;
        sqlite
          .prepare('UPDATE worker_backend_sessions SET worker_recovery_json=? WHERE attempt_id=?')
          .run(canonicalJsonText(proof), attemptId);
      });
    },
    /** Runs the real owner decision with independently admitted peer readers; probes always roll back. */
    async ownerDecision(
      workspaceId: string,
      command: NanoHostRecoveryReleaseInput,
      commit: boolean
    ) {
      const reader = openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
      try {
        await assertAdmittedNanoHostReady(coreDb);
        const rollback = Symbol('owner probe rollback');
        let decision: ReturnType<typeof releaseCoreNanoHostRecoveryInDb> | undefined;
        readTestEvidence(coreDb, (native) => {
          try {
            coreDb.sqlite
              .transaction(() => {
                decision = releaseCoreNanoHostRecoveryInDb(coreDb, command, () => command.proof, {
                  workspace: reader,
                  native,
                });
                if (!commit) throw rollback;
              })
              .immediate();
          } catch (error) {
            if (error !== rollback) throw error;
          }
        });
        return decision!;
      } finally {
        reader.sqlite.close();
      }
    },
    /** Composes the existing sharing record owners inside their required outer Core transaction. */
    memberAuthorities(
      workspaceId: string,
      administratorId: string,
      adminTokenId: string,
      users: readonly { userId: string; email: string }[]
    ) {
      return coreDb.sqlite.transaction(() => {
        const authorization = evaluateProductAuthorization(
          coreDb,
          { kind: 'session', userId: administratorId, adminTokenId },
          { kind: 'workspace', workspaceId },
          'membership.manage',
          true
        );
        const memberships = users.slice(0, 2).map((user) => {
          const invitation = sharing.createWorkspaceInvitation({
            coreDb,
            workspaceId,
            inviterUserId: administratorId,
            inviteeEmail: user.email,
            authorization,
          });
          if (invitation.kind !== 'created')
            throw new Error('Invitation owner did not admit the member.');
          const acceptance = sharing.acceptWorkspaceInvitation({
            coreDb,
            workspaceId,
            invitationId: invitation.invitation.invitationId,
            inviteeUserId: user.userId,
            expectedRevision: invitation.invitation.revision,
          });
          return { invitation, acceptance };
        });
        const transfer = sharing.transferWorkspaceOwnership({
          coreDb,
          workspaceId,
          actorUserId: administratorId,
          targetUserId: users[1]!.userId,
          expectedRegistryRevision: sharing.getWorkspaceRegistryFact(coreDb, workspaceId)!
            .registryRevision,
          authorization,
        });
        return { authorization: { effect: authorization.effect }, memberships, transfer };
      })();
    },
    /** The trigger can fire only after the abandonment Audit exists in the deciding savepoint. */
    injectCloseFailure() {
      coreDb.sqlite.exec(`CREATE TRIGGER fail_attempt_abandon_close BEFORE UPDATE OF phase
        ON scheduler_execution_attempts WHEN NEW.phase = 'closed'
          AND EXISTS (SELECT 1 FROM audit_events WHERE action = 'scheduler.scoped-abandonment')
        BEGIN SELECT RAISE(ABORT, 'injected abandonment interruption'); END`);
      return () => {
        coreDb.sqlite.exec('DROP TRIGGER IF EXISTS fail_attempt_abandon_close');
      };
    },
    /** Ends the actual worker lifetime and opens a fresh Core context over the durable files. */
    async reopen(): Promise<CoreDb> {
      await shutdownControlStoreWorkerClient();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      coreDb = openCoreDb(dataRoot);
      return coreDb;
    },
    async close() {
      await shutdownControlStoreWorkerClient();
      if (workspace?.sqlite.open) workspace.sqlite.close();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
    },
  };
}
