import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type ContentReference,
  ContentReferenceSchema,
  compareCodeUnits,
  type KnowledgeOwnerScope,
} from '@openkit/protocol';
import { STORAGE_LIMITS, type StorageContent, type StorageFailure } from './contract.js';
import {
  assertCanonicalDirectoryAsync,
  ensureTreeDirectory,
  readCanonicalFileAsync,
  removePrivateFileAsync,
  writeCanonicalFileAtomicAsync,
} from './local.js';

/** Logical mount boundary owned by one scope; a locator never confers cross-scope access. */
export interface ByteStoreMountScope {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string | null;
  readonly mount: string;
}

/** Confined object address within one ByteStore mount. */
export interface ByteStoreLocator extends ByteStoreMountScope {
  readonly path: string;
}

/** Discriminated public outcome that never leaks host paths or substitutes different bytes. */
export type ByteStoreResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: StorageFailure };

/** Observed replica verification result for one committed ContentReference. */
export interface ByteStoreReplicaVerification {
  readonly backendId: string;
  readonly verified: true;
  readonly byteLength: number;
  readonly contentDigest: string;
  readonly reference: ContentReference;
}

/** One entry returned by a bounded mount listing. */
export interface ByteStoreListedEntry {
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Lifecycle-only audit event for storage access leases (A-STO-108: per lifecycle, never per byte). */
export interface ByteStoreLeaseAuditEvent extends ByteStoreMountScope {
  readonly kind: 'lease.issued' | 'lease.revoked' | 'lease.expired';
  readonly leaseId: string;
  readonly grantId: string;
  readonly allowedPrefix: string;
  readonly occurredAtMs: number;
}

/** Active read-only lease binding a Policy grant to one confined mount prefix and expiry. */
export interface ByteStoreLease extends ByteStoreMountScope {
  readonly leaseId: string;
  readonly grantId: string;
  readonly allowedPrefix: string;
  readonly mode: 'read-only';
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/** Read-only lease reference passed to ByteStore.read when scoped lease enforcement applies. */
export interface ByteStoreLeaseCheck {
  readonly leaseId: string;
}

/** Portable byte-store interface shared by local and non-local backends (A-STO-106..108). */
export interface ByteStore {
  readonly backendId: string;
  readonly scope: ByteStoreMountScope;
  put(
    locator: ByteStoreLocator,
    bytes: Uint8Array,
    options?: { readonly mediaType?: string }
  ): Promise<ByteStoreResult<StorageContent>>;
  read(
    reference: ContentReference,
    options?: {
      readonly maxBytes?: number;
      readonly lease?: ByteStoreLeaseCheck;
    }
  ): Promise<ByteStoreResult<{ readonly bytes: Uint8Array; readonly content: StorageContent }>>;
  verify(reference: ContentReference): Promise<ByteStoreResult<ByteStoreReplicaVerification>>;
  delete(reference: ContentReference): Promise<ByteStoreResult<{ readonly deleted: boolean }>>;
  listMount(prefix?: string): Promise<ByteStoreResult<readonly ByteStoreListedEntry[]>>;
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isSafeRelativePath(path: string, allowEmpty: boolean): boolean {
  if (path.length === 0) return allowEmpty;
  if (path.startsWith('/') || path.endsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false;
  }
  const segments = path.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function pathWithinPrefix(path: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function sameMountScope(left: ByteStoreMountScope, right: ByteStoreMountScope): boolean {
  return (
    left.mount === right.mount &&
    left.knowledgeBaseId === right.knowledgeBaseId &&
    isDeepStrictEqual(left.ownerScope, right.ownerScope)
  );
}

function buildContentReference(locator: ByteStoreLocator, contentDigest: string): ContentReference {
  return ContentReferenceSchema.parse({
    knowledgeBaseId: locator.knowledgeBaseId,
    contentDigest,
    availability: 'available',
    range: null,
    locator: {
      mount: locator.mount,
      path: locator.path,
      ownerScope: locator.ownerScope,
    },
  });
}

function failureFromLocalError(error: unknown, reference?: ContentReference): StorageFailure {
  if (
    typeof error === 'object' &&
    error !== null &&
    'result' in error &&
    typeof (error as { result?: { status?: unknown } }).result?.status === 'string'
  ) {
    const failure = (error as { result: StorageFailure }).result;
    if (failure.status === 'unavailable' && reference && !failure.reference) {
      return { ...failure, reference };
    }
    return failure;
  }
  if (
    error instanceof Error &&
    error.message === 'Canonical input size exceeds its allowed byte bound.'
  ) {
    return { status: 'resource-limited' };
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') {
    return { status: 'unavailable', reason: 'missing', ...(reference ? { reference } : {}) };
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
    return { status: 'unavailable', reason: 'inaccessible', ...(reference ? { reference } : {}) };
  }
  return { status: 'failed' };
}

/** Manages in-memory read-only storage access leases under existing Policy grants (A-STO-108). */
export class ByteStoreLeaseManager {
  readonly #leases = new Map<string, { lease: ByteStoreLease; timer: NodeJS.Timeout }>();
  readonly #onLifecycleEvent: ((event: ByteStoreLeaseAuditEvent) => void) | undefined;

  constructor(options?: {
    readonly onLifecycleEvent?: (event: ByteStoreLeaseAuditEvent) => void;
  }) {
    this.#onLifecycleEvent = options?.onLifecycleEvent;
  }

  /** Issues one time-bounded read-only lease for a confined mount prefix. */
  issueLease(
    input: ByteStoreMountScope & {
      readonly grantId: string;
      readonly allowedPrefix: string;
      readonly ttlMs: number;
    }
  ): ByteStoreLease {
    if (
      !input.grantId.trim() ||
      !input.mount.trim() ||
      !isSafeRelativePath(input.allowedPrefix, true) ||
      !Number.isSafeInteger(input.ttlMs) ||
      input.ttlMs <= 0
    ) {
      throw new Error('Invalid storage lease parameters.');
    }
    const issuedAtMs = Date.now();
    const lease: ByteStoreLease = Object.freeze({
      leaseId: `lease_${randomUUID()}`,
      grantId: input.grantId,
      ownerScope: Object.freeze({ ...input.ownerScope }),
      knowledgeBaseId: input.knowledgeBaseId,
      mount: input.mount,
      allowedPrefix: input.allowedPrefix,
      mode: 'read-only',
      issuedAtMs,
      expiresAtMs: issuedAtMs + input.ttlMs,
    });
    this.#schedule(lease, input.ttlMs);
    this.#audit('lease.issued', lease, issuedAtMs);
    return lease;
  }

  #audit(kind: ByteStoreLeaseAuditEvent['kind'], lease: ByteStoreLease, occurredAtMs: number) {
    this.#onLifecycleEvent?.({
      kind,
      knowledgeBaseId: lease.knowledgeBaseId,
      leaseId: lease.leaseId,
      grantId: lease.grantId,
      ownerScope: lease.ownerScope,
      mount: lease.mount,
      allowedPrefix: lease.allowedPrefix,
      occurredAtMs,
    });
  }

