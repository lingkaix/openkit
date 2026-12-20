// Contract: docs/core/runtime-model.md and docs/core/workspace.md: live capture refuses with
// recovery_required and failed-closeout cleanup when its execution attempt lease is missing or
// its route binding is contradictory; committed workspace capture replays without another native
// scan or re-resolving unavailable check values.
import { describe, expect, it, vi } from 'vitest';
import type { WorkerArtifactCapture } from '../runtime/worker-governance-backend.js';
import { mutateAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';

describe('worker live capture storage fault recovery and committed capture replay', () => {
  it.each(['missing-lease', 'contradictory-route', 'cleanup-failed'] as const)(
    'keeps live capture %s on recovery_required with failed-closeout cleanup',
    async (mode) => {
      const fixture = await admitSupplyResident(`live_evidence_${mode}`, {
        finishAfterLiveCheck: true,
        configurePackage: (pkg) => {
          pkg.workspace.outputs = [
            {
              id: 'turn-output',
              path: '/workspace/outputs',
              registerAsArtifacts: true,
              retention: 'sync-on-turn-end',
            },
          ];
        },
      });
      const cleanup = vi.spyOn(fixture.backend, 'cleanupSession');
      if (mode === 'cleanup-failed') {
        cleanup.mockRejectedValue(new Error('Private cleanup I/O failure.'));
      } else {
        cleanup.mockResolvedValue(undefined);
      }
      try {
        if (mode === 'missing-lease') {
          fixture.coreDb.sqlite.prepare('DELETE FROM scheduler_execution_attempts').run();
        } else {
          await mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
            sqlite
              .prepare(
                `UPDATE worker_backend_sessions
                 SET worker_route_binding_json = json_set(worker_route_binding_json, '$.capability', ?)
                 WHERE attempt_id = ?`
              )
              .run('f'.repeat(64), fixture.attemptId)
          );
        }
        const before = fixture.effects.filter((effect) => effect.kind === 'file.export').length;
        const capture = (fixture.backend as unknown as { captureArtifact: WorkerArtifactCapture })
          .captureArtifact;
        await expect(
          capture({
            packageSnapshotId: fixture.environmentPackage.snapshotId,
            requestId: 'file-request',
            path: '/workspace/outputs/file.md',
            maxByteLength: 17,
          })
        ).rejects.toMatchObject({ code: 'recovery_required' });
        expect(cleanup).toHaveBeenCalledWith(
          await fixture.backend.planSession(fixture.environmentPackage),
          { failedCloseout: true }
        );
        expect(fixture.effects.filter((effect) => effect.kind === 'file.export')).toHaveLength(
          before
        );
      } finally {
        cleanup.mockRestore();
        await fixture.cleanup();
      }
    },
    60_000
  );

  it('replays committed capture without another native scan or resolving unavailable check values', async () => {
    const f = await admitSupplyResident('capture_replay', {
      beforeResidentRelease: async ({ backend, coreDb, session, effects }) => {
        const collector = backend as unknown as {
          collectWorkspaceSnapshot(session: unknown, boundary: 'turn-end'): Promise<unknown[]>;
        };
        const liveSession = session as { runtimeCredentialValues: Record<string, string> | null };
        expect(await collector.collectWorkspaceSnapshot(liveSession, 'turn-end')).toEqual([]);
        const before = effects.length;
        liveSession.runtimeCredentialValues = null;
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('UPDATE harness_handles SET runtime_env_check_versions_json = NULL').run()
        );
        expect(await collector.collectWorkspaceSnapshot(liveSession, 'turn-end')).toEqual([]);
        expect(effects).toHaveLength(before);
      },
    });
    await f.cleanup();
  }, 60_000);
});
