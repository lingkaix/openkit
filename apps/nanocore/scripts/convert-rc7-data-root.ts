import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type ActorRef,
  allocateEntityId,
  deriveEntityId,
  KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
  KnowledgeNotebookCommitMetadataSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { syncCanonicalDirectory, syncCanonicalTree } from '@openkit/storage';
import Database from 'better-sqlite3';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { prepareAuditEvent } from '../src/audit-events.js';
import { dataRootLockPath } from '../src/bootstrap/lock.js';
import {
  assertSupportedNotebookGitVersion,
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  NOTEBOOK_SCHEMA_TREE_PATH,
  type NotebookCommitMetadata,
} from '../src/knowledge/notebook.js';
import {
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
  generatedByForActor,
  isOkfTimestamp,
  OKF_PROFILE_KEYS,
  OPENKIT_KNOWLEDGE_PROFILE_VERSION,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  REQUIRED_SCOPED_KNOWLEDGE_FEATURES,
  validateScopeKnowledgeSchema,
} from '../src/knowledge/okf.js';
import {
  decodeSourcePointer,
  SourceMetadataSchema,
  SourcePointerFieldsSchema,
  serializeSourcePointer,
} from '../src/knowledge/source-pointers.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from '../src/storage/fs-layout.js';
import {
  applyAppMigrations,
  applyNativeScopeMigrations,
  applyServerOwnerJournal,
  assertCurrentCoreSchema,
  assertNativeBaseline,
  assertSupportedNativeLedger,
  readServerOwnerJournal,
  SPLIT_STORAGE_JOURNALS,
  type SplitStorageOwner,
} from '../src/storage/migrate.js';
import { recordServerKnowledgeDatabase } from '../src/storage/user-database.js';

/** Input options for converting one stopped v0.2.0-rc.7 Data Root to v0.2.0 final format. */
export interface ConvertRc7DataRootInput {
  /** Existing stopped v0.2.0-rc.7 Data Root directory (never modified). */
  readonly sourceDir: string;
  /** Target output directory (must be absent or empty). */
  readonly targetDir: string;
  /** When true, runs preflight and conversion into a disposable temp directory and leaves targetDir untouched. */
  readonly dryRun?: boolean;
  /** Optional ISO-8601 timestamp override for deterministic tests. */
  readonly now?: string;
}

/** Content-free operator summary emitted after offline rc.7 -> v0.2.0 conversion. */
export interface ConvertRc7DataRootReport {
  readonly dryRun: boolean;
  readonly sourceChecked: true;
  readonly databases: {
    readonly core: number;
    readonly serverKnowledge: number;
    readonly users: number;
    readonly workspaces: number;
    readonly apps: number;
    readonly appSnapshots: number;
    readonly nanohost: number;
    readonly otherServerOwners: number;
  };
  readonly rowsCopiedByScope: {
    readonly core: number;
    readonly serverKnowledge: number;
    readonly users: number;
    readonly workspaces: number;
    readonly apps: number;
    readonly nanohost: number;
  };
  readonly omittedTables: Readonly<Record<string, number>>;
  readonly omittedOldBackups: number;
  readonly omittedRebuildableIndexes: number;
  readonly notebooks: {
    readonly converted: number;
    readonly commitsRemapped: number;
    readonly pagesUpgraded: number;
    readonly sourcePointersUpgraded: number;
    readonly proposalsMigrated: number;
    readonly decisionsMigrated: number;
    readonly suppressionsMigrated: number;
    readonly auditAdmissionsRemapped: number;
  };
  readonly memoryForgetRequests: {
    readonly openEnded: number;
    readonly finishedScrubbed: number;
    readonly contentRemoved: number;
    readonly pageIdScrubbed: number;
    readonly productEntriesScrubbed: number;
    readonly notificationsClosed: number;
    readonly remainingViolations: number;
  };
  readonly ownerScopeViolationsChecked: number;
  readonly verified: boolean;
}

const LOCK_CONFLICT_EXIT_CODE = 75;
const HEX_64_RE = /^[a-f0-9]{64}$/;

/** Known v0.2.0-rc.7 Drizzle journal timestamps (must all precede the v0.2.0 reset 1798200000000). */
const RC7_JOURNALS = {
  core: [1794664200000, 1797974400000, 1798000000000, 1798010000000, 1798020000000, 1798030000000],
  user: [1789709608694, 1798060800000],
  workspace: [1794664200000, 1797724800000, 1797974400000, 1798000000000],
  app: [1789709609285],
  nanohost: [1794664200000, 1798060800000, 1798070400000],
} as const;

const DROPPED_ZERO_WRITER_TABLES = [
  'workspace_capture_records',
  'resolved_agent_setups',
  'backend_workspace_handles',
  'harness_handle_image_digests',
  'worker_control_rejected_evidence',
] as const;

const LEGACY_STATUS_MAP: Readonly<Record<string, 'draft' | 'stable' | 'deprecated'>> = {
  draft: 'draft',
  active: 'stable',
  stable: 'stable',
  archived: 'deprecated',
  superseded: 'deprecated',
  invalid: 'deprecated',
  deleted: 'deprecated',
  deprecated: 'deprecated',
};

const LEGACY_REVIEW_STATE_MAP: Readonly<
  Record<string, 'user-authored' | 'delegated' | 'accepted'>
> = {
  'user-authored': 'user-authored',
  delegated: 'delegated',
  accepted: 'accepted',
  unreviewed: 'delegated',
  'needs-review': 'delegated',
  rejected: 'delegated',
  deferred: 'delegated',
};

const LEGACY_FRESHNESS_MAP: Readonly<Record<string, 'evergreen' | 'stale' | 'unknown'>> = {
  evergreen: 'evergreen',
  current: 'evergreen',
  'time-bound': 'evergreen',
  stale: 'stale',
  expired: 'stale',
  unknown: 'unknown',
};

interface DiscoveredWorkspaceDb {
  readonly workspaceId: string;
  readonly generation: number;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly inspectedPath: string;
  readonly apps: Array<{
    readonly appId: string;
    readonly kind: 'live' | 'snapshot';
    readonly sourcePath: string;
    readonly relativePath: string;
    readonly inspectedPath: string;
  }>;
}

interface DiscoveredUserDb {
  readonly userId: string;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly inspectedPath: string;
  readonly suppressions: readonly ParsedRc7MemorySuppression[];
}

interface DiscoveredServerOwnerDb {
  readonly owner: SplitStorageOwner;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly inspectedPath: string;
}

interface ParsedRc7MemorySuppression {
  readonly requestId: string;
  readonly pageId: string;
  readonly lastRevision: string;
  readonly pageDigest: string;
  readonly sourceFingerprints: readonly string[];
  readonly actorId: string;
  readonly createdAt: string;
}

interface ConvertedNotebookSummary {
  readonly commitMap: ReadonlyMap<string, string>;
  readonly commitProducers: ReadonlyMap<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >;
  readonly pagesUpgraded: number;
  readonly sourcePointersUpgraded: number;
}

