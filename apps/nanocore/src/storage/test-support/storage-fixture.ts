import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { auditAuthenticationFromActor } from '../../auth/audit-attribution.js';
import { applyControlBetterAuthInTx } from '../../auth/better-auth-native.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
} from '../../auth/identity-tx.js';
import { readResourceCatalogOffMain } from '../../catalog/supply-storage.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../../policy/admitted-document.js';
import { ensureInitialPolicyRevisionInTx } from '../../policy/policy-revision-kind.js';
import { recordConfirmation, recordRestore } from '../../vault/restore-history.js';
import { controlStoreFor } from '../control-store.js';
import { shutdownCoreStorageClient } from '../core-write-entry.js';
import {
  coreDbPath,
  ensureLayoutDirectories,
  userDbPath,
  workspaceGenerationPath,
} from '../fs-layout.js';
import { applyNativeScopeMigrations } from '../migrate.js';
import { CORE_CALLER } from '../storage-caller.js';

const TIME = '2026-12-22T00:00:00.000Z';

/** One data root with a Core database, one Workspace and its active members. */
export interface StorageFixture {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly memberIds: readonly string[];
  /** Direct connections, for arranging and inspecting rows only. */
  readonly core: Database.Database;
  readonly workspace: Database.Database;
  readonly close: () => Promise<void>;
}

/* Reads the review once for the caller to keep across attempts of the same command. */
export async function readFixtureSupplySet(fixture: StorageFixture, scope: 'workspace' | 'server') {
  const owner =
    scope === 'workspace' ? { kind: scope, workspaceId: fixture.workspaceId } : { kind: scope };
  return (await readResourceCatalogOffMain(fixture.dataRoot, owner, CORE_CALLER)).readSet;
}

function openBaseline(path: string, family: 'core' | 'user' | 'workspace'): Database.Database {
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  applyNativeScopeMigrations(sqlite, family);
  // Each test arranges only the rows that it needs.
  sqlite.pragma('foreign_keys = OFF');
  // The arrangement handle shares the file with Core's storage workers; wait for their write locks.
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/** Seeds active canonical Users for the fixture's members through the Better Auth owner interface. */
export function seedFixtureUsers(
  fixture: StorageFixture,
  memberIds: readonly string[] = fixture.memberIds
): void {
  const core = new Database(fixture.core.name, { fileMustExist: true });
  try {
    const createdAt = new Date(TIME);
    controlStoreFor(core).write((tx) => {
      for (const [index, memberId] of [...new Set(memberIds)].entries()) {
        applyControlBetterAuthInTx(
          tx,
          {
            kind: 'human-create',
            requireBootstrap: false,
            record: {
              id: memberId,
              displayName: index === 0 ? 'Owner' : `Member ${index}`,
              email: `${memberId.toLowerCase()}@example.test`,
              emailVerified: false,
              image: null,
              createdAt,
              updatedAt: createdAt,
              kind: 'human',
              lastSeenAt: null,
              status: 'active',
              disabledAt: null,
            },
          },
          createdAt
        );
      }
    });
  } finally {
    core.close();
  }
}

/** Create a real session and derive its administrator grant through the identity owner. */
export function seedFixtureSession(
  dataRoot: string,
  userId: string,
  role: 'administrator' | 'member'
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3_600_000);
  const sessionId = allocateEntityId('auth');
  // Keep lifecycle barriers on the owner's connection, separate from the fixture's arrangement handle.
  const identity = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  let adminTokenId: string | null;
  try {
    adminTokenId = controlStoreFor(identity).write((tx) => {
      const created = applyControlBetterAuthInTx(
        tx,
        {
          kind: 'session-create',
          record: {
            id: sessionId,
            userId,
            token: randomUUID(),
            createdAt: now,
            updatedAt: now,
            expiresAt,
          },
        },
        now
      );
      if (!created.ok) throw new Error('Fixture session refused.');
      const current = resolveSessionDeploymentAdminTokenIdInTx(tx, userId, now);
      if (role === 'member' || current) return current;
      insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId: allocateEntityId('tok'),
        ownerUserId: userId,
        tokenHash: randomBytes(32).toString('hex'),
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      });
      return resolveSessionDeploymentAdminTokenIdInTx(tx, userId, now);
    });
  } finally {
    identity.close();
  }
  const actor = {
    kind: 'session',
    userId,
    sessionId,
    ...(adminTokenId ? { adminTokenId } : {}),
  } as const;
  return {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    authentication: auditAuthenticationFromActor(actor),
    caller: { kind: 'user', userId, isDeploymentAdministrator: adminTokenId !== null },
    scope: { kind: 'server' },
  } as const;
}

