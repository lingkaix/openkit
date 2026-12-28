import { join } from 'node:path';
import { WorkspaceConfigSchema, type WorkspaceSettingsConfigV2 } from '@openkit/config-schema';
import { readRetainedV1, WorkspaceIdSchema } from '@openkit/protocol';
import { readCanonicalTextFile } from '@openkit/storage';
import type { z } from 'zod';
import { classifyDataRootConfigAuthority } from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { parseJsoncObject } from '../config/jsonc.js';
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
 * Requires positive unconverted-legacy Data Root authority (`classifyDataRootConfigAuthority(dataRoot)`
 * returning `'unconverted-legacy'` with zero `workspace.settings/default` head or revision rows)
 * before reading `config/workspace.jsonc`. On any current S2 root (`'s2-sqlite'`), omitted
 * `dataRoot`, mixed root (`'unconverted-mixed'`), or Workspace with S2 settings evidence, absence
 * of `config_heads`/`config_revisions` or missing/blank `control_workspaces.record_json.name`
 * NEVER falls back to a file and NEVER substitutes `workspaceId` — it fails closed with
 * `409 recovery_required`.
 */
export function readWorkspaceIdentityInTx(
  tx: StorageReadTx | ConfigSqlHandle,
  workspaceId: string,
  options?: {
    /** Data Root path when positive unconverted-legacy authority detection is permitted. */
    readonly dataRoot?: string | undefined;
    /** Workspace directory path used only when `dataRoot` is positively `'unconverted-legacy'`. */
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

  const hasS2ConfigEvidence =
    (hasConfigHeadsTable &&
      readSql.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM config_heads
         WHERE scope_kind = 'workspace' AND owner_id = ?
         LIMIT 1`,
        validatedId
      )?.ok === 1) ||
    (hasConfigRevisionsTable &&
      readSql.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM config_revisions
         WHERE scope_kind = 'workspace' AND owner_id = ?
         LIMIT 1`,
        validatedId
      )?.ok === 1);

  if (options?.dataRoot !== undefined) {
    const authority = classifyDataRootConfigAuthority(options.dataRoot, {
      hasActiveS2Config: hasS2ConfigEvidence,
    });
    if (authority === 'unconverted-mixed') {
      throw new OperationError(
        'recovery_required',
        `Workspace ${validatedId} belongs to a mixed legacy and S2 Data Root; refusing ambiguous identity read.`,
        409
      );
    }
    if (authority === 'unconverted-legacy' && !hasS2ConfigEvidence) {
      if (hasConfigHeadsTable !== hasConfigRevisionsTable) {
        throw new OperationError(
          'recovery_required',
          `Workspace ${validatedId} has an incomplete configuration spine schema; refusing legacy file fallback.`,
          409
        );
      }
      if (!options.workspaceRoot) {
        throw new OperationError(
          'recovery_required',
          `Unconverted legacy Workspace ${validatedId} requires workspaceRoot to read config/workspace.jsonc.`,
          409
        );
      }
      const configPath = join(options.workspaceRoot, 'config', 'workspace.jsonc');
      try {
        const rawConfigText = readCanonicalTextFile(configPath);
        const config = WorkspaceConfigSchema.parse(parseJsoncObject(rawConfigText, configPath));
        return {
          record,
          name: config.workspace.name,
          channels: config.workspace.channels === 'off' ? 'off' : undefined,
          storageOwner: 'legacy-file',
          settingsHead: null,
        };
      } catch (cause) {
        throw new OperationError(
          'recovery_required',
          `Unconverted legacy Workspace ${validatedId} config/workspace.jsonc could not be read.`,
          409,
          { cause }
        );
      }
    }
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
