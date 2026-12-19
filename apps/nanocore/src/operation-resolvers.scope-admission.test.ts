import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_DEFINITIONS, type OperationDefinition } from '@openkit/app-api-schemas';
import { describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { createBetterAuth } from './auth/better-auth.js';
import type { Actor } from './auth/identity.js';
import { authorizeWorkspace } from './auth/operation-authorizer.js';
import { refuseScope } from './bootstrap/readiness.js';
import { projectOperationError } from './operation-error.js';
import { admitOperation } from './operation-resolvers.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from './runtime/execution-attempt-records.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceReadDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { retainPreparedTestNanoHostSubmission } from './test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { createTestStore, deleteTestAuthSession, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

describe('credential-current operation admission', () => {
  it('classifies a deleted AuthSession at repeated admission as unauthenticated', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'resolver-session-currentness-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Session currentness');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
    const auth = createBetterAuth(coreDb, { env: {} });
    const session = await (await auth.$context).internalAdapter.createSession(ownerUserId);
    const actor: Actor = {
      kind: 'session',
      userId: ownerUserId,
      sessionId: session!.id,
    };
    const admit = () =>
      admitOperation(
        OPERATION_DEFINITIONS['workspace.list'],
        {},
        { kind: 'public', actor },
        { coreDb, store, dataRoot }
      );
    try {
      const initial = await admit();
      initial.release?.();
      deleteTestAuthSession(coreDb, session!.id);
      await expect(admit()).rejects.toMatchObject({
        code: 'core.auth.unauthenticated',
        message: 'Authentication required.',
        status: 401,
      });
    } finally {
      await disposeTestStore(dataRoot, coreDb);
    }
  });
});

describe('quarantined Workspace native admission', () => {
  it('diagnoses only an eligible viewer and preserves the outsider response before history reads', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'resolver-scope-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const outsider = await createBetterAuth(coreDb, {
      openKitConfig: { auth: { signup: { enabled: true } } },
      env: {},
    }).api.signUpEmail({
      body: {
        email: ['outside-viewer', 'example.invalid'].join('@'),
        name: 'Outside viewer',
        password: randomUUID(),
      },
    });
    const outsiderId = outsider.user.id;
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Unreadable authority');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
    const thread = await store.createThread(workspace.id, 'Do not disclose this history');
    const history = openWorkspaceReadDb(dataRoot, workspace.id);
    // Thread admission has no Worker execution. Observe the original Thread, not unrelated Workspace work.
    const readOriginalHistory = () =>
      history.sqlite
        .prepare(`SELECT count(DISTINCT e.id) AS executions,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.transcript' THEN 1 END) AS transcript,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.capture' THEN 1 END) AS capture,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.publication' THEN 1 END) AS publication
      FROM control_executions e LEFT JOIN control_execution_steps s ON s.execution_id=e.id
      WHERE e.work_id IN (SELECT id FROM control_turns WHERE json_extract(record_json,'$.threadId')=?)`)
        .get(thread.id);
    const noHistory = { executions: 0, transcript: 0, capture: 0, publication: 0 };
    const invoke = async (userId: string) => {
      expect(readOriginalHistory()).toEqual(noHistory);
      try {
        return await admitOperation(
          OPERATION_DEFINITIONS['thread.read'],
          { workspaceId: workspace.id, threadId: thread.id },
          { kind: 'public', actor: { kind: 'session', userId } },
          { coreDb, store, dataRoot }
        );
      } finally {
        expect(readOriginalHistory()).toEqual(noHistory);
      }
    };
    const refusal = async (userId: string) => {
      try {
        (await invoke(userId)).release?.();
        throw new Error('Expected classified refusal.');
      } catch (error) {
        const projected = projectOperationError(error);
        if (!projected) throw error;
        return JSON.stringify(projected);
      }
    };
    try {
      (await invoke(ownerUserId)).release?.();
      const outsiderBefore = await refusal(outsiderId);
      expect(JSON.parse(outsiderBefore!)).toEqual({
        code: 'workspace_access_denied',
        message: 'Workspace access denied.',
        status: 403,
      });
      const reads = vi.spyOn(store, 'getThread');
      refuseScope(dataRoot, { scope: 'workspace', id: workspace.id, check: 'database' });
      const ownerFailure = JSON.parse((await refusal(ownerUserId))!);
      expect(ownerFailure).toMatchObject({ code: 'recovery_required', status: 409 });
      expect(ownerFailure.message).not.toContain(thread.name);
      expect(await refusal(outsiderId)).toBe(outsiderBefore);
      expect(reads).not.toHaveBeenCalled();
      const frozen = await getControlStoreWorkerClient().tryFreezeWorkspace(
        dataRoot,
        workspace.id,
        () => []
      );
      expect(frozen.status).toBe('frozen');
      if (frozen.status !== 'frozen') throw new Error('Expected real target capture exclusion.');
      try {
        expect(JSON.parse((await refusal(ownerUserId))!)).toEqual(ownerFailure);
        expect(await refusal(outsiderId)).toBe(outsiderBefore);
        expect(reads).not.toHaveBeenCalled();
        expect(
          getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)
        ).toBe(true);
      } finally {
        frozen.release();
      }
      reads.mockRestore();
    } finally {
      history.sqlite.close();
      await disposeTestStore(dataRoot, coreDb);
    }
  });
});