/** Converts one stopped v0.2.0-rc.7 Data Root to v0.2.0 final format without modifying the source. */
export function convertRc7DataRoot(input: ConvertRc7DataRootInput): ConvertRc7DataRootReport {
  const sourceDir = resolve(input.sourceDir);
  const targetDir = resolve(input.targetDir);
  const dryRun = Boolean(input.dryRun);
  const nowIso = input.now ?? new Date().toISOString();

  assertSeparatePaths(sourceDir, targetDir);
  assertSupportedNotebookGitVersion();
  assertSourceDirectoryReadable(sourceDir);
  assertTargetAbsentOrEmpty(targetDir);

  const releaseSourceLockCheck = acquireReadOnlySourceLockCheck(sourceDir);
  const inspectionRoot = mkdtempSync(join(tmpdir(), 'openkit-rc7-inspect-'));
  const stagingDir = dryRun
    ? mkdtempSync(join(tmpdir(), 'openkit-rc7-dryrun-'))
    : `${targetDir}.converting`;

  try {
    // Validate deployment layout marker without modifying source.
    readDataRootLayoutMarker(sourceDir);

    // Phase 1: Walk source read-only, refuse symlinks, and discover every database and notebook.
    const walkSummary = scanSourceTreeReadOnly(sourceDir);

    const coreSourcePath = coreDbPath(sourceDir);
    if (!existsSync(coreSourcePath)) {
      throw new Error('Source Data Root is missing server/db/core.sqlite.');
    }
    const inspectedCorePath = copySqliteForInspection(
      coreSourcePath,
      join(inspectionRoot, 'core.sqlite')
    );

    const userDbs: DiscoveredUserDb[] = [];
    for (const userId of discoverSubdirectories(join(sourceDir, 'users'))) {
      const srcPath = userDbPath(sourceDir, userId);
      if (!existsSync(srcPath)) continue;
      const inspectedPath = copySqliteForInspection(
        srcPath,
        join(inspectionRoot, `user_${userId}.sqlite`)
      );
      const suppressions = readRc7MemorySuppressions(
        join(sourceDir, 'users', userId, 'memory'),
        userId
      );
      userDbs.push({
        userId,
        sourcePath: srcPath,
        relativePath: relative(sourceDir, srcPath),
        inspectedPath,
        suppressions,
      });
    }

    const workspaceDbs: DiscoveredWorkspaceDb[] = [];
    for (const workspaceId of discoverSubdirectories(join(sourceDir, 'workspaces'))) {
      const wsRoot = join(sourceDir, 'workspaces', workspaceId);
      const dbDir = join(wsRoot, 'db');
      if (!existsSync(dbDir)) continue;
      const genPattern = new RegExp(`^ws_${escapeRegExp(workspaceId)}\\.gen_([1-9]\\d*)\\.sqlite$`);
      const dbFiles = readdirSync(dbDir)
        .filter((name) => genPattern.test(name))
        .sort();
      for (const fileName of dbFiles) {
        const generation = Number(genPattern.exec(fileName)![1]);
        const srcPath = workspaceGenerationPath(wsRoot, workspaceId, generation);
        const inspectedPath = copySqliteForInspection(
          srcPath,
          join(inspectionRoot, `ws_${workspaceId}_gen_${generation}.sqlite`)
        );
        const apps: DiscoveredWorkspaceDb['apps'] = [];
        const lightAppsRoot = join(wsRoot, 'light-apps');
        for (const appId of discoverSubdirectories(lightAppsRoot)) {
          const liveAppPath = join(lightAppsRoot, appId, 'data.sqlite');
          if (existsSync(liveAppPath)) {
            apps.push({
              appId,
              kind: 'live',
              sourcePath: liveAppPath,
              relativePath: relative(sourceDir, liveAppPath),
              inspectedPath: copySqliteForInspection(
                liveAppPath,
                join(inspectionRoot, `app_${workspaceId}_${appId}_data.sqlite`)
              ),
            });
          }
          const snapshotsDir = join(lightAppsRoot, appId, 'snapshots');
          if (existsSync(snapshotsDir)) {
            for (const snapName of readdirSync(snapshotsDir)
              .filter((name) => name.endsWith('.sqlite'))
              .sort()) {
              const snapPath = join(snapshotsDir, snapName);
              apps.push({
                appId,
                kind: 'snapshot',
                sourcePath: snapPath,
                relativePath: relative(sourceDir, snapPath),
                inspectedPath: copySqliteForInspection(
                  snapPath,
                  join(inspectionRoot, `app_${workspaceId}_${appId}_snap_${snapName}`)
                ),
              });
            }
          }
        }
        workspaceDbs.push({
          workspaceId,
          generation,
          sourcePath: srcPath,
          relativePath: relative(sourceDir, srcPath),
          inspectedPath,
          apps,
        });
      }
    }

    const serverOwnerDbs: DiscoveredServerOwnerDb[] = [];
    for (const owner of Object.keys(SPLIT_STORAGE_JOURNALS) as SplitStorageOwner[]) {
      if (owner === 'server-knowledge') continue;
      const srcPath = serverStoragePath(sourceDir, owner);
      if (!existsSync(srcPath)) continue;
      serverOwnerDbs.push({
        owner,
        sourcePath: srcPath,
        relativePath: relative(sourceDir, srcPath),
        inspectedPath: copySqliteForInspection(
          srcPath,
          join(inspectionRoot, `owner_${owner}.sqlite`)
        ),
      });
    }

    // Preflight every discovered database: integrity_check, rc.7 journal check, owner-scope violations, dropped-table counts.
    const omittedTables: Record<string, number> = Object.fromEntries(
      DROPPED_ZERO_WRITER_TABLES.map((name) => [name, 0])
    );
    const violationCounts: string[] = [];

    const coreCheckDb = openReadOnlyChecked(inspectedCorePath, 'core.sqlite');
    let hasServerKnowledge = existsSync(join(sourceDir, 'server', 'knowledge', 'notebook.git'));
    try {
      assertRc7Journal(coreCheckDb, 'core', 'core.sqlite');
      checkCoreOwnerScopeViolations(coreCheckDb, violationCounts);
      if (hasTable(coreCheckDb, 'server_knowledge_heads')) {
        const count = countRows(coreCheckDb, 'server_knowledge_heads');
        if (count > 0) hasServerKnowledge = true;
      }
      if (hasTable(coreCheckDb, 'server_knowledge_proposals')) {
        const count = countRows(coreCheckDb, 'server_knowledge_proposals');
        if (count > 0) hasServerKnowledge = true;
      }
    } finally {
      coreCheckDb.close();
    }

    for (const userDb of userDbs) {
      const db = openReadOnlyChecked(userDb.inspectedPath, userDb.relativePath);
      try {
        assertRc7Journal(db, 'user', userDb.relativePath);
        checkUserOwnerScopeViolations(db, userDb.userId, violationCounts);
      } finally {
        db.close();
      }
    }

    for (const wsDb of workspaceDbs) {
      const db = openReadOnlyChecked(wsDb.inspectedPath, wsDb.relativePath);
      try {
        assertRc7Journal(db, 'workspace', wsDb.relativePath);
        checkWorkspaceOwnerScopeViolations(db, wsDb.workspaceId, violationCounts);
        for (const table of [
          'workspace_capture_records',
          'resolved_agent_setups',
          'backend_workspace_handles',
        ] as const) {
          if (hasTable(db, table)) {
            omittedTables[table] = (omittedTables[table] ?? 0) + countRows(db, table);
          }
        }
      } finally {
        db.close();
      }
      for (const appDb of wsDb.apps) {
        const db = openReadOnlyChecked(appDb.inspectedPath, appDb.relativePath);
        try {
          assertRc7OrCurrentJournal(db, 'app', appDb.relativePath);
          checkAppOwnerScopeViolations(db, wsDb.workspaceId, violationCounts);
        } finally {
          db.close();
        }
      }
    }

    for (const ownerDb of serverOwnerDbs) {
      const db = openReadOnlyChecked(ownerDb.inspectedPath, ownerDb.relativePath);
      try {
        if (ownerDb.owner === 'nanohost') {
          assertRc7OrCurrentJournal(db, 'nanohost', ownerDb.relativePath);
          for (const table of [
            'harness_handle_image_digests',
            'worker_control_rejected_evidence',
          ] as const) {
            if (hasTable(db, table)) {
              omittedTables[table] = (omittedTables[table] ?? 0) + countRows(db, table);
            }
          }
        }
      } finally {
        db.close();
      }
    }

    if (violationCounts.length > 0) {
      throw new Error(
        `Source Data Root failed owner-scope preflight with ${violationCounts.length} violation group(s): ${violationCounts.join('; ')}. No target files were written.`
      );
    }

    // Pre-check every source Git notebook read-only before creating staging.
    const sourceNotebookRepos = collectSourceNotebooks(
      sourceDir,
      inspectedCorePath,
      userDbs,
      workspaceDbs
    );
    for (const repo of sourceNotebookRepos) {
      runGitReadOnly(repo.sourceRepoDir, [
        'fsck',
        '--strict',
        '--full',
        '--no-reflogs',
        '--no-dangling',
      ]);
    }

    // Phase 2: Prepare fresh private staging tree (removing any stale interrupted .converting tree).
    if (!dryRun) {
      mkdirSync(dirname(targetDir), { recursive: true });
      rmSync(stagingDir, { recursive: true, force: true });
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    }

    // Phase 3: Copy non-SQLite, non-Git-notebook, non-rebuildable owned files byte-for-byte.
    copyNonDatabaseFiles(sourceDir, stagingDir);

    // Phase 4: Convert every Git notebook from SHA-1 + files + OKF 0.2 -> SHA-256 + reftable + OKF 0.3 + in-tree schema.
    const commitMaps = {
      server: new Map<string, string>(),
      users: new Map<string, Map<string, string>>(),
      workspaces: new Map<string, Map<string, string>>(),
    };
    const notebookProducers = {
      server: new Map<
        string,
        { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
      >(),
      users: new Map<
        string,
        Map<
          string,
          { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
        >
      >(),
      workspaces: new Map<
        string,
        Map<
          string,
          { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
        >
      >(),
    };

    const notebookStats = {
      converted: 0,
      commitsRemapped: 0,
      pagesUpgraded: 0,
      sourcePointersUpgraded: 0,
      proposalsMigrated: 0,
      decisionsMigrated: 0,
      suppressionsMigrated: 0,
      auditAdmissionsRemapped: 0,
    };

    for (const repo of sourceNotebookRepos) {
      const converted = convertGitNotebook({
        sourceRepoDir: repo.sourceRepoDir,
        sourceSchemaFile: repo.sourceSchemaFile,
        targetRepoDir: join(stagingDir, relative(sourceDir, repo.sourceRepoDir)),
        ownerScope: repo.ownerScope,
        knowledgeBaseId: repo.knowledgeBaseId,
      });
      notebookStats.converted += 1;
      notebookStats.commitsRemapped += converted.commitMap.size;
      notebookStats.pagesUpgraded += converted.pagesUpgraded;
      notebookStats.sourcePointersUpgraded += converted.sourcePointersUpgraded;

      if (repo.ownerScope.kind === 'server') {
        for (const [k, v] of converted.commitMap) commitMaps.server.set(k, v);
        for (const [k, v] of converted.commitProducers) notebookProducers.server.set(k, v);
      } else if (repo.ownerScope.kind === 'user') {
        const m = new Map<string, string>(converted.commitMap);
        commitMaps.users.set(repo.ownerScope.userId, m);
        notebookProducers.users.set(repo.ownerScope.userId, new Map(converted.commitProducers));
      } else {
        const m = new Map<string, string>(converted.commitMap);
        commitMaps.workspaces.set(repo.ownerScope.workspaceId, m);
        notebookProducers.workspaces.set(
          repo.ownerScope.workspaceId,
          new Map(converted.commitProducers)
        );
      }
    }

    // Phase 5: Rebuild every SQLite database fresh on the shipped v0.2.0 schemas.
    const rowsCopiedByScope = {
      core: 0,
      serverKnowledge: 0,
      users: 0,
      workspaces: 0,
      apps: 0,
      nanohost: 0,
    };
    const forgetStats = {
      openEnded: 0,
      finishedScrubbed: 0,
      contentRemoved: 0,
      pageIdScrubbed: 0,
      productEntriesScrubbed: 0,
      notificationsClosed: 0,
      remainingViolations: 0,
    };
    const endedForgetRequestIds = new Set<string>();
    const removedNeedlesByWorkspace = new Map<string, Set<string>>();

    // 5a. Convert all Workspace DBs first (so we know every ended memory.forget requestId before copying Core notification_attention!).
    for (const wsDb of workspaceDbs) {
      const targetWsPath = join(stagingDir, wsDb.relativePath);
      const wsCommitMap = commitMaps.workspaces.get(wsDb.workspaceId) ?? new Map<string, string>();
      const wsProducers = notebookProducers.workspaces.get(wsDb.workspaceId) ?? new Map();
      const wsResult = rebuildWorkspaceDatabase({
        sourcePath: wsDb.inspectedPath,
        targetPath: targetWsPath,
        stagingWorkspaceDir: join(stagingDir, 'workspaces', wsDb.workspaceId),
        workspaceId: wsDb.workspaceId,
        workspaceCommitMap: wsCommitMap,
        workspaceProducers: wsProducers,
        userCommitMaps: commitMaps.users,
        nowIso,
        endedForgetRequestIds,
      });
      rowsCopiedByScope.workspaces += wsResult.rowsCopied;
      notebookStats.proposalsMigrated += wsResult.proposalsMigrated;
      notebookStats.decisionsMigrated += wsResult.decisionsMigrated;
      notebookStats.auditAdmissionsRemapped += wsResult.auditAdmissionsRemapped;
      forgetStats.openEnded += wsResult.forget.openEnded;
      forgetStats.finishedScrubbed += wsResult.forget.finishedScrubbed;
      forgetStats.contentRemoved += wsResult.forget.contentRemoved;
      forgetStats.pageIdScrubbed += wsResult.forget.pageIdScrubbed;
      forgetStats.productEntriesScrubbed += wsResult.forget.productEntriesScrubbed;
      if (wsResult.removedNeedles.size > 0) {
        removedNeedlesByWorkspace.set(targetWsPath, wsResult.removedNeedles);
      }

      // Migrate Light App DBs and snapshots for this Workspace.
      for (const appDb of wsDb.apps) {
        const targetAppPath = join(stagingDir, appDb.relativePath);
        rowsCopiedByScope.apps += migrateInPlaceAppDatabase(appDb.inspectedPath, targetAppPath);
      }
    }

    // 5b. Convert all User DBs (migrating user_memory_{heads,proposals} + on-disk observations/*.jsonl suppressions).
    for (const userDb of userDbs) {
      const targetUserPath = join(stagingDir, userDb.relativePath);
      const userCommitMap = commitMaps.users.get(userDb.userId) ?? new Map<string, string>();
      const userProducers = notebookProducers.users.get(userDb.userId) ?? new Map();
      const userResult = rebuildUserDatabase({
        sourcePath: userDb.inspectedPath,
        targetPath: targetUserPath,
        userId: userDb.userId,
        userCommitMap,
        userProducers,
        suppressions: userDb.suppressions,
      });
      rowsCopiedByScope.users += userResult.rowsCopied;
      notebookStats.proposalsMigrated += userResult.proposalsMigrated;
      notebookStats.decisionsMigrated += userResult.decisionsMigrated;
      notebookStats.suppressionsMigrated += userResult.suppressionsMigrated;
      notebookStats.auditAdmissionsRemapped += userResult.auditAdmissionsRemapped;
    }

    // 5c. Convert Core DB + optional Server Knowledge DB (`server/knowledge/knowledge.sqlite`).
    const targetCorePath = coreDbPath(stagingDir);
    const coreResult = rebuildCoreAndServerKnowledgeDatabases({
      sourceCorePath: inspectedCorePath,
      targetCorePath,
      targetServerKnowledgePath: hasServerKnowledge
        ? serverStoragePath(stagingDir, 'server-knowledge')
        : null,
      serverCommitMap: commitMaps.server,
      serverProducers: notebookProducers.server,
      endedForgetRequestIds,
    });
    rowsCopiedByScope.core += coreResult.coreRowsCopied;
    rowsCopiedByScope.serverKnowledge += coreResult.serverKnowledgeRowsCopied;
    notebookStats.proposalsMigrated += coreResult.proposalsMigrated;
    notebookStats.decisionsMigrated += coreResult.decisionsMigrated;
    notebookStats.auditAdmissionsRemapped += coreResult.auditAdmissionsRemapped;
    forgetStats.notificationsClosed += coreResult.notificationsClosed;

    // 5d. Migrate split Server owner DBs (`extensions/nanohost/state.sqlite`, etc.).
    let nanohostDbCount = 0;
    let otherServerOwnerDbCount = 0;
    for (const ownerDb of serverOwnerDbs) {
      const targetOwnerPath = join(stagingDir, ownerDb.relativePath);
      const copied = migrateInPlaceServerOwnerDatabase(
        ownerDb.inspectedPath,
        targetOwnerPath,
        ownerDb.owner
      );
      if (ownerDb.owner === 'nanohost') {
        nanohostDbCount += 1;
        rowsCopiedByScope.nanohost += copied;
      } else {
        otherServerOwnerDbCount += 1;
      }
    }

    // Phase 6: Full post-conversion self-verification before publishing targetDir.
    verifyConvertedDataRoot({
      stagingDir,
      hasServerKnowledge,
      userDbs,
      workspaceDbs,
      serverOwnerDbs,
      removedNeedlesByWorkspace,
    });

    if (!dryRun) {
      syncCanonicalTree(stagingDir);
      renameSync(stagingDir, targetDir);
      syncCanonicalDirectory(dirname(targetDir));
    }

    const appCount = workspaceDbs.reduce(
      (sum, ws) => sum + ws.apps.filter((app) => app.kind === 'live').length,
      0
    );
    const appSnapshotCount = workspaceDbs.reduce(
      (sum, ws) => sum + ws.apps.filter((app) => app.kind === 'snapshot').length,
      0
    );

    return {
      dryRun,
      sourceChecked: true,
      databases: {
        core: 1,
        serverKnowledge: hasServerKnowledge ? 1 : 0,
        users: userDbs.length,
        workspaces: workspaceDbs.length,
        apps: appCount,
        appSnapshots: appSnapshotCount,
        nanohost: nanohostDbCount,
        otherServerOwners: otherServerOwnerDbCount,
      },
      rowsCopiedByScope,
      omittedTables,
      omittedOldBackups: walkSummary.omittedOldBackups,
      omittedRebuildableIndexes: walkSummary.omittedRebuildableIndexes,
      notebooks: notebookStats,
      memoryForgetRequests: forgetStats,
      ownerScopeViolationsChecked: 0,
      verified: true,
    };
  } finally {
    try {
      releaseSourceLockCheck();
    } finally {
      rmSync(inspectionRoot, { recursive: true, force: true });
      if (dryRun) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  }
}

/** Parses CLI arguments for `convert-rc7-data-root`. */
export function parseConvertRc7Args(argv: readonly string[]): ConvertRc7DataRootInput {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  let sourceDir: string | undefined;
  let targetDir: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--source' || token === '--target') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${token}.`);
      }
      if (token === '--source') {
        if (sourceDir !== undefined) throw new Error('Duplicate --source flag.');
        sourceDir = value;
      } else {
        if (targetDir !== undefined) throw new Error('Duplicate --target flag.');
        targetDir = value;
      }
      i += 1;
      continue;
    }
    throw new Error(`Unknown flag: ${token ?? ''}`);
  }

  if (!sourceDir) throw new Error('Missing required flag: --source <rc7-data-root>.');
  if (!targetDir) throw new Error('Missing required flag: --target <output-dir>.');
  return { sourceDir, targetDir, dryRun };
}

/** Runs the offline conversion CLI and prints only the content-free JSON report. */
export function runConvertRc7Cli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line)
): ConvertRc7DataRootReport {
  const parsed = parseConvertRc7Args(argv);
  const report = convertRc7DataRoot(parsed);
  write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function assertSeparatePaths(sourceDir: string, targetDir: string): void {
  const srcPrefix = sourceDir.endsWith(sep) ? sourceDir : `${sourceDir}${sep}`;
  const tgtPrefix = targetDir.endsWith(sep) ? targetDir : `${targetDir}${sep}`;
  if (
    sourceDir === targetDir ||
    targetDir.startsWith(srcPrefix) ||
    sourceDir.startsWith(tgtPrefix)
  ) {
    throw new Error('Source and target Data Root paths must be separate and non-overlapping.');
  }
}

function assertSourceDirectoryReadable(sourceDir: string): void {
  const stat = lstatSync(sourceDir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Source Data Root must be an existing non-symlink directory.');
  }
}

function assertTargetAbsentOrEmpty(targetDir: string): void {
  const stat = lstatSync(targetDir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Target path already exists and is not an empty directory.');
  }
  if (readdirSync(targetDir).length > 0) {
    throw new Error('Target directory already exists and is not empty.');
  }
}

/**
 * Checks that no running NanoCore holds the source Data Root flock without writing anything to sourceDir.
 * Holds the read-only directory flock open for the duration of conversion.
 */
function acquireReadOnlySourceLockCheck(sourceDir: string): () => void {
  const runtimeDir = dirname(dataRootLockPath(sourceDir));
  const stat = lstatSync(runtimeDir, { throwIfNoEntry: false });
  if (!stat) return () => {};
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Source server/runtime directory is invalid.');
  }
  const fd = openSync(runtimeDir, 'r');
  const attempt = spawnSync(
    'flock',
    ['--exclusive', '--nonblock', '--conflict-exit-code', String(LOCK_CONFLICT_EXIT_CODE), '3'],
    { stdio: ['ignore', 'ignore', 'pipe', fd], env: { PATH: process.env.PATH } }
  );
  if (attempt.error || attempt.status === LOCK_CONFLICT_EXIT_CODE || attempt.status !== 0) {
    closeSync(fd);
    if (attempt.status === LOCK_CONFLICT_EXIT_CODE) {
      throw new Error(
        'Refusing to convert while NanoCore holds the source Data Root lock. Stop NanoCore cleanly first.'
      );
    }
    throw new Error('Could not verify that the source Data Root is unlocked.');
  }
  return () => {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  };
}

function isOwnedDatabasePath(relPath: string): boolean {
  return (
    relPath.startsWith('server/db/') ||
    relPath.startsWith('server/services/') ||
    relPath.startsWith('server/extensions/') ||
    /^users\/[^/]+\/db\//.test(relPath) ||
    /^workspaces\/[^/]+\/db\//.test(relPath) ||
    /^workspaces\/[^/]+\/light-apps\//.test(relPath)
  );
}