/** Initializes both scopes after the Users exist. Keep the fixture's arrangement handles separate. */
export function initializeFixturePolicy(fixture: StorageFixture): void {
  const core = new Database(fixture.core.name, { fileMustExist: true });
  try {
    controlStoreFor(core).write((tx) => ensureInitialPolicyRevisionInTx(tx, { kind: 'server' }));
  } finally {
    core.close();
  }
  const workspace = new Database(fixture.workspace.name, { fileMustExist: true });
  try {
    controlStoreFor(workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );
  } finally {
    workspace.close();
  }
}

/** Records a finished restore as the restore itself does. The answer confirms that record. */
export function recordFixtureRestore(
  fixture: StorageFixture,
  restore: {
    readonly restoreId: string;
    readonly restoredAt: string;
    /** Absent for a restore of the whole deployment. */
    readonly workspaceId?: string;
  }
): (by: { readonly kind: 'user'; readonly id: string }, at: string) => void {
  const write = (change: Parameters<ReturnType<typeof controlStoreFor>['write']>[0]) => {
    const core = new Database(fixture.core.name, { fileMustExist: true });
    try {
      controlStoreFor(core).write(change);
    } finally {
      core.close();
    }
  };
  const { restoreId, restoredAt, workspaceId = null } = restore;
  write((tx) =>
    recordRestore(tx, {
      restore_id: restoreId,
      kind: workspaceId === null ? 'whole' : 'workspace',
      workspace_id: workspaceId,
      backup_id: `backup-${restoreId}`,
      backup_started_at: restoredAt,
      restored_at: restoredAt,
      unreadable_owners_json: '[]',
      confirmed_by_json: null,
      confirmed_at: null,
    })
  );
  return (by, at) => write((tx) => recordConfirmation(tx, restoreId, JSON.stringify(by), at));
}

/** Gives one person the database that holds what only they read, such as their read receipts. */
export function addUserDatabase({ dataRoot }: StorageFixture, userId: string): void {
  openBaseline(userDbPath(dataRoot, userId), 'user').close();
}

/** Registers one active Workspace on generation 1 and opens its database. The first member owns it. */
function openWorkspace(
  dataRoot: string,
  core: Database.Database,
  workspaceId: string,
  memberIds: readonly string[]
): Database.Database {
  core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, ?, ?)`
    )
    .run(workspaceId, memberIds[0], TIME, TIME);
  const workspace = openBaseline(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    'workspace'
  );
  workspace
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
    )
    .run(
      workspaceId,
      JSON.stringify(
        writeRetainedV1({
          id: workspaceId,
          name: 'Workspace',
          kind: 'general',
          createdAt: TIME,
          updatedAt: TIME,
        })
      )
    );
  for (const userId of memberIds) {
    workspace
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', ?, 1, ?, ?)`
      )
      .run(workspaceId, userId, TIME, TIME, TIME);
  }
  return workspace;
}

/** Adds another active Workspace to the fixture's data root and returns its ID. */
export function addWorkspace(fixture: StorageFixture, memberIds: readonly string[]): string {
  const workspaceId = allocateEntityId('ws');
  openWorkspace(fixture.dataRoot, fixture.core, workspaceId, memberIds).close();
  return workspaceId;
}

/** Makes a fixture Workspace the personal one of its owner. */
export function makeWorkspacePersonal(fixture: StorageFixture, workspaceId: string): void {
  const db = new Database(
    workspaceGenerationPath(join(fixture.dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  try {
    db.prepare(
      `UPDATE control_workspaces SET record_json = '{"kind":"personal"}' WHERE id = ?`
    ).run(workspaceId);
  } finally {
    db.close();
  }
}

/** Creates a data root on the current baselines. The first member owns the Workspace. */
export function createStorageFixture(memberIds: readonly string[]): StorageFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-storage-'));
  const unregisterPolicy = registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY);
  const workspaceId = allocateEntityId('ws');
  ensureLayoutDirectories(dataRoot, undefined);
  const core = openBaseline(coreDbPath(dataRoot), 'core');
  const workspace = openWorkspace(dataRoot, core, workspaceId, memberIds);
  return {
    dataRoot,
    workspaceId,
    memberIds,
    core,
    workspace,
    close: async () => {
      unregisterPolicy();
      // Another open connection would keep the WAL file and make the worker's clean close fail.
      workspace.close();
      core.close();
      await shutdownCoreStorageClient(dataRoot, { drain: true });
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
