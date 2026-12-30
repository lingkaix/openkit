import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import { CatalogConflictError } from '../catalog/resource-catalog.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
} from '../catalog/supply-catalog-sql.js';
import { readConfigHeadIdInTx } from '../config/config-spine-sql.js';
import type { StorageReadTx } from '../storage/control-store.js';
import { coreDbPath, workspaceGenerationPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';

type ConfigSqlHandle = Parameters<typeof readConfigHeadIdInTx>[0];

/** Adapts a read-only storage transaction for `config_heads` head-ID lookups without hydrating revision bodies. */
export function toReadOnlyConfigSql(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Read-only config SQL handle cannot mutate.');
    },
  };
}

/** Resolves the SQLite database path of a stopped Workspace fixture generation. */
export function stoppedWorkspaceDbPath(
  dataRoot: string,
  workspaceId: string,
  generation = 1
): string {
  return workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
}

/** Reads a stopped Workspace Supply catalog document through the SQLite Supply owner. */
export function readStoppedWorkspaceCatalog(
  dataRoot: string,
  workspaceId: string
): ResourceCatalogDocument {
  return withReadOnlyTxInWorker(stoppedWorkspaceDbPath(dataRoot, workspaceId), (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'workspace', workspaceId })
  );
}

/** Reads a stopped Server Supply catalog document through the SQLite Supply owner. */
export function readStoppedServerCatalog(dataRoot: string): ResourceCatalogDocument {
  return withReadOnlyTxInWorker(coreDbPath(dataRoot), (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'server' })
  );
}

/** Reads the active Workspace `supply.catalog/default` head revision ID without hydrating the stored body. */
export function readStoppedWorkspaceCatalogHeadId(
  dataRoot: string,
  workspaceId: string
): string | null {
  return withReadOnlyTxInWorker(stoppedWorkspaceDbPath(dataRoot, workspaceId), (tx) =>
    readConfigHeadIdInTx(
      toReadOnlyConfigSql(tx),
      supplyCatalogConfigKey({ kind: 'workspace', workspaceId })
    )
  );
}

/** Reads the active Server `supply.catalog/default` head revision ID without hydrating the stored body. */
export function readStoppedServerCatalogHeadId(dataRoot: string): string | null {
  return withReadOnlyTxInWorker(coreDbPath(dataRoot), (tx) =>
    readConfigHeadIdInTx(toReadOnlyConfigSql(tx), supplyCatalogConfigKey({ kind: 'server' }))
  );
}

/** Publishes a Workspace Supply catalog document on a stopped Data Root through the SQLite Supply owner. */
export function publishStoppedWorkspaceCatalog(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: `usr_${string}`;
  readonly document: ResourceCatalogDocument;
  readonly expectedRevision?: number;
  readonly publishedAt?: string;
  readonly reason?: string;
  readonly targetGeneration?: string;
}): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const targetGeneration = input.targetGeneration ?? 'gen-stopped-supply-test';
  return withStagedDatabaseWrite(
    stoppedWorkspaceDbPath(input.dataRoot, input.workspaceId),
    'workspace',
    (tx) => {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      if (
        input.expectedRevision !== undefined &&
        current.revisionCount !== input.expectedRevision
      ) {
        throw new CatalogConflictError();
      }
      return publishSupplyCatalogDocumentInTx(tx, {
        owner,
        document: input.document,
        proposer: { kind: 'user', id: input.userId },
        reason: input.reason ?? 'test stopped workspace catalog publication',
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
        publishedAt: input.publishedAt ?? '2026-10-30T00:00:00.000Z',
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration,
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration,
        requestKey: `req_${randomUUID()}`,
        inputHash: `sha256:${'0'.repeat(64)}`,
        retainedSkillDigests: input.document.skills.versions
          .filter((v) => v.contentState !== 'purged')
          .map((v) => ({ entryId: v.entryId, digest: v.digest })),
      }).catalog;
    }
  );
}

/** Publishes a Server Supply catalog document on a stopped Data Root through the SQLite Supply owner. */
export function publishStoppedServerCatalog(input: {
  readonly dataRoot: string;
  readonly userId: `usr_${string}`;
  readonly document: ResourceCatalogDocument;
  readonly expectedRevision?: number;
  readonly publishedAt?: string;
  readonly reason?: string;
  readonly targetGeneration?: string;
}): ResourceCatalogDocument {
  const owner = { kind: 'server' as const };
  const targetGeneration = input.targetGeneration ?? 'gen-stopped-server-supply-test';
  return withStagedDatabaseWrite(coreDbPath(input.dataRoot), 'core', (tx) => {
    const current = readSupplyCatalogHeadStateInTx(tx, owner);
    if (input.expectedRevision !== undefined && current.revisionCount !== input.expectedRevision) {
      throw new CatalogConflictError();
    }
    return publishSupplyCatalogDocumentInTx(tx, {
      owner,
      document: input.document,
      proposer: { kind: 'user', id: input.userId },
      reason: input.reason ?? 'test stopped server catalog publication',
      decisionId: `dec_${randomUUID()}`,
      auditEventId: `aud_${randomUUID()}`,
      publishedAt: input.publishedAt ?? '2026-12-28T00:00:00.000Z',
      expectedReadSet: {
        expectedRevision: current.revisionId,
        targetGeneration,
        dependencies: [],
      },
      resolvedDependencies: [],
      targetGeneration,
      requestKey: `req_${randomUUID()}`,
      inputHash: `sha256:${'0'.repeat(64)}`,
    }).catalog;
  });
}
