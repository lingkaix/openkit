// Contract: docs/core/storage.md and docs/core/runtime-model.md: capacity inspection during
// independent Workspace preparation preserves a deleted resident Workspace rather than recreating
// canonical storage, failing closed with package-binding-lineage/workspace-deleted.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import type {
  PrepareLaunchForTurnInput,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';

describe('deleted resident Workspace absence during independent preparation', () => {
  it('does not recreate a deleted resident Workspace during independent preparation', async () => {
    const independentWorkspaceId = testEntityId('ws', 'missing_skill_independent');
    const independentThreadId = testEntityId('th', 'missing_skill_independent');
    const independentTurnId = testEntityId('tu', 'missing_skill_independent');
    const independentLaunchId = testEntityId('launch', 'missing_skill_independent');
    const admitted = await admitSupplyResident('missing_skill_admission', {
      capacity: 20,
      additionalWorkspaces: [
        { workspaceId: independentWorkspaceId, threadId: independentThreadId },
      ],
      configurePackage: (environmentPackage, coreDb) => {
        const configRoot = join(
          coreDb.dataRoot,
          'workspaces',
          environmentPackage.scope.workspaceId,
          'config'
        );
        mkdirSync(configRoot, { recursive: true });
        writeFileSync(
          join(configRoot, 'workspace.jsonc'),
          JSON.stringify(
            WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Admission recovery fixture',
                defaultKnowledgeBaseId: readDefaultKnowledgeBaseId({
                  dataRoot: coreDb.dataRoot,
                  scope: { kind: 'workspace', workspaceId: environmentPackage.scope.workspaceId },
                }),
              },
            })
          )
        );
      },
    });
    const { coreDb, store, attemptId, sandboxBindingRef, environmentPackage, effects, runtime } =
      admitted;
    try {
      const configRoot = join(coreDb.dataRoot, 'workspaces', independentWorkspaceId, 'config');
      mkdirSync(configRoot, { recursive: true });
      writeFileSync(
        join(configRoot, 'workspace.jsonc'),
        JSON.stringify(
          WorkspaceConfigSchema.parse({
            schemaVersion: 1,
            workspace: {
              name: 'Independent admission fixture',
              defaultKnowledgeBaseId: readDefaultKnowledgeBaseId({
                dataRoot: coreDb.dataRoot,
                scope: { kind: 'workspace', workspaceId: independentWorkspaceId },
              }),
            },
          })
        )
      );
      await publishNativeTaskFixturePolicy(coreDb, loadRuntimeConfig(coreDb.dataRoot));

      const turn = await store.createTurn(
        independentWorkspaceId,
        independentThreadId,
        'Prepare an independent Worker.',
        environmentPackage.scope.triggerActor,
        undefined,
        {
          turnId: independentTurnId,
          status: 'pending',
          agentId: environmentPackage.agent.agentId,
          executorKind: 'worker',
        }
      );
      const input = {
        agentSetup: createTestAgentSetup(),
        freshLaunchId: independentLaunchId,
        requestId: 'request_missing_skill_independent',
        turn,
        turnInput: 'Prepare an independent Worker.',
        workspaceCwd: null,
        workspaceRoots: [],
      } satisfies PrepareLaunchForTurnInput;
      const executor = runtime.turnExecutor as WorkerGovernanceTurnExecutor;
      const expected = {
        launchId: independentLaunchId,
        currentResident: null,
        replacementRequired: false,
      };
      await expect(executor.prepareLaunchForTurn(store, input)).resolves.toMatchObject(expected);
      const beforeEffects = [...effects];
      const beforeHandles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
        sandboxBindingRef,
      ]);
      const beforeBackend = await readAdmittedBackendSession(coreDb, attemptId);

      await expect(
        executor.prepareLaunchForTurn(store, {
          ...input,
          agentSetup: createTestAgentSetup({ skillIds: ['missing-admission-skill'] }),
        })
      ).rejects.toThrow('Worker supply catalog entry not found: skill:missing-admission-skill');
      expect(effects).toEqual(beforeEffects);
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
      ).toEqual(beforeHandles);
      expect(await readAdmittedBackendSession(coreDb, attemptId)).toEqual(beforeBackend);
      await expect(executor.prepareLaunchForTurn(store, input)).resolves.toMatchObject(expected);
      expect(effects).toEqual(beforeEffects);

      // Reproduce the retained Core facts after completed canonical Workspace deletion.
      const deletedRoot = join(coreDb.dataRoot, 'workspaces', environmentPackage.scope.workspaceId);
      const deletedDb = join(deletedRoot, 'db', 'workspace.sqlite');
      coreDb.sqlite
        .prepare(
          "UPDATE workspace_registry SET status = 'deleted', revision = revision + 2 WHERE workspace_id = ?"
        )
        .run(environmentPackage.scope.workspaceId);
      rmSync(deletedRoot, { recursive: true });
      expect(() => readFileSync(deletedDb)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      const preparation = await executor
        .prepareLaunchForTurn(store, input)
        .then((value) => ({ value, error: null }))
        .catch((error: unknown) => ({ value: null, error }));
      expect(preparation.error).toMatchObject({
        code: 'recovery_required',
        status: 409,
        message: expect.stringContaining(
          'The worker backend materialization capacity cannot be safely inspected.'
        ),
      });
      expect(JSON.stringify(preparation.error)).not.toContain(coreDb.dataRoot);
      expect((preparation.error as Error).message).toContain(
        'package-binding-lineage/workspace-deleted'
      );
      expect(() => readFileSync(deletedDb)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      expect(effects).toEqual(beforeEffects);
    } finally {
      await admitted.cleanup();
    }
  });
});
