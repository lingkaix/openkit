// openkit-test-platform: posix

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import { observeAppUpdatePreflight } from '../app-update/preflight.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  admitKernelSchedulerGrantInDb,
  CORE_SCHEDULER_EXECUTION_DEFINITION,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { prepareWorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import { recordWorkspaceBackendHandoff } from '../runtime/workspace-backend-handoff.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from '../runtime/workspace-materializer.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import {
  readNanoHostAdmittedAttemptEvidence,
  readNanoHostBackendSessionAttemptIds,
  readNanoHostWorkerControlRecords,
} from './test-support/control-store-worker-client.fixture.js';
import {
  nanoHostHeld,
  nanoHostReady,
  nanoHostTarget,
  nanoHostWorkerFixture,
  prepareNanoHostTarget,
} from './test-support/nanohost-worker-client.fixture.js';
import { nativeProductScope } from './workspace-file-records.js';

function expectNanoHostTablesAbsent(path: string, ...tables: string[]) {
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const table = sqlite.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?"
    );
    for (const name of tables) {
      if (table.pluck().get(name) === undefined) continue;
      if (!/^[A-Za-z_]+$/.test(name)) throw new Error(`Unexpected table name: ${name}`);
      expect(sqlite.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get(), name).toBe(0);
    }
  } finally {
    sqlite.close();
  }
}