function scanSourceTreeReadOnly(sourceDir: string): {
  readonly omittedOldBackups: number;
  readonly omittedRebuildableIndexes: number;
} {
  let omittedOldBackups = 0;
  let omittedRebuildableIndexes = 0;
  const pending = [sourceDir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const relCurrent = relative(sourceDir, current);
    for (const name of readdirSync(current)) {
      const fullPath = join(current, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing symlink inside source Data Root: ${relative(sourceDir, fullPath)}.`
        );
      }
      const relChild = relCurrent ? `${relCurrent}/${name}` : name;
      if (stat.isDirectory()) {
        if (relChild === 'server/backups') {
          omittedOldBackups += countLeafBackupDirectories(fullPath);
          continue;
        }
        if (relChild === 'workspaces/.restore') {
          if (readdirSync(fullPath).length > 0) {
            throw new Error(
              'Refusing to convert a Data Root with an unsettled Workspace restore under workspaces/.restore. Complete or clear it on v0.2.0-rc.7 first.'
            );
          }
          continue;
        }
        if (name === 'indexes') {
          omittedRebuildableIndexes += 1;
          continue;
        }
        pending.push(fullPath);
        continue;
      }
      if (
        stat.isFile() &&
        isOwnedDatabasePath(relChild) &&
        /\.sqlite(?:-(?:wal|shm|journal))?$/.test(name) &&
        !isManagedSqliteFile(relChild)
      ) {
        throw new Error(`Refusing unrecognized OpenKit SQLite file in source: ${relChild}.`);
      }
    }
  }
  return { omittedOldBackups, omittedRebuildableIndexes };
}

function countLeafBackupDirectories(backupsRoot: string): number {
  let count = 0;
  const workspacesRoot = join(backupsRoot, 'workspaces');
  if (existsSync(workspacesRoot)) {
    for (const wsId of discoverSubdirectories(workspacesRoot)) {
      count += discoverSubdirectories(join(workspacesRoot, wsId)).length;
    }
  }
  for (const name of readdirSync(backupsRoot)) {
    if (name === 'workspaces' || name.startsWith('.')) continue;
    const stat = lstatSync(join(backupsRoot, name));
    if (stat.isDirectory()) count += 1;
  }
  return count;
}

function discoverSubdirectories(parentDir: string): string[] {
  if (!existsSync(parentDir)) return [];
  const entries: string[] = [];
  for (const name of readdirSync(parentDir).sort()) {
    if (name.startsWith('.')) continue;
    const stat = lstatSync(join(parentDir, name));
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink directory: ${name}.`);
    }
    if (stat.isDirectory()) entries.push(name);
  }
  return entries;
}

/**
 * Copies a source SQLite database and any -wal/-journal sidecar into the private inspection dir
 * and checkpoints the copy so the source Data Root is never written to (not even -shm).
 */
function copySqliteForInspection(sourcePath: string, destinationPath: string): string {
  mkdirSync(dirname(destinationPath), { recursive: true });
  copyFileSync(sourcePath, destinationPath);
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = `${sourcePath}${suffix}`;
    if (!existsSync(sidecar)) continue;
    const stat = lstatSync(sidecar);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Invalid SQLite sidecar in source Data Root: ${basename(sidecar)}.`);
    }
    copyFileSync(sidecar, `${destinationPath}${suffix}`);
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(destinationPath, { fileMustExist: true });
    const integrity = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error(`SQLite integrity_check failed on ${basename(sourcePath)}.`);
    }
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (error) {
    throw new Error(
      `Could not read or verify SQLite database ${basename(sourcePath)}: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    db?.close();
  }
  return destinationPath;
}

function openReadOnlyChecked(dbPath: string, label: string): Database.Database {
  try {
    const db = new Database(dbPath, { fileMustExist: true, readonly: true });
    db.pragma('query_only = ON');
    return db;
  } catch (error) {
    throw new Error(`Could not read ${label}.`, { cause: error });
  }
}

function hasTable(db: Database.Database, tableName: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName) !==
    undefined
  );
}

function countRows(db: Database.Database, tableName: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM "${tableName}"`).get() as { count: number };
  return row.count;
}

function readLedgerTimestamps(db: Database.Database, label: string): number[] {
  if (hasTable(db, 'schema_migrations')) {
    throw new Error(`Database ${label} has a pre-Drizzle schema_migrations table.`);
  }
  if (!hasTable(db, '__drizzle_migrations')) {
    throw new Error(`Database ${label} is missing __drizzle_migrations.`);
  }
  const rows = db
    .prepare('SELECT created_at FROM __drizzle_migrations ORDER BY created_at')
    .all() as Array<{ created_at: unknown }>;
  if (rows.length === 0) {
    throw new Error(`Database ${label} has an empty __drizzle_migrations table.`);
  }
  const timestamps: number[] = [];
  for (const row of rows) {
    if (typeof row.created_at !== 'number' || !Number.isSafeInteger(row.created_at)) {
      throw new Error(`Database ${label} has an invalid __drizzle_migrations timestamp.`);
    }
    timestamps.push(row.created_at);
  }
  return timestamps;
}

function assertRc7Journal(
  db: Database.Database,
  scope: 'core' | 'user' | 'workspace',
  label: string
): void {
  const actual = readLedgerTimestamps(db, label);
  const expected = RC7_JOURNALS[scope];
  if (actual.length > expected.length) {
    throw new Error(
      `Database ${label} has ${actual.length} migrations (expected v0.2.0-rc.7 prefix of at most ${expected.length}).`
    );
  }
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        `Database ${label} does not match a known v0.2.0-rc.7 ${scope} journal at index ${i}.`
      );
    }
  }
}

function assertRc7OrCurrentJournal(
  db: Database.Database,
  scope: 'app' | 'nanohost',
  label: string
): void {
  const actual = readLedgerTimestamps(db, label);
  const rc7Expected = RC7_JOURNALS[scope];
  const matchesRc7 =
    actual.length <= rc7Expected.length && actual.every((ts, index) => ts === rc7Expected[index]);
  if (matchesRc7) return;
  try {
    assertSupportedNativeLedger(db, scope === 'nanohost' ? 'extensions/nanohost' : 'app');
  } catch (error) {
    throw new Error(`Database ${label} has an unsupported ${scope} migration journal.`, {
      cause: error,
    });
  }
}

function checkCoreOwnerScopeViolations(db: Database.Database, out: string[]): void {
  if (hasTable(db, 'permission_decisions')) {
    const n = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM permission_decisions WHERE owner_scope IS NOT 'server'`)
        .get() as { c: number }
    ).c;
    if (n > 0) out.push(`core.permission_decisions=${n}`);
  }
  if (hasTable(db, 'vault_use_records')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM vault_use_records
           WHERE owner_scope IS NOT 'server' OR workspace_id IS NOT NULL`
        )
        .get() as { c: number }
    ).c;
    if (n > 0) out.push(`core.vault_use_records=${n}`);
  }
  if (hasTable(db, 'audit_events')) {
    const hasSupplyCol = (db.pragma('table_info("audit_events")') as Array<{ name: string }>).some(
      (col) => col.name === 'supply_publication_json'
    );
    const supplyClause = hasSupplyCol
      ? ` OR (supply_publication_json IS NOT NULL
              AND (NOT json_valid(supply_publication_json)
                   OR json_extract(supply_publication_json, '$.scope.kind') IS NOT 'server'))`
      : '';
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM audit_events
           WHERE (notebook_admission_json IS NOT NULL
                  AND (NOT json_valid(notebook_admission_json)
                       OR json_extract(notebook_admission_json, '$.ownerScope.kind') IS NOT 'server'))${supplyClause}`
        )
        .get() as { c: number }
    ).c;
    if (n > 0) out.push(`core.audit_events=${n}`);
  }
}

function checkUserOwnerScopeViolations(db: Database.Database, userId: string, out: string[]): void {
  if (hasTable(db, 'permission_decisions')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM permission_decisions WHERE owner_scope IS NOT 'user' OR workspace_id IS NOT NULL`
        )
        .get() as { c: number }
    ).c;
    if (n > 0) out.push(`user.permission_decisions=${n}`);
  }
  if (hasTable(db, 'audit_events')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM audit_events
           WHERE workspace_id IS NOT NULL
              OR (notebook_admission_json IS NOT NULL
                  AND (NOT json_valid(notebook_admission_json)
                       OR json_extract(notebook_admission_json, '$.ownerScope.kind') IS NOT 'user'
                       OR json_extract(notebook_admission_json, '$.ownerScope.userId') IS NOT ?))`
        )
        .get(userId) as { c: number }
    ).c;
    if (n > 0) out.push(`user.audit_events=${n}`);
  }
}

function checkWorkspaceOwnerScopeViolations(
  db: Database.Database,
  workspaceId: string,
  out: string[]
): void {
  if (hasTable(db, 'control_workspaces')) {
    const n = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM control_workspaces WHERE id IS NOT ?`)
        .get(workspaceId) as { c: number }
    ).c;
    if (n > 0) out.push(`workspace.control_workspaces=${n}`);
  }
  if (hasTable(db, 'permission_decisions')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM permission_decisions WHERE owner_scope IS NOT 'workspace' OR workspace_id IS NOT ?`
        )
        .get(workspaceId) as { c: number }
    ).c;
    if (n > 0) out.push(`workspace.permission_decisions=${n}`);
  }
  if (hasTable(db, 'vault_use_records')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM vault_use_records
           WHERE owner_scope IS NOT 'workspace' OR workspace_id IS NOT ?`
        )
        .get(workspaceId) as { c: number }
    ).c;
    if (n > 0) out.push(`workspace.vault_use_records=${n}`);
  }
  if (hasTable(db, 'audit_events')) {
    const hasSupplyCol = (db.pragma('table_info("audit_events")') as Array<{ name: string }>).some(
      (col) => col.name === 'supply_publication_json'
    );
    const supplyClause = hasSupplyCol
      ? ` OR (supply_publication_json IS NOT NULL
              AND (NOT json_valid(supply_publication_json)
                   OR json_extract(supply_publication_json, '$.scope.kind') IS NOT 'workspace'
                   OR json_extract(supply_publication_json, '$.scope.workspaceId') IS NOT ?))`
      : '';
    const params = hasSupplyCol
      ? [workspaceId, workspaceId, workspaceId]
      : [workspaceId, workspaceId];
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM audit_events
           WHERE workspace_id IS NOT ?
              OR (notebook_admission_json IS NOT NULL
                  AND (NOT json_valid(notebook_admission_json)
                       OR json_extract(notebook_admission_json, '$.ownerScope.kind') IS NOT 'workspace'
                       OR json_extract(notebook_admission_json, '$.ownerScope.workspaceId') IS NOT ?))${supplyClause}`
        )
        .get(...params) as { c: number }
    ).c;
    if (n > 0) out.push(`workspace.audit_events=${n}`);
  }
}

function checkAppOwnerScopeViolations(
  db: Database.Database,
  workspaceId: string,
  out: string[]
): void {
  if (hasTable(db, 'audit_events')) {
    const n = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM audit_events WHERE workspace_id IS NOT ? OR notebook_admission_json IS NOT NULL`
        )
        .get(workspaceId) as { c: number }
    ).c;
    if (n > 0) out.push(`app.audit_events=${n}`);
  }
}

/** Reads and strictly verifies rc.7 on-disk memory suppression JSONL files without modifying source. */
function readRc7MemorySuppressions(
  memoryRoot: string,
  userId: string
): readonly ParsedRc7MemorySuppression[] {
  const obsDir = join(memoryRoot, 'observations');
  if (!existsSync(obsDir)) return [];
  const files = readdirSync(obsDir)
    .filter((name) => /^\d{6}\.jsonl$/.test(name))
    .sort();
  const rows: ParsedRc7MemorySuppression[] = [];
  const seenRequests = new Set<string>();
  const seenPages = new Set<string>();

  for (const fileName of files) {
    const text = readFileSync(join(obsDir, fileName), 'utf8');
    for (const line of text.split('\n')) {
      if (line.length === 0) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(`Corrupt rc.7 user memory suppression JSONL (${fileName}).`);
      }
      const payload = parsed.payload as Record<string, unknown> | undefined;
      const lineage = parsed.lineage as Record<string, unknown> | undefined;
      if (
        !payload ||
        !lineage ||
        typeof parsed.id !== 'string' ||
        typeof parsed.createdAt !== 'string' ||
        typeof parsed.contentDigest !== 'string' ||
        typeof payload.pageId !== 'string' ||
        typeof payload.lastRevision !== 'string' ||
        typeof payload.digest !== 'string' ||
        typeof payload.actorId !== 'string' ||
        !Array.isArray(payload.sourceFingerprints) ||
        lineage.userId !== userId ||
        payload.actorId !== userId ||
        lineage.knowledgeId !== payload.pageId ||
        lineage.requestId !== parsed.id ||
        `sha256:${sha256Hex(JSON.stringify(payload))}` !== parsed.contentDigest
      ) {
        throw new Error(`Invalid rc.7 user memory suppression envelope (${fileName}).`);
      }
      if (seenRequests.has(parsed.id) || seenPages.has(payload.pageId)) {
        throw new Error(`Duplicate rc.7 user memory suppression history (${fileName}).`);
      }
      seenRequests.add(parsed.id);
      seenPages.add(payload.pageId);
      rows.push({
        requestId: parsed.id,
        pageId: payload.pageId,
        lastRevision: payload.lastRevision,
        pageDigest: payload.digest,
        sourceFingerprints: payload.sourceFingerprints.filter(
          (item): item is string => typeof item === 'string'
        ),
        actorId: payload.actorId,
        createdAt: parsed.createdAt,
      });
    }
  }
  return rows;
}

interface SourceNotebookTarget {
  readonly sourceRepoDir: string;
  readonly sourceSchemaFile: string;
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
}

function collectSourceNotebooks(
  sourceDir: string,
  inspectedCorePath: string,
  userDbs: readonly DiscoveredUserDb[],
  workspaceDbs: readonly DiscoveredWorkspaceDb[]
): SourceNotebookTarget[] {
  const targets: SourceNotebookTarget[] = [];

  const serverRepo = join(sourceDir, 'server', 'knowledge', 'notebook.git');
  if (existsSync(serverRepo)) {
    const coreDb = openReadOnlyChecked(inspectedCorePath, 'core.sqlite');
    let serverKbId: string = allocateEntityId('kb');
    try {
      if (hasTable(coreDb, 'server_knowledge_heads')) {
        const row = coreDb
          .prepare('SELECT knowledge_base_id FROM server_knowledge_heads LIMIT 1')
          .get() as { knowledge_base_id: string } | undefined;
        if (row?.knowledge_base_id) serverKbId = row.knowledge_base_id;
      }
    } finally {
      coreDb.close();
    }
    targets.push({
      sourceRepoDir: serverRepo,
      sourceSchemaFile: join(sourceDir, 'server', 'knowledge', 'schema', 'scope-schema.yaml'),
      ownerScope: { kind: 'server' },
      knowledgeBaseId: serverKbId,
    });
  }

  for (const userDb of userDbs) {
    const repoDir = join(sourceDir, 'users', userDb.userId, 'memory', 'notebook.git');
    if (!existsSync(repoDir)) continue;
    const db = openReadOnlyChecked(userDb.inspectedPath, userDb.relativePath);
    let kbId: string = allocateEntityId('kb');
    try {
      if (hasTable(db, 'user_memory_heads')) {
        const row = db.prepare('SELECT knowledge_base_id FROM user_memory_heads LIMIT 1').get() as
          | { knowledge_base_id: string }
          | undefined;
        if (row?.knowledge_base_id) kbId = row.knowledge_base_id;
      }
    } finally {
      db.close();
    }
    targets.push({
      sourceRepoDir: repoDir,
      sourceSchemaFile: join(
        sourceDir,
        'users',
        userDb.userId,
        'memory',
        'schema',
        'scope-schema.yaml'
      ),
      ownerScope: { kind: 'user', userId: userDb.userId },
      knowledgeBaseId: kbId,
    });
  }

  const seenWs = new Set<string>();
  for (const wsDb of workspaceDbs) {
    if (seenWs.has(wsDb.workspaceId)) continue;
    seenWs.add(wsDb.workspaceId);
    const repoDir = join(sourceDir, 'workspaces', wsDb.workspaceId, 'knowledge', 'notebook.git');
    if (!existsSync(repoDir)) continue;
    const db = openReadOnlyChecked(wsDb.inspectedPath, wsDb.relativePath);
    let kbId: string = allocateEntityId('kb');
    try {
      if (hasTable(db, 'knowledge_notebook_heads')) {
        const row = db
          .prepare('SELECT knowledge_base_id FROM knowledge_notebook_heads LIMIT 1')
          .get() as { knowledge_base_id: string } | undefined;
        if (row?.knowledge_base_id) kbId = row.knowledge_base_id;
      }
    } finally {
      db.close();
    }
    targets.push({
      sourceRepoDir: repoDir,
      sourceSchemaFile: join(
        sourceDir,
        'workspaces',
        wsDb.workspaceId,
        'knowledge',
        'schema',
        'scope-schema.yaml'
      ),
      ownerScope: { kind: 'workspace', workspaceId: wsDb.workspaceId },
      knowledgeBaseId: kbId,
    });
  }

  return targets;
}

function copyNonDatabaseFiles(sourceDir: string, stagingDir: string): void {
  const walk = (currentSource: string, currentStaging: string): void => {
    const dirStat = lstatSync(currentSource);
    mkdirSync(currentStaging, { recursive: true });
    chmodSync(currentStaging, dirStat.mode & 0o777);
    for (const name of readdirSync(currentSource)) {
      const srcChild = join(currentSource, name);
      const dstChild = join(currentStaging, name);
      const relChild = relative(sourceDir, srcChild);
      const stat = lstatSync(srcChild);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symlink during copy: ${relChild}.`);
      }
      if (stat.isDirectory()) {
        // Omit pre-reset backups, rebuildable indexes, legacy Git notebooks (rebuilt), legacy on-disk schemas, and legacy suppression JSONL.
        if (relChild === 'server/backups') continue;
        if (name === 'indexes') continue;
        if (name === 'notebook.git') continue;
        if (
          relChild === 'server/knowledge/schema' ||
          /^workspaces\/[^/]+\/knowledge\/schema$/.test(relChild) ||
          /^users\/[^/]+\/memory\/schema$/.test(relChild) ||
          /^users\/[^/]+\/memory\/observations$/.test(relChild)
        ) {
          continue;
        }
        walk(srcChild, dstChild);
        continue;
      }
      if (!stat.isFile()) continue;
      if (relChild === 'server/runtime/nanocore.lock') continue;
      if (isManagedSqliteFile(relChild)) continue;
      copyFileSync(srcChild, dstChild);
      chmodSync(dstChild, stat.mode & 0o777);
    }
  };
  walk(sourceDir, stagingDir);
}

