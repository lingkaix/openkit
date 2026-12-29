import type { WorkspaceSettingsConfigV2 } from '@openkit/config-schema';
import { readRetainedV1, WorkspaceIdSchema } from '@openkit/protocol';
import type { z } from 'zod';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageReadTx } from './core-write-operation-table.js';

/** System fields of `control_workspaces.record_json` without `schemaVersion` or `name`. */
export type StoredWorkspaceSystemFields = Omit<
  z.output<typeof StoredWorkspaceV1Schema>,
  'schemaVersion' | 'name'
>;

/** Authoritative Workspace identity (`name`, `channels`, and system row) read inside one transaction. */
export interface WorkspaceIdentityFromStorage {
  readonly record: StoredWorkspaceSystemFields;
  readonly name: string;
  readonly channels: 'off' | undefined;
  readonly storageOwner: 's2-sqlite' | 'legacy-file';
  readonly settingsHead: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly document: WorkspaceSettingsConfigV2;
  } | null;
}

function toConfigReadHandle(tx: StorageReadTx | ConfigSqlHandle): ConfigSqlHandle {
  if ('run' in tx) return tx;
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new OperationError('invalid_request', 'Workspace identity read is read-only.', 400);
    },
  };
}

/**
 * Single-owner Workspace identity reader inside the caller's SQLite transaction (`One Workspace name`,
 * `workspace-name-read-1228.md` d4b4506a38982330).
 *
 * Reads Workspace identity only from SQLite. Retired Workspace settings files stay inert and are
 * never a fallback. Absence of `config_heads`/`config_revisions` or a missing/blank
 * `control_workspaces.record_json.name` fails closed with `409 recovery_required`.
 */
export function readWorkspaceIdentityInTx(
  tx: StorageReadTx | ConfigSqlHandle,
  workspaceId: string,
  _options?: {
    readonly dataRoot?: string | undefined;
    readonly workspaceRoot?: string | undefined;
  }
): WorkspaceIdentityFromStorage | null {
  const validatedId = WorkspaceIdSchema.parse(workspaceId);
  const readSql = toConfigReadHandle(tx);

  const wsRows = readSql.all<{
    readonly id: string;
    readonly schemaVersion: unknown;
    readonly record_json: string;
  }>('SELECT id, schema_version AS schemaVersion, record_json FROM control_workspaces');
  if (wsRows.length === 0) return null;
  if (wsRows.length !== 1 || wsRows[0]!.id !== validatedId) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces row does not match the expected Workspace owner.`,
      409
    );
  }
  const wsRow = wsRows[0]!;

  let parsedSystem: z.output<typeof StoredWorkspaceV1Schema>;
  try {
    const rawRecord = readRetainedV1(
      wsRow,
      () => JSON.parse(wsRow.record_json) as Record<string, unknown>
    );
    parsedSystem = StoredWorkspaceV1Schema.parse(rawRecord);
  } catch (cause) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} has an unreadable control_workspaces record.`,
      409,
      { cause }
    );
  }
  if (parsedSystem.id !== validatedId) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces record id ${parsedSystem.id} does not match the expected Workspace owner.`,
      409
    );
  }
  const { schemaVersion: _schemaVersion, name: rowName, ...record } = parsedSystem;

  const hasConfigHeadsTable =
    readSql.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_heads'`
    )?.ok === 1;
  const hasConfigRevisionsTable =
    readSql.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_revisions'`
    )?.ok === 1;

  if (
    hasConfigHeadsTable &&
    readSql.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM config_heads WHERE scope_kind <> 'workspace' OR owner_id <> ? LIMIT 1`,
      validatedId
    )?.ok === 1
  ) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} config_heads holds a row for another owner.`,
      409
    );
  }
  if (
    hasConfigRevisionsTable &&
    readSql.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM config_revisions WHERE scope_kind <> 'workspace' OR owner_id <> ? LIMIT 1`,
      validatedId
    )?.ok === 1
  ) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} config_revisions holds a row for another owner.`,
      409
    );
  }

  if (!hasConfigHeadsTable || !hasConfigRevisionsTable) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} is missing the S2 configuration spine.`,
      409
    );
  }

  let settingsHead: ReturnType<typeof readConfigHeadInTx<WorkspaceSettingsConfigV2>>;
  try {
    settingsHead = readConfigHeadInTx(readSql, workspaceSettingsKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: validatedId,
      kind: 'workspace.settings',
      instanceId: 'default',
    });
  } catch (cause) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} has a corrupt SQLite workspace.settings/default head.`,
      409,
      { cause }
    );
  }

  if (!settingsHead || settingsHead.removed || !settingsHead.document) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} is missing an active SQLite workspace.settings/default head.`,
      409
    );
  }
  if (!rowName) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} is missing its stored name in control_workspaces.`,
      409
    );
  }

  return {
    record,
    name: rowName,
    channels: settingsHead.document.channels === 'off' ? 'off' : undefined,
    storageOwner: 's2-sqlite',
    settingsHead: {
      revisionId: settingsHead.revisionId,
      documentDigest: settingsHead.documentDigest,
      document: settingsHead.document,
    },
  };
}