describe('NanoHost worker materialization and recovery', () => {
  it('joins the preflight hold to the original Core grant and current Native opening', async () => {
    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const launchId = allocateEntityId('launch');
    const attemptId = allocateEntityId('attempt');
    const inputRef = 'joined-recovery-package';
    const bindingRef = 'joined-recovery-binding';
    const operationId = commandInputHash({ attemptId, inputRef, operation: 'submit' });
    const started = new Date().toISOString();
    const now = () => started;
    const f = await nanoHostWorkerFixture();
    const core = openCoreDb(f.root);
    onTestFinished(() => {
      if (core.sqlite.open) core.sqlite.close();
    });
    const ownerUserId = ensureLocalUser(core);
    recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
    const entry = createSchedulerAdmissionEntry(core, {
      backendId: 'nanohost',
      queueEntryId: 'joined-recovery-queue',
      triggerActor: { kind: 'user', id: ownerUserId },
      requestedAgentId: 'agent_worker',
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'The original admitted input'),
    });
    createSchedulerExecutionAttempt(core, {
      entry,
      attemptId,
      preparationInput: { admission: entry },
      now,
    });
    bindSchedulerExecutionAttemptSession(core, { attemptId, launchId, now });
    finalizeSchedulerExecutionAttemptInput(core, { attemptId, inputRef, bindingRef, now });
    const attempt = recordSchedulerExecutionOperation(core, {
      attemptId,
      operationId,
      submission: true,
      now,
    });
    if (!attempt.deadline) throw new Error('Fixture did not submit its exact attempt.');
    const grant = {
      execution: { owner: { kind: 'server' as const }, executionId: attemptId },
      backendId: 'nanohost',
      operationId,
      attemptId,
      turnId,
      inputRef,
      bindingRef,
      generation: '1',
      deadline: attempt.deadline,
    };
    const recoveryDeadline = new Date(
      Math.min(Date.parse(grant.deadline), Date.parse(started) + 300_000)
    ).toISOString();
    const startupDeadline = new Date(Date.parse(started) + 15_000).toISOString();
    const recovery = {
      version: 1,
      sessionCompatibilityKey: 'joined-worker',
      startupDeadline,
      heartbeatDeadline: startupDeadline,
      heartbeatTimeoutMs: 15_000,
      lastAcceptedHeartbeatAt: started,
      lastWorkerSequence: 1,
      workerProcessKeyHash: 'a'.repeat(43),
      recoveryState: null,
      recoveryDeadline: null,
    };
    const seed = () => {
      const sqlite = new Database(f.path, { fileMustExist: true });
      try {
        sqlite
          .prepare(`INSERT INTO worker_backend_sessions (
          attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
          backend_kind, deployment_id, backend_session_id, staging_directory_ref,
          workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
          origin_physical_epoch, backend_lineage_json, sandbox_binding_ref, worker_route_binding_json,
          worker_recovery_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, ?, 'joined-staging',
                  'complete', 'launching', ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            attemptId,
            workspaceId,
            threadId,
            turnId,
            launchId,
            inputRef,
            readDataRootLayoutMarker(f.root).deploymentId,
            allocateEntityId('sbxi'),
            started,
            started,
            nanoHostTarget.targetId,
            nanoHostReady.physicalEpoch,
            JSON.stringify({ imageRef: 'registry.invalid/worker' }),
            bindingRef,
            canonicalJsonText({
              version: 1,
              operationId,
              generation: '1',
              deadline: grant.deadline,
              control: 'a'.repeat(64),
              inference: 'b'.repeat(64),
              capability: 'c'.repeat(64),
              harnessInstanceId: 'joined-harness',
              harnessOperationId: 'd'.repeat(64),
              harnessSequence: 1,
            }),
            canonicalJsonText(recovery)
          );
      } finally {
        sqlite.close();
      }
    };
    await f.writer.closeServerOwner(f.root, 'nanohost');
    seed();
    const selected = await prepareNanoHostOwner(core, f.serving);
    if (selected.state !== 'ready') throw new Error('Expected the acknowledged NanoHost owner.');
    const readCurrent = async (owner: typeof selected.value.owner) => {
      const available = await owner.readSnapshot('nanohost.available', []);
      if (available.state !== 'ready') return available;
      return readNanoHostAdmittedAttemptEvidence(core, f.path, attemptId);
    };
    await expect(readCurrent(selected.value.owner)).resolves.toEqual(nanoHostHeld);

    const rootSpan = {
      traceId: '1'.repeat(32),
      spanId: '1'.repeat(16),
      flags: 1,
      name: 'Joined worker attempt',
      kind: 'INTERNAL' as const,
      startTimeUnixNano: BigInt(Date.parse(started)) * 1_000_000n,
      endTimeUnixNano: null,
      status: { code: 'UNSET' as const },
      attributes: [],
      droppedAttributesCount: 0,
      events: [],
      droppedEventsCount: 0,
      links: [],
      droppedLinksCount: 0,
      instrumentationScope: { name: 'openkit.fixture', attributes: [], droppedAttributesCount: 0 },
      resource: { attributes: [], droppedAttributesCount: 0 },
    };
    const proposal: ExecutionJournalIntent = {
      execution: {
        ref: grant.execution,
        definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
        workId: turnId,
        fingerprint: entry.inputHash,
        exclusionRefs: [`turn:${turnId}`],
        span: rootSpan,
      },
      stepId: 'original-submission',
      parentStepId: null,
      parent: null,
      inspectedStep: null,
      carriage: { operation: 'turn.start', requestId: operationId, sequence: null, bindingRef },
      control: {
        definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
        kind: 'admit',
        target: null,
        workId: turnId,
        operationId,
        attemptId,
        invocationId: operationId,
        actor: entry.triggerActor,
        inputRefs: [inputRef],
        outputRefs: [],
        fingerprint: entry.inputHash,
        permittingDecisionRef: null,
        authorityRefs: [],
        retryDeclarationRef: null,
        retryPermitted: false,
        deadlineUnixNano: BigInt(Date.parse(grant.deadline)) * 1_000_000n,
        physicalFenceRefs: [],
      },
      span: { ...rootSpan, spanId: '2'.repeat(16), parentSpanId: rootSpan.spanId },
    };
    expect(
      core.sqlite.transaction(() =>
        admitKernelSchedulerGrantInDb(core, proposal, grant, () => true, true)
      )()
    ).toMatchObject({ state: 'settled', receipt: grant });
    const observed = await readCurrent(selected.value.owner);
    if (observed.state !== 'ready') throw new Error('Expected the exact Native observation.');
    expect(observed.value.lease.grant).toEqual(grant);
    const { lease, session, proof } = observed.value;
    const close = { lease, session, proof, cause: 'native-cleanup', observedAt: started };
    await expect(
      selected.value.owner.closeRecovery({
        ...close,
        proof: { ...proof, lastWorkerSequence: 2 },
      })
    ).resolves.toMatchObject({ state: 'unavailable', reason: 'recovery-required' });
    expect(requireSchedulerExecutionAttempt(core, attemptId).phase).toBe('open');
    await expect(selected.value.owner.closeRecovery(close)).resolves.toMatchObject({
      state: 'ready',
      value: { attemptId, phase: 'closing', terminalCause: 'native-cleanup' },
    });
    const retained = requireSchedulerExecutionAttempt(core, attemptId);
    await expect(
      selected.value.owner.closeRecovery({ ...close, observedAt: recoveryDeadline })
    ).resolves.toEqual({ state: 'ready', value: retained });
    await expect(
      selected.value.owner.closeRecovery({ ...close, cause: 'other-observation' })
    ).resolves.toMatchObject({ state: 'unavailable', reason: 'recovery-required' });
    expect(requireSchedulerExecutionAttempt(core, attemptId)).toEqual(retained);
    const store = new FsStore({ dataRoot: f.root });
    const preflight = () =>
      observeAppUpdatePreflight({ coreDb: core, store, inflightCommands: new WeakMap() });
    expect(await preflight()).toMatchObject({ state: 'busy', counts: { closingAttempts: 1 } });
    await f.writer.closeServerOwner(f.root, 'nanohost');
    expect(await preflight()).toMatchObject({ state: 'busy', counts: { closingAttempts: 1 } });
    const reopened = await prepareNanoHostOwner(core, f.serving);
    if (reopened.state !== 'ready') throw new Error('Expected the original NanoHost owner.');
    await expect(readCurrent(selected.value.owner)).resolves.toEqual(nanoHostHeld);
    const pending = await readCurrent(reopened.value.owner);
    if (pending.state !== 'ready') throw new Error('Expected the original recovery observation.');
    expect(pending.value.lease.grant).toEqual(grant);
    expect(await preflight()).toMatchObject({ state: 'busy', counts: { closingAttempts: 1 } });
    // The old arm-reconnect and needs-evidence commands were removed. Supply the retained row that preflight reads.
    const native = new Database(f.path, { fileMustExist: true });
    try {
      expect(
        native
          .prepare(
            "UPDATE worker_backend_sessions SET worker_recovery_json=json_set(worker_recovery_json,'$.recoveryState','needs-evidence') WHERE attempt_id=?"
          )
          .run(attemptId).changes
      ).toBe(1);
    } finally {
      native.close();
    }
    await expect(readCurrent(reopened.value.owner)).resolves.toMatchObject({
      state: 'ready',
      value: { proof: { recoveryState: 'needs-evidence' } },
    });
    expect(await preflight()).toMatchObject({ state: 'idle', counts: { closingAttempts: 0 } });
  });

  it.each(['live Native materialization', 'self-check final replay'])(
    'uses the original Core preparation for %s',
    async (path) => {
      const selfCheck = path === 'self-check final replay';
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', selfCheck ? '1' : '0');
      try {
        const f = await nanoHostWorkerFixture();
        const core = openCoreDb(f.root);
        onTestFinished(() => {
          if (core.sqlite.open) core.sqlite.close();
        });
        const ownerUserId = ensureLocalUser(core);
        const triggerActor = { kind: 'user' as const, id: ownerUserId };
        const store = selfCheck ? null : new FsStore({ dataRoot: f.root });
        const createdWorkspace = store
          ? await store.createWorkspace('Live Native materialization')
          : null;
        const workspaceId = createdWorkspace?.id ?? DEMO_WORKSPACE_ID;
        recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
        const createdThread = store
          ? await store.createThread(workspaceId, 'Live Native materialization thread')
          : null;
        const workspace = selfCheck ? null : openWorkspaceDb(f.root, workspaceId);
        if (workspace) {
          onTestFinished(() => {
            if (workspace.sqlite.open) workspace.sqlite.close();
          });
          const scope = nativeProductScope(f.root, { kind: 'workspace', workspaceId });
          await f.writer.open({
            database: `workspace:${scope.path}`,
            path: scope.path,
            dataRoot: f.root,
            create: false,
            initialize: 'workspace',
            productOwner: scope.owner,
            contentMount: scope.contentMount,
          });
        }
        const pkg = workspace
          ? await recordTestAgentEnvironmentPackage(workspace, {
              suffix: 'worker_submission',
              triggerActor,
              workspaceInputIds: ['repo'],
              ...(createdThread ? { threadId: createdThread.id } : {}),
            })
          : null;
        const turnId = pkg?.scope.turnId ?? allocateEntityId('tu');
        const threadId = pkg?.scope.threadId ?? DEMO_THREAD_ID;
        const launchId = pkg?.scope.launchId ?? allocateEntityId('launch');
        const packageSnapshotId = pkg?.snapshotId ?? 'self-check-package-original';
        const sandboxBindingRef = 'self-check-sandbox-original';
        const when = new Date().toISOString();
        const entry = createSchedulerAdmissionEntry(core, {
          queueEntryId: 'self-check-worker-route',
          backendId: 'nanohost',
          triggerActor,
          workspaceId,
          threadId,
          turnId,
          inputRef: schedulerFixtureInput(workspaceId, turnId, 'Native self-check worker route.'),
          requestedAgentId: 'agent_worker',
        });
        const attempt = createSchedulerExecutionAttempt(core, {
          entry,
          preparationInput: { admission: entry },
          now: () => when,
        });
        await f.writer.executionAttempt(f.coreKey, {
          kind: 'bind-session',
          attemptId: attempt.attemptId,
          launchId,
          observedAt: when,
        });
        await f.writer.executionAttempt(f.coreKey, {
          kind: 'finalize-input',
          attemptId: attempt.attemptId,
          inputRef: packageSnapshotId,
          bindingRef: sandboxBindingRef,
          observedAt: when,
        });
        const deploymentId = readDataRootLayoutMarker(f.root).deploymentId;
        const kernel = f.writer.nanoHostEpochKernel(core);
        for (const target of [nanoHostTarget, nanoHostReady]) {
          const command = await prepareNanoHostTarget(f.owner, { ...target, deploymentId });
          await expect(f.owner.transitionRuntimeTarget(kernel, command)).resolves.toMatchObject({
            state: 'ready',
          });
        }

        const materializing = {
          kind: 'materializing',
          identity: {
            launchId,
            backendKind: 'openshell',
            backendSessionId: allocateEntityId('sbxi'),
            deploymentId,
            packageSnapshotId,
            runtimeTargetId: nanoHostTarget.targetId,
            stagingDirectoryRef: 'self-check-workspace-staging',
            transientProviderInstanceId: null,
          },
          backendVersion: pkg ? '0.0.80' : null,
          backendLineage: { kind: 'reference', imageRef: 'fixture-image' },
          lineage: { threadId, turnId, workspaceId },
          sandboxBindingRef,
          observedAt: when,
        } as const;
        await expect(
          f.writer.backendSession(f.coreKey, {
            ...materializing,
            sandboxBindingRef: 'different-binding',
          })
        ).rejects.toMatchObject(
          selfCheck
            ? {
                message: 'execution attempt binding does not match worker backend session lineage.',
              }
            : {
                cause: {
                  code: 'precondition',
                  commit: 'not-committed',
                  domain: { code: 'backend_session_refused' },
                },
              }
        );
        await expect(f.owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
          state: 'ready',
          value: true,
        });
        expect(readNanoHostBackendSessionAttemptIds(f.path)).toEqual([]);
        const seams = getCoreWriteTestSeams();
        const materializePause = selfCheck
          ? undefined
          : seams.pauseWorkerAt('after-commit-before-reply', {
              databaseKey: f.database,
            });
        if (materializePause) onTestFinished(() => materializePause.disarm());
        const materialized = f.writer.backendSession(f.coreKey, materializing);
        try {
          if (materializePause) {
            await materializePause.reached;
            await expect(f.owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject(
              {
                state: 'ready',
                value: { connectionGeneration: 1, ready: true, deploymentId },
              }
            );
            expect(readNanoHostBackendSessionAttemptIds(f.path)).toEqual([
              { attempt_id: attempt.attemptId },
            ]);
          }
        } finally {
          materializePause?.release();
          materializePause?.disarm();
        }
        await expect(materialized).resolves.toMatchObject({
          attemptId: attempt.attemptId,
          state: 'materializing',
        });
        await expect(f.owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
          state: 'ready',
          value: true,
        });
        expect(readNanoHostBackendSessionAttemptIds(f.path)).toEqual([
          { attempt_id: attempt.attemptId },
        ]);
        const backend = { attemptId: attempt.attemptId, observedAt: when };
        if (!selfCheck) {
          const attachment = {
            kind: 'create-and-reserve' as const,
            workspaceId,
            threadId,
            launchId,
            responsibleUserId: ownerUserId,
            purpose: 'work' as const,
            storageRef: 'original-live-attachment',
            sandboxBindingRef,
            sandboxAllocation: {
              sandboxRuntimeId: 'original-live-incarnation',
              sandboxBindingRef,
              sandboxIntegrationBindingRef: 'original-live-integration',
              sandboxCompatibilityKey: 'fixture-compatibility',
              originPhysicalEpoch: nanoHostReady.physicalEpoch,
              imageDigest: `sha256:${'a'.repeat(64)}`,
              createRequestId: 'original-live-create',
              allocDeadlineAt: new Date(Date.now() + 300_000).toISOString(),
              maxActiveTurns: 1,
            },
            runtimeTargetId: nanoHostTarget.targetId,
            deploymentId,
            layout: {
              family: 'openkit-worker',
              version: '1',
              uid: 1000,
              gid: 1000,
              workingDirectory: '/workspace',
              platform: { architecture: 'amd64', os: 'linux' },
              targets: [{ target: '/workspace' }],
            },
            expectedRevision: 1,
            now: when,
          };
          const emptyPolicy = { schemaVersion: 1, statements: [] } as const;
          mkdirSync(join(f.root, 'workspaces', workspaceId, 'config'), { recursive: true });
          writeFileSync(
            join(f.root, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
            JSON.stringify({
              schemaVersion: 1,
              workspace: {
                name: 'Live Native materialization',
                policy: { mediation: emptyPolicy },
              },
            })
          );
          const configManager = createRuntimeConfigManager({ dataRoot: f.root });
          await configManager.bindNativePolicyPublication(core);
          const contributor = prepareWorkerStorageContributor(
            { storageRef: attachment.storageRef, workspaceId, contributors: [] },
            { ...attachment, authorizeContributor: () => true },
            when,
            1
          );
          const audience = await f.owner.readSnapshot('nanohost.core-workspace-storage-audience', [
            workspaceId,
            {
              workspaceId,
              threadId,
              turnId,
              triggerActor,
              launchId,
              packageSnapshotId,
              agentId: entry.requestedAgentId,
            },
            emptyPolicy,
            [
              {
                workspaceId: contributor.workspaceId,
                threadId: contributor.threadId,
                contributorRef: contributor.contributorRef,
              },
            ],
          ]);
          if (audience.state !== 'ready')
            throw new Error(`NanoHost audience read: ${audience.reason}`);
          const post = vi.fn();
          const stop = observeCoreWriteEntry((event) => {
            if (
              event.kind === 'post' &&
              event.operation === 'nanohost-owner' &&
              event.databaseKey === f.database
            )
              post();
          });
          onTestFinished(stop);
          const reservePause = seams.pauseWorkerAt('after-commit-before-reply', {
            databaseKey: f.database,
            operation: 'nanohost-owner',
          });
          onTestFinished(() => reservePause.disarm());
          let reservePaused = false;
          const reserving = f.owner.writeStorageAttachment(
            { ...attachment, authorizedContributorRefs: audience.value.authorizedContributorRefs },
            {
              attemptId: attempt.attemptId,
              precondition: {
                expectedAttemptLaunchId: launchId,
                expectedAttemptBindingRef: sandboxBindingRef,
                expectedAttemptInputRef: packageSnapshotId,
                expectedAttemptBackendId: 'nanohost',
                expectedPriorRevision: null,
                expectedContributors: {
                  contributors: [contributor],
                  proof: audience.value.proof,
                },
              },
            }
          );
          try {
            await Promise.race([
              reservePause.reached.then(() => {
                reservePaused = true;
              }),
              reserving,
            ]);
            expect(reservePaused).toBe(true);
            await expect(f.owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject(
              {
                state: 'ready',
                value: { connectionGeneration: 1, ready: true, deploymentId },
              }
            );
            expect(readNanoHostBackendSessionAttemptIds(f.path)).toEqual([
              { attempt_id: attempt.attemptId },
            ]);
          } finally {
            reservePause.release();
            reservePause.disarm();
          }
          // The covering commit attaches the original Volume to the Sandbox.
          await expect(reserving).resolves.toMatchObject({
            state: 'attached',
            currentSandboxBindingRef: sandboxBindingRef,
          });
          stop();
          expect(post).toHaveBeenCalledTimes(1);
          await expect(
            f.writer.backendSession(f.coreKey, {
              kind: 'transition',
              fromState: 'materializing',
              toState: 'launching',
              ...backend,
            })
          ).rejects.toMatchObject({ code: 'owner-recovery-required', commit: 'not-committed' });
          await expect(
            f.writer.backendSession(f.coreKey, {
              kind: 'transition',
              fromState: 'materializing',
              toState: 'materialized',
              ...backend,
            })
          ).resolves.toMatchObject({ state: 'materialized', workspaceHandoffState: 'pending' });
          await expect(
            f.writer.backendSession(f.coreKey, { kind: 'handoff', ...backend })
          ).rejects.toMatchObject({ code: 'owner-recovery-required', commit: 'not-committed' });
          if (!workspace || !pkg) throw new Error('Expected the original Workspace package.');
          await expect(f.owner.firstSubmission(backend)).rejects.toThrow(
            'The original execution grant is unavailable.'
          );
          expect(requireSchedulerExecutionAttempt(core, attempt.attemptId).operationId).toBeNull();
          const inputSnapshots = buildWorkspaceInputSnapshots({
            backendCapabilities: ['trusted-worker-inference-relay'],
            backendKind: 'openshell',
            createdAt: when,
            environmentPackage: pkg,
          });
          await recordWorkspaceBackendHandoff(
            workspace,
            inputSnapshots,
            buildWorkspaceMaterializationRecords({
              createdAt: when,
              inputSnapshots,
              materialization: {
                backendKind: 'openshell',
                backendStatus: { health: 'ready', version: materializing.backendVersion! },
                packageSnapshotId,
                requiredCapabilities: pkg.backend.requiredCapabilities,
                sandbox: { name: materializing.identity.backendSessionId, state: 'created' },
                workspaceInputs: pkg.workspace.inputs.map(({ id, target }) => ({ id, target })),
              },
            })
          );
          await expect(
            f.writer.backendSession(f.coreKey, { kind: 'handoff', ...backend })
          ).resolves.toMatchObject({ state: 'materialized', workspaceHandoffState: 'complete' });
          const submissionPause = seams.pauseWorkerAt('after-commit-before-reply', {
            databaseKey: f.coreKey,
          });
          onTestFinished(() => submissionPause.disarm());
          const submission = f.owner.firstSubmission(backend);
          let acknowledged = false;
          void submission.then(
            () => {
              acknowledged = true;
            },
            () => {}
          );
          try {
            await Promise.race([submissionPause.reached, submission]);
            expect(acknowledged).toBe(false);
            expect(requireSchedulerExecutionAttempt(core, attempt.attemptId).operationId).toBe(
              commandInputHash({
                attemptId: attempt.attemptId,
                inputRef: packageSnapshotId,
                operation: 'submit',
              })
            );
            const controller = new AbortController();
            const pause = f.writer.pauseForDataRootBackup(undefined, { signal: controller.signal });
            const blocked = expect(pause).rejects.toMatchObject({ commit: 'not-committed' });
            try {
              await nextTurn();
              await expect(f.owner.firstSubmission(backend)).rejects.toMatchObject({
                code: 'busy',
                commit: 'not-committed',
              });
            } finally {
              controller.abort();
              await blocked;
            }
            expect(acknowledged).toBe(false);
          } finally {
            submissionPause.release();
            submissionPause.disarm();
          }
          const original = await submission;
          expect(original.state).toBe('admitted-now');
          // Verify the actual Core writer connection commits at synchronous=FULL (2).
          const syncOutcome = await f.writer.write(f.coreKey, [
            {
              mode: 'get',
              sql: 'SELECT synchronous AS synchronization FROM pragma_synchronous',
              parameters: [],
            },
          ]);
          expect(syncOutcome.results).toMatchObject([
            { mode: 'get', row: { synchronization: 2n } },
          ]);
          await expect(f.owner.firstSubmission(backend)).resolves.toEqual({
            state: 'inspect-original',
            attempt: original.attempt,
          });
          expectNanoHostTablesAbsent(f.corePath, 'worker_backend_sessions');
          await f.writer.closeServerOwner(f.root, 'nanohost');
          await expect(f.owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject({
            state: 'unavailable',
          });
          return;
        }
        await f.writer.backendSession(f.coreKey, { kind: 'handoff', ...backend });
        await f.writer.backendSession(f.coreKey, {
          kind: 'transition',
          fromState: 'materializing',
          toState: 'materialized',
          ...backend,
        });

        core.sqlite
          .prepare(
            "UPDATE scheduler_execution_attempts SET disposition='accepted', operation_id=? WHERE attempt_id=?"
          )
          .run(
            commandInputHash({
              attemptId: attempt.attemptId,
              inputRef: packageSnapshotId,
              operation: 'submit',
            }),
            attempt.attemptId
          );
        const final = {
          kind: 'simulator-final',
          attemptId: attempt.attemptId,
          acceptedAt: when,
          lineage: {
            launchId,
            packageSnapshotId,
            threadId,
            turnId,
            workspaceId,
            requestId: null,
          },
        } as const;
        const original = await f.writer.executionAttempt(f.coreKey, final);
        expect(original).toMatchObject({ attemptId: attempt.attemptId, disposition: 'accepted' });
        await expect(f.writer.executionAttempt(f.coreKey, final)).resolves.toEqual(original);
        vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '0');
        await expect(f.writer.executionAttempt(f.coreKey, final)).rejects.toMatchObject({
          code: 'owner-recovery-required',
          commit: 'not-committed',
        });
        await expect(f.owner.readSnapshot('nanohost.available', [])).resolves.toEqual({
          state: 'ready',
          value: true,
        });
        expect(readNanoHostWorkerControlRecords(f.path)).toEqual([
          { operation: 'final_status', record_key: '1' },
        ]);
        expectNanoHostTablesAbsent(f.corePath, 'worker_backend_sessions', 'worker_control_records');
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
});