function isManagedSqliteFile(relPath: string): boolean {
  const base = relPath.replace(/-(?:wal|shm|journal)$/, '');
  return (
    base === 'server/db/core.sqlite' ||
    base === 'server/knowledge/knowledge.sqlite' ||
    /^users\/[^/]+\/db\/user\.sqlite$/.test(base) ||
    /^workspaces\/[^/]+\/db\/ws_[^/]+\.gen_[1-9]\d*\.sqlite$/.test(base) ||
    /^workspaces\/[^/]+\/light-apps\/[^/]+\/(?:data\.sqlite|snapshots\/[^/]+\.sqlite)$/.test(
      base
    ) ||
    /^server\/(?:services|extensions)\/[^/]+\/state\.sqlite$/.test(base)
  );
}

function runGitReadOnly(repoDir: string, args: readonly string[], input?: string): Buffer {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'protocol.allow=never',
      `--git-dir=${repoDir}`,
      ...args,
    ],
    {
      input: input === undefined ? undefined : Buffer.from(input, 'utf8'),
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
    }
  );
}

function runGitWrite(
  repoDir: string,
  args: readonly string[],
  input?: string,
  extraEnv?: Readonly<Record<string, string>>
): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.fsync=all',
      '-c',
      'core.fsyncMethod=fsync',
      '-c',
      'core.logAllRefUpdates=false',
      '-c',
      'gc.auto=0',
      '-c',
      'maintenance.auto=false',
      '-c',
      'protocol.allow=never',
      '-c',
      'commit.gpgSign=false',
      `--git-dir=${repoDir}`,
      ...args,
    ],
    {
      encoding: 'utf8',
      input,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'OpenKit',
        GIT_AUTHOR_EMAIL: 'openkit',
        GIT_COMMITTER_NAME: 'OpenKit',
        GIT_COMMITTER_EMAIL: 'openkit',
        ...extraEnv,
      },
    }
  ).trim();
}

/** Upgrades a v1 rc.7 scope-schema.yaml to v2 OKF 0.3 Scope Schema text. */
function upgradeScopeSchemaText(rawText: string | null): string {
  if (!rawText) return DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT;
  const parsed = parseYaml(rawText) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Source scope-schema.yaml is not a YAML mapping.');
  }
  const mapList = <T extends string>(
    value: unknown,
    table: Readonly<Record<string, T>>,
    fallback: readonly T[]
  ): T[] => {
    if (!Array.isArray(value)) return [...fallback];
    const mapped: T[] = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const next = table[item];
      if (next && !mapped.includes(next)) mapped.push(next);
    }
    return mapped.length > 0 ? mapped : [...fallback];
  };

  const upgraded: Record<string, unknown> = {
    ...parsed,
    schema_version: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
    allowed_statuses: mapList(parsed.allowed_statuses, LEGACY_STATUS_MAP, [
      'draft',
      'stable',
      'deprecated',
    ]),
    allowed_review_states: mapList(parsed.allowed_review_states, LEGACY_REVIEW_STATE_MAP, [
      'user-authored',
      'delegated',
      'accepted',
    ]),
    allowed_freshness: mapList(parsed.allowed_freshness, LEGACY_FRESHNESS_MAP, [
      'evergreen',
      'stale',
      'unknown',
    ]),
  };
  if (Array.isArray(parsed.validation_rules)) {
    upgraded.validation_rules = parsed.validation_rules.map((rule) =>
      rule === 'openkit-knowledge-profile-v1' ? OPENKIT_KNOWLEDGE_PROFILE_VERSION : rule
    );
  }
  const text = stringifyYaml(upgraded);
  const check = parseScopeKnowledgeSchema(text);
  if (!check.ok) {
    throw new Error(
      `Upgraded scope-schema.yaml failed validation (${check.errors.map((e) => e.code).join(', ')}).`
    );
  }
  return text;
}

/** Upgrades an OKF 0.2 rc.7 Markdown page to OKF 0.3 frontmatter while preserving body byte-for-byte. */
function upgradePageContent(input: {
  readonly path: string;
  readonly content: string;
  readonly ownerScope: KnowledgeOwnerScope;
  readonly producer: ActorRef;
  readonly fallbackTimestamp: string;
}): string {
  const base = basename(input.path);
  if (base === 'index.md' || base === 'log.md') {
    const parsed = parseOkfDocument({ path: input.path, content: input.content });
    if (!parsed.ok && base === 'index.md') {
      return DEFAULT_NOTEBOOK_INDEX;
    }
    if (!parsed.ok) return input.content;
    const fm = { ...parsed.document.frontmatter };
    if (base === 'index.md' || fm.okf_version !== undefined) {
      fm.okf_version = '0.3';
    }
    return Object.keys(fm).length > 0
      ? `---\n${stringifyYaml(fm)}---\n${parsed.document.body}`
      : parsed.document.body;
  }

  const parsed = parseOkfDocument({ path: input.path, content: input.content });
  if (!parsed.ok) {
    throw new Error(`Could not parse rc.7 Knowledge page (${input.path}).`);
  }

  const oldFm = parsed.document.frontmatter;
  const nextFm: Record<string, unknown> = {};

  // Keep unknown / portable OKF keys first (excluding keys explicitly remapped below).
  const remappedOldKeys = new Set([
    'okf_version',
    'openkit_status',
    'source_refs',
    'created_at',
    'updated_at',
    'schema_version',
    'scope',
    'required_features',
    'review_state',
    'sensitivity',
    'freshness',
    'applies_to',
    'basis',
    'last_checked_at',
    'confidence',
    'conflict_status',
    'subject_refs',
  ]);
  for (const [key, value] of Object.entries(oldFm)) {
    if (!remappedOldKeys.has(key)) nextFm[key] = value;
  }

  const rawStatus =
    typeof oldFm.openkit_status === 'string'
      ? oldFm.openkit_status
      : typeof oldFm.status === 'string'
        ? oldFm.status
        : 'active';
  nextFm.status = LEGACY_STATUS_MAP[rawStatus] ?? 'stable';

  if (oldFm.sources !== undefined) {
    nextFm.sources = oldFm.sources;
  } else if (Array.isArray(oldFm.source_refs)) {
    nextFm.sources = oldFm.source_refs.map((entry) =>
      typeof entry === 'string' ? { resource: entry } : entry
    );
  } else {
    nextFm.sources = [];
  }

  if (
    typeof oldFm.generated === 'object' &&
    oldFm.generated !== null &&
    !Array.isArray(oldFm.generated) &&
    typeof (oldFm.generated as Record<string, unknown>).by === 'string' &&
    isOkfTimestamp((oldFm.generated as Record<string, unknown>).at)
  ) {
    nextFm.generated = oldFm.generated;
  } else {
    const at = isOkfTimestamp(oldFm.updated_at)
      ? oldFm.updated_at
      : isOkfTimestamp(oldFm.created_at)
        ? oldFm.created_at
        : input.fallbackTimestamp;
    nextFm.generated = { by: generatedByForActor(input.producer), at };
  }

  nextFm[OKF_PROFILE_KEYS.schemaVersion] = DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION;
  nextFm[OKF_PROFILE_KEYS.scope] = input.ownerScope;
  nextFm[OKF_PROFILE_KEYS.requiredFeatures] = [...REQUIRED_SCOPED_KNOWLEDGE_FEATURES];

  const rawReview =
    typeof oldFm[OKF_PROFILE_KEYS.reviewState] === 'string'
      ? (oldFm[OKF_PROFILE_KEYS.reviewState] as string)
      : typeof oldFm.review_state === 'string'
        ? oldFm.review_state
        : 'user-authored';
  nextFm[OKF_PROFILE_KEYS.reviewState] = LEGACY_REVIEW_STATE_MAP[rawReview] ?? 'delegated';

  const rawSensitivity =
    typeof oldFm[OKF_PROFILE_KEYS.sensitivity] === 'string'
      ? (oldFm[OKF_PROFILE_KEYS.sensitivity] as string)
      : typeof oldFm.sensitivity === 'string'
        ? oldFm.sensitivity
        : input.ownerScope.kind === 'user'
          ? 'confidential'
          : 'internal';
  nextFm[OKF_PROFILE_KEYS.sensitivity] = rawSensitivity;

  const rawFreshness =
    typeof oldFm[OKF_PROFILE_KEYS.freshness] === 'string'
      ? (oldFm[OKF_PROFILE_KEYS.freshness] as string)
      : typeof oldFm.freshness === 'string'
        ? oldFm.freshness
        : 'unknown';
  nextFm[OKF_PROFILE_KEYS.freshness] = LEGACY_FRESHNESS_MAP[rawFreshness] ?? 'unknown';

  const optionalRenames: ReadonlyArray<readonly [string, string]> = [
    ['applies_to', OKF_PROFILE_KEYS.appliesTo],
    ['basis', OKF_PROFILE_KEYS.basis],
    ['last_checked_at', OKF_PROFILE_KEYS.lastCheckedAt],
    ['confidence', OKF_PROFILE_KEYS.confidence],
    ['conflict_status', OKF_PROFILE_KEYS.conflictStatus],
    ['subject_refs', OKF_PROFILE_KEYS.subjectRefs],
  ];
  for (const [oldKey, newKey] of optionalRenames) {
    if (oldFm[newKey] === undefined && oldFm[oldKey] !== undefined) {
      nextFm[newKey] = oldFm[oldKey];
    }
  }

  return `---\n${stringifyYaml(nextFm)}---\n${parsed.document.body}`;
}

/** Upgrades a rc.7 SourceSummary page (top-level source fields -> OKF 0.3 x-openkit-source). */
function upgradeSourcePointerContent(input: {
  readonly id: string;
  readonly content: string;
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  readonly fallbackTimestamp: string;
}): string {
  const parsed = parseOkfDocument({ path: `sources/${input.id}.md`, content: input.content });
  if (!parsed.ok) {
    throw new Error(`Could not parse rc.7 SourceSummary (${input.id}).`);
  }
  const fm = parsed.document.frontmatter;
  const rawFields =
    fm[OKF_PROFILE_KEYS.source] !== undefined
      ? fm[OKF_PROFILE_KEYS.source]
      : {
          sourceKind: fm.sourceKind,
          contentRef: fm.contentRef,
          capturedAt: fm.capturedAt,
          byteLength: fm.byteLength,
          mediaType: fm.mediaType,
          ...(fm.uri !== undefined ? { uri: fm.uri } : {}),
          ...(fm.originatingThreadId !== undefined
            ? { originatingThreadId: fm.originatingThreadId }
            : {}),
          ...(fm.originatingTurnId !== undefined
            ? { originatingTurnId: fm.originatingTurnId }
            : {}),
          ...(fm.originatingFileId !== undefined
            ? { originatingFileId: fm.originatingFileId }
            : {}),
        };
  const fields = SourcePointerFieldsSchema.parse(rawFields);
  const updatedAt = isOkfTimestamp(fm.updated_at)
    ? fm.updated_at
    : typeof fm.generated === 'object' &&
        fm.generated !== null &&
        isOkfTimestamp((fm.generated as Record<string, unknown>).at)
      ? ((fm.generated as Record<string, unknown>).at as string)
      : fields.capturedAt || input.fallbackTimestamp;
  const source = SourceMetadataSchema.parse({
    id: input.id,
    kind: fields.sourceKind,
    title: typeof fm.title === 'string' && fm.title.length > 0 ? fm.title : input.id,
    uri: fields.uri,
    contentDigest: fields.contentRef.contentDigest,
    originatingThreadId: fields.originatingThreadId,
    originatingTurnId: fields.originatingTurnId,
    originatingFileId: fields.originatingFileId,
    capturedAt: fields.capturedAt,
    createdAt: fields.capturedAt,
    updatedAt,
  });
  const upgraded = serializeSourcePointer({
    ownerScope: input.ownerScope,
    knowledgeBaseId: input.knowledgeBaseId,
    scopeSchemaText: input.scopeSchemaText,
    source,
    fields,
    summary: parsed.document.body,
    ...(typeof fm.description === 'string' ? { description: fm.description } : {}),
    ...(Array.isArray(fm.tags)
      ? { tags: fm.tags.filter((t): t is string => typeof t === 'string') }
      : {}),
  });
  decodeSourcePointer({
    ownerScope: input.ownerScope,
    knowledgeBaseId: input.knowledgeBaseId,
    scopeSchemaText: input.scopeSchemaText,
    id: input.id,
    content: upgraded,
  });
  return upgraded;
}

