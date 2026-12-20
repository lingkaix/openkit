// Contract: docs/core/credentials.md and docs/core/fault-tolerance.md: transcript credential
// redaction retains original route token hashes and loopback digests after live-memory loss
// and lease expiry, and fails closed with recovery_required when stored route hashes are
// damaged or missing.
import { describe, expect, it, vi } from 'vitest';
import type { WorkerCredentialCheckValues } from '../runtime/worker-credential-guard.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { mutateAdmittedTestNanoHost, readTestEvidence } from '../test-support/admitted-nanohost.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';

describe('worker capture credential evidence after live-memory loss', () => {
  it('retains original credential evidence after live-memory loss and lease expiry, refusing missing route hashes', async () => {
    const f = await admitSupplyResident('credential_admission', {
      beforeResidentRelease: async ({
        backend,
        coreDb,
        attemptId,
        environmentPackage,
        session,
      }) => {
        const workspaceDb = createTestWorkspaceDb(
          coreDb.dataRoot,
          environmentPackage.scope.workspaceId
        );
        try {
          const collector = backend as unknown as {
            transcriptCredentialCheckValues(
              session: unknown,
              workspaceDb: ReturnType<typeof createTestWorkspaceDb>
            ): Promise<WorkerCredentialCheckValues>;
          };
          const liveSession = session as {
            liveRouteTokens: [string, string, string] | null;
            runtimeCredentialValues: Record<string, string> | null;
          };
          const live = await collector.transcriptCredentialCheckValues(liveSession, workspaceDb);
          expect(liveSession.liveRouteTokens).toHaveLength(3);
          const originalTokens = [...liveSession.liveRouteTokens!];
          for (const token of originalTokens) expect(live.sensitiveValues).toContain(token);
          expect(live.sensitiveValues).toContain('sandbox-binding:credential_admission');
          const original = readRetainedNanoHostSubmission(coreDb, attemptId);
          if (!original) {
            throw new Error('Credential evidence requires the original retained submission.');
          }
          // Expiry is an observed clock past the ISO grant deadline, not a mutation of the Core grant.
          const deadlineMs = Date.parse(original.lease.grant.deadline);
          expect(Number.isFinite(deadlineMs)).toBe(true);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(new Date(deadlineMs + 1));
          expect(Date.now()).toBeGreaterThan(deadlineMs);
          liveSession.liveRouteTokens = null;
          liveSession.runtimeCredentialValues = null;
          const recovered = await collector.transcriptCredentialCheckValues(
            liveSession,
            workspaceDb
          );
          expect(recovered.routeTokenHashes).toEqual(live.routeTokenHashes);
          expect(recovered.loopbackDigests).toEqual(live.loopbackDigests);
          expect(recovered.sensitiveValues).toEqual(['sandbox-binding:credential_admission']);
          for (const token of originalTokens) {
            expect(recovered.sensitiveValues).not.toContain(token);
          }
          const originalRouteBinding = (
            readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  'SELECT worker_route_binding_json AS json FROM worker_backend_sessions WHERE attempt_id = ?'
                )
                .get(attemptId)
            ) as { json: string }
          ).json;
          try {
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  `UPDATE worker_backend_sessions SET worker_route_binding_json =
                  json_remove(worker_route_binding_json, '$.control') WHERE attempt_id = ?`
                )
                .run(attemptId)
            );
            await expect(
              collector.transcriptCredentialCheckValues(liveSession, workspaceDb)
            ).rejects.toThrowError(expect.objectContaining({ code: 'recovery_required' }));
          } finally {
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  'UPDATE worker_backend_sessions SET worker_route_binding_json = ? WHERE attempt_id = ?'
                )
                .run(originalRouteBinding, attemptId)
            );
          }
        } finally {
          vi.useRealTimers();
          closeTestCoreDb(workspaceDb);
        }
      },
    });
    await f.cleanup();
  });
});
