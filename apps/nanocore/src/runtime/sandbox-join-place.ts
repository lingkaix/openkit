import {
  type ConfigEntityKey,
  NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS,
  type ServerRuntimeConfigV1,
} from '@openkit/config-schema';
import { serverRuntimeKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  assertConfigDatabaseOwnerInTx,
  hasAnyConfigHeadInTx,
  hasServerConfigHistoryInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageReadTx } from '../storage/control-store.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';

/** Minimal runtime-configuration view needed to read the live Sandbox participant limit. */
export interface SandboxJoinRuntimeConfigSource {
  readonly current: () => {
    readonly openKitConfig: {
      readonly nanohost?:
        | {
            readonly maxActiveTurnsPerSandbox?: number | undefined;
          }
        | undefined;
    };
  };
}

const SERVER_RUNTIME_CONFIG_KEY: ConfigEntityKey = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
};

const REQUIRED_SERVER_RUNTIME_TABLES = [
  'config_heads',
  'config_revisions',
  'config_server_runtime_bodies',
] as const;

function hasTable(tx: Pick<ConfigSqlHandle, 'get'>, table: string): boolean {
  return Boolean(tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table));
}

function normalizeMaxActiveTurns(limit: number | null | undefined): number {
  return Math.max(1, limit ?? NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS);
}

/** Reads the live configured nanohost.maxActiveTurnsPerSandbox ceiling (N >= 1, PM5). */
export function configuredMaxActiveTurnsFromRuntimeConfig(
  runtimeConfig: SandboxJoinRuntimeConfigSource
): number {
  return normalizeMaxActiveTurns(
    runtimeConfig.current().openKitConfig.nanohost?.maxActiveTurnsPerSandbox
  );
}

/** Reads the committed nanohost.maxActiveTurnsPerSandbox ceiling from core.sqlite in a write. */
export function readConfiguredMaxActiveTurnsInCoreTx(coreTx: StorageReadTx | undefined): number {
  if (!coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Execution',
      check: 'sandbox-join-core-view',
      stage: 'load',
    });
  }
  const readSql: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      coreTx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      coreTx.all<T>(sql, ...params),
    run: () => {
      throw new OperationError(
        'invalid_request',
        'Server runtime configuration read is read-only.',
        400
      );
    },
  };
  if (!REQUIRED_SERVER_RUNTIME_TABLES.every((table) => hasTable(readSql, table))) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Execution',
      check: 'sandbox-join-server-runtime-config',
      stage: 'load',
    });
  }
  let head: ReturnType<typeof readConfigHeadInTx<ServerRuntimeConfigV1>>;
  try {
    assertConfigDatabaseOwnerInTx(
      readSql,
      { scopeKind: 'server', ownerId: 'server' },
      'server.runtime'
    );
    head = readConfigHeadInTx(readSql, serverRuntimeKindDescriptor, SERVER_RUNTIME_CONFIG_KEY);
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      {
        owner: 'Execution',
        check: 'sandbox-join-server-runtime-config',
        stage: 'load',
      },
      { cause }
    );
  }
  if (!head) {
    const hasRetainedConfigState =
      hasServerConfigHistoryInTx(readSql) ||
      hasAnyConfigHeadInTx(readSql) ||
      Boolean(readSql.get('SELECT 1 FROM config_server_runtime_bodies LIMIT 1')) ||
      (hasTable(readSql, 'audit_events') &&
        Boolean(
          readSql.get("SELECT 1 FROM audit_events WHERE action = 'core.initialize' LIMIT 1")
        ));
    if (hasRetainedConfigState) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Execution',
        check: 'sandbox-join-server-runtime-config',
        stage: 'load',
      });
    }
    return NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS;
  }
  if (head.removed || !head.document) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Execution',
      check: 'sandbox-join-server-runtime-config',
      stage: 'load',
    });
  }
  return normalizeMaxActiveTurns(head.document.nanohost?.maxActiveTurnsPerSandbox);
}

/** Whether the current configured limit permits more than one Worker in a Sandbox (N > 1). */
export function sharingAllowedByRuntimeConfig(
  runtimeConfig: SandboxJoinRuntimeConfigSource
): boolean {
  return configuredMaxActiveTurnsFromRuntimeConfig(runtimeConfig) > 1;
}

/** Computes the creation-time maxActiveTurns ceiling fixed on a new Sandbox and its Harness. */
export function creatorSandboxMaxActiveTurns(input: {
  readonly allowSharing: boolean;
  readonly runtimeConfig: SandboxJoinRuntimeConfigSource;
}): number {
  if (!input.allowSharing) return 1;
  return configuredMaxActiveTurnsFromRuntimeConfig(input.runtimeConfig);
}

/** Decides whether a Sandbox has a free participant place for a new JOIN (PM5). */
export function hasSandboxPlaceForJoin(input: {
  readonly sandboxMaxActiveTurns: number;
  readonly configuredMaxActiveTurns: number;
  readonly occupiedPlaces: number;
}): boolean {
  const effectiveLimit = Math.min(
    Math.max(1, input.sandboxMaxActiveTurns),
    normalizeMaxActiveTurns(input.configuredMaxActiveTurns)
  );
  return input.occupiedPlaces < effectiveLimit;
}

/** Decides whether a live Sandbox has a free participant place under the current limit. */
export function hasLiveSandboxPlaceForJoin(
  live: {
    readonly maxActiveTurns: number;
    readonly activeTurnIds: { readonly size: number };
    readonly storedOpenParticipants: { readonly size: number };
  },
  runtimeConfig: SandboxJoinRuntimeConfigSource
): boolean {
  return hasSandboxPlaceForJoin({
    sandboxMaxActiveTurns: live.maxActiveTurns,
    configuredMaxActiveTurns: configuredMaxActiveTurnsFromRuntimeConfig(runtimeConfig),
    occupiedPlaces: Math.max(live.activeTurnIds.size, live.storedOpenParticipants.size),
  });
}
