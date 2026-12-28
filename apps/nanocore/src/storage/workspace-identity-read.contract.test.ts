// openkit-test-platform: posix
// Contract test: single-owner Workspace identity (`name` + `channels`) read (`One Workspace name`,
// `workspace-name-read-1228.md` d4b4506a38982330, LINE-M f23868ff). Proves `StoredWorkspaceV1Schema`
// accepts optional trimmed non-empty `name` without changing `StoredWorkspacePayloadV1Shape`,
// requires positive unconverted-legacy authority before reading `config/workspace.jsonc`, never
// falls back to a file when both `config_heads` and `config_revisions` are absent on a current S2
// root, and never substitutes `workspaceId` for a missing name. Traces to A-STO-34, A-STO-43,
// DA-1, DA-2, S2 §§4.6/5.4.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { bootConfigPath } from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import {
  StoredWorkspacePayloadV1Shape,
  StoredWorkspaceV1Schema,
} from '../history/retained-work-metadata-v1.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { readWorkspaceIdentityInTx } from './workspace-identity-read.js';

const roots: string[] = [];

function toSql(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

function createWorkspaceDb(options: {
  readonly seedLegacyTemplates: boolean;
  readonly rowName?: string | undefined;
  readonly seedSettingsHead?: { readonly channels?: 'off' | undefined } | null | undefined;
  readonly writeLegacyWorkspaceJsonc?: {
    readonly name: string;
    readonly channels?: 'off' | undefined;
  } | null;
  readonly writeBootJson?: boolean | undefined;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-identity-read-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot, { seedLegacyConfigTemplates: options.seedLegacyTemplates });
  if (options.writeBootJson) {
    const bootPath = bootConfigPath(dataRoot);
    mkdirSync(join(bootPath, '..'), { recursive: true });
    writeFileSync(bootPath, JSON.stringify({ schemaVersion: 1 }), 'utf8');
  }

  const workspaceId = allocateEntityId('ws');
  const wsDir = workspaceLiveDir(dataRoot, workspaceId);
  mkdirSync(join(wsDir, 'db'), { recursive: true });
  const dbPath = workspaceGenerationPath(wsDir, workspaceId, 1);
  const db = new Database(dbPath);
  applyNativeScopeMigrations(db, 'workspace');

  const now = '2026-12-28T12:00:00.000Z';
  const storedRecord = writeRetainedV1({
    id: workspaceId,
    kind: 'general' as const,
    ...(options.rowName !== undefined ? { name: options.rowName } : {}),
    createdAt: now,
    updatedAt: now,
  });
  db.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
     VALUES (?, ?, 1, ?)`
  ).run(workspaceId, storedRecord.schemaVersion, JSON.stringify(storedRecord));

  if (options.seedSettingsHead) {
    initializeConfigRevisionInTx(toSql(db), workspaceSettingsKindDescriptor, {
      key: {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      origin: 'shipped-defaults',
      document: WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        ...(options.seedSettingsHead.channels === 'off' ? { channels: 'off' } : {}),
        agents: [],
        internalRoles: [],
        roots: [],
      }),
      auditEventId: allocateEntityId('aud'),
      publishedAt: now,
      targetGeneration: '1',
      reason: 'Seed settings head for identity read test',
    });
  }

  if (options.writeLegacyWorkspaceJsonc) {
    mkdirSync(join(wsDir, 'config'), { recursive: true });
    writeFileSync(
      join(wsDir, 'config', 'workspace.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        workspace: {
          name: options.writeLegacyWorkspaceJsonc.name,
          ...(options.writeLegacyWorkspaceJsonc.channels === 'off' ? { channels: 'off' } : {}),
        },
      }),
      'utf8'
    );
  }

  return { dataRoot, workspaceId, wsDir, db };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('One Workspace name Step 1: StoredWorkspaceV1Schema and readWorkspaceIdentityInTx', () => {
  it('adds optional trimmed non-empty name to StoredWorkspaceV1Schema only without altering StoredWorkspacePayloadV1Shape', () => {
    expect('name' in StoredWorkspacePayloadV1Shape).toBe(false);

    const workspaceId = allocateEntityId('ws');
    const now = '2026-12-28T12:00:00.000Z';
    const base = writeRetainedV1({
      id: workspaceId,
      kind: 'code' as const,
      createdAt: now,
      updatedAt: now,
    });
    expect(StoredWorkspaceV1Schema.parse(base).name).toBeUndefined();
    expect(StoredWorkspaceV1Schema.parse({ ...base, name: '  Atlas Lab  ' }).name).toBe(
      'Atlas Lab'
    );
    expect(StoredWorkspaceV1Schema.safeParse({ ...base, name: '   ' }).success).toBe(false);
    expect(StoredWorkspaceV1Schema.safeParse({ ...base, name: '' }).success).toBe(false);
  });

  it('reads name from control_workspaces and channels from SQLite head on a fileless S2 root', () => {
    const fx = createWorkspaceDb({
      seedLegacyTemplates: false,
      rowName: 'Converted S2 Workspace',
      seedSettingsHead: { channels: 'off' },
    });
    try {
      const identity = readWorkspaceIdentityInTx(toSql(fx.db), fx.workspaceId, {
        dataRoot: fx.dataRoot,
        workspaceRoot: fx.wsDir,
      });
      expect(identity).not.toBeNull();
      expect(identity?.storageOwner).toBe('s2-sqlite');
      expect(identity?.name).toBe('Converted S2 Workspace');
      expect(identity?.channels).toBe('off');
      expect(identity?.settingsHead?.document.channels).toBe('off');
      expect(identity?.record.id).toBe(fx.workspaceId);
    } finally {
      fx.db.close();
    }
  });

  it('never falls back to workspace.jsonc when both config_heads and config_revisions are absent on a current S2 root', () => {
    const fx = createWorkspaceDb({
      seedLegacyTemplates: false,
      rowName: 'Row Name Present',
      seedSettingsHead: null,
      writeLegacyWorkspaceJsonc: { name: 'Retired File Decoy', channels: 'off' },
    });
    try {
      expect(() =>
        readWorkspaceIdentityInTx(toSql(fx.db), fx.workspaceId, {
          dataRoot: fx.dataRoot,
          workspaceRoot: fx.wsDir,
        })
      ).toThrow(/missing an active SQLite workspace\.settings\/default head/i);
    } finally {
      fx.db.close();
    }
  });

  it('fails closed when a converted S2 Workspace row is missing name, even if a decoy workspace.jsonc exists, and never substitutes workspaceId', () => {
    const fx = createWorkspaceDb({
      seedLegacyTemplates: false,
      rowName: undefined,
      seedSettingsHead: {},
      writeLegacyWorkspaceJsonc: { name: 'Retired File Decoy' },
    });
    try {
      expect(() =>
        readWorkspaceIdentityInTx(toSql(fx.db), fx.workspaceId, {
          dataRoot: fx.dataRoot,
          workspaceRoot: fx.wsDir,
        })
      ).toThrow(/missing its stored name in control_workspaces/i);
    } finally {
      fx.db.close();
    }
  });

  it('refuses mixed roots (legacy server.jsonc coexisting with boot.json or an S2 settings head)', () => {
    const mixedBoot = createWorkspaceDb({
      seedLegacyTemplates: true,
      rowName: 'Mixed Boot',
      seedSettingsHead: null,
      writeBootJson: true,
      writeLegacyWorkspaceJsonc: { name: 'Legacy File Name' },
    });
    try {
      expect(() =>
        readWorkspaceIdentityInTx(toSql(mixedBoot.db), mixedBoot.workspaceId, {
          dataRoot: mixedBoot.dataRoot,
          workspaceRoot: mixedBoot.wsDir,
        })
      ).toThrow(/mixed legacy and S2 Data Root/i);
    } finally {
      mixedBoot.db.close();
    }

    const mixedHead = createWorkspaceDb({
      seedLegacyTemplates: true,
      rowName: 'Mixed Head',
      seedSettingsHead: {},
      writeLegacyWorkspaceJsonc: { name: 'Legacy File Name' },
    });
    try {
      expect(() =>
        readWorkspaceIdentityInTx(toSql(mixedHead.db), mixedHead.workspaceId, {
          dataRoot: mixedHead.dataRoot,
          workspaceRoot: mixedHead.wsDir,
        })
      ).toThrow(/mixed legacy and S2 Data Root/i);
    } finally {
      mixedHead.db.close();
    }
  });

  it('reads config/workspace.jsonc ONLY on a positively proved unconverted legacy root and fails closed when missing', () => {
    const legacy = createWorkspaceDb({
      seedLegacyTemplates: true,
      rowName: undefined,
      seedSettingsHead: null,
      writeLegacyWorkspaceJsonc: { name: 'Legacy Workshop', channels: 'off' },
    });
    try {
      const identity = readWorkspaceIdentityInTx(toSql(legacy.db), legacy.workspaceId, {
        dataRoot: legacy.dataRoot,
        workspaceRoot: legacy.wsDir,
      });
      expect(identity).not.toBeNull();
      expect(identity?.storageOwner).toBe('legacy-file');
      expect(identity?.name).toBe('Legacy Workshop');
      expect(identity?.channels).toBe('off');
      expect(identity?.settingsHead).toBeNull();

      // Without positive dataRoot authority context, the same DB refuses legacy fallback!
      expect(() => readWorkspaceIdentityInTx(toSql(legacy.db), legacy.workspaceId)).toThrow(
        /missing an active SQLite workspace\.settings\/default head/i
      );
    } finally {
      legacy.db.close();
    }

    const missingFile = createWorkspaceDb({
      seedLegacyTemplates: true,
      rowName: undefined,
      seedSettingsHead: null,
      writeLegacyWorkspaceJsonc: null,
    });
    try {
      expect(() =>
        readWorkspaceIdentityInTx(toSql(missingFile.db), missingFile.workspaceId, {
          dataRoot: missingFile.dataRoot,
          workspaceRoot: missingFile.wsDir,
        })
      ).toThrow(/config\/workspace\.jsonc could not be read/i);
    } finally {
      missingFile.db.close();
    }
  });

  it('returns null when control_workspaces has no row for workspaceId', () => {
    const fx = createWorkspaceDb({
      seedLegacyTemplates: false,
      rowName: 'Existing',
      seedSettingsHead: {},
    });
    try {
      const absentId = allocateEntityId('ws');
      expect(
        readWorkspaceIdentityInTx(toSql(fx.db), absentId, {
          dataRoot: fx.dataRoot,
          workspaceRoot: fx.wsDir,
        })
      ).toBeNull();
    } finally {
      fx.db.close();
    }
  });
});
