import type { PortOutcome, PortStorageScope } from '@openkit/protocol';
import type {
  StorageAccess,
  StorageChunk,
  StorageContent,
  StorageFailure,
  StorageLocator,
  StorageResult,
  StorageScan,
  StorageService,
  StorageStage,
} from './contract.js';
import {
  copyVerifiedFile,
  createPrivateTree,
  publishDurableFile,
  removePrivateTree,
} from './local.js';

/** Closed refusal codes emitted by the Files (P02) port. */
export type FilesRefusalCode =
  | 'access_denied'
  | 'invalid_request'
  | 'resource_limited'
  | 'rescan_required'
  | 'content_unavailable'
  | 'cross_scope_reuse_forbidden'
  | 'premature_publication_refused'
  | 'verification_failed';

/** Two-operation dependency-free private-tree byte contract permitted to the guest Worker Shim. */
export interface PrivateTreeBytePort {
  createPrivateTree(parent: string, prefix: string): Promise<string>;
  removePrivateTree(path: string): Promise<void>;
}

/** Injected NanoCore scope-mount publisher (`publishImmutableContent`) keeping `@openkit/storage` app-free. */
export type ImmutableContentPublisher = (input: {
  readonly storage: StorageService;
  readonly access: StorageAccess;
  readonly stage: StorageStage;
  readonly mountRoot: string;
}) => Promise<StorageContent>;

/**
 * P02 · Files public port (`packages/storage/src/index.ts`).
 *
 * Publishes and serves authorized content within its storage scope, enforces separate
 * Server/User/Workspace blob namespaces without cross-scope deduplication, and shares
 * dependency-free verified byte primitives with `Database` (M2 §0 N1, `docs/core/storage.md`).
 */
