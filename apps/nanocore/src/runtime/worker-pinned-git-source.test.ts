// Contract: docs/core/workspace.md and docs/core/runtime-model.md: Sandbox-pinned Git
// baselines are compared to the pinned commit without reading a host repository, and revoked
// pinned Git sources are refused at materialization entry and awaited preparation before
// publication without blocking independent admitted sources.
import {
  planSessionWorkspaceMaterialization,
  resolveWorkspaceDataSourceReference,
  WorkspaceDataSourceCatalogSchema,
} from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import type { ResolveAgentEnvironmentPackageInput } from './agent-environment.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import {
  readWorkspaceSnapshotCursor,
  type WorkspaceCollectionIdentity,
} from './workspace-snapshot-chain.js';

function collectionGitSource(commit: string) {
  const catalog: NonNullable<ResolveAgentEnvironmentPackageInput['workspaceDataSourceCatalog']> =
    WorkspaceDataSourceCatalogSchema.parse({
      schemaVersion: 1,
      sources: [
        {
          id: 'source-repo',
          displayName: 'Repository',
          kind: 'git',
          status: 'active',
          sensitivity: 'internal',
          access: 'read-write',
          allowedSlotKinds: ['worktree'],
          locator: { url: 'https://example.invalid/repository.git', commit },
        },
      ],
    });
  const resolved = resolveWorkspaceDataSourceReference({
    catalog,
    sourceRef: 'source-repo',
    access: 'read-write',
    slotKind: 'worktree',
  });
  return {
    catalog,
    source: {
      kind: 'git' as const,
      sourceRef: 'source-repo',
      sourceId: resolved.sourceId,
      sensitivity: resolved.sensitivity,
      catalogEntryDigest: resolved.catalogEntryDigest,
      url: 'https://example.invalid/repository.git',
      commit,
    },
  };
}