/** Converts one complete bare Git notebook from SHA-1 + files to SHA-256 + reftable + OKF 0.3. */
function convertGitNotebook(input: {
  readonly sourceRepoDir: string;
  readonly sourceSchemaFile: string;
  readonly targetRepoDir: string;
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
}): ConvertedNotebookSummary {
  const onDiskSchemaRaw = existsSync(input.sourceSchemaFile)
    ? readFileSync(input.sourceSchemaFile, 'utf8')
    : null;
  const defaultUpgradedSchema = upgradeScopeSchemaText(onDiskSchemaRaw);
  const defaultParsedSchema = parseScopeKnowledgeSchema(defaultUpgradedSchema);
  if (!defaultParsedSchema.ok) {
    throw new Error('Default upgraded Scope Schema failed validation.');
  }

  // Collect every commit in source repo (including unreachable proposal commits).
  const allObjectsRaw = runGitReadOnly(input.sourceRepoDir, [
    'cat-file',
    '--batch-all-objects',
    '--batch-check=%(objectname) %(objecttype)',
  ]).toString('utf8');
  const commitIds: string[] = [];
  for (const line of allObjectsRaw.split('\n')) {
    const [oid, type] = line.trim().split(' ');
    if (oid && type === 'commit') commitIds.push(oid);
  }
  commitIds.sort();

  interface ParsedOldCommit {
    readonly oldOid: string;
    readonly parentOid: string | null;
    readonly authorName: string;
    readonly authorEmail: string;
    readonly authorDate: string;
    readonly committerName: string;
    readonly committerEmail: string;
    readonly committerDate: string;
    readonly commitIso: string;
    readonly metadata: NotebookCommitMetadata;
    readonly marked: boolean;
  }

  const commitsById = new Map<string, ParsedOldCommit>();
  for (const oldOid of commitIds) {
    const raw = runGitReadOnly(input.sourceRepoDir, ['cat-file', 'commit', oldOid]).toString(
      'utf8'
    );
    const splitIdx = raw.indexOf('\n\n');
    if (splitIdx < 0) throw new Error(`Malformed Git commit header in source notebook.`);
    const headers = raw.slice(0, splitIdx).split('\n');
    const message = raw.slice(splitIdx + 2);
    const parents = headers.filter((h) => h.startsWith('parent ')).map((h) => h.slice(7).trim());
    if (parents.length > 1) {
      throw new Error('Source notebook contains a merge commit; linear notebook history expected.');
    }
    const authorLine =
      headers.find((h) => h.startsWith('author ')) ?? 'author OpenKit <openkit> 0 +0000';
    const committerLine =
      headers.find((h) => h.startsWith('committer ')) ?? 'committer OpenKit <openkit> 0 +0000';
    const author = parseGitIdentity(authorLine.slice('author '.length));
    const committer = parseGitIdentity(committerLine.slice('committer '.length));
    const parsedMsg = JSON.parse(message) as Record<string, unknown>;
    const marked = Object.hasOwn(parsedMsg, 'schemaVersion');
    const metadata = KnowledgeNotebookCommitMetadataSchema.parse(parsedMsg);

    commitsById.set(oldOid, {
      oldOid,
      parentOid: parents[0] ?? null,
      authorName: author.name,
      authorEmail: author.email,
      authorDate: author.date,
      committerName: committer.name,
      committerEmail: committer.email,
      committerDate: committer.date,
      commitIso: author.iso,
      metadata,
      marked,
    });
  }

  // Topological sort: parents always converted before children.
  const ordered: ParsedOldCommit[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (oid: string): void => {
    if (visited.has(oid)) return;
    if (visiting.has(oid)) throw new Error('Cycle detected in source notebook commit graph.');
    const commit = commitsById.get(oid);
    if (!commit) throw new Error('Source notebook commit references a missing parent.');
    visiting.add(oid);
    if (commit.parentOid) visit(commit.parentOid);
    visiting.delete(oid);
    visited.add(oid);
    ordered.push(commit);
  };
  for (const oid of commitIds) visit(oid);

  // Initialize fresh SHA-256 + reftable bare repository.
  mkdirSync(dirname(input.targetRepoDir), { recursive: true });
  execFileSync(
    'git',
    [
      'init',
      '--bare',
      '--object-format=sha256',
      '--ref-format=reftable',
      '--initial-branch=published',
      input.targetRepoDir,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    }
  );

  const commitMap = new Map<string, string>();
  const commitProducers = new Map<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >();
  let pagesUpgraded = 0;
  let sourcePointersUpgraded = 0;

  for (const commit of ordered) {
    const lsTree = runGitReadOnly(input.sourceRepoDir, [
      'ls-tree',
      '-r',
      '-z',
      '--full-tree',
      commit.oldOid,
    ]).toString('utf8');

    const rawPages: Record<string, string> = Object.create(null);
    const rawSources: Record<string, string> = Object.create(null);
    let inTreeSchemaRaw: string | null = null;

    for (const row of lsTree.split('\0')) {
      if (!row) continue;
      const tabIdx = row.indexOf('\t');
      if (tabIdx < 0) continue;
      const meta = row.slice(0, tabIdx).split(' ');
      const path = row.slice(tabIdx + 1);
      const oid = meta[2];
      if (!oid) continue;
      const blobText = runGitReadOnly(input.sourceRepoDir, ['cat-file', 'blob', oid]).toString(
        'utf8'
      );
      if (path === NOTEBOOK_SCHEMA_TREE_PATH) {
        inTreeSchemaRaw = blobText;
      } else if (path.startsWith('pages/')) {
        rawPages[path.slice('pages/'.length)] = blobText;
      } else if (path.startsWith('sources/') && path.endsWith('.md')) {
        const sourceId = path.slice('sources/'.length, -3);
        KnowledgeSourceIdSchema.parse(sourceId);
        rawSources[sourceId] = blobText;
      }
    }

    const commitSchemaText = inTreeSchemaRaw
      ? upgradeScopeSchemaText(inTreeSchemaRaw)
      : defaultUpgradedSchema;
    const commitParsedSchema = parseScopeKnowledgeSchema(commitSchemaText);
    if (!commitParsedSchema.ok) {
      throw new Error('Commit Scope Schema failed validation after upgrade.');
    }

    // Pass 1: upgrade all pages & track oldDigest -> newDigest.
    const upgradedPages: Record<string, string> = Object.create(null);
    const digestRewrites = new Map<string, string>();
    for (const [pagePath, oldContent] of Object.entries(rawPages)) {
      const upgraded = upgradePageContent({
        path: pagePath,
        content: oldContent,
        ownerScope: input.ownerScope,
        producer: commit.metadata.producer,
        fallbackTimestamp: commit.commitIso,
      });
      upgradedPages[pagePath] = upgraded;
      pagesUpgraded += 1;
      const oldDigest = `sha256:${sha256Hex(oldContent)}`;
      const newDigest = `sha256:${sha256Hex(upgraded)}`;
      if (oldDigest !== newDigest) {
        digestRewrites.set(oldDigest, newDigest);
      }
    }
    if (!Object.hasOwn(upgradedPages, 'index.md')) {
      upgradedPages['index.md'] = DEFAULT_NOTEBOOK_INDEX;
    }

    // Pass 2: rewrite any pinned page digests inside page frontmatter & commit sourceReferences.
    if (digestRewrites.size > 0) {
      for (const [pagePath, content] of Object.entries(upgradedPages)) {
        let next = content;
        for (const [oldD, newD] of digestRewrites) {
          if (next.includes(oldD)) next = next.replaceAll(oldD, newD);
        }
        upgradedPages[pagePath] = next;
      }
    }

    // Validate every non-reserved page against the upgraded Scope Schema!
    for (const [pagePath, content] of Object.entries(upgradedPages)) {
      const parsed = parseOkfDocument({ path: pagePath, content });
      if (!parsed.ok) {
        throw new Error(`Upgraded page failed OKF parse (${pagePath}).`);
      }
      if (!parsed.document.reserved) {
        const report = validateScopeKnowledgeSchema(
          parsed.document,
          commitParsedSchema.schema,
          input.ownerScope
        );
        if (report.conformance !== 'scope-schema-valid' || report.errors.length > 0) {
          throw new Error(
            `Upgraded page failed Scope Schema validation (${pagePath}: ${report.errors.map((e) => e.code).join(', ')}).`
          );
        }
      }
    }

    // Upgrade every SourceSummary pointer.
    const upgradedSources: Record<string, string> = Object.create(null);
    for (const [sourceId, oldContent] of Object.entries(rawSources)) {
      upgradedSources[sourceId] = upgradeSourcePointerContent({
        id: sourceId,
        content: oldContent,
        ownerScope: input.ownerScope,
        knowledgeBaseId: input.knowledgeBaseId,
        scopeSchemaText: commitSchemaText,
        fallbackTimestamp: commit.commitIso,
      });
      sourcePointersUpgraded += 1;
    }

    // Write blobs and construct nested tree.
    const treeEntries: Record<string, string> = Object.create(null);
    treeEntries[NOTEBOOK_SCHEMA_TREE_PATH] = runGitWrite(
      input.targetRepoDir,
      ['hash-object', '-w', '--stdin'],
      commitSchemaText
    );
    for (const [pagePath, content] of Object.entries(upgradedPages)) {
      treeEntries[`pages/${pagePath}`] = runGitWrite(
        input.targetRepoDir,
        ['hash-object', '-w', '--stdin'],
        content
      );
    }
    for (const [sourceId, content] of Object.entries(upgradedSources)) {
      treeEntries[`sources/${sourceId}.md`] = runGitWrite(
        input.targetRepoDir,
        ['hash-object', '-w', '--stdin'],
        content
      );
    }

    const rootTreeOid = writeNestedGitTree(input.targetRepoDir, treeEntries);
    const mappedParent = commit.parentOid ? (commitMap.get(commit.parentOid) ?? null) : null;
    const remappedSourceRefs = commit.metadata.sourceReferences.map((ref) => {
      let next = ref;
      for (const [oldD, newD] of digestRewrites) {
        if (next.includes(oldD)) next = next.replaceAll(oldD, newD);
      }
      return next;
    });
    const nextMetadata: NotebookCommitMetadata = {
      ...commit.metadata,
      sourceReferences: remappedSourceRefs,
    };
    const commitMsg = `${JSON.stringify({
      ...(commit.marked ? { schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION } : {}),
      summary: nextMetadata.summary,
      changeRequest: nextMetadata.changeRequest,
      producer: nextMetadata.producer,
      authority: nextMetadata.authority,
      sourceReferences: nextMetadata.sourceReferences,
      ...(nextMetadata.externallyInfluenced === undefined
        ? {}
        : { externallyInfluenced: nextMetadata.externallyInfluenced }),
    })}\n`;

    const newSha256 = runGitWrite(
      input.targetRepoDir,
      ['commit-tree', rootTreeOid, ...(mappedParent ? ['-p', mappedParent] : []), '-F', '-'],
      commitMsg,
      {
        GIT_AUTHOR_NAME: commit.authorName,
        GIT_AUTHOR_EMAIL: commit.authorEmail,
        GIT_AUTHOR_DATE: commit.authorDate,
        GIT_COMMITTER_NAME: commit.committerName,
        GIT_COMMITTER_EMAIL: commit.committerEmail,
        GIT_COMMITTER_DATE: commit.committerDate,
      }
    );
    commitMap.set(commit.oldOid, newSha256);
    commitProducers.set(commit.oldOid, {
      producer: nextMetadata.producer,
      requestId: nextMetadata.changeRequest.requestId,
      createdAt: commit.commitIso,
    });
  }

  // Remap refs (refs/heads/published and any refs/proposals/*).
  const refsRaw = runGitReadOnly(input.sourceRepoDir, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
  ])
    .toString('utf8')
    .trim();
  let publishedSha256: string | undefined;
  for (const row of refsRaw === '' ? [] : refsRaw.split('\n')) {
    const [refName, oldOid] = row.split(' ');
    if (!refName || !oldOid) continue;
    const mapped = commitMap.get(oldOid);
    if (!mapped) continue;
    runGitWrite(input.targetRepoDir, ['update-ref', refName, mapped]);
    if (refName === 'refs/heads/published') publishedSha256 = mapped;
  }

  if (publishedSha256) {
    const verifier = new KnowledgeNotebook({
      repositoryPath: input.targetRepoDir,
      selectedRevision: publishedSha256,
    });
    verifier.validateRetainedGraph();
  }

  return {
    commitMap,
    commitProducers,
    pagesUpgraded,
    sourcePointersUpgraded,
  };
}

function parseGitIdentity(raw: string): {
  readonly name: string;
  readonly email: string;
  readonly date: string;
  readonly iso: string;
} {
  const match = /^(.*?) <([^>]*)> (\d+) ([+-]\d{4})$/.exec(raw.trim());
  if (!match) {
    return {
      name: 'OpenKit',
      email: 'openkit',
      date: '0 +0000',
      iso: '2026-01-01T00:00:00.000Z',
    };
  }
  const epochSec = Number(match[3]);
  return {
    name: match[1] || 'OpenKit',
    email: match[2] || 'openkit',
    date: `${match[3]} ${match[4]}`,
    iso: new Date(epochSec * 1000).toISOString(),
  };
}

function writeNestedGitTree(repoDir: string, entries: Readonly<Record<string, string>>): string {
  type TreeNode = Map<string, string | TreeNode>;
  const root: TreeNode = new Map();
  for (const [path, oid] of Object.entries(entries)) {
    const parts = path.split('/');
    let node = root;
    for (const segment of parts.slice(0, -1)) {
      const existing = node.get(segment);
      if (existing instanceof Map) {
        node = existing;
      } else {
        const next: TreeNode = new Map();
        node.set(segment, next);
        node = next;
      }
    }
    node.set(parts.at(-1)!, oid);
  }
  const flush = (node: TreeNode): string => {
    const rows: string[] = [];
    for (const [name, value] of node) {
      rows.push(
        typeof value === 'string'
          ? `100644 blob ${value}\t${name}\0`
          : `040000 tree ${flush(value)}\t${name}\0`
      );
    }
    return runGitWrite(repoDir, ['mktree', '-z'], rows.join(''));
  };
  return flush(root);
}