  #schedule(lease: ByteStoreLease, delay: number) {
    const timer = setTimeout(
      () => {
        const now = Date.now();
        if (this.#active(lease.leaseId, now)) this.#schedule(lease, lease.expiresAtMs - now);
      },
      Math.min(delay, 2_147_483_647)
    );
    this.#leases.set(lease.leaseId, { lease, timer: timer.unref() });
  }

  // A read or revoke can run after the deadline but before the timer callback.
  #active(leaseId: string, now: number) {
    const entry = this.#leases.get(leaseId);
    if (!entry || now < entry.lease.expiresAtMs) return entry;
    clearTimeout(entry.timer);
    this.#leases.delete(leaseId);
    this.#audit('lease.expired', entry.lease, entry.lease.expiresAtMs);
    return undefined;
  }

  /** Revokes one active lease immediately and emits a single lifecycle audit event. */
  revokeLease(leaseId: string): boolean {
    const now = Date.now();
    const entry = this.#active(leaseId, now);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.#leases.delete(leaseId);
    this.#audit('lease.revoked', entry.lease, now);
    return true;
  }

  /** Validates one lease against target scope, mount, confined path prefix, expiry, and revocation. */
  validateRead(leaseId: string, target: ByteStoreLocator): ByteStoreResult<ByteStoreLease> {
    const lease = this.#active(leaseId, Date.now())?.lease;
    if (
      !lease ||
      !sameMountScope(lease, target) ||
      !isSafeRelativePath(target.path, false) ||
      !pathWithinPrefix(target.path, lease.allowedPrefix)
    ) {
      return { ok: false, failure: { status: 'denied' } };
    }
    return { ok: true, value: lease };
  }
}

function validateReferenceForStore(
  storeScope: ByteStoreMountScope,
  input: ContentReference
): ByteStoreResult<ContentReference> {
  const parsed = ContentReferenceSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, failure: { status: 'invalid-request' } };
  }
  const ref = parsed.data;
  if (ref.availability !== 'available' || ref.locator === null) {
    return {
      ok: false,
      failure: { status: 'unavailable', reason: 'missing', reference: ref },
    };
  }
  if (
    ref.knowledgeBaseId !== storeScope.knowledgeBaseId ||
    ref.locator.mount !== storeScope.mount ||
    !isDeepStrictEqual(ref.locator.ownerScope, storeScope.ownerScope)
  ) {
    return { ok: false, failure: { status: 'denied' } };
  }
  if (!isSafeRelativePath(ref.locator.path, false)) {
    return { ok: false, failure: { status: 'invalid-request' } };
  }
  return { ok: true, value: ref };
}

