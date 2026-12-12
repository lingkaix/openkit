import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESOURCE_POLICY_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import {
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { FsStore } from '../lib/store.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createResourcePolicyOperationImplementations } from './resource-policy-operations.js';
import {
  applyResourcePolicyRequest,
  checkResourcePolicyCommandIntent,
  raiseResourcePolicyRequest,
} from './resource-policy-requests.js';
import { evaluatePolicyKernel } from './workspace-access.js';

/** Creates real configuration and Pending Request storage; no model, provider or external effect is used. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'resource-policy-request-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Resource policy');
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: workspace.id,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
  });
  const thread = await store.createThread(workspace.id, 'Access request');
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(workspaceDb);
  const actor = { kind: 'local' as const, userId: FIXTURE_LOCAL_USER_ID };
  const manager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({ dataRoot }),
  });
  const configPath = join(dataRoot, 'workspaces', workspace.id, 'config', 'workspace.jsonc');
  mkdirSync(join(dataRoot, 'workspaces', workspace.id, 'config'), { recursive: true });
  writeFileSync(
    configPath,
    '{\n // Preserve this authored sibling.\n "schemaVersion": 1, "workspace": { "name": "Resource policy" }, "futureOptional": true\n}\n'
  );
  const files = new RuntimeConfigFileService({
    dataRoot,
    workspaceIds: [workspace.id],
    userId: actor.userId,
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const dependencies = { coreDb, store, workspaceDb, manager, files };
  const resource = { family: 'thread' as const, id: thread.id };
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const boundary = {
    id: 'managed-thread',
    kind: 'managed-boundary' as const,
    author: { kind: 'human' as const, id: actor.userId },
    authority: { kind: 'human' as const, userId: actor.userId },
    authoredAt: '2026-10-19T00:00:00.000Z',
    state: 'active' as const,
    scope: {
      subjects: [],
      actions: [],
      resources: [
        { kind: 'container' as const, container: { owner, kind: 'thread', id: thread.id } },
      ],
    },
    lifetime: { anchor: { owner, kind: 'workspace', id: workspace.id } },
  };
  const replacement: PolicyDocumentV1 = { schemaVersion: 1, statements: [boundary] };
  const raise = async (
    change = {
      resource: resource,
      replacement,
      expectedRevision: files.readFile(`workspaces/${workspace.id}/workspace.jsonc`).file.revision!,
    }
  ) => {
    const turn = await store.createTurn(workspace.id, thread.id, 'Request access', {
      kind: 'user',
      id: actor.userId,
    });
    return raiseResourcePolicyRequest(
      dependencies,
      {
        requestId: randomUUID(),
        workspaceId: workspace.id,
        threadId: thread.id,
        raisingTurnId: turn.id,
        requestItemId: allocateEntityId('it'),
        requesterKind: 'person',
        responsibleUserId: actor.userId,
        now: new Date().toISOString(),
      },
      change,
      { kind: 'public', actor }
    );
  };
  return {
    ...dependencies,
    actor,
    workspace,
    thread,
    configPath,
    replacement,
    resource,
    boundary,
    raise,
    close: async () => {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

describe('resource Policy Pending Request commands', () => {
  it.each([1, 16])(
    'deduplicates public resource Policy requests before publication and the bound with %i pending',
    async (pendingCount) => {
      const f = await fixture();
      try {
        const handlers = createResourcePolicyOperationImplementations({
          coreDb: f.coreDb,
          store: f.store,
          runtimeConfigOperations: { manager: f.manager, filesForActor: () => f.files },
          repositoryWorkspaceDb: (workspaceId) => openWorkspaceDb(f.coreDb.dataRoot, workspaceId),
        });
        const context: AdmittedOperationContext = {
          kind: 'public',
          actor: f.actor,
          actorRef: { kind: 'user', id: f.actor.userId },
          scope: { kind: 'workspace', workspaceId: f.workspace.id },
        };
        const inputs: Parameters<(typeof handlers)['workspace.resource-access-request']>[0][] = [];
        const requests: Awaited<
          ReturnType<(typeof handlers)['workspace.resource-access-request']>
        >[] = [];
        const configBefore = readFileSync(f.configPath, 'utf8');
        const revision = f.files.readFile(`workspaces/${f.workspace.id}/workspace.jsonc`).file
          .revision;
        for (let index = 0; index <= pendingCount; index += 1) {
          const target = await f.store.createThread(f.workspace.id, `Requested target ${index}`);
          const input: Parameters<(typeof handlers)['workspace.resource-access-request']>[0] = {
            workspaceId: f.workspace.id,
            threadId: f.thread.id,
            requestId: randomUUID(),
            change: {
              resource: { family: 'thread', id: target.id },
              replacement: {
                schemaVersion: 1,
                statements: [
                  {
                    ...f.boundary,
                    scope: {
                      ...f.boundary.scope,
                      resources: [
                        {
                          kind: 'container',
                          container: {
                            owner: { kind: 'workspace', workspaceId: f.workspace.id },
                            kind: 'thread',
                            id: target.id,
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          };
          inputs.push(input);
          if (index < pendingCount) {
            const request = await handlers['workspace.resource-access-request'](input, context);
            expect(request).toMatchObject({
              status: 'pending',
              change: { expectedRevision: revision },
            });
            requests.push(request);
          }
        }
        const beforeTurns = f.store.listThreadTurns(f.workspace.id, f.thread.id);
        const beforeItems = f.store.listThreadItems(f.workspace.id, f.thread.id);
        const beforeApprovals = requests.map((request) => f.store.getApproval(request.id!));
        expect(beforeTurns).toHaveLength(pendingCount);
        expect(beforeItems).toHaveLength(pendingCount);
        const repeatId = randomUUID();
        await expect
          .soft(
            handlers['workspace.resource-access-request'](
              { ...inputs[0]!, requestId: repeatId },
              context
            )
          )
          .resolves.toEqual(requests[0]);
        expect.soft(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toEqual(beforeTurns);
        expect.soft(f.store.listThreadItems(f.workspace.id, f.thread.id)).toEqual(beforeItems);
        expect(requests.map((request) => f.store.getApproval(request.id!))).toEqual(
          beforeApprovals
        );
        expect(() => f.store.getApproval(repeatId)).toThrow(/not found/i);
        const beforeDistinctTurns = f.store.listThreadTurns(f.workspace.id, f.thread.id);
        const beforeDistinctItems = f.store.listThreadItems(f.workspace.id, f.thread.id);
        const distinctInput = inputs[pendingCount]!;
        if (pendingCount === 16) {
          await expect(
            handlers['workspace.resource-access-request'](distinctInput, context)
          ).rejects.toMatchObject({ code: 'request_limit_reached', status: 409 });
          expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toEqual(beforeDistinctTurns);
          expect(f.store.listThreadItems(f.workspace.id, f.thread.id)).toEqual(beforeDistinctItems);
          expect(() => f.store.getApproval(distinctInput.requestId)).toThrow(/not found/i);
        } else {
          const distinct = await handlers['workspace.resource-access-request'](
            distinctInput,
            context
          );
          expect(distinct.status).toBe('pending');
          expect(distinct.id).not.toBe(requests[0]!.id);
          expect(f.store.getApproval(distinct.id!).status).toBe('pending');
          expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toHaveLength(
            beforeDistinctTurns.length + 1
          );
          expect(f.store.listThreadItems(f.workspace.id, f.thread.id)).toHaveLength(
            beforeDistinctItems.length + 1
          );
        }
        expect(readFileSync(f.configPath, 'utf8')).toBe(configBefore);
        expect(f.files.readFile(`workspaces/${f.workspace.id}/workspace.jsonc`).file.revision).toBe(
          revision
        );
      } finally {
        await f.close();
      }
    }
  );

  it('rolls back failed native Item publication and keeps retained missing lineage inspect-only', async () => {
    const f = await fixture();
    try {
      const turn = await f.store.createTurn(
        f.workspace.id,
        f.thread.id,
        'Request resource Policy',
        {
          kind: 'user',
          id: f.actor.userId,
        }
      );
      const input = {
        requestId: randomUUID(),
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        raisingTurnId: turn.id,
        requestItemId: allocateEntityId('it'),
        requesterKind: 'person' as const,
        responsibleUserId: f.actor.userId,
        now: new Date().toISOString(),
      };
      const change = {
        resource: f.resource,
        replacement: f.replacement,
        expectedRevision: f.files.readFile(`workspaces/${f.workspace.id}/workspace.jsonc`).file
          .revision!,
      };
      await shutdownControlStoreWorkerClient();
      f.workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_request_item BEFORE INSERT ON control_product_entries
        WHEN NEW.kind = 'item' BEGIN SELECT RAISE(ABORT, 'Item publication failed'); END`);
      const before = readFileSync(f.configPath, 'utf8');
      await expect(
        raiseResourcePolicyRequest(f, input, change, { kind: 'public', actor: f.actor })
      ).rejects.toThrow('Control database writer operation failed.');
      expect(f.workspaceDb.sqlite.prepare('SELECT request_id FROM pending_requests').all()).toEqual(
        []
      );
      expect(f.store.listThreadItems(f.workspace.id, f.thread.id)).toEqual([]);
      expect(readFileSync(f.configPath, 'utf8')).toBe(before);
      await shutdownControlStoreWorkerClient();
      f.workspaceDb.sqlite.exec('DROP TRIGGER refuse_request_item');
      await raiseResourcePolicyRequest(f, input, change, { kind: 'public', actor: f.actor });
      await shutdownControlStoreWorkerClient();
      // A retained partial tuple is inspect-only; retry cannot reconstruct its lost request Item.
      expect(
        f.workspaceDb.sqlite
          .prepare("DELETE FROM control_product_entries WHERE kind = 'item' AND id = ?")
          .run(input.requestItemId).changes
      ).toBe(1);
      await expect(
        raiseResourcePolicyRequest(f, input, change, { kind: 'public', actor: f.actor })
      ).rejects.toThrow('contradictory');
      expect(readFileSync(f.configPath, 'utf8')).toBe(before);
      expect(f.store.listThreadItems(f.workspace.id, f.thread.id)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('captures unavailable caller-selected targets without resolving or disclosing their metadata', async () => {
    const f = await fixture();
    try {
      const missing = { family: 'thread' as const, id: allocateEntityId('th') };
      const record = await f.raise({
        resource: missing,
        replacement: {
          ...f.replacement,
          statements: [
            {
              ...f.boundary,
              scope: {
                ...f.boundary.scope,
                resources: [
                  {
                    ...f.boundary.scope.resources[0],
                    container: { ...f.boundary.scope.resources[0].container, id: missing.id },
                  },
                ],
              },
            },
          ],
        },
        expectedRevision: 'caller-selected-revision',
      });
      expect(record.state).toBe('pending');
      expect(record.governedIntent).toEqual({
        operation: 'workspace.resource-access-change',
        origin: { kind: 'public', actor: f.actor },
        change: {
          resource: missing,
          replacement: {
            ...f.replacement,
            statements: [
              {
                ...f.boundary,
                scope: {
                  ...f.boundary.scope,
                  resources: [
                    {
                      ...f.boundary.scope.resources[0],
                      container: { ...f.boundary.scope.resources[0].container, id: missing.id },
                    },
                  ],
                },
              },
            ],
          },
          expectedRevision: 'caller-selected-revision',
        },
      });
      expect(parse(readFileSync(f.configPath, 'utf8')).workspace.policy).toBeUndefined();
      expect(() => checkResourcePolicyCommandIntent(f, record, f.actor)).toThrow(
        'resource is unavailable'
      );
    } finally {
      await f.close();
    }
  });

  it('requires confirmed apply and preserves the empty boundary when its author loses authority', async () => {
    const f = await fixture();
    try {
      expect(
        WorkspaceConfigSchema.safeParse(parse(readFileSync(f.configPath, 'utf8'))).success
      ).toBe(true);
      const record = await f.raise();
      const input = {
        requestId: record.requestId,
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        actor: f.actor,
        confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
      };
      await expect(applyResourcePolicyRequest(f, input)).rejects.toThrow('unused approval');
      checkResourcePolicyCommandIntent(f, record, f.actor);
      expect(() => checkResourcePolicyCommandIntent(f, record, null)).toThrow(
        'deciding credential is no longer current'
      );
      await f.store.applyPendingRequestCommand(f.workspace.id, {
        action: 'grant-command',
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        requestId: record.requestId,
        actor: { kind: 'user', id: f.actor.userId },
        now: new Date().toISOString(),
        decisionContext: f.actor,
      });
      await expect(applyResourcePolicyRequest(f, { ...input, confirmation: '' })).rejects.toThrow(
        'unused approval'
      );
      const result = await applyResourcePolicyRequest(f, input);
      expect(result.saved.file.revision).not.toBeNull();
      const saved = readFileSync(f.configPath, 'utf8');
      expect(saved).toContain('// Preserve this authored sibling.');
      expect(parse(saved)).toMatchObject({
        workspace: {
          policy: {
            mediation: {
              schemaVersion: 1,
              statements: [
                expect.objectContaining({ ...f.boundary, authoredAt: expect.any(String) }),
              ],
            },
          },
        },
        futureOptional: true,
      });
      await expect(applyResourcePolicyRequest(f, input)).rejects.toThrow('unused approval');
      const loaded = f.manager
        .current()
        .workspaceConfigs.find((entry) => entry.workspaceId === f.workspace.id)?.config.workspace
        .policy?.mediation;
      expect(loaded?.statements).toHaveLength(1);
      const admission = { coreDb: f.coreDb, workspaceId: f.workspace.id, policy: loaded };
      expect(readCurrentWorkspacePolicy(admission)).toEqual(loaded);
      expect(
        f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.actor.userId))()
      ).toMatchObject({ changed: true, user: { userId: f.actor.userId, status: 'disabled' } });
      expect(() => readCurrentWorkspacePolicy(admission)).toThrow();
      expect(readFileSync(f.configPath, 'utf8')).toBe(saved);
      expect(
        f.manager.current().workspaceConfigs.find((entry) => entry.workspaceId === f.workspace.id)
          ?.config.workspace.policy?.mediation
      ).toBe(loaded);
      expect(loaded?.statements).toEqual([
        expect.objectContaining({ kind: 'managed-boundary', scope: f.boundary.scope }),
      ]);
    } finally {
      await f.close();
    }
  });

  it('joins confirmed apply and loaded Kernel authority through the final grant revocation', async () => {
    const f = await fixture();
    try {
      // The control Thread keeps its write rights while the separate target becomes read-only.
      const controlThread = await f.store.createThread(f.workspace.id, 'Policy control');
      const handlers = createResourcePolicyOperationImplementations({
        coreDb: f.coreDb,
        store: f.store,
        runtimeConfigOperations: { manager: f.manager, filesForActor: () => f.files },
        repositoryWorkspaceDb: (workspaceId) => openWorkspaceDb(f.coreDb.dataRoot, workspaceId),
      });
      const context: AdmittedOperationContext = {
        kind: 'public',
        actor: { kind: 'session', userId: f.actor.userId },
        actorRef: { kind: 'user', id: f.actor.userId },
        scope: { kind: 'workspace', workspaceId: f.workspace.id },
      };
      expect(isCurrentDeploymentAdministrator(f.coreDb, context.actor)).toBe(false);
      const proposedAuthor = allocateEntityId('usr');
      const proposedBoundary = {
        ...f.boundary,
        author: { kind: 'human' as const, id: proposedAuthor },
        authority: { kind: 'human' as const, userId: proposedAuthor },
      };
      const permission = {
        ...proposedBoundary,
        kind: 'permission' as const,
        id: 'thread-read',
        scope: {
          subjects: [{ kind: 'human' as const, id: f.actor.userId }],
          actions: ['thread.read'],
          resources: f.boundary.scope.resources,
        },
        effect: 'allow' as const,
        grant: { kind: 'ordinary' as const },
      };
      const proposed = { schemaVersion: 1 as const, statements: [proposedBoundary, permission] };
      const loadedPolicy = () => {
        const loaded = f.manager
          .current()
          .workspaceConfigs.find((entry) => entry.workspaceId === f.workspace.id)?.config.workspace
          .policy?.mediation;
        expect(loaded).toBeDefined();
        return loaded!;
      };
      const decide = () =>
        evaluatePolicyKernel({
          thread: {
            workspaceId: f.workspace.id,
            policy: loadedPolicy(),
            actor: { kind: 'user', userId: f.actor.userId },
            administrator: false,
            visibility: 'workspace',
            resource: f.resource,
            operation: 'thread.read',
          },
        });
      expect(
        f.manager.current().workspaceConfigs.find((entry) => entry.workspaceId === f.workspace.id)
      ).toBeUndefined();
      const input = {
        workspaceId: f.workspace.id,
        threadId: controlThread.id,
        requestId: randomUUID(),
        change: { resource: f.resource, replacement: proposed },
      };
      const request = await handlers['workspace.resource-access-request'](input, context);
      expect(
        RESOURCE_POLICY_OPERATION_DEFINITIONS[
          'workspace.resource-access-request'
        ].outputSchema.safeParse(request).success
      ).toBe(true);
      expect(request.status).toBe('pending');
      expect(request.change.expectedRevision).toBe(
        f.files.readFile(`workspaces/${f.workspace.id}/workspace.jsonc`).file.revision
      );
      expect((await handlers['workspace.resource-access-request'](input, context)).id).toBe(
        request.id
      );
      expect(parse(readFileSync(f.configPath, 'utf8')).workspace.policy).toBeUndefined();
      await f.store.applyPendingRequestCommand(f.workspace.id, {
        action: 'grant-command',
        workspaceId: f.workspace.id,
        threadId: controlThread.id,
        requestId: request.id!,
        actor: { kind: 'user', id: f.actor.userId },
        now: new Date().toISOString(),
        decisionContext: context.actor,
      });
      const applyStartedAt = Date.now();
      const result = await handlers['workspace.resource-access-apply'](
        {
          workspaceId: f.workspace.id,
          threadId: controlThread.id,
          approvalRequestId: request.id!,
          confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
        },
        context
      );
      expect(
        RESOURCE_POLICY_OPERATION_DEFINITIONS[
          'workspace.resource-access-apply'
        ].outputSchema.safeParse(result).success
      ).toBe(true);
      expect(result.reloadStatus).toBe('applied');
      const loaded = loadedPolicy();
      expect(parse(readFileSync(f.configPath, 'utf8')).workspace.policy.mediation).toEqual(loaded);
      expect(loaded.statements).toHaveLength(2);
      for (const statement of loaded.statements) {
        expect(statement.author).toEqual({ kind: 'human', id: f.actor.userId });
        expect(statement.authority).toEqual({ kind: 'human', userId: f.actor.userId });
        expect(Date.parse(statement.authoredAt)).toBeGreaterThanOrEqual(applyStartedAt);
        expect(Date.parse(statement.authoredAt)).toBeLessThanOrEqual(Date.now());
        expect(statement.scope).toEqual(
          proposed.statements.find((candidate) => candidate.id === statement.id)?.scope
        );
        expect(statement.lifetime).toEqual(f.boundary.lifetime);
      }
      expect(decide().effect).toBe('allow');
      const revoke = await handlers['workspace.resource-access-request'](
        {
          ...input,
          requestId: randomUUID(),
          change: {
            resource: f.resource,
            replacement: {
              schemaVersion: 1,
              statements: loaded.statements.filter(
                (statement) => statement.kind === 'managed-boundary'
              ),
            },
          },
        },
        context
      );
      expect(loadedPolicy()).toBe(loaded);
      expect(decide().effect).toBe('allow');
      await f.store.applyPendingRequestCommand(f.workspace.id, {
        action: 'grant-command',
        workspaceId: f.workspace.id,
        threadId: controlThread.id,
        requestId: revoke.id!,
        actor: { kind: 'user', id: f.actor.userId },
        now: new Date().toISOString(),
        decisionContext: context.actor,
      });
      const revoked = await handlers['workspace.resource-access-apply'](
        {
          workspaceId: f.workspace.id,
          threadId: controlThread.id,
          approvalRequestId: revoke.id!,
          confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
        },
        context
      );
      expect(revoked.reloadStatus).toBe('applied');
      expect(loadedPolicy().statements).toEqual([
        expect.objectContaining({ kind: 'managed-boundary', scope: f.boundary.scope }),
      ]);
      expect(decide().effect).toBe('deny');
      expect(parse(readFileSync(f.configPath, 'utf8')).workspace.policy.mediation).toEqual(
        loadedPolicy()
      );
    } finally {
      await f.close();
    }
  });

  it('refuses requester revocation activated after capture without changing the saved file revision', async () => {
    const f = await fixture();
    try {
      const restrictive: PolicyDocumentV1 = f.replacement;
      writeFileSync(
        f.configPath,
        JSON.stringify({
          schemaVersion: 1,
          requiredFeatures: ['openkit.workspace-resource-policy.v1'],
          workspace: { name: f.workspace.name, policy: { mediation: restrictive } },
        })
      );
      let effective: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
      f.store.setWorkspaceResourcePolicyProjection(() => effective);
      const record = await f.raise();
      await f.store.applyPendingRequestCommand(f.workspace.id, {
        action: 'grant-command',
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        requestId: record.requestId,
        actor: { kind: 'user', id: f.actor.userId },
        now: new Date().toISOString(),
        decisionContext: f.actor,
      });
      const before = readFileSync(f.configPath, 'utf8');
      effective = restrictive;
      await expect(
        applyResourcePolicyRequest(f, {
          requestId: record.requestId,
          workspaceId: f.workspace.id,
          threadId: f.thread.id,
          actor: f.actor,
          confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
        })
      ).rejects.toThrow('authority is required');
      expect(readFileSync(f.configPath, 'utf8')).toBe(before);
      expect(
        f.workspaceDb.sqlite
          .prepare('SELECT claim FROM pending_requests WHERE request_id = ?')
          .get(record.requestId)
      ).toEqual({ claim: 'unclaimed' });
    } finally {
      await f.close();
    }
  });

  it('refuses stale configuration before writing', async () => {
    const f = await fixture();
    try {
      const record = await f.raise();
      writeFileSync(f.configPath, '{"schemaVersion":1,"workspace":{"name":"Changed elsewhere"}}');
      expect(() => checkResourcePolicyCommandIntent(f, record, f.actor)).toThrow(
        'configuration changed'
      );
      expect(parse(readFileSync(f.configPath, 'utf8')).workspace.name).toBe('Changed elsewhere');
    } finally {
      await f.close();
    }
  });
});