/** Copies all intersecting columns of retained tables from sourceDb into fresh targetDb. */
function copyRetainedTables(input: {
  readonly sourceDb: Database.Database;
  readonly targetDb: Database.Database;
  readonly skipTables: ReadonlySet<string>;
  readonly priorityTables?: readonly string[];
}): number {
  const listTables = (db: Database.Database) =>
    (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

  const sourceTables = new Set(listTables(input.sourceDb));
  const targetTables = listTables(input.targetDb);
  const priority = input.priorityTables ?? [];
  const orderedTables = [
    ...priority.filter((t) => targetTables.includes(t)),
    ...targetTables.filter((t) => !priority.includes(t)),
  ];

  let totalRows = 0;
  for (const table of orderedTables) {
    if (input.skipTables.has(table) || !sourceTables.has(table)) continue;
    const srcCols = new Set(
      (input.sourceDb.pragma(`table_info("${table}")`) as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    const dstCols = (
      input.targetDb.pragma(`table_info("${table}")`) as Array<{ name: string }>
    ).map((c) => c.name);
    const sharedCols = dstCols.filter((c) => srcCols.has(c));
    if (sharedCols.length === 0) continue;

    const colSql = sharedCols.map((c) => `"${c}"`).join(', ');
    const placeholders = sharedCols.map(() => '?').join(', ');
    const selectStmt = input.sourceDb.prepare(`SELECT ${colSql} FROM "${table}"`);
    const insertStmt = input.targetDb.prepare(
      `INSERT INTO "${table}" (${colSql}) VALUES (${placeholders})`
    );
    for (const row of selectStmt.iterate() as Iterable<Record<string, unknown>>) {
      insertStmt.run(...sharedCols.map((c) => row[c]));
      totalRows += 1;
    }
  }
  return totalRows;
}

/** Copies audit_events, remapping 40-hex notebook revisions in notebook_admission_json and resource. */
function copyAuditEventsWithRemap(input: {
  readonly sourceDb: Database.Database;
  readonly targetDb: Database.Database;
  readonly commitMap: ReadonlyMap<string, string>;
  readonly filter?: (row: Record<string, unknown>) => boolean;
}): { readonly rowsCopied: number; readonly remapped: number } {
  if (!hasTable(input.sourceDb, 'audit_events') || !hasTable(input.targetDb, 'audit_events')) {
    return { rowsCopied: 0, remapped: 0 };
  }
  const srcCols = new Set(
    (input.sourceDb.pragma('table_info("audit_events")') as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  const dstCols = (
    input.targetDb.pragma('table_info("audit_events")') as Array<{ name: string }>
  ).map((c) => c.name);
  const selectCols = dstCols.filter((c) => srcCols.has(c));
  const insertSql = `INSERT INTO "audit_events" (${dstCols.map((c) => `"${c}"`).join(', ')}) VALUES (${dstCols.map(() => '?').join(', ')})`;
  const insertStmt = input.targetDb.prepare(insertSql);

  let rowsCopied = 0;
  let remapped = 0;
  const selectStmt = input.sourceDb.prepare(
    `SELECT ${selectCols.map((c) => `"${c}"`).join(', ')} FROM "audit_events"`
  );

  for (const rawRow of selectStmt.iterate() as Iterable<Record<string, unknown>>) {
    if (input.filter && !input.filter(rawRow)) continue;
    const row = { ...rawRow };
    let rowRemapped = false;

    if (typeof row.resource === 'string' && row.resource.startsWith('knowledge-notebook:')) {
      const oldRev = row.resource.slice('knowledge-notebook:'.length);
      const mapped = input.commitMap.get(oldRev);
      if (mapped) {
        row.resource = `knowledge-notebook:${mapped}`;
        rowRemapped = true;
      }
    }

    if (typeof row.notebook_admission_json === 'string') {
      try {
        const parsed = JSON.parse(row.notebook_admission_json) as Record<string, unknown>;
        let changed = false;
        for (const field of ['baseRevision', 'candidateRevision', 'decidedRevision'] as const) {
          const val = parsed[field];
          if (typeof val === 'string' && input.commitMap.has(val)) {
            parsed[field] = input.commitMap.get(val);
            changed = true;
          }
        }
        if (changed) {
          row.notebook_admission_json = JSON.stringify(parsed);
          rowRemapped = true;
        }
      } catch {
        // leave unparseable JSON untouched; trigger/schema check will catch if invalid
      }
    }

    if (rowRemapped) remapped += 1;
    insertStmt.run(...dstCols.map((c) => (c in row ? row[c] : null)));
    rowsCopied += 1;
  }

  return { rowsCopied, remapped };
}

function mapRevisionStrict(
  oldRevision: string,
  commitMap: ReadonlyMap<string, string>,
  label: string
): string {
  const mapped = commitMap.get(oldRevision);
  if (mapped && HEX_64_RE.test(mapped)) return mapped;
  if (HEX_64_RE.test(oldRevision)) return oldRevision;
  throw new Error(`Could not remap rc.7 notebook revision (${label}) to SHA-256.`);
}

function migrateProposalRows(input: {
  readonly targetDb: Database.Database;
  readonly rows: readonly {
    readonly proposalId: string;
    readonly knowledgeBaseId: string;
    readonly baseRevision: string;
    readonly proposedRevision: string;
    readonly kind: 'edit' | 'forget';
    readonly createdAt: string;
    readonly reviewsJson: string;
  }[];
  readonly commitMap: ReadonlyMap<string, string>;
  readonly producers: ReadonlyMap<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >;
  readonly scopeLabel: string;
}): { readonly proposalsMigrated: number; readonly decisionsMigrated: number } {
  const insertProposal = input.targetDb.prepare(
    `INSERT INTO notebook_proposals (
       proposal_id, version_number, knowledge_base_id, actor_json, request_id,
       base_revision, proposed_revision, kind, schema_version, created_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, 1, ?)`
  );
  const insertDecision = input.targetDb.prepare(
    `INSERT INTO notebook_decisions (
       decision_id, proposal_id, version_number, actor_id, request_id,
       decision, published_revision, schema_version, decided_at
     ) VALUES (?, ?, 1, ?, ?, ?, ?, 1, ?)`
  );

  let proposalsMigrated = 0;
  let decisionsMigrated = 0;

  for (const row of input.rows) {
    const mappedBase = mapRevisionStrict(
      row.baseRevision,
      input.commitMap,
      `${input.scopeLabel}:proposal.base`
    );
    const mappedProposed = mapRevisionStrict(
      row.proposedRevision,
      input.commitMap,
      `${input.scopeLabel}:proposal.candidate`
    );
    const prod = input.producers.get(row.proposedRevision);
    const actor: ActorRef = prod?.producer ?? {
      kind: 'system',
      id: 'openkit.format-conversion',
      responsibleUserId: null,
    };
    const requestId = prod?.requestId ?? `rc7-${row.proposalId}`;
    const createdAt = row.createdAt || prod?.createdAt || '2026-12-20T00:00:00.000Z';

    insertProposal.run(
      row.proposalId,
      row.knowledgeBaseId,
      JSON.stringify(actor),
      requestId,
      mappedBase,
      mappedProposed,
      row.kind,
      createdAt
    );
    proposalsMigrated += 1;

    let reviews: unknown[] = [];
    try {
      const parsed = JSON.parse(row.reviewsJson);
      if (Array.isArray(parsed)) reviews = parsed;
    } catch {
      throw new Error(`Could not parse rc.7 proposal reviews in ${input.scopeLabel}.`);
    }
    for (const review of reviews) {
      if (!review || typeof review !== 'object') continue;
      const r = review as Record<string, unknown>;
      const decisionId = typeof r.reviewId === 'string' ? r.reviewId : null;
      const decision = typeof r.decision === 'string' ? r.decision : null;
      const reviewReqId = typeof r.requestId === 'string' ? r.requestId : null;
      const decidedAt = typeof r.decidedAt === 'string' ? r.decidedAt : createdAt;
      const actorObj = r.actor as { id?: unknown } | undefined;
      const actorId = typeof actorObj?.id === 'string' ? actorObj.id : null;
      if (!decisionId || !decision || !reviewReqId || !actorId) continue;

      let publishedRev: string | null = null;
      if (decision === 'accepted' || decision === 'reversed') {
        const rawPub =
          typeof r.publishedRevision === 'string' ? r.publishedRevision : row.proposedRevision;
        publishedRev = mapRevisionStrict(
          rawPub,
          input.commitMap,
          `${input.scopeLabel}:decision.published`
        );
      }

      insertDecision.run(
        decisionId,
        row.proposalId,
        actorId,
        reviewReqId,
        decision,
        publishedRev,
        decidedAt
      );
      decisionsMigrated += 1;
    }
  }

  return { proposalsMigrated, decisionsMigrated };
}

function rebuildWorkspaceDatabase(input: {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly stagingWorkspaceDir: string;
  readonly workspaceId: string;
  readonly workspaceCommitMap: ReadonlyMap<string, string>;
  readonly workspaceProducers: ReadonlyMap<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >;
  readonly userCommitMaps: ReadonlyMap<string, Map<string, string>>;
  readonly nowIso: string;
  readonly endedForgetRequestIds: Set<string>;
}): {
  readonly rowsCopied: number;
  readonly proposalsMigrated: number;
  readonly decisionsMigrated: number;
  readonly auditAdmissionsRemapped: number;
  readonly removedNeedles: Set<string>;
  readonly forget: {
    readonly openEnded: number;
    readonly finishedScrubbed: number;
    readonly contentRemoved: number;
    readonly pageIdScrubbed: number;
    readonly productEntriesScrubbed: number;
  };
} {
  mkdirSync(dirname(input.targetPath), { recursive: true });
  const sourceDb = openReadOnlyChecked(input.sourcePath, `workspace:${input.workspaceId}`);
  const targetDb = new Database(input.targetPath);
  const removedNeedles = new Set<string>();
  const forget = {
    openEnded: 0,
    finishedScrubbed: 0,
    contentRemoved: 0,
    pageIdScrubbed: 0,
    productEntriesScrubbed: 0,
  };

  try {
    targetDb.pragma('secure_delete = ON');
    applyNativeScopeMigrations(targetDb, 'workspace');
    targetDb.pragma('foreign_keys = OFF');

    const skipTables = new Set([
      '__drizzle_migrations',
      'audit_events',
      'pending_requests',
      'control_product_entries',
      'notebook_heads',
      'notebook_proposals',
      'notebook_decisions',
      'notebook_suppressions',
      'knowledge_notebook_heads',
      'knowledge_notebook_proposals',
    ]);

    let rowsCopied = copyRetainedTables({
      sourceDb,
      targetDb,
      skipTables,
      priorityTables: ['control_workspaces'],
    });

    const auditRes = copyAuditEventsWithRemap({
      sourceDb,
      targetDb,
      commitMap: input.workspaceCommitMap,
    });
    rowsCopied += auditRes.rowsCopied;

    // Migrate knowledge_notebook_heads -> notebook_heads.
    if (hasTable(sourceDb, 'knowledge_notebook_heads')) {
      const headRows = sourceDb
        .prepare(
          'SELECT workspace_id, knowledge_base_id, record_json FROM knowledge_notebook_heads'
        )
        .all() as Array<{
        workspace_id: string;
        knowledge_base_id: string;
        record_json: string;
      }>;
      const insertHead = targetDb.prepare(
        'INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version) VALUES (?, ?, 1)'
      );
      for (const row of headRows) {
        const parsed = JSON.parse(row.record_json) as { notebookCommit?: unknown };
        if (typeof parsed.notebookCommit !== 'string') {
          throw new Error('Workspace knowledge_notebook_heads row missing notebookCommit.');
        }
        const mapped = mapRevisionStrict(
          parsed.notebookCommit,
          input.workspaceCommitMap,
          `workspace:${input.workspaceId}:head`
        );
        insertHead.run(row.knowledge_base_id, mapped);
        rowsCopied += 1;
      }
    }

    // Migrate knowledge_notebook_proposals -> notebook_proposals + notebook_decisions.
    let proposalsMigrated = 0;
    let decisionsMigrated = 0;
    if (hasTable(sourceDb, 'knowledge_notebook_proposals')) {
      const propRows = sourceDb
        .prepare(
          'SELECT knowledge_base_id, proposal_id, record_json, reviews_json FROM knowledge_notebook_proposals'
        )
        .all() as Array<{
        knowledge_base_id: string;
        proposal_id: string;
        record_json: string;
        reviews_json: string;
      }>;
      const normalized = propRows.map((row) => {
        const parsed = JSON.parse(row.record_json) as {
          baseRevision?: unknown;
          candidateRevision?: unknown;
        };
        if (
          typeof parsed.baseRevision !== 'string' ||
          typeof parsed.candidateRevision !== 'string'
        ) {
          throw new Error('Workspace knowledge_notebook_proposals row missing revisions.');
        }
        return {
          proposalId: row.proposal_id,
          knowledgeBaseId: row.knowledge_base_id,
          baseRevision: parsed.baseRevision,
          proposedRevision: parsed.candidateRevision,
          kind: 'edit' as const,
          createdAt: '',
          reviewsJson: row.reviews_json,
        };
      });
      const propRes = migrateProposalRows({
        targetDb,
        rows: normalized,
        commitMap: input.workspaceCommitMap,
        producers: input.workspaceProducers,
        scopeLabel: `workspace:${input.workspaceId}`,
      });
      proposalsMigrated = propRes.proposalsMigrated;
      decisionsMigrated = propRes.decisionsMigrated;
      rowsCopied += proposalsMigrated + decisionsMigrated;
    }

    // Copy & transform pending_requests (Standard #5: scrub content + pageId from all memory.forget rows, end open ones).
    const scrubbedItemNeedles = new Map<
      string,
      { readonly content: string | null; readonly pageId: string | null }
    >();
    const allMemoryForgetRequestIds = new Set<string>();
    const allForgetNeedles = {
      contents: new Set<string>(),
      pageIds: new Set<string>(),
    };
    if (hasTable(sourceDb, 'pending_requests') && hasTable(targetDb, 'pending_requests')) {
      const cols = (
        targetDb.pragma('table_info("pending_requests")') as Array<{ name: string }>
      ).map((c) => c.name);
      const srcCols = new Set(
        (sourceDb.pragma('table_info("pending_requests")') as Array<{ name: string }>).map(
          (c) => c.name
        )
      );
      const selectCols = cols.filter((c) => srcCols.has(c));
      const insertReq = targetDb.prepare(
        `INSERT INTO "pending_requests" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      );
      const selectReq = sourceDb.prepare(
        `SELECT ${selectCols.map((c) => `"${c}"`).join(', ')} FROM "pending_requests"`
      );

      for (const rawRow of selectReq.iterate() as Iterable<Record<string, unknown>>) {
        const row = { ...rawRow };
        const rawIntent =
          typeof row.governed_intent_json === 'string' ? row.governed_intent_json : null;
        let parsedIntent: Record<string, unknown> | null = null;
        if (rawIntent) {
          try {
            const candidate = JSON.parse(rawIntent);
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              parsedIntent = candidate as Record<string, unknown>;
            }
          } catch {
            parsedIntent = null;
          }
        }
        const isMemoryForget =
          parsedIntent?.operation === 'memory.forget' ||
          (rawIntent !== null && rawIntent.includes('memory.forget'));

        if (isMemoryForget) {
          let removedContent: string | null = null;
          let removedPageId: string | null = null;
          if (parsedIntent) {
            if (typeof parsedIntent.content === 'string') {
              removedContent = parsedIntent.content;
              if (removedContent.length > 0) removedNeedles.add(removedContent);
              forget.contentRemoved += 1;
              delete parsedIntent.content;
            }
            if (typeof parsedIntent.pageId === 'string') {
              removedPageId = parsedIntent.pageId;
              if (removedPageId.length > 0) removedNeedles.add(removedPageId);
              forget.pageIdScrubbed += 1;
              delete parsedIntent.pageId;
            }
            // Remap notebookRevision through the responsible user's commit map when present.
            const ownerUserId =
              typeof row.responsible_user_id === 'string' ? row.responsible_user_id : null;
            const userMap = ownerUserId ? input.userCommitMaps.get(ownerUserId) : undefined;
            if (
              typeof parsedIntent.notebookRevision === 'string' &&
              userMap?.has(parsedIntent.notebookRevision)
            ) {
              parsedIntent.notebookRevision = userMap.get(parsedIntent.notebookRevision);
            }
            row.governed_intent_json = JSON.stringify(parsedIntent);
          } else {
            row.governed_intent_json = null;
          }

          // Scrub title, description, canonical_arguments_json, disposition_reason, held_result_json so neither page text nor page name leaks.
          const containsSensitive = (value: unknown): boolean => {
            if (typeof value !== 'string') return false;
            return (
              (removedContent !== null &&
                removedContent.length > 0 &&
                value.includes(removedContent)) ||
              (removedPageId !== null && removedPageId.length > 0 && value.includes(removedPageId))
            );
          };
          if (containsSensitive(row.title) || typeof row.title === 'string') {
            row.title = 'Forget a personal Memory page';
          }
          if (containsSensitive(row.description) || typeof row.description === 'string') {
            row.description = 'Retired personal Memory forget request.';
          }
          if (containsSensitive(row.canonical_arguments_json)) {
            row.canonical_arguments_json = null;
          }
          if (containsSensitive(row.disposition_reason)) {
            row.disposition_reason = 'memory-forget-retired';
          }
          if (containsSensitive(row.held_result_json)) {
            row.held_result_json = null;
          }

          if (typeof row.request_id === 'string') {
            allMemoryForgetRequestIds.add(row.request_id);
          }
          if (removedContent && removedContent.length > 0) {
            allForgetNeedles.contents.add(removedContent);
          }
          if (removedPageId && removedPageId.length > 0) {
            allForgetNeedles.pageIds.add(removedPageId);
          }
          if (typeof row.request_item_id === 'string') {
            scrubbedItemNeedles.set(row.request_item_id, {
              content: removedContent,
              pageId: removedPageId,
            });
          }

          if (row.state === 'pending') {
            row.state = 'ended';
            row.resolution = row.kind === 'approval' ? 'denied' : null;
            row.ending = 'invalidated';
            row.invalidating_event = 'upgrade.memory_forget_retired';
            row.ending_actor_kind = 'system';
            row.ending_actor_id = 'openkit.format-conversion';
            row.ended_at = input.nowIso;
            row.claim = 'finished';
            row.disposition = 'denied-not-executed';
            row.disposition_reason = 'memory-forget-retired';
            row.delivery = 'closed-out';
            row.updated_at = input.nowIso;
            forget.openEnded += 1;

            if (typeof row.request_id === 'string') {
              input.endedForgetRequestIds.add(row.request_id);
              const auditEvent = prepareAuditEvent({
                auditEventId: deriveEntityId('aud', [
                  'workspace',
                  input.workspaceId,
                  'gate.invalidate',
                  row.request_id,
                  'openkit.format-conversion',
                ]),
                workspaceId: input.workspaceId,
                threadId: typeof row.thread_id === 'string' ? row.thread_id : null,
                turnId: typeof row.raising_turn_id === 'string' ? row.raising_turn_id : null,
                itemId: typeof row.request_item_id === 'string' ? row.request_item_id : null,
                requestId: row.request_id,
                category: 'approval',
                action: 'gate.invalidate',
                resource: `pending-request:${row.request_id}`,
                outcome: 'succeeded',
                severity: 'info',
                summary:
                  'Ended open memory.forget approval request during offline v0.2.0 format conversion.',
                actor: {
                  kind: 'system',
                  id: 'openkit.format-conversion',
                  responsibleUserId: null,
                },
                now: new Date(input.nowIso),
                occurredAt: new Date(input.nowIso),
              });
              targetDb
                .prepare(
                  `INSERT INTO audit_events (
                     audit_event_id, workspace_id, protocol_version, thread_id, turn_id, item_id,
                     capability_call_id, request_id, agent_id, launch_id, category, action, resource,
                     outcome, severity, summary, error_code, created_at, occurred_at,
                     permission_decision_id, vault_grant_id, actor_json, delegated_by_json,
                     subject_json, resource_revision, notebook_admission_json, schema_version,
                     policy_invocation_json, policy_write_outcome_json, authentication_json
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                )
                .run(
                  auditEvent.id,
                  auditEvent.workspaceId,
                  auditEvent.protocolVersion ?? null,
                  auditEvent.threadId,
                  auditEvent.turnId,
                  auditEvent.itemId,
                  auditEvent.capabilityCallId,
                  auditEvent.requestId,
                  auditEvent.agentId,
                  auditEvent.launchId,
                  auditEvent.category,
                  auditEvent.action,
                  auditEvent.resource,
                  auditEvent.outcome,
                  auditEvent.severity,
                  auditEvent.summary,
                  auditEvent.errorCode ?? null,
                  auditEvent.createdAt,
                  auditEvent.occurredAt,
                  auditEvent.permissionDecisionId,
                  auditEvent.vaultGrantId,
                  auditEvent.actor ? JSON.stringify(auditEvent.actor) : null,
                  null,
                  auditEvent.subject ? JSON.stringify(auditEvent.subject) : null,
                  auditEvent.resourceRevision ?? null,
                  null,
                  1,
                  null,
                  null,
                  null
                );
            }
          } else {
            forget.finishedScrubbed += 1;
          }
        }

        insertReq.run(...cols.map((c) => (c in row ? row[c] : null)));
        rowsCopied += 1;
      }
    }

    // Copy control_product_entries, scrubbing linked memory.forget items so page text and page names never leak in thread.timeline!
    if (
      hasTable(sourceDb, 'control_product_entries') &&
      hasTable(targetDb, 'control_product_entries')
    ) {
      const cols = (
        targetDb.pragma('table_info("control_product_entries")') as Array<{ name: string }>
      ).map((c) => c.name);
      const srcCols = new Set(
        (sourceDb.pragma('table_info("control_product_entries")') as Array<{ name: string }>).map(
          (c) => c.name
        )
      );
      const selectCols = cols.filter((c) => srcCols.has(c));
      const insertEntry = targetDb.prepare(
        `INSERT INTO "control_product_entries" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      );
      const selectEntry = sourceDb.prepare(
        `SELECT ${selectCols.map((c) => `"${c}"`).join(', ')} FROM "control_product_entries"`
      );

      for (const rawRow of selectEntry.iterate() as Iterable<Record<string, unknown>>) {
        const row = { ...rawRow };
        const directNeedles =
          typeof row.id === 'string' ? scrubbedItemNeedles.get(row.id) : undefined;
        const matchesForgetRow =
          directNeedles !== undefined ||
          (allMemoryForgetRequestIds.size > 0 &&
            typeof row.content_json === 'string' &&
            ([...allMemoryForgetRequestIds].some((reqId) =>
              (row.content_json as string).includes(reqId)
            ) ||
              [...scrubbedItemNeedles.keys()].some((itemId) =>
                (row.content_json as string).includes(itemId)
              )));
        if (matchesForgetRow && typeof row.content_json === 'string') {
          const scrubbed = scrubProductEntryContentJson(
            row.content_json,
            directNeedles ?? null,
            allForgetNeedles,
            input.stagingWorkspaceDir
          );
          if (scrubbed.changed) {
            row.content_json = scrubbed.json;
            forget.productEntriesScrubbed += 1;
          }
          if (typeof row.read_metadata_json === 'string') {
            row.read_metadata_json = scrubAllStringNeedles(
              row.read_metadata_json,
              directNeedles ?? null,
              allForgetNeedles
            );
          }
        }
        insertEntry.run(...cols.map((c) => (c in row ? row[c] : null)));
        rowsCopied += 1;
      }
    }

    targetDb.pragma('foreign_keys = ON');
    const fkErrors = targetDb.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) {
      throw new Error(
        `Converted Workspace DB failed foreign_key_check (${fkErrors.length} errors).`
      );
    }
    targetDb.pragma('wal_checkpoint(TRUNCATE)');
    targetDb.exec('VACUUM');
    targetDb.pragma('wal_checkpoint(TRUNCATE)');

    return {
      rowsCopied,
      proposalsMigrated,
      decisionsMigrated,
      auditAdmissionsRemapped: auditRes.remapped,
      removedNeedles,
      forget,
    };
  } finally {
    sourceDb.close();
    targetDb.close();
  }
}

function scrubAllStringNeedles(
  text: string,
  directNeedles: { readonly content: string | null; readonly pageId: string | null } | null,
  allNeedles: { readonly contents: ReadonlySet<string>; readonly pageIds: ReadonlySet<string> }
): string {
  let next = text;
  if (directNeedles?.content && directNeedles.content.length > 0) {
    next = next.replaceAll(directNeedles.content, '[redacted]');
  }
  if (directNeedles?.pageId && directNeedles.pageId.length > 0) {
    next = next.replaceAll(directNeedles.pageId, '[redacted]');
  }
  for (const needle of allNeedles.contents) {
    if (next.includes(needle)) next = next.replaceAll(needle, '[redacted]');
  }
  for (const needle of allNeedles.pageIds) {
    if (next.includes(needle)) next = next.replaceAll(needle, '[redacted]');
  }
  return next;
}

function scrubApprovalFieldsInBody(rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.type === 'approval-request') {
        parsed.title = 'Forget a personal Memory page';
        parsed.description = 'Retired personal Memory forget request.';
        return JSON.stringify(parsed);
      }
      if (
        parsed.item &&
        typeof parsed.item === 'object' &&
        !Array.isArray(parsed.item) &&
        (parsed.item as Record<string, unknown>).type === 'approval-request'
      ) {
        (parsed.item as Record<string, unknown>).title = 'Forget a personal Memory page';
        (parsed.item as Record<string, unknown>).description =
          'Retired personal Memory forget request.';
        return JSON.stringify(parsed);
      }
      if (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
        const dataObj = parsed.data as Record<string, unknown>;
        if (
          dataObj.item &&
          typeof dataObj.item === 'object' &&
          !Array.isArray(dataObj.item) &&
          (dataObj.item as Record<string, unknown>).type === 'approval-request'
        ) {
          (dataObj.item as Record<string, unknown>).title = 'Forget a personal Memory page';
          (dataObj.item as Record<string, unknown>).description =
            'Retired personal Memory forget request.';
          return JSON.stringify(parsed);
        }
      }
    }
  } catch {
    // leave raw string for needle replacement
  }
  return rawBody;
}

function scrubProductEntryContentJson(
  contentJson: string,
  directNeedles: { readonly content: string | null; readonly pageId: string | null } | null,
  allNeedles: { readonly contents: ReadonlySet<string>; readonly pageIds: ReadonlySet<string> },
  stagingWorkspaceDir: string
): { readonly json: string; readonly changed: boolean } {
  try {
    const parsed = JSON.parse(contentJson) as {
      reference?: {
        representation?: string;
        body?: string;
        contentDigest?: string;
        locator?: { path?: string };
      };
      byteLength?: number;
    };
    if (
      parsed.reference?.representation === 'inline' &&
      typeof parsed.reference.body === 'string'
    ) {
      const scrubbedBody = scrubAllStringNeedles(
        scrubApprovalFieldsInBody(parsed.reference.body),
        directNeedles,
        allNeedles
      );
      if (scrubbedBody !== parsed.reference.body) {
        parsed.reference.body = scrubbedBody;
        parsed.reference.contentDigest = `sha256:${sha256Hex(Buffer.from(scrubbedBody, 'utf8'))}`;
        parsed.byteLength = Buffer.byteLength(scrubbedBody, 'utf8');
        return { json: JSON.stringify(parsed), changed: true };
      }
      return { json: contentJson, changed: false };
    }
    if (
      parsed.reference?.representation === 'file' &&
      typeof parsed.reference.locator?.path === 'string'
    ) {
      const oldRelPath = parsed.reference.locator.path;
      const oldFullPath = join(stagingWorkspaceDir, oldRelPath);
      if (existsSync(oldFullPath)) {
        const oldBody = readFileSync(oldFullPath, 'utf8');
        const scrubbedBody = scrubAllStringNeedles(
          scrubApprovalFieldsInBody(oldBody),
          directNeedles,
          allNeedles
        );
        if (scrubbedBody !== oldBody) {
          const newHex = sha256Hex(Buffer.from(scrubbedBody, 'utf8'));
          const newRelPath = join(dirname(oldRelPath), newHex);
          const newFullPath = join(stagingWorkspaceDir, newRelPath);
          mkdirSync(dirname(newFullPath), { recursive: true });
          writeFileSync(newFullPath, scrubbedBody, 'utf8');
          if (newFullPath !== oldFullPath) {
            rmSync(oldFullPath, { force: true });
          }
          parsed.reference.contentDigest = `sha256:${newHex}`;
          parsed.reference.locator.path = newRelPath;
          parsed.byteLength = Buffer.byteLength(scrubbedBody, 'utf8');
          return { json: JSON.stringify(parsed), changed: true };
        }
      }
      return { json: contentJson, changed: false };
    }
  } catch {
    // fall through to raw scrub
  }
  const scrubbedRaw = scrubAllStringNeedles(contentJson, directNeedles, allNeedles);
  return { json: scrubbedRaw, changed: scrubbedRaw !== contentJson };
}

function rebuildUserDatabase(input: {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly userId: string;
  readonly userCommitMap: ReadonlyMap<string, string>;
  readonly userProducers: ReadonlyMap<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >;
  readonly suppressions: readonly ParsedRc7MemorySuppression[];
}): {
  readonly rowsCopied: number;
  readonly proposalsMigrated: number;
  readonly decisionsMigrated: number;
  readonly suppressionsMigrated: number;
  readonly auditAdmissionsRemapped: number;
} {
  mkdirSync(dirname(input.targetPath), { recursive: true });
  const sourceDb = openReadOnlyChecked(input.sourcePath, `user:${input.userId}`);
  const targetDb = new Database(input.targetPath);

  try {
    targetDb.pragma('secure_delete = ON');
    applyNativeScopeMigrations(targetDb, 'user');
    targetDb.pragma('foreign_keys = OFF');

    const skipTables = new Set([
      '__drizzle_migrations',
      'audit_events',
      'notebook_heads',
      'notebook_proposals',
      'notebook_decisions',
      'notebook_suppressions',
      'user_memory_heads',
      'user_memory_proposals',
    ]);
    let rowsCopied = copyRetainedTables({ sourceDb, targetDb, skipTables });

    const auditRes = copyAuditEventsWithRemap({
      sourceDb,
      targetDb,
      commitMap: input.userCommitMap,
    });
    rowsCopied += auditRes.rowsCopied;

    let userKbId: string = allocateEntityId('kb');
    if (hasTable(sourceDb, 'user_memory_heads')) {
      const headRows = sourceDb
        .prepare('SELECT knowledge_base_id, notebook_commit FROM user_memory_heads')
        .all() as Array<{ knowledge_base_id: string; notebook_commit: string }>;
      const insertHead = targetDb.prepare(
        'INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version) VALUES (?, ?, 1)'
      );
      for (const row of headRows) {
        userKbId = row.knowledge_base_id;
        const mapped = mapRevisionStrict(
          row.notebook_commit,
          input.userCommitMap,
          `user:${input.userId}:head`
        );
        insertHead.run(row.knowledge_base_id, mapped);
        rowsCopied += 1;
      }
    }

    let proposalsMigrated = 0;
    let decisionsMigrated = 0;
    if (hasTable(sourceDb, 'user_memory_proposals')) {
      const propRows = sourceDb
        .prepare(
          'SELECT proposal_id, base_revision, candidate_revision, reviews_json, created_at FROM user_memory_proposals'
        )
        .all() as Array<{
        proposal_id: string;
        base_revision: string;
        candidate_revision: string;
        reviews_json: string;
        created_at: string;
      }>;
      const propRes = migrateProposalRows({
        targetDb,
        rows: propRows.map((row) => ({
          proposalId: row.proposal_id,
          knowledgeBaseId: userKbId,
          baseRevision: row.base_revision,
          proposedRevision: row.candidate_revision,
          kind: 'edit' as const,
          createdAt: row.created_at,
          reviewsJson: row.reviews_json,
        })),
        commitMap: input.userCommitMap,
        producers: input.userProducers,
        scopeLabel: `user:${input.userId}`,
      });
      proposalsMigrated = propRes.proposalsMigrated;
      decisionsMigrated = propRes.decisionsMigrated;
      rowsCopied += proposalsMigrated + decisionsMigrated;
    }

    let suppressionsMigrated = 0;
    if (input.suppressions.length > 0) {
      const insertSup = targetDb.prepare(
        `INSERT INTO notebook_suppressions (
           suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
           source_references_json, actor_id, request_id, reason, created_at,
           lifted_at, lifted_by, lifted_request_id, schema_version
         ) VALUES (?, ?, ?, 'forget', ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, 1)`
      );
      for (const sup of input.suppressions) {
        const mappedRev = mapRevisionStrict(
          sup.lastRevision,
          input.userCommitMap,
          `user:${input.userId}:suppression`
        );
        const supId = deriveEntityId('ksup', [
          'user',
          input.userId,
          userKbId,
          sup.pageId,
          sup.requestId,
        ]);
        insertSup.run(
          supId,
          userKbId,
          sup.pageId,
          mappedRev,
          sup.pageDigest,
          JSON.stringify(sup.sourceFingerprints),
          sup.actorId,
          sup.requestId,
          sup.createdAt
        );
        suppressionsMigrated += 1;
        rowsCopied += 1;
      }
    }

    targetDb.pragma('foreign_keys = ON');
    const fkErrors = targetDb.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) {
      throw new Error(`Converted User DB failed foreign_key_check (${fkErrors.length} errors).`);
    }
    targetDb.pragma('wal_checkpoint(TRUNCATE)');
    targetDb.exec('VACUUM');
    targetDb.pragma('wal_checkpoint(TRUNCATE)');

    return {
      rowsCopied,
      proposalsMigrated,
      decisionsMigrated,
      suppressionsMigrated,
      auditAdmissionsRemapped: auditRes.remapped,
    };
  } finally {
    sourceDb.close();
    targetDb.close();
  }
}

function isServerKnowledgeAuditRow(row: Record<string, unknown>): boolean {
  if (typeof row.action === 'string' && row.action.startsWith('knowledge.server.')) return true;
  if (typeof row.notebook_admission_json === 'string') {
    try {
      const parsed = JSON.parse(row.notebook_admission_json) as {
        ownerScope?: { kind?: unknown };
      };
      if (parsed.ownerScope?.kind === 'server') return true;
    } catch {
      return false;
    }
  }
  return false;
}

function rebuildCoreAndServerKnowledgeDatabases(input: {
  readonly sourceCorePath: string;
  readonly targetCorePath: string;
  readonly targetServerKnowledgePath: string | null;
  readonly serverCommitMap: ReadonlyMap<string, string>;
  readonly serverProducers: ReadonlyMap<
    string,
    { readonly producer: ActorRef; readonly requestId: string; readonly createdAt: string }
  >;
  readonly endedForgetRequestIds: ReadonlySet<string>;
}): {
  readonly coreRowsCopied: number;
  readonly serverKnowledgeRowsCopied: number;
  readonly proposalsMigrated: number;
  readonly decisionsMigrated: number;
  readonly auditAdmissionsRemapped: number;
  readonly notificationsClosed: number;
} {
  mkdirSync(dirname(input.targetCorePath), { recursive: true });
  const sourceCore = openReadOnlyChecked(input.sourceCorePath, 'core.sqlite');
  const targetCore = new Database(input.targetCorePath);

  let coreRowsCopied = 0;
  let serverKnowledgeRowsCopied = 0;
  let proposalsMigrated = 0;
  let decisionsMigrated = 0;
  let auditAdmissionsRemapped = 0;
  let notificationsClosed = 0;

  try {
    targetCore.pragma('secure_delete = ON');
    applyNativeScopeMigrations(targetCore, 'core');
    targetCore.pragma('foreign_keys = OFF');

    const skipTables = new Set([
      '__drizzle_migrations',
      'audit_events',
      'notification_attention',
      'server_knowledge_heads',
      'server_knowledge_proposals',
    ]);
    coreRowsCopied += copyRetainedTables({
      sourceDb: sourceCore,
      targetDb: targetCore,
      skipTables,
    });

    // Copy notification_attention, omitting rows for ended open memory.forget requests.
    if (
      hasTable(sourceCore, 'notification_attention') &&
      hasTable(targetCore, 'notification_attention')
    ) {
      const cols = (
        targetCore.pragma('table_info("notification_attention")') as Array<{ name: string }>
      ).map((c) => c.name);
      const insertNotif = targetCore.prepare(
        `INSERT INTO "notification_attention" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      );
      const selectNotif = sourceCore.prepare(
        `SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "notification_attention"`
      );
      for (const row of selectNotif.iterate() as Iterable<Record<string, unknown>>) {
        if (typeof row.request_id === 'string' && input.endedForgetRequestIds.has(row.request_id)) {
          notificationsClosed += 1;
          continue;
        }
        insertNotif.run(...cols.map((c) => row[c]));
        coreRowsCopied += 1;
      }
    }

    // Copy non-server-knowledge audit events into target core.sqlite (if server-knowledge exists, its audits move to knowledge.sqlite).
    const coreAuditRes = copyAuditEventsWithRemap({
      sourceDb: sourceCore,
      targetDb: targetCore,
      commitMap: input.serverCommitMap,
      filter: input.targetServerKnowledgePath
        ? (row) => !isServerKnowledgeAuditRow(row)
        : undefined,
    });
    coreRowsCopied += coreAuditRes.rowsCopied;
    auditAdmissionsRemapped += coreAuditRes.remapped;

    // Build server/knowledge/knowledge.sqlite ONLY when Server Knowledge exists in source.
    if (input.targetServerKnowledgePath) {
      mkdirSync(dirname(input.targetServerKnowledgePath), { recursive: true });
      const targetSk = new Database(input.targetServerKnowledgePath);
      try {
        targetSk.pragma('secure_delete = ON');
        applyServerOwnerJournal(targetSk, 'server-knowledge', () => new Database(':memory:'));
        targetSk.pragma('foreign_keys = OFF');

        let serverKbId: string = allocateEntityId('kb');
        if (hasTable(sourceCore, 'server_knowledge_heads')) {
          const headRows = sourceCore
            .prepare('SELECT knowledge_base_id, notebook_commit FROM server_knowledge_heads')
            .all() as Array<{ knowledge_base_id: string; notebook_commit: string }>;
          const insertHead = targetSk.prepare(
            'INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version) VALUES (?, ?, 1)'
          );
          for (const row of headRows) {
            serverKbId = row.knowledge_base_id;
            const mapped = mapRevisionStrict(
              row.notebook_commit,
              input.serverCommitMap,
              'server:head'
            );
            insertHead.run(row.knowledge_base_id, mapped);
            serverKnowledgeRowsCopied += 1;
          }
        }

        if (hasTable(sourceCore, 'server_knowledge_proposals')) {
          const propRows = sourceCore
            .prepare(
              'SELECT proposal_id, record_json, reviews_json, created_at FROM server_knowledge_proposals'
            )
            .all() as Array<{
            proposal_id: string;
            record_json: string;
            reviews_json: string;
            created_at: string;
          }>;
          const normalized = propRows.map((row) => {
            const parsed = JSON.parse(row.record_json) as {
              knowledgeBaseId?: unknown;
              baseRevision?: unknown;
              candidateRevision?: unknown;
            };
            if (
              typeof parsed.baseRevision !== 'string' ||
              typeof parsed.candidateRevision !== 'string'
            ) {
              throw new Error('Server knowledge proposal row missing revisions.');
            }
            return {
              proposalId: row.proposal_id,
              knowledgeBaseId:
                typeof parsed.knowledgeBaseId === 'string' ? parsed.knowledgeBaseId : serverKbId,
              baseRevision: parsed.baseRevision,
              proposedRevision: parsed.candidateRevision,
              kind: 'edit' as const,
              createdAt: row.created_at,
              reviewsJson: row.reviews_json,
            };
          });
          const propRes = migrateProposalRows({
            targetDb: targetSk,
            rows: normalized,
            commitMap: input.serverCommitMap,
            producers: input.serverProducers,
            scopeLabel: 'server-knowledge',
          });
          proposalsMigrated = propRes.proposalsMigrated;
          decisionsMigrated = propRes.decisionsMigrated;
          serverKnowledgeRowsCopied += proposalsMigrated + decisionsMigrated;
        }

        const skAuditRes = copyAuditEventsWithRemap({
          sourceDb: sourceCore,
          targetDb: targetSk,
          commitMap: input.serverCommitMap,
          filter: (row) => isServerKnowledgeAuditRow(row),
        });
        serverKnowledgeRowsCopied += skAuditRes.rowsCopied;
        auditAdmissionsRemapped += skAuditRes.remapped;

        targetSk.pragma('foreign_keys = ON');
        const fkErrors = targetSk.pragma('foreign_key_check') as unknown[];
        if (fkErrors.length > 0) {
          throw new Error(
            `Converted server-knowledge DB failed foreign_key_check (${fkErrors.length} errors).`
          );
        }
        targetSk.pragma('wal_checkpoint(TRUNCATE)');
        targetSk.exec('VACUUM');
        targetSk.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        targetSk.close();
      }
      recordServerKnowledgeDatabase(targetCore);
    }

    targetCore.pragma('foreign_keys = ON');
    const fkErrors = targetCore.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) {
      throw new Error(`Converted Core DB failed foreign_key_check (${fkErrors.length} errors).`);
    }
    targetCore.pragma('wal_checkpoint(TRUNCATE)');
    targetCore.exec('VACUUM');
    targetCore.pragma('wal_checkpoint(TRUNCATE)');

    return {
      coreRowsCopied,
      serverKnowledgeRowsCopied,
      proposalsMigrated,
      decisionsMigrated,
      auditAdmissionsRemapped,
      notificationsClosed,
    };
  } finally {
    sourceCore.close();
    targetCore.close();
  }
}

function migrateInPlaceAppDatabase(sourceInspectedPath: string, targetPath: string): number {
  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(sourceInspectedPath, targetPath);
  const db = new Database(targetPath);
  try {
    db.pragma('secure_delete = ON');
    applyAppMigrations(db);
    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'`
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    let totalRows = 0;
    for (const table of tables) totalRows += countRows(db, table);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
    return totalRows;
  } finally {
    db.close();
  }
}

function migrateInPlaceServerOwnerDatabase(
  sourceInspectedPath: string,
  targetPath: string,
  owner: SplitStorageOwner
): number {
  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(sourceInspectedPath, targetPath);
  const db = new Database(targetPath);
  try {
    db.pragma('secure_delete = ON');
    applyServerOwnerJournal(db, owner, () => new Database(':memory:'));
    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'`
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    let totalRows = 0;
    for (const table of tables) totalRows += countRows(db, table);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
    return totalRows;
  } finally {
    db.close();
  }
}

/** Verifies every target database schema, integrity, and zero residual memory.forget text/pageId before atomic publish. */
function verifyConvertedDataRoot(input: {
  readonly stagingDir: string;
  readonly hasServerKnowledge: boolean;
  readonly userDbs: readonly DiscoveredUserDb[];
  readonly workspaceDbs: readonly DiscoveredWorkspaceDb[];
  readonly serverOwnerDbs: readonly DiscoveredServerOwnerDb[];
  readonly removedNeedlesByWorkspace: ReadonlyMap<string, ReadonlySet<string>>;
}): void {
  const verifyIntegrity = (db: Database.Database, label: string): void => {
    const res = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (res.length !== 1 || res[0]?.integrity_check !== 'ok') {
      throw new Error(`Post-conversion integrity_check failed on ${label}.`);
    }
  };

  const coreDb = openReadOnlyChecked(coreDbPath(input.stagingDir), 'target core.sqlite');
  try {
    verifyIntegrity(coreDb, 'core.sqlite');
    assertCurrentCoreSchema(coreDb, () => new Database(':memory:'));
  } finally {
    coreDb.close();
  }

  if (input.hasServerKnowledge) {
    const skDb = openReadOnlyChecked(
      serverStoragePath(input.stagingDir, 'server-knowledge'),
      'target server/knowledge/knowledge.sqlite'
    );
    try {
      verifyIntegrity(skDb, 'server-knowledge');
      const journal = readServerOwnerJournal(
        skDb,
        'server-knowledge',
        () => new Database(':memory:')
      );
      if (!journal.current) {
        throw new Error('Converted server-knowledge database is not at the current schema.');
      }
    } finally {
      skDb.close();
    }
  }

  for (const userDb of input.userDbs) {
    const db = openReadOnlyChecked(
      join(input.stagingDir, userDb.relativePath),
      userDb.relativePath
    );
    try {
      verifyIntegrity(db, userDb.relativePath);
      assertNativeBaseline(db, 'user');
    } finally {
      db.close();
    }
  }

  for (const wsDb of input.workspaceDbs) {
    const targetWsPath = join(input.stagingDir, wsDb.relativePath);
    const db = openReadOnlyChecked(targetWsPath, wsDb.relativePath);
    try {
      verifyIntegrity(db, wsDb.relativePath);
      assertNativeBaseline(db, 'workspace');
      // Verify zero open memory.forget requests and zero content/pageId fields remain.
      if (hasTable(db, 'pending_requests')) {
        const rows = db
          .prepare('SELECT state, governed_intent_json FROM pending_requests')
          .all() as Array<{ state: string; governed_intent_json: string | null }>;
        for (const row of rows) {
          if (!row.governed_intent_json) continue;
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(row.governed_intent_json) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (parsed?.operation !== 'memory.forget') continue;
          if (row.state === 'pending' || 'content' in parsed || 'pageId' in parsed) {
            throw new Error(
              'Post-conversion check found an unended or unscrubbed memory.forget row.'
            );
          }
        }
      }
    } finally {
      db.close();
    }

    const needles = input.removedNeedlesByWorkspace.get(targetWsPath);
    if (needles && needles.size > 0) {
      const dbBytes = readFileSync(targetWsPath);
      for (const needle of needles) {
        if (dbBytes.includes(Buffer.from(needle, 'utf8'))) {
          throw new Error(
            'Post-conversion check found residual removed memory.forget bytes in target SQLite file.'
          );
        }
      }
    }

    for (const appDb of wsDb.apps) {
      const db = openReadOnlyChecked(
        join(input.stagingDir, appDb.relativePath),
        appDb.relativePath
      );
      try {
        verifyIntegrity(db, appDb.relativePath);
        assertNativeBaseline(db, 'app');
      } finally {
        db.close();
      }
    }
  }

  for (const ownerDb of input.serverOwnerDbs) {
    const db = openReadOnlyChecked(
      join(input.stagingDir, ownerDb.relativePath),
      ownerDb.relativePath
    );
    try {
      verifyIntegrity(db, ownerDb.relativePath);
      const journal = readServerOwnerJournal(db, ownerDb.owner, () => new Database(':memory:'));
      if (!journal.current) {
        throw new Error(`Converted ${ownerDb.owner} database is not at the current schema.`);
      }
    } finally {
      db.close();
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const invoked =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  try {
    runConvertRc7Cli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