// Reopening the same directory does not establish independent custody.
const localRoots = new WeakMap<ByteStore, string>();
// Puts only create. Exclude competing removals until the checked object has been unlinked.
const deleting = new Set<string>();

/** Local filesystem ByteStore backed by existing verified `@openkit/storage` local.ts helpers. */
export function createLocalByteStore(options: {
  readonly backendId: string;
  readonly root: string;
  readonly scope: ByteStoreMountScope;
  readonly leases?: ByteStoreLeaseManager;
}): ByteStore {
  const root = resolve(options.root);
  const { backendId, scope, leases } = options;

  const resolveConfined = (relativePath: string): string | null => {
    if (!isSafeRelativePath(relativePath, false)) return null;
    const target = resolve(root, relativePath);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return target;
  };

  const store: ByteStore = {
    backendId,
    scope,

    async put(locator, bytes, putOptions) {
      if (!sameMountScope(locator, scope) || !isSafeRelativePath(locator.path, false)) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      if (bytes.byteLength > STORAGE_LIMITS.contentBytes) {
        return { ok: false, failure: { status: 'resource-limited' } };
      }
      const target = resolveConfined(locator.path);
      if (!target) return { ok: false, failure: { status: 'invalid-request' } };
      const copy = Buffer.from(bytes);
      const digest = sha256Digest(copy);
      const reference = buildContentReference(locator, digest);

      try {
        await assertCanonicalDirectoryAsync(root);
        // Check if an immutable object already exists at this locator; refuse silent replacement.
        try {
          const existing = await readCanonicalFileAsync(target);
          if (sha256Digest(existing) !== digest) {
            return {
              ok: false,
              failure: { status: 'unavailable', reason: 'changed', reference },
            };
          }
          return {
            ok: true,
            value: {
              reference,
              byteLength: existing.byteLength,
              mediaType: putOptions?.mediaType ?? 'application/octet-stream',
            },
          };
        } catch (existingError) {
          const code = (existingError as NodeJS.ErrnoException | undefined)?.code;
          const failureStatus = (existingError as { result?: StorageFailure } | undefined)?.result;
          if (
            code !== 'ENOENT' &&
            !(failureStatus?.status === 'unavailable' && failureStatus.reason === 'missing')
          ) {
            return { ok: false, failure: failureFromLocalError(existingError, reference) };
          }
        }
        await ensureTreeDirectory(dirname(target));
        await writeCanonicalFileAtomicAsync(
          target,
          copy,
          copy.byteLength,
          undefined,
          0o600,
          'create'
        );
        return {
          ok: true,
          value: {
            reference,
            byteLength: copy.byteLength,
            mediaType: putOptions?.mediaType ?? 'application/octet-stream',
          },
        };
      } catch (error) {
        return { ok: false, failure: failureFromLocalError(error, reference) };
      }
    },

    async read(reference, readOptions) {
      const validated = validateReferenceForStore(scope, reference);
      if (!validated.ok) return validated;
      const ref = validated.value;
      const locator = ref.locator!;
      if (readOptions?.lease) {
        if (!leases) return { ok: false, failure: { status: 'denied' } };
        const leaseCheck = leases.validateRead(readOptions.lease.leaseId, {
          ...locator,
          knowledgeBaseId: ref.knowledgeBaseId,
        });
        if (!leaseCheck.ok) return leaseCheck;
      }
      const maxBytes = readOptions?.maxBytes ?? STORAGE_LIMITS.contentBytes;
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        maxBytes > STORAGE_LIMITS.contentBytes
      ) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      const target = resolveConfined(locator.path);
      if (!target) return { ok: false, failure: { status: 'invalid-request' } };
      try {
        await assertCanonicalDirectoryAsync(root);
        const bytes = await readCanonicalFileAsync(target, undefined, undefined, maxBytes);
        if (sha256Digest(bytes) !== ref.contentDigest) {
          return {
            ok: false,
            failure: { status: 'unavailable', reason: 'changed', reference: ref },
          };
        }
        return {
          ok: true,
          value: {
            bytes,
            content: {
              reference: ref,
              byteLength: bytes.byteLength,
              mediaType: 'application/octet-stream',
            },
          },
        };
      } catch (error) {
        return { ok: false, failure: failureFromLocalError(error, ref) };
      }
    },

    async verify(reference) {
      const res = await this.read(reference);
      if (!res.ok) return res;
      return {
        ok: true,
        value: {
          backendId,
          verified: true,
          byteLength: res.value.content.byteLength,
          contentDigest: res.value.content.reference.contentDigest,
          reference: res.value.content.reference,
        },
      };
    },

    async delete(reference) {
      const checked = validateReferenceForStore(scope, reference);
      if (!checked.ok) return checked;
      const target = resolveConfined(checked.value.locator!.path);
      if (!target) return { ok: false, failure: { status: 'invalid-request' } };
      if (deleting.has(target)) return { ok: false, failure: { status: 'rescan-required' } };
      deleting.add(target);
      try {
        const current = await store.read(checked.value);
        if (!current.ok) return current;
        await removePrivateFileAsync(target);
        return { ok: true, value: { deleted: true } };
      } catch (error) {
        return { ok: false, failure: failureFromLocalError(error) };
      } finally {
        deleting.delete(target);
      }
    },

    async listMount(prefix = '') {
      if (!isSafeRelativePath(prefix, true)) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      try {
        await assertCanonicalDirectoryAsync(root);
        const found: ByteStoreListedEntry[] = [];
        const walk = async (relDir: string): Promise<void> => {
          const absDir = relDir ? join(root, relDir) : root;
          await assertCanonicalDirectoryAsync(absDir);
          const entries = await readdir(absDir, { withFileTypes: true });
          entries.sort((left, right) => compareCodeUnits(left.name, right.name));
          for (const entry of entries) {
            const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
            if (entry.isSymbolicLink()) {
              continue;
            }
            if (entry.isDirectory()) {
              if (
                !prefix ||
                pathWithinPrefix(relPath, prefix) ||
                pathWithinPrefix(prefix, relPath)
              ) {
                await walk(relPath);
              }
              continue;
            }
            if (!entry.isFile()) continue;
            if (prefix && !pathWithinPrefix(relPath, prefix)) continue;
            if (found.length >= STORAGE_LIMITS.scanEntries) {
              throw { result: { status: 'resource-limited' } satisfies StorageFailure };
            }
            const bytes = await readCanonicalFileAsync(join(root, relPath));
            found.push({
              path: relPath,
              byteLength: bytes.byteLength,
              contentDigest: sha256Digest(bytes),
            });
          }
        };
        await walk('');
        return { ok: true, value: found };
      } catch (error) {
        return { ok: false, failure: failureFromLocalError(error) };
      }
    },
  };
  localRoots.set(store, root);
  return store;
}