describe('worker pinned Git source admission and baseline comparison', () => {
  it('compares a Git report to the pin without reading a host repository', async () => {
    const commit = 'a'.repeat(64);
    const tree = 'b'.repeat(64);
    const source = collectionGitSource(commit);
    const f = await admitSupplyResident('remote_git_report', {
      admittedHarnessPeer: true,
      gitBaseline: { commit, tree },
      workspaceDataSourceCatalog: source.catalog,
      configurePackage: (env) => {
        env.workspace.inputs = [
          {
            id: 'repo',
            kind: 'repository',
            access: 'read-write',
            target: `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(env.scope.workspaceId, env.scope.threadId)}`,
            source: source.source,
          },
        ];
        (env.extensions.openkit as Record<string, unknown>).sessionWorkspace =
          planSessionWorkspaceMaterialization({ environmentPackage: env });
      },
      beforeResidentRelease: async ({ backend, coreDb, environmentPackage, session }) => {
        const collector = backend as unknown as {
          workspaceCollectionIdentity(
            session: unknown,
            id: string
          ): Promise<WorkspaceCollectionIdentity>;
        };
        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
        try {
          const identity = await collector.workspaceCollectionIdentity(session, 'baseline');
          expect(readWorkspaceSnapshotCursor(wsDb, identity)?.acceptedCommit).toBe(commit);
        } finally {
          closeTestCoreDb(wsDb);
        }
      },
    });
    await f.cleanup();
  });

  it.each(['entry', 'awaited-preparation'] as const)(
    'refuses a revoked pinned Git source at native materialization %s before publication',
    async (boundary) => {
      const source = collectionGitSource('a'.repeat(40));
      const effects: NanoHostSessionEffectRequest[] = [];
      let armed = false;
      let scheduled = false;
      let revoked = false;
      const publication = vi.fn();
      const refuse = () => {
        source.catalog.sources[0]!.status = 'disabled';
        revoked = true;
      };
      const rejected = admitSupplyResident(`source_revoked_${boundary}`, {
        effects,
        gitBaseline: { commit: 'a'.repeat(40), tree: 'c'.repeat(40) },
        admittedHarnessPeer: true,
        workspaceDataSourceCatalog: source.catalog,
        onSourceAuthorityRead: () => {
          if (armed && boundary === 'awaited-preparation' && !scheduled) {
            scheduled = true;
            // The entry proof sees the admitted source. Revoke at the first preparation await.
            queueMicrotask(refuse);
          }
        },
        configurePackage: (env) => {
          env.workspace.inputs = [
            {
              id: 'repo',
              kind: 'repository',
              access: 'read-write',
              target: `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(env.scope.workspaceId, env.scope.threadId)}`,
              source: source.source,
            },
          ];
          (env.extensions.openkit as Record<string, unknown>).sessionWorkspace =
            planSessionWorkspaceMaterialization({ environmentPackage: env });
        },
        materializationContext: async () => {
          armed = true;
          if (boundary === 'entry') refuse();
          return { workspaceRoots: [], beforeMaterialization: publication };
        },
      });
      await expect(rejected).rejects.toMatchObject({
        code: 'workspace_data_source_blocked',
        status: 409,
        message: expect.stringMatching(/new request|remove this source input/i),
      });
      expect(revoked).toBe(true);
      expect(scheduled).toBe(boundary === 'awaited-preparation');
      expect(publication).not.toHaveBeenCalled();
      expect(effects).toEqual([]);

      // A refusal has no process-wide fence or hold: another admitted source can still execute.
      const independentSource = collectionGitSource('b'.repeat(40));
      const independent = await admitSupplyResident(`source_independent_${boundary}`, {
        gitBaseline: { commit: 'b'.repeat(40), tree: 'd'.repeat(40) },
        admittedHarnessPeer: true,
        workspaceDataSourceCatalog: independentSource.catalog,
        configurePackage: (env) => {
          env.workspace.inputs = [
            {
              id: 'repo',
              kind: 'repository',
              access: 'read-write',
              target: `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(env.scope.workspaceId, env.scope.threadId)}`,
              source: independentSource.source,
            },
          ];
          (env.extensions.openkit as Record<string, unknown>).sessionWorkspace =
            planSessionWorkspaceMaterialization({ environmentPackage: env });
        },
      });
      try {
        expect(independent.effects.some((effect) => effect.kind === 'sandbox.create')).toBe(true);
      } finally {
        await independent.cleanup();
      }
    },
    60_000
  );

  it('accepts a Sandbox-pinned Git baseline and closes with no host repository', async () => {
    const commit = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const source = collectionGitSource(commit);
    const f = await admitSupplyResident('remote_git_baseline', {
      admittedHarnessPeer: true,
      gitBaseline: { commit, tree },
      workspaceDataSourceCatalog: source.catalog,
      configurePackage: (env) => {
        env.workspace.inputs = [
          {
            id: 'repo',
            kind: 'repository',
            access: 'read-write',
            target: `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(env.scope.workspaceId, env.scope.threadId)}`,
            source: source.source,
          },
        ];
        (env.extensions.openkit as Record<string, unknown>).sessionWorkspace =
          planSessionWorkspaceMaterialization({ environmentPackage: env });
      },
      onCollection: async (request) =>
        request.input.mode === 'baseline'
          ? { outcome: 'baseline', head: { tree, manifest: '2'.repeat(40) } }
          : { outcome: 'no_new_head', unstable: false },
      beforeResidentRelease: async ({ backend, coreDb, environmentPackage, session, effects }) => {
        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
        try {
          const collector = backend as unknown as {
            ensureWorkspaceBaseline(
              session: unknown,
              opensNewBinding: boolean,
              gitBaseline?: { commit: string; tree: string }
            ): Promise<void>;
            workspaceCollectionIdentity(
              session: unknown,
              id: string
            ): Promise<WorkspaceCollectionIdentity>;
          };
          const identity = await collector.workspaceCollectionIdentity(session, 'baseline');
          expect(readWorkspaceSnapshotCursor(wsDb, identity)).toEqual({
            acceptedBase: { tree, manifest: '2'.repeat(40) },
            head: { tree, manifest: '2'.repeat(40) },
            acceptedCommit: commit,
          });
          expect(
            effects.filter(
              (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'baseline'
            )
          ).toHaveLength(1);
          // Reusing this exact retained binding does not open a new Harness session and
          // must not request another baseline when it has no fresh Git report.
          await collector.ensureWorkspaceBaseline(session, false);
          expect(
            effects.filter(
              (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'baseline'
            )
          ).toHaveLength(1);
        } finally {
          closeTestCoreDb(wsDb);
        }
      },
    });
    await f.cleanup();
  }, 60_000);
});