describe('administrator attempt-abandonment scoped admission', () => {
  it('derives Workspace admission from the original attempt and applies the mutation freeze', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'attempt-abandon-admission-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Attempt abandonment admission');
    const thread = await store.createThread(workspace.id, 'Original worker Thread');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
    const turnId = testEntityId('tu', 'attempt-abandonment-admission');
    const triggerActor = { kind: 'user' as const, id: ownerUserId };
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue-attempt-admission-${randomUUID()}`,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId,
      inputRef: schedulerFixtureInput(workspace.id, turnId, 'Original worker input.'),
      triggerActor,
      requestedAgentId: 'agent_codex_host',
    });
    const attempt = createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: {} });
    bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId: attempt.attemptId,
      launchId: testEntityId('launch', 'attempt-abandonment-admission'),
    });
    finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId: attempt.attemptId,
      inputRef: 'attempt-abandonment-package',
      bindingRef: 'attempt-abandonment-binding',
    });
    retainPreparedTestNanoHostSubmission(coreDb, {
      admission: entry,
      attemptId: attempt.attemptId,
      targetId: `test-target-${turnId}`,
      generation: '1',
      observedAt: new Date().toISOString(),
    });
    const outsider = await createBetterAuth(coreDb, {
      openKitConfig: { auth: { signup: { enabled: true } } },
      env: {},
    }).api.signUpEmail({
      body: {
        name: 'Other Workspace owner',
        email: 'other-abandon-owner@example.test',
        password: randomUUID(),
      },
    });
    const otherWorkspace = await store.createWorkspace('Other Workspace');
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: otherWorkspace.id,
      ownerUserId: outsider.user.id,
    });
    const outsiderActor = { kind: 'session' as const, userId: outsider.user.id };
    const history = openWorkspaceReadDb(dataRoot, workspace.id);
    // The original Core submission precedes the first Workspace Worker intent in this admission branch.
    const readOriginalHistory = () =>
      history.sqlite
        .prepare(`SELECT count(DISTINCT e.id) AS executions,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.transcript' THEN 1 END) AS transcript,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.capture' THEN 1 END) AS capture,
      count(CASE WHEN json_extract(s.invocation_json,'$.carriage.operation')='worker.collect.publication' THEN 1 END) AS publication
      FROM control_executions e LEFT JOIN control_execution_steps s ON s.execution_id=e.id
      WHERE e.work_id=?`)
        .get(turnId);
    const noHistory = { executions: 0, transcript: 0, capture: 0, publication: 0 };
    expect(readOriginalHistory()).toEqual(noHistory);
    // A real session is credential-eligible but has no deployment.recover Policy on this Workspace.
    expect(
      authorizeWorkspace(coreDb, outsiderActor, workspace.id, {
        policyOperation: 'deployment.recover',
        mutating: true,
      })
    ).toBeNull();
    try {
      const definition = (OPERATION_DEFINITIONS as Record<string, OperationDefinition | undefined>)[
        'administration.attempt-abandon'
      ];
      expect(definition).toBeDefined();
      if (!definition) throw new Error('Missing administrator attempt-abandonment definition.');
      const token = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const invoke = async (
        actor: Actor = {
          kind: 'token',
          userId: ownerUserId,
          tokenId: token.record.tokenId,
          tokenScope: 'server-admin',
          tokenWorkspaceIds: [],
        }
      ) => {
        expect(readOriginalHistory()).toEqual(noHistory);
        try {
          return await admitOperation(
            definition,
            {
              attemptId: attempt.attemptId,
              expectedRevision: 1,
              scopes: [{ scopeRef: `workspace:${workspace.id}`, missingHandoffRefs: [] }],
            },
            {
              kind: 'public',
              actor,
            },
            { coreDb, store, dataRoot }
          );
        } finally {
          expect(readOriginalHistory()).toEqual(noHistory);
        }
      };
      const admitted = await invoke();
      expect(admitted.context.scope).toMatchObject({
        kind: 'workspace',
        workspaceId: workspace.id,
      });
      admitted.release?.();
      await expect(invoke(outsiderActor)).rejects.toMatchObject({
        code: 'workspace_access_denied',
        status: 403,
      });

      const frozen = await getControlStoreWorkerClient().tryFreezeWorkspace(
        dataRoot,
        workspace.id,
        () => []
      );
      expect(frozen.status).toBe('frozen');
      if (frozen.status !== 'frozen') throw new Error('Expected real mutation freeze.');
      try {
        await expect(invoke()).rejects.toMatchObject({ code: 'workspace_frozen', status: 409 });
      } finally {
        frozen.release();
      }
    } finally {
      history.sqlite.close();
      await disposeTestStore(dataRoot, coreDb);
    }
  });
});