/** Second ByteStore implementation backed by an isolated in-memory object map (non-local store proof). */
export interface MemoryByteStoreHandle {
  readonly store: ByteStore;
  /** Replaces stored bytes directly to test replica corruption detection without altering locators. */
  corruptObjectForTest(relativePath: string, bytes: Uint8Array): void;
  /** Removes stored bytes directly to test missing-byte unknown semantics. */
  dropObjectForTest(relativePath: string): void;
}

/** Creates an isolated non-local ByteStore speaking the exact same public ByteStore contract. */
export function createMemoryByteStore(options: {
  readonly backendId: string;
  readonly scope: ByteStoreMountScope;
  readonly leases?: ByteStoreLeaseManager;
}): MemoryByteStoreHandle {
  const { backendId, scope, leases } = options;
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly mediaType: string }>();

  const store: ByteStore = {
    backendId,
    scope,

    async put(locator, bytes, putOptions) {
      if (!sameMountScope(locator, scope) || !isSafeRelativePath(locator.path, false)) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      if (bytes.byteLength > STORAGE_LIMITS.contentBytes) {
        return { ok: false, failure: { status: 'resource-limited' } };
      }
      const copy = Uint8Array.from(bytes);
      const digest = sha256Digest(copy);
      const reference = buildContentReference(locator, digest);
      const existing = objects.get(locator.path);
      if (existing) {
        if (sha256Digest(existing.bytes) !== digest) {
          return {
            ok: false,
            failure: { status: 'unavailable', reason: 'changed', reference },
          };
        }
        return {
          ok: true,
          value: {
            reference,
            byteLength: existing.bytes.byteLength,
            mediaType: existing.mediaType,
          },
        };
      }
      const mediaType = putOptions?.mediaType ?? 'application/octet-stream';
      objects.set(locator.path, { bytes: copy, mediaType });
      return {
        ok: true,
        value: { reference, byteLength: copy.byteLength, mediaType },
      };
    },

    async read(reference, readOptions) {
      const validated = validateReferenceForStore(scope, reference);
      if (!validated.ok) return validated;
      const ref = validated.value;
      const locator = ref.locator!;
      if (readOptions?.lease) {
        if (!leases) return { ok: false, failure: { status: 'denied' } };
        const leaseCheck = leases.validateRead(readOptions.lease.leaseId, {
          ...locator,
          knowledgeBaseId: ref.knowledgeBaseId,
        });
        if (!leaseCheck.ok) return leaseCheck;
      }
      const maxBytes = readOptions?.maxBytes ?? STORAGE_LIMITS.contentBytes;
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        maxBytes > STORAGE_LIMITS.contentBytes
      ) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      const entry = objects.get(locator.path);
      if (!entry) {
        return {
          ok: false,
          failure: { status: 'unavailable', reason: 'missing', reference: ref },
        };
      }
      if (entry.bytes.byteLength > maxBytes) {
        return { ok: false, failure: { status: 'resource-limited' } };
      }
      if (sha256Digest(entry.bytes) !== ref.contentDigest) {
        return {
          ok: false,
          failure: { status: 'unavailable', reason: 'changed', reference: ref },
        };
      }
      return {
        ok: true,
        value: {
          bytes: Uint8Array.from(entry.bytes),
          content: {
            reference: ref,
            byteLength: entry.bytes.byteLength,
            mediaType: entry.mediaType,
          },
        },
      };
    },

    async verify(reference) {
      const res = await this.read(reference);
      if (!res.ok) return res;
      return {
        ok: true,
        value: {
          backendId,
          verified: true,
          byteLength: res.value.content.byteLength,
          contentDigest: res.value.content.reference.contentDigest,
          reference: res.value.content.reference,
        },
      };
    },

    async delete(reference) {
      const checked = validateReferenceForStore(scope, reference);
      if (!checked.ok) return checked;
      const path = checked.value.locator!.path;
      const entry = objects.get(path);
      if (entry && sha256Digest(entry.bytes) !== checked.value.contentDigest) {
        return { ok: false, failure: { status: 'unavailable', reason: 'changed', reference } };
      }
      return { ok: true, value: { deleted: objects.delete(path) } };
    },

    async listMount(prefix = '') {
      if (!isSafeRelativePath(prefix, true)) {
        return { ok: false, failure: { status: 'invalid-request' } };
      }
      const paths = [...objects.keys()].sort(compareCodeUnits);
      const found: ByteStoreListedEntry[] = [];
      for (const path of paths) {
        if (prefix && !pathWithinPrefix(path, prefix)) continue;
        if (found.length >= STORAGE_LIMITS.scanEntries) {
          return { ok: false, failure: { status: 'resource-limited' } };
        }
        const entry = objects.get(path)!;
        found.push({
          path,
          byteLength: entry.bytes.byteLength,
          contentDigest: sha256Digest(entry.bytes),
        });
      }
      return { ok: true, value: found };
    },
  };

  return {
    store,
    corruptObjectForTest(relativePath, bytes) {
      const existing = objects.get(relativePath);
      objects.set(relativePath, {
        bytes: Uint8Array.from(bytes),
        mediaType: existing?.mediaType ?? 'application/octet-stream',
      });
    },
    dropObjectForTest(relativePath) {
      objects.delete(relativePath);
    },
  };
}

