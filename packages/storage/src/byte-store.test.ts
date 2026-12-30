// openkit-test-platform: posix
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ByteStore,
  type ByteStoreLeaseAuditEvent,
  ByteStoreLeaseManager,
  type ByteStoreMountScope,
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
  vi.useRealTimers();
  vi.restoreAllMocks();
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
        drop(relPath: string) {
          rmSync(join(root, relPath));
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
      drop: handle.dropObjectForTest,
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
      // [C-PM3, C-D3]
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
      vi.useFakeTimers({ now: 1_000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const lease = leases.issueLease({
        ...SCOPE_A,
        grantId: 'grant_001',
        allowedPrefix: 'reports/q4',
        ttlMs: 10_000,
      });
      vi.setSystemTime(2_000);
      const read1 = await store.read(ref, { lease });
      vi.setSystemTime(3_000);
      const read2 = await store.read(ref, { lease });
      expect(read1.ok && read2.ok).toBe(true);
      if (read1.ok)
        expect(new TextDecoder().decode(read1.value.bytes)).toBe('Verified table v1: revenue=42\n');
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.kind).toBe('lease.issued');

      // Sibling path `reports-secret/private.csv` is refused under the `reports/q4` lease.
      const siblingRead = await store.read(siblingRes.value.reference, {
        lease,
      });
      expect(siblingRead).toEqual({ ok: false, failure: { status: 'denied' } });

      // Expiry ends the lease immediately and emits one lease.expired event.
      vi.setSystemTime(11_000);
      const staleClock = { leaseId: lease.leaseId, nowMs: 3_000 };
      const expiredRead = await store.read(ref, { lease: staleClock });
      expect(expiredRead).toEqual({ ok: false, failure: { status: 'denied' } });
      expect(auditEvents.map((event) => event.kind)).toEqual(['lease.issued', 'lease.expired']);

      // Explicit revocation ends an active lease immediately and emits one lease.revoked event.
      vi.setSystemTime(20_000);
      const lease2 = leases.issueLease({
        ...SCOPE_A,
        grantId: 'grant_002',
        allowedPrefix: 'reports',
        ttlMs: 60_000,
      });
      vi.setSystemTime(21_000);
      expect(leases.revokeLease(lease2.leaseId)).toBe(true);
      vi.setSystemTime(22_000);
      expect(await store.read(ref, { lease: lease2 })).toEqual({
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

  it.each(['local', 'memory'] as const)(
    '%s refuses another base’s lease and expires an unused grant exactly once',
    async (kind) => {
      const events: ByteStoreLeaseAuditEvent[] = [];
      const leases = new ByteStoreLeaseManager({ onLifecycleEvent: (event) => events.push(event) });
      const { store } = createStorePair(kind, leases);
      const stored = await store.put({ ...SCOPE_A, path: 'same/file' }, Buffer.from('A'));
      if (!stored.ok) throw new Error('Failed to create the leased object');
      vi.useFakeTimers({ now: 1_000 });
      const knowledgeBaseId = 'kb_00000000-0000-7000-8000-000000000002';
      const grant = {
        ...SCOPE_A,
        knowledgeBaseId,
        grantId: 'grant',
        allowedPrefix: 'same',
        ttlMs: 100,
      };
      const lease = leases.issueLease(grant);
      Reflect.set(lease, 'knowledgeBaseId', KB_A);
      expect(await store.read(stored.value.reference, { lease })).toEqual({
        ok: false,
        failure: { status: 'denied' },
      });
      const unused = leases.issueLease(grant);
      Reflect.set(unused, 'expiresAtMs', 9_999);
      vi.advanceTimersByTime(100);
      expect(
        events.map(({ kind, knowledgeBaseId, occurredAtMs }) => [
          kind,
          knowledgeBaseId,
          occurredAtMs,
        ])
      ).toEqual([
        ['lease.issued', knowledgeBaseId, 1_000],
        ['lease.issued', knowledgeBaseId, 1_000],
        ['lease.expired', knowledgeBaseId, 1_100],
        ['lease.expired', knowledgeBaseId, 1_100],
      ]);
      expect(leases.revokeLease(unused.leaseId)).toBe(false);
      expect(events).toHaveLength(4);
    }
  );

  it('snapshots a pending local put and refuses oversize reads before allocating the body', async () => {
    const { store } = createStorePair('local', new ByteStoreLeaseManager());
    const bytes = Buffer.alloc(123457, 65);
    const pending = store.put({ ...SCOPE_A, path: 'snapshot' }, bytes);
    bytes.fill(66);
    const written = await pending;
    if (!written.ok) throw new Error('Failed to write the snapshot');
    const read = await store.read(written.value.reference);
    expect(read.ok && Buffer.from(read.value.bytes).equals(Buffer.alloc(bytes.length, 65))).toBe(
      true
    );
    const allocation = vi.spyOn(Buffer, 'allocUnsafe');
    expect(await store.read(written.value.reference, { maxBytes: 1 })).toEqual({
      ok: false,
      failure: { status: 'resource-limited' },
    });
    expect(allocation).not.toHaveBeenCalledWith(bytes.length);
  });

  it.each(['local', 'memory'] as const)(
    '%s read and verify reject wrong scope, missing bytes and a stale reference without disturbing its replacement',
    async (kind) => {
      const { store, drop } = createStorePair(kind, new ByteStoreLeaseManager());
      const canonical = createMemoryByteStore({ backendId: 'canonical', scope: SCOPE_A }).store;
      const locator = { ...SCOPE_A, path: 'same' };
      const original = await store.put(locator, Buffer.from('A'));
      if (!original.ok) throw new Error('Failed to create original');
      const ref = original.value.reference;
      expect((await canonical.put(locator, Buffer.from('A'))).ok).toBe(true);
      expect((await store.verify(ref)).ok).toBe(true);
      const other = { ...ref, knowledgeBaseId: 'kb_00000000-0000-7000-8000-000000000002' };
      const denied = { ok: false, failure: { status: 'denied' } };
      expect(await store.verify(other)).toEqual(denied);
      expect(await store.read(other)).toEqual(denied);
      const unrelated = createMemoryByteStore({ backendId: 'unrelated', scope: SCOPE_B }).store;
      expect((await unrelated.put({ ...SCOPE_B, path: locator.path }, Buffer.from('A'))).ok).toBe(
        true
      );
      expect(await unrelated.verify(ref)).toEqual(denied);
      expect(await unrelated.read(ref)).toEqual(denied);
      expect((await store.read(ref)).ok).toBe(true);
      drop(locator.path);
      const missing = {
        ok: false,
        failure: { status: 'unavailable', reason: 'missing', reference: ref },
      };
      expect(await store.verify(ref)).toEqual(missing);
      expect(await store.read(ref)).toEqual(missing);
      const replacement = await store.put(locator, Buffer.from('B'));
      if (!replacement.ok) throw new Error('Failed to reuse path');
      const changed = {
        ok: false,
        failure: { status: 'unavailable', reason: 'changed', reference: ref },
      };
      expect(await store.verify(ref)).toEqual(changed);
      expect(await store.read(ref)).toEqual(changed);
      expect((await store.verify(replacement.value.reference)).ok).toBe(true);
      expect((await canonical.verify(ref)).ok).toBe(true);
    }
  );

  it('refuses a matching object reached through a linked directory below the local root', async () => {
    const root = makeRoot('openkit-bytestore-local-');
    const outside = makeRoot('openkit-bytestore-outside-');
    const store = createLocalByteStore({ backendId: 'local', root, scope: SCOPE_A });
    const source = createLocalByteStore({ backendId: 'outside', root: outside, scope: SCOPE_A });
    const locator = { ...SCOPE_A, path: 'linked/nested/file' };
    const bytes = Buffer.from('A');
    const written = await source.put(locator, bytes);
    if (!written.ok) throw new Error('Failed to create independent object');
    symlinkSync(join(outside, 'linked'), join(root, 'linked'));
    expect((await store.read(written.value.reference)).ok).toBe(false);
    expect((await store.verify(written.value.reference)).ok).toBe(false);
    expect((await store.put(locator, bytes)).ok).toBe(false);
  });

  it('keeps returned bytes independently of the executor copy and detects missing or corrupt backup replicas', async () => {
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
    if (!execA.ok || !execB.ok) throw new Error('Failed to create executor objects');
    const returned = await executorStore.read(execA.value.reference);
    if (!returned.ok) throw new Error('Failed to read executor A');
    const canonA = await canonicalStore.put(
      { ...SCOPE_A, path: 'outputs/a.txt' },
      returned.value.bytes
    );
    expect(execA.ok && execB.ok && canonA.ok).toBe(true);
    if (!canonA.ok) throw new Error('Failed to store canonical A');
    expect(canonA.value.reference).toEqual(execA.value.reference);
    expect((await canonicalStore.verify(execA.value.reference)).ok).toBe(true);
    expect(await canonicalStore.verify(execB.value.reference)).toMatchObject({
      ok: false,
      failure: { status: 'unavailable', reason: 'missing' },
    });

    // A second backend name for the executor loses A with it. Only the separate root keeps A.
    const alias = createLocalByteStore({ backendId: 'alias', root: executorRoot, scope: SCOPE_A });
    expect((await alias.verify(execA.value.reference)).ok).toBe(true);
    rmSync(join(executorRoot, 'outputs/a.txt'));
    const absent = { ok: false, failure: { status: 'unavailable', reason: 'missing' } };
    expect(await alias.verify(execA.value.reference)).toMatchObject(absent);
    expect(await executorStore.read(execA.value.reference)).toMatchObject(absent);
    const kept = await canonicalStore.read(execA.value.reference);
    if (!kept.ok) throw new Error('Canonical A was not readable');
    expect(Uint8Array.from(kept.value.bytes)).toEqual(bytesA);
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