export interface FilesPort {
  /** Observes byte identity and media type under current `StorageAccess`. */
  stat(request: {
    readonly access: StorageAccess;
    readonly locator: StorageLocator;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageContent, FilesRefusalCode>>;

  /** Reads one digest-verified bounded byte chunk under current `StorageAccess`. */
  readChunk(request: {
    readonly access: StorageAccess;
    readonly content: StorageContent;
    readonly offset: number;
    readonly length: number;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageChunk, FilesRefusalCode>>;

  /** Scans one shallow directory page under current `StorageAccess`. */
  scanDirectory(request: {
    readonly access: StorageAccess;
    readonly directory: StorageLocator;
    readonly limit: number;
    readonly cursor?: string;
    readonly nameIncludes?: string;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageScan, FilesRefusalCode>>;

  /** Opens a bounded temporary byte stage bound to `access.ownerScope` and mount. */
  beginStage(request: {
    readonly access: StorageAccess;
    readonly locator: StorageLocator;
    readonly maxByteLength: number;
    readonly requestId: string;
  }): Promise<PortOutcome<{ readonly handle: string }, FilesRefusalCode>>;

  /** Appends one base64 chunk to an open stage handle. */
  writeStage(request: {
    readonly access: StorageAccess;
    readonly handle: string;
    readonly data: string;
    readonly requestId: string;
  }): Promise<PortOutcome<{ readonly byteLength: number }, FilesRefusalCode>>;

  /** Seals an open stage handle and returns its verified `StorageStage` descriptor. */
  finishStage(request: {
    readonly access: StorageAccess;
    readonly handle: string;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageStage, FilesRefusalCode>>;

  /** Discards a temporary stage handle without publishing destination bytes. */
  discardStage(request: {
    readonly access: StorageAccess;
    readonly handle: string;
    readonly requestId: string;
  }): Promise<PortOutcome<null, FilesRefusalCode>>;

  /** Publishes sealed stage bytes durably into the owning scope's immutable namespace before SQL commit. */
  publishImmutable(request: {
    readonly access: StorageAccess;
    readonly stage: StorageStage;
    readonly mountRoot: string;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageContent, FilesRefusalCode>>;

  /** Dependency-free verified file copy primitive shared with Database snapshot/migration owners. */
  copyVerifiedBytes(request: {
    readonly copy: Parameters<typeof copyVerifiedFile>[0];
    readonly scope: PortStorageScope;
    readonly requestId: string;
  }): Promise<PortOutcome<Awaited<ReturnType<typeof copyVerifiedFile>>, FilesRefusalCode>>;

  /** Dependency-free atomic durable file publication primitive shared with Database metadata writers. */
  publishDurableBytes(request: {
    readonly destinationPath: string;
    readonly bytes: Uint8Array | string;
    readonly mode?: number;
    readonly scope: PortStorageScope;
    readonly requestId: string;
  }): Promise<PortOutcome<Awaited<ReturnType<typeof publishDurableFile>>, FilesRefusalCode>>;
}

function sameOwnerScope(
  left: StorageAccess['ownerScope'],
  right: StorageAccess['ownerScope']
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'workspace' && right.kind === 'workspace') {
    return left.workspaceId === right.workspaceId;
  }
  if (left.kind === 'user' && right.kind === 'user') {
    return left.userId === right.userId;
  }
  return left.kind === 'server' && right.kind === 'server';
}

function mapFailureCode(failure: StorageFailure): FilesRefusalCode {
  switch (failure.status) {
    case 'denied':
      return 'access_denied';
    case 'invalid-request':
      return 'invalid_request';
    case 'resource-limited':
      return 'resource_limited';
    case 'rescan-required':
      return 'rescan_required';
    case 'unavailable':
      return 'content_unavailable';
    case 'failed':
      return 'verification_failed';
  }
}

function mapStorageResult<T>(
  result: StorageResult<T>,
  requestId: string
): PortOutcome<T, FilesRefusalCode> {
  if (result.status === 'ok') {
    return { status: 'committed', value: result.value };
  }
  const code = mapFailureCode(result);
  return {
    status: 'refused-before-post',
    refusal: {
      code,
      message: `Files operation refused (${result.status}).`,
      owner: 'files',
      requestId,
    },
  };
}

/** Binds the two-operation guest private-tree byte port (`@openkit/storage/private-tree`). */
export function bindPrivateTreeBytePort(): PrivateTreeBytePort {
  return {
    createPrivateTree,
    removePrivateTree,
  };
}

/** Binds P02 FilesPort to `StorageService`, verified byte primitives, and optional Core publisher. */
export function bindFilesPort(deps: {
  readonly storage: StorageService;
  readonly publishImmutableContent?: ImmutableContentPublisher;
}): FilesPort {
  return {
    async stat(request) {
      const result = await deps.storage.stat({
        access: request.access,
        locator: request.locator,
      });
      return mapStorageResult(result, request.requestId);
    },
    async readChunk(request) {
      if (
        !sameOwnerScope(request.access.ownerScope, request.content.reference.locator.ownerScope)
      ) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'cross_scope_reuse_forbidden',
            message: 'Content reference scope does not match admitted StorageAccess scope.',
            owner: 'files',
            requestId: request.requestId,
          },
        };
      }
      const result = await deps.storage.read({
        access: request.access,
        content: request.content,
        offset: request.offset,
        length: request.length,
      });
      return mapStorageResult(result, request.requestId);
    },
    async scanDirectory(request) {
      const result = await deps.storage.scan({
        access: request.access,
        directory: request.directory,
        limit: request.limit,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        ...(request.nameIncludes === undefined ? {} : { nameIncludes: request.nameIncludes }),
      });
      return mapStorageResult(result, request.requestId);
    },
    async beginStage(request) {
      const result = await deps.storage.beginStage({
        access: request.access,
        locator: request.locator,
        maxByteLength: request.maxByteLength,
      });
      return mapStorageResult(result, request.requestId);
    },
    async writeStage(request) {
      const result = await deps.storage.writeStage({
        access: request.access,
        handle: request.handle,
        data: request.data,
      });
      return mapStorageResult(result, request.requestId);
    },
    async finishStage(request) {
      const result = await deps.storage.finishStage({
        access: request.access,
        handle: request.handle,
      });
      return mapStorageResult(result, request.requestId);
    },
    async discardStage(request) {
      const result = await deps.storage.discardStage({
        access: request.access,
        handle: request.handle,
      });
      return mapStorageResult(result, request.requestId);
    },
    async publishImmutable(request) {
      if (
        !sameOwnerScope(
          request.access.ownerScope,
          request.stage.content.reference.locator.ownerScope
        )
      ) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'cross_scope_reuse_forbidden',
            message: 'Cross-scope immutable content publication is forbidden.',
            owner: 'files',
            requestId: request.requestId,
          },
        };
      }
      if (
        request.access.mode !== 'staged-write' ||
        request.stage.content.reference.availability !== 'available' ||
        !deps.publishImmutableContent
      ) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'premature_publication_refused',
            message:
              'Immutable publication requires a sealed staged-write handoff and bound publisher.',
            owner: 'files',
            requestId: request.requestId,
          },
        };
      }
      try {
        const published = await deps.publishImmutableContent({
          storage: deps.storage,
          access: request.access,
          stage: request.stage,
          mountRoot: request.mountRoot,
        });
        return { status: 'committed', value: published };
      } catch {
        return {
          status: 'unknown-after-post',
          readBackKey: {
            owner: 'files',
            scope: request.access.ownerScope,
            operation: 'files.publishImmutable',
            requestId: request.requestId,
            correlationId: request.stage.content.reference.contentDigest,
          },
          reason: 'Immutable content publication failed or lost acknowledgement during link/sync.',
        };
      }
    },
    async copyVerifiedBytes(request) {
      try {
        const copied = await copyVerifiedFile(request.copy);
        return { status: 'committed', value: copied };
      } catch {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'verification_failed',
            message: 'Verified file copy failed confinement or digest verification.',
            owner: 'files',
            requestId: request.requestId,
          },
        };
      }
    },
    async publishDurableBytes(request) {
      try {
        const published = await publishDurableFile({
          destinationPath: request.destinationPath,
          bytes: request.bytes,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
        });
        return { status: 'committed', value: published };
      } catch {
        return {
          status: 'unknown-after-post',
          readBackKey: {
            owner: 'files',
            scope: request.scope,
            operation: 'files.publishDurableBytes',
            requestId: request.requestId,
          },
          reason: 'Durable file publication failed before or during parent synchronization.',
        };
      }
    },
  };
}