/** Evidence produced by replicating a set of committed ContentReferences to a backup/replica store. */
export interface RemoteBackupReplicationReport {
  readonly sourceBackendId: string;
  readonly targetBackendId: string;
  readonly complete: boolean;
  readonly verified: readonly ByteStoreReplicaVerification[];
  readonly unavailable: readonly {
    readonly reference: ContentReference;
    readonly failure: StorageFailure;
  }[];
  readonly totalBytes: number;
}

/**
 * Replicates committed bytes across two ByteStores and independently verifies every target replica.
 * Missing or altered source/replica bytes stay explicitly unavailable; never claims complete backup.
 */
export async function replicateVerifiedBackup(
  source: ByteStore,
  target: ByteStore,
  references: readonly ContentReference[]
): Promise<RemoteBackupReplicationReport> {
  const verified: ByteStoreReplicaVerification[] = [];
  const unavailable: { readonly reference: ContentReference; readonly failure: StorageFailure }[] =
    [];
  let totalBytes = 0;

  for (const reference of references) {
    const readRes = await source.read(reference);
    if (!readRes.ok) {
      unavailable.push({ reference, failure: readRes.failure });
      continue;
    }
    const targetLocator: ByteStoreLocator = {
      ...target.scope,
      path: reference.locator!.path,
    };
    const putRes = await target.put(targetLocator, readRes.value.bytes, {
      mediaType: readRes.value.content.mediaType,
    });
    if (!putRes.ok) {
      unavailable.push({ reference, failure: putRes.failure });
      continue;
    }
    const verifyRes = await target.verify(putRes.value.reference);
    if (!verifyRes.ok) {
      unavailable.push({ reference, failure: verifyRes.failure });
      continue;
    }
    verified.push(verifyRes.value);
    totalBytes += verifyRes.value.byteLength;
  }

  return {
    sourceBackendId: source.backendId,
    targetBackendId: target.backendId,
    complete: unavailable.length === 0,
    verified,
    unavailable,
    totalBytes,
  };
}

