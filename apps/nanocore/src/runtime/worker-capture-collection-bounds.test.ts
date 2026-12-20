// Contract: docs/core/workspace.md and docs/core/runtime-model.md: workspace capture retains exact
// cumulative candidate bytes without creating a Git apply review, preserves refused collections
// without advancing cursors or creating reviews, and constructs collection commands from exact
// attachment proof while refusing oversized or incomplete check commands.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  planSessionWorkspaceMaterialization,
  resolveWorkspaceDataSourceReference,
  WorkspaceDataSourceCatalogSchema,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceSyncReviews } from '../storage/workspace-review-records.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import type { ResolveAgentEnvironmentPackageInput } from './agent-environment.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import type {
  WorkerGovernanceBackend,
  WorkerGovernanceWorkspaceChangeRecord,
} from './worker-governance-backend.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import {
  readWorkspaceCollection,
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

describe('worker workspace capture collection bounds and attachment proof', () => {
  it.each([
    { gitSource: false, format: 'text' },
    { gitSource: true, format: 'text' },
    { gitSource: true, format: 'binary' },
    { gitSource: true, format: 'invalid-utf8' },
  ] as const)(
    'retains exact cumulative candidate bytes with gitSource=$gitSource format=$format without a Git apply review',
    async ({ gitSource, format }) => {
      const repositoryPath = mkdtempSync(join(tmpdir(), 'n6-candidate-source-'));
      const stagingDirs: string[] = [];
      onTestFinished(() => {
        rmSync(repositoryPath, { recursive: true, force: true });
        for (const dir of stagingDirs) rmSync(dir, { recursive: true, force: true });
      });
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repositoryPath, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      git('init');
      git('config', 'user.email', 'fixture@example.invalid');
      git('config', 'user.name', 'Fixture');
      writeFileSync(
        join(repositoryPath, 'file.txt'),
        format === 'binary'
          ? Buffer.from([97, 0, 10])
          : format === 'invalid-utf8'
            ? Buffer.from([97, 255, 10])
            : 'base\n'
      );
      git('add', '.');
      git('commit', '-m', 'base');
      const commit = git('rev-parse', 'HEAD');
      const source = collectionGitSource(commit);
      const expectedTree = gitSource
        ? git('rev-parse', 'HEAD^{tree}')
        : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
      writeFileSync(
        join(repositoryPath, 'file.txt'),
        format === 'binary'
          ? Buffer.from([98, 0, 10])
          : format === 'invalid-utf8'
            ? Buffer.from([98, 255, 10])
            : 'base\nfirst\n'
      );
      let bytes = execFileSync('git', [
        '-C',
        repositoryPath,
        'diff',
        '--binary',
        '--full-index',
        '--no-renames',
      ]);
      git('restore', '.');
      let serial = 1;
      let captureEmpty = false;

      const assertCapture = async (f: {
        backend: WorkerGovernanceBackend;
        coreDb: { readonly dataRoot: string };
        environmentPackage: AgentEnvironmentPackage;
        session: unknown;
        effects: NanoHostSessionEffectRequest[];
      }) => {
        const collector = f.backend as unknown as {
          workspaceCollectionIdentity(
            session: unknown,
            id: string
          ): Promise<WorkspaceCollectionIdentity>;
          collectWorkspaceSnapshot(
            session: unknown,
            boundary: 'turn-end' | 'release' | 'successor'
          ): Promise<WorkerGovernanceWorkspaceChangeRecord[]>;
          setWorkspaceCollectionPublisher(publisher: (...args: unknown[]) => Promise<void>): void;
        };
        const published = vi.fn(async () => {});
        collector.setWorkspaceCollectionPublisher(published);
        const wsDb = createTestWorkspaceDb(
          f.coreDb.dataRoot,
          f.environmentPackage.scope.workspaceId
        );
        try {
          const firstCollection = collector.collectWorkspaceSnapshot(f.session, 'turn-end');
          await expect(firstCollection).resolves.toHaveLength(0);
          const first = await firstCollection;
          const turnEndCollectionId = f.effects.find(
            (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'capture'
          )?.input.collectionId as string;
          const turnEndIdentity = await collector.workspaceCollectionIdentity(
            f.session,
            turnEndCollectionId
          );
          const stored = readWorkspaceCollection(wsDb, turnEndIdentity);
          expect(stored?.candidate).toEqual(bytes);
          expect(stored?.result).toMatchObject({
            credentialCheck: 'passed',
            head: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
            acceptedCommit: gitSource ? commit : null,
          });
          const scans = f.effects.length;
          expect(await collector.collectWorkspaceSnapshot(f.session, 'turn-end')).toEqual(first);
          expect(f.effects).toHaveLength(scans);
          expect(listWorkspaceSyncReviews(wsDb, f.environmentPackage.scope.workspaceId)).toEqual(
            []
          );

          bytes = Buffer.from('openkit-full-mode-delta\n0644 0600 8 file.txt\n');
          const unsupported = await collector.collectWorkspaceSnapshot(f.session, 'release');
          expect(unsupported).toEqual([]);
          expect(published).not.toHaveBeenCalled();
          expect(readWorkspaceSnapshotCursor(wsDb, turnEndIdentity)?.head).toEqual({
            tree: '4'.repeat(40),
            manifest: '5'.repeat(40),
          });

          captureEmpty = true;
          await expect(collector.collectWorkspaceSnapshot(f.session, 'successor')).resolves.toEqual(
            []
          );
          const emptyScans = f.effects.length;
          await expect(collector.collectWorkspaceSnapshot(f.session, 'successor')).resolves.toEqual(
            []
          );
          expect(f.effects).toHaveLength(emptyScans);
          expect(listWorkspaceSyncReviews(wsDb, f.environmentPackage.scope.workspaceId)).toEqual(
            []
          );
        } finally {
          closeTestCoreDb(wsDb);
        }
      };

      const f = await admitSupplyResident(`candidate_${gitSource}_${format}`, {
        beforeResidentRelease: assertCapture,
        ...(gitSource
          ? {
              admittedHarnessPeer: true,
              gitBaseline: { commit, tree: expectedTree },
              workspaceDataSourceCatalog: source.catalog,
              configurePackage: (env: AgentEnvironmentPackage) => {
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
            }
          : {}),
        onCollection: async (request) => {
          if (request.input.mode === 'baseline') {
            return { outcome: 'baseline', head: { tree: expectedTree, manifest: '2'.repeat(40) } };
          }
          if (captureEmpty) {
            return {
              outcome: 'empty',
              head: request.input.acceptedBase,
              previousHead: request.input.previousHead,
              acceptedBase: request.input.acceptedBase,
              unstable: false,
            };
          }
          const stagingDir = mkdtempSync(join(tmpdir(), 'openkit-nanocore-file-export-'));
          stagingDirs.push(stagingDir);
          const stagingPath = join(stagingDir, 'complete');
          writeFileSync(stagingPath, bytes);
          serial += 1;
          return {
            outcome: 'candidate',
            head: { tree: String(serial + 1).repeat(40), manifest: String(serial + 2).repeat(40) },
            previousHead: request.input.previousHead,
            acceptedBase: request.input.acceptedBase,
            unstable: false,
            byteLength: bytes.length,
            sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            stagingPath,
          };
        },
      });
      await f.cleanup();
    },
    60_000
  );

  it('preserves a refused collection without a cursor advance, receipt, or review', async () => {
    const failure = { outcome: 'credential_hit' };
    const f = await admitSupplyResident('closed_failures', {
      onCollection: async (request) =>
        request.input.mode === 'baseline'
          ? {
              outcome: 'baseline',
              head: { tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', manifest: '2'.repeat(40) },
            }
          : failure,
      beforeResidentRelease: async ({ backend, coreDb, environmentPackage, session, effects }) => {
        const collector = backend as unknown as {
          workspaceCollectionIdentity(
            session: unknown,
            id: string
          ): Promise<WorkspaceCollectionIdentity>;
          collectWorkspaceSnapshot(session: unknown, boundary: 'turn-end'): Promise<unknown>;
        };
        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
        try {
          const baselineIdentity = await collector.workspaceCollectionIdentity(session, 'baseline');
          const before = readWorkspaceSnapshotCursor(wsDb, baselineIdentity);
          await expect(
            collector.collectWorkspaceSnapshot(session, 'turn-end')
          ).rejects.toMatchObject({ ...failure, name: 'WorkspaceCollectionError' });
          expect(readWorkspaceSnapshotCursor(wsDb, baselineIdentity)).toEqual(before);
          const failedCollectionId = effects.find(
            (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'capture'
          )?.input.collectionId as string;
          const failedIdentity = await collector.workspaceCollectionIdentity(
            session,
            failedCollectionId
          );
          expect(readWorkspaceCollection(wsDb, failedIdentity)).toBeNull();
          expect(listWorkspaceSyncReviews(wsDb, environmentPackage.scope.workspaceId)).toEqual([]);
          const ids = effects
            .filter((effect) => effect.kind === 'workspace.collect')
            .map((effect) => effect.requestId);
          expect(new Set(ids).size).toBe(ids.length);
        } finally {
          closeTestCoreDb(wsDb);
        }
      },
    });
    await f.cleanup();
  }, 60_000);

  it('constructs collection from exact attachment proof and refuses oversized or incomplete check commands', async () => {
    const f = await admitSupplyResident('association', {
      beforeResidentRelease: async ({ backend, coreDb, environmentPackage, session }) => {
        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
        try {
          const collector = backend as unknown as {
            workspaceCollectionIdentity(
              session: unknown,
              id: string
            ): Promise<WorkspaceCollectionIdentity>;
            workspaceCollectionCommand(
              session: unknown,
              identity: unknown,
              mode: 'capture',
              cursor: unknown,
              workspaceDb: ReturnType<typeof createTestWorkspaceDb>
            ): Promise<Record<string, unknown>>;
          };
          const real = session as {
            environmentPackage: AgentEnvironmentPackage;
            runtimeCredentialValues: Record<string, string> | null;
            sharedHarness: {
              sandbox: {
                sandboxBindingRef: string;
                workerStorageBinding: { attachmentGeneration: number; scopeDigest: string };
              };
            };
          };
          const identity = await collector.workspaceCollectionIdentity(real, 'capture');
          const cursor = {
            acceptedBase: { tree: '1'.repeat(40), manifest: '2'.repeat(40) },
            head: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
          };
          expect(
            await collector.workspaceCollectionCommand(real, identity, 'capture', cursor, wsDb)
          ).toMatchObject({
            storageRef: identity.storageRef,
            scopeDigest: identity.scopeDigest,
            attachmentGeneration: identity.attachmentGeneration,
            sandboxId: identity.sandboxId,
            workSlot: identity.workSlot,
            collectionId: identity.collectionId,
            mode: 'capture',
            acceptedBase: cursor.acceptedBase,
            previousHead: cursor.head,
            checkValues: {
              runtimeEnv: [],
              loopbackDigests: [
                expect.stringMatching(/^[0-9a-f]{64}$/),
                expect.stringMatching(/^[0-9a-f]{64}$/),
              ],
            },
          });
          for (const changed of [
            {
              attachmentGeneration:
                real.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration + 1,
            },
            { scopeDigest: `sha256:${'f'.repeat(64)}` },
          ]) {
            const forged = {
              ...real,
              sharedHarness: {
                ...real.sharedHarness,
                sandbox: {
                  ...real.sharedHarness.sandbox,
                  workerStorageBinding: {
                    ...real.sharedHarness.sandbox.workerStorageBinding,
                    ...changed,
                  },
                },
              },
            };
            await expect(collector.workspaceCollectionIdentity(forged, 'capture')).rejects.toThrow(
              'association'
            );
          }
          for (const scope of [{ workspaceId: 'foreign' }, { threadId: 'foreign' }]) {
            await expect(
              collector.workspaceCollectionIdentity(
                {
                  ...real,
                  environmentPackage: {
                    ...real.environmentPackage,
                    scope: { ...real.environmentPackage.scope, ...scope },
                  },
                },
                'capture'
              )
            ).rejects.toThrow('association');
          }
          await expect(
            collector.workspaceCollectionIdentity(
              {
                ...real,
                sharedHarness: {
                  ...real.sharedHarness,
                  sandbox: { ...real.sharedHarness.sandbox, sandboxBindingRef: 'foreign' },
                },
              },
              'capture'
            )
          ).rejects.toThrow('association');
          await expect(
            collector.workspaceCollectionCommand(
              {
                ...real,
                runtimeCredentialValues: Object.fromEntries(
                  Array.from({ length: 128 }, (_, i) => [`VALUE_${i}`, 'x'.repeat(65536)])
                ),
              },
              identity,
              'capture',
              cursor,
              wsDb
            )
          ).rejects.toThrow('command_too_large');
          await expect(
            collector.workspaceCollectionCommand(
              {
                ...real,
                runtimeCredentialValues: Object.fromEntries(
                  Array.from({ length: 129 }, (_, i) => [`VALUE_${i}`, 'x'])
                ),
              },
              identity,
              'capture',
              cursor,
              wsDb
            )
          ).rejects.toThrow('check_values_unavailable');
          await expect(
            collector.workspaceCollectionCommand(
              { ...real, runtimeCredentialValues: { VALUE: 'nul\0' } },
              identity,
              'capture',
              cursor,
              wsDb
            )
          ).rejects.toThrow('check_values_unavailable');
        } finally {
          closeTestCoreDb(wsDb);
        }
      },
    });
    await f.cleanup();
  }, 60_000);
});
