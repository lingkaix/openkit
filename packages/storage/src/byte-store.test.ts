// openkit-test-platform: posix
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ByteStore,
  type ByteStoreLeaseAuditEvent,
  ByteStoreLeaseManager,
  type ByteStoreMountScope,
  cleanupExecutorStoreAfterCanonicalProof,
  createLocalByteStore,
  createMemoryByteStore,
  replicateVerifiedBackup,
} from './index.js';

const WORKSPACE_A = 'ws_00000000-0000-7000-8000-000000000001';
const WORKSPACE_B = 'ws_00000000-0000-7000-8000-000000000002';
const KB_A = 'kb_00000000-0000-7000-8000-000000000001';

const SCOPE_A: ByteStoreMountScope = {
  ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A },
  knowledgeBaseId: KB_A,
  mount: 'raw',
};

const SCOPE_B: ByteStoreMountScope = {
  ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_B },
  knowledgeBaseId: KB_A,
  mount: 'raw',
};

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe('portable ByteStore public contract across local and second stores (A-STO-42..45, A-STO-106..108)', () => {
  function createStorePair(kind: 'local' | 'memory', leases: ByteStoreLeaseManager) {
    if (kind === 'local') {
      const root = makeRoot('openkit-bytestore-local-');
      const store = createLocalByteStore({
        backendId: 'local-primary',
        root,
        scope: SCOPE_A,
        leases,
      });
      return {
        store,
        tamper(relPath: string, bytes: Uint8Array) {
          writeFileSync(join(root, relPath), bytes);
        },
        injectSymlink(relPath: string, target: string) {
          symlinkSync(target, join(root, relPath));
        },
      };
    }
    const handle = createMemoryByteStore({
      backendId: 'memory-secondary',
      scope: SCOPE_A,
      leases,
    });
    return {
      store: handle.store,
      tamper(relPath: string, bytes: Uint8Array) {
        handle.corruptObjectForTest(relPath, bytes);
      },
      injectSymlink: null,
    };
  }

  it.each(['local', 'memory'] as const)(
    '%s store: verifies digests, rejects tampering/substitution, confines mount scope, and enforces scoped leases with per-lifecycle audit',
    async (kind) => {
      const auditEvents: ByteStoreLeaseAuditEvent[] = [];
      const leases = new ByteStoreLeaseManager({
        onLifecycleEvent: (event) => auditEvents.push(event),
      });
      const { store, tamper } = createStorePair(kind, leases);

      const bytes = new TextEncoder().encode('Verified table v1: revenue=42\n');
      const putRes = await store.put({ ...SCOPE_A, path: 'reports/q4/table.csv' }, bytes, {
        mediaType: 'text/csv',
      });
      expect(putRes.ok).toBe(true);
      if (!putRes.ok) return;
      const ref = putRes.value.reference;

      // Exact repeat put is idempotent; conflicting bytes at the same committed path fail closed.
      const repeatPut = await store.put({ ...SCOPE_A, path: 'reports/q4/table.csv' }, bytes);
      expect(repeatPut.ok).toBe(true);
      const conflictPut = await store.put(
        { ...SCOPE_A, path: 'reports/q4/table.csv' },
        new TextEncoder().encode('Altered table v2\n')
      );
      expect(conflictPut).toEqual({
        ok: false,
        failure: {
          status: 'unavailable',
          reason: 'changed',
          reference: expect.objectContaining({
            locator: expect.objectContaining({ path: 'reports/q4/table.csv' }),
          }),
        },
      });

      // Path escape and cross-Workspace locators fail closed.
      expect(await store.put({ ...SCOPE_A, path: '../escape.txt' }, bytes)).toEqual({
        ok: false,
        failure: { status: 'invalid-request' },
      });
      expect(await store.put({ ...SCOPE_B, path: 'reports/q4/table.csv' }, bytes)).toEqual({
        ok: false,
        failure: { status: 'invalid-request' },
      });

      // Put a sibling outside the leased prefix to prove prefix boundary enforcement.
      const siblingRes = await store.put(
        { ...SCOPE_A, path: 'reports-secret/private.csv' },
        new TextEncoder().encode('secret-row\n')
      );
      expect(siblingRes.ok).toBe(true);
      if (!siblingRes.ok) return;

      // Issue a scoped lease for `reports/q4` and verify multiple reads emit ONLY the issue event (not per byte).
      const lease = leases.issueLease({
        grantId: 'grant_001',
        ownerScope: SCOPE_A.ownerScope,
        mount: SCOPE_A.mount,
        allowedPrefix: 'reports/q4',
        ttlMs: 10_000,
        nowMs: 1_000,
      });
      const read1 = await store.read(ref, { lease: { leaseId: lease.leaseId, nowMs: 2_000 } });
      const read2 = await store.read(ref, { lease: { leaseId: lease.leaseId, nowMs: 3_000 } });
      expect(read1.ok && read2.ok).toBe(true);
      if (read1.ok)
        expect(new TextDecoder().decode(read1.value.bytes)).toBe('Verified table v1: revenue=42\n');
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.kind).toBe('lease.issued');

      // Sibling path `reports-secret/private.csv` is refused under the `reports/q4` lease.
      const siblingRead = await store.read(siblingRes.value.reference, {
        lease: { leaseId: lease.leaseId, nowMs: 3_000 },
      });
      expect(siblingRead).toEqual({ ok: false, failure: { status: 'denied' } });

      // Expiry ends the lease immediately and emits one lease.expired event.
      const expiredRead = await store.read(ref, {
        lease: { leaseId: lease.leaseId, nowMs: 11_000 },
      });
      expect(expiredRead).toEqual({ ok: false, failure: { status: 'denied' } });
      expect(auditEvents.map((event) => event.kind)).toEqual(['lease.issued', 'lease.expired']);

      // Explicit revocation ends an active lease immediately and emits one lease.revoked event.
      const lease2 = leases.issueLease({
        grantId: 'grant_002',
        ownerScope: SCOPE_A.ownerScope,
        mount: SCOPE_A.mount,
        allowedPrefix: 'reports',
        ttlMs: 60_000,
        nowMs: 20_000,
      });
      expect(leases.revokeLease(lease2.leaseId, 21_000)).toBe(true);
      expect(await store.read(ref, { lease: { leaseId: lease2.leaseId, nowMs: 22_000 } })).toEqual({
        ok: false,
        failure: { status: 'denied' },
      });
      expect(auditEvents.map((event) => event.kind)).toEqual([
        'lease.issued',
        'lease.expired',
        'lease.issued',
        'lease.revoked',
      ]);

      // Mounted listing stays bounded and sorted within the requested prefix.
      const listed = await store.listMount('reports');
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value.map((entry) => entry.path)).toEqual(['reports/q4/table.csv']);
      }

      // Tampering with stored bytes at the committed path fails closed as `changed`, never serving substituted bytes.
      tamper('reports/q4/table.csv', new TextEncoder().encode('Tampered bytes\n'));
      const tamperedRead = await store.read(ref);
      expect(tamperedRead).toEqual({
        ok: false,
        failure: { status: 'unavailable', reason: 'changed', reference: ref },
      });
      const tamperedVerify = await store.verify(ref);
      expect(tamperedVerify).toEqual({
        ok: false,
        failure: { status: 'unavailable', reason: 'changed', reference: ref },
      });
    }
  );

  it('replicates verified backups from local store to a second store, detects replica corruption and missing bytes, and enforces separate executor cleanup after canonical proof', async () => {
    const localRoot = makeRoot('openkit-bytestore-canonical-');
    const executorRoot = makeRoot('openkit-bytestore-executor-');
    const canonicalStore: ByteStore = createLocalByteStore({
      backendId: 'local-canonical',
      root: localRoot,
      scope: SCOPE_A,
    });
    const executorStore: ByteStore = createLocalByteStore({
      backendId: 'local-executor',
      root: executorRoot,
      scope: SCOPE_A,
    });
    const remoteBackup = createMemoryByteStore({
      backendId: 'remote-backup-store',
      scope: SCOPE_A,
    });

    const bytesA = new TextEncoder().encode('Appendix A canonical data\n');
    const bytesB = new TextEncoder().encode('Appendix B unreturned data\n');

    // Executor produces both A and B; only A returns to canonical storage.
    const execA = await executorStore.put({ ...SCOPE_A, path: 'outputs/a.txt' }, bytesA);
    const execB = await executorStore.put({ ...SCOPE_A, path: 'outputs/b.txt' }, bytesB);
    const canonA = await canonicalStore.put({ ...SCOPE_A, path: 'outputs/a.txt' }, bytesA);
    expect(execA.ok && execB.ok && canonA.ok).toBe(true);
    if (!execA.ok || !execB.ok || !canonA.ok) return;

    // Separate executor cleanup deletes A (proved in canonical store) and RETAINS B (missing in canonical store).
    const cleanup = await cleanupExecutorStoreAfterCanonicalProof(executorStore, canonicalStore, [
      execA.value.reference,
      execB.value.reference,
    ]);
    expect(cleanup.cleanedPaths).toEqual(['outputs/a.txt']);
    expect(cleanup.retainedWithoutCanonicalProof).toEqual([
      {
        path: 'outputs/b.txt',
        failure: expect.objectContaining({ status: 'unavailable', reason: 'missing' }),
      },
    ]);
    // Verify executor copy of A is gone while canonical copy of A and executor copy of B survive intact.
    expect((await executorStore.read(execA.value.reference)).ok).toBe(false);
    expect((await canonicalStore.verify(canonA.value.reference)).ok).toBe(true);
    expect((await executorStore.verify(execB.value.reference)).ok).toBe(true);

    // Remote backup replication of A + missing B reports incomplete truthfully (missing bytes stay unknown).
    const partialBackup = await replicateVerifiedBackup(canonicalStore, remoteBackup.store, [
      canonA.value.reference,
      execB.value.reference,
    ]);
    expect(partialBackup.complete).toBe(false);
    expect(partialBackup.verified).toHaveLength(1);
    expect(partialBackup.verified[0]?.backendId).toBe('remote-backup-store');
    expect(partialBackup.unavailable).toHaveLength(1);
    expect(partialBackup.unavailable[0]?.failure).toMatchObject({
      status: 'unavailable',
      reason: 'missing',
    });

    // Complete remote backup after B returns to canonical storage verifies both replicas.
    const canonB = await canonicalStore.put({ ...SCOPE_A, path: 'outputs/b.txt' }, bytesB);
    expect(canonB.ok).toBe(true);
    if (!canonB.ok) return;
    const fullBackup = await replicateVerifiedBackup(canonicalStore, remoteBackup.store, [
      canonA.value.reference,
      canonB.value.reference,
    ]);
    expect(fullBackup.complete).toBe(true);
    expect(fullBackup.verified).toHaveLength(2);
    expect(fullBackup.totalBytes).toBe(bytesA.byteLength + bytesB.byteLength);

    // Corrupting one replica in the second store is caught by replica verification while the canonical store stays intact.
    remoteBackup.corruptObjectForTest('outputs/a.txt', new TextEncoder().encode('corrupted'));
    expect(await remoteBackup.store.verify(canonA.value.reference)).toEqual({
      ok: false,
      failure: {
        status: 'unavailable',
        reason: 'changed',
        reference: canonA.value.reference,
      },
    });
    expect((await canonicalStore.verify(canonA.value.reference)).ok).toBe(true);
  });
});