/** Outcome of separate executor cleanup after proving canonical custody (A-STO-44). */
export interface ExecutorCleanupReport {
  readonly cleanedPaths: readonly string[];
  readonly retainedWithoutCanonicalProof: readonly {
    readonly path: string;
    readonly failure: StorageFailure;
  }[];
}

/**
 * Removes executor-side copies only after the canonical ByteStore independently verifies each digest.
 * Any reference missing or altered in canonical storage keeps its executor copy intact.
 */
export async function cleanupExecutorStoreAfterCanonicalProof(
  executorStore: ByteStore,
  canonicalStore: ByteStore,
  references: readonly ContentReference[]
): Promise<ExecutorCleanupReport> {
  const cleanedPaths: string[] = [];
  const retainedWithoutCanonicalProof: {
    readonly path: string;
    readonly failure: StorageFailure;
  }[] = [];

  const root = localRoots.get(executorStore);
  const shared =
    executorStore.backendId === canonicalStore.backendId ||
    (root !== undefined && root === localRoots.get(canonicalStore));
  for (const reference of references) {
    const checked = validateReferenceForStore(executorStore.scope, reference);
    const path = reference.locator?.path ?? '';
    if (shared || !checked.ok) {
      retainedWithoutCanonicalProof.push({
        path,
        failure: checked.ok ? { status: 'denied' } : checked.failure,
      });
      continue;
    }
    const proof = await canonicalStore.verify(checked.value);
    if (!proof.ok) {
      retainedWithoutCanonicalProof.push({ path, failure: proof.failure });
      continue;
    }
    const removed = await executorStore.delete(checked.value);
    if (removed.ok && removed.value.deleted) {
      cleanedPaths.push(path);
    } else {
      retainedWithoutCanonicalProof.push({
        path,
        failure: removed.ok
          ? { status: 'unavailable', reason: 'missing', reference: checked.value }
          : removed.failure,
      });
    }
  }

  return { cleanedPaths, retainedWithoutCanonicalProof };
}
