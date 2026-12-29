import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  compareCodeUnits,
  type Thread,
  ThreadSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { WorkspaceBackupIdSchema } from '@openkit/protocol/retained';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
} from '@openkit/storage';
import { z } from 'zod';
import {
  type JoinedWorkspaceRestoreAccessProjection,
  mapWorkspaceRestoreAuthorityToEvidence,
  readWorkspaceMembershipForRestoreInTx,
  type WorkspaceRestoreAuthorityProjectionInput,
} from '../auth/membership-copy.js';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import { projectSupplyToolResetInTx } from '../catalog/supply-copy.js';
import { workspaceDataSourcesKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { parseScopeKnowledgeSchema } from '../knowledge/okf.js';
import { evaluateThreadVisibility } from '../policy/policy-port.js';
import {
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  WORKSPACE_POLICY_REVISION_TABLES,
} from '../policy/policy-revision-sql.js';
import { listCapturedLiveWorkAllowGrantIdsInTx } from '../policy/work-policy-grants.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import {
  backupVersionMismatchMessage,
  LIGHT_APP_DB_BASENAME,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  readWorkspaceCopyDatabase,
} from '../storage/migrate.js';
import { mayReadThreadRecord, type UserStorageCaller } from '../storage/storage-caller.js';
import { readWorkspaceIdentityInTx } from '../storage/workspace-identity-read.js';
import { readNotebookSuppressionsInTx } from '../storage-operations/knowledge.js';
import {
  projectWorkspaceGrantEndCount,
  projectWorkspaceSavedSecrets,
  readVaultRestoreSideMetadata,
  type WorkspaceSavedSecrets,
} from '../vault/vault-port.js';
import {
  DATABASE_CHECK,
  lostWorkerFilesOf,
  ServerWorkspaceBackupManifestSchema,
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  workspaceBackupDir,
} from './workspace-backup-bundle.js';
import { verifyReadableBackup } from './workspace-backup-files.js';
import { provesDamage, verifyKeptWorkspace } from './workspace-damage.js';
import { inspectRestoreWork } from './workspace-drain.js';
import type { WorkspaceHistoricalSideInventory } from './workspace-restore-evidence.js';

const SealedBackupDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Comparable per-owner inventory extracted read-only from one live Workspace or backup copy. */
export const WorkspaceInventorySnapshotSchema = z.strictObject({
  readable: z.boolean(),
  unreadableReason: z.string().nullable(),
  unreadableFamilies: z.array(z.string().min(1)),
  conversations: z.array(
    z.strictObject({
      threadId: z.string().min(1),
      name: z.string().nullable(),
      status: z.string().min(1),
      visibility: z.string().nullable(),
      revision: z.number().int().positive(),
      turnCount: z.number().int().nonnegative(),
      itemCount: z.number().int().nonnegative(),
      contentDigest: SealedBackupDigestSchema,
    })
  ),
  permittedThreadIds: z.array(z.string().min(1)).nullable(),
  materials: z.array(
    z.strictObject({
      materialId: z.string().min(1),
      title: z.string(),
      kind: z.string().min(1),
      currentRevisionId: z.string().nullable(),
      sensitivity: z.string().min(1),
      contentDigest: SealedBackupDigestSchema,
    })
  ),
  files: z.array(
    z.strictObject({
      path: z.string().min(1),
      bytes: z.number().int().nonnegative(),
      sha256: SealedBackupDigestSchema,
    })
  ),
  externalLinks: z.array(
    z.strictObject({
      id: z.string().min(1),
      kind: z.string().min(1),
      locationDigest: SealedBackupDigestSchema,
    })
  ),
  knowledge: z.strictObject({
    knowledgeBaseId: z.string().nullable(),
    headCommit: z.string().nullable(),
    scopeSchemaVersion: z.string().nullable(),
    scopeSchemaDigest: SealedBackupDigestSchema.nullable(),
    pages: z.array(
      z.strictObject({
        pageId: z.string().min(1),
        revision: z.string().min(1),
        bytes: z.number().int().nonnegative(),
        contentDigest: SealedBackupDigestSchema,
      })
    ),
    activeMasks: z.array(
      z.strictObject({
        suppressionId: z.string().min(1),
        pageId: z.string().min(1),
        pageDigest: SealedBackupDigestSchema,
        createdAt: z.string().min(1),
        recordDigest: SealedBackupDigestSchema,
      })
    ),
  }),
  appData: z.array(
    z.strictObject({
      appId: z.string().min(1),
      dbBytes: z.number().int().nonnegative(),
      dbDigest: SealedBackupDigestSchema,
    })
  ),
  settings: z.strictObject({
    workspaceName: z.string().min(1).nullable(),
    workspaceConfigDigest: SealedBackupDigestSchema.nullable(),
    dataSourcesDigest: SealedBackupDigestSchema.nullable(),
    policyStatementsDigest: SealedBackupDigestSchema.nullable(),
    catalogRevision: z.number().int().nonnegative().nullable(),
    catalogDigest: SealedBackupDigestSchema.nullable(),
    enabledSupplyTargets: z.array(
      z.strictObject({
        targetKind: z.enum(['mcp', 'connector']),
        targetId: z.string().min(1),
        hasPersonActions: z.boolean(),
      })
    ),
  }),
  schedules: z.array(
    z.strictObject({
      scheduleId: z.string().min(1),
      status: z.string().min(1),
      revision: z.number().int().nonnegative(),
      contentDigest: SealedBackupDigestSchema,
    })
  ),
  membership: z.strictObject({
    members: z.array(
      z.strictObject({
        userId: UserIdSchema,
        status: z.enum(['active', 'removed']),
        membershipId: z.string().nullable(),
        revision: z.number().int().positive(),
      })
    ),
    invitations: z.array(
      z.strictObject({
        invitationId: z.string().min(1),
        inviteeUserId: UserIdSchema.nullable(),
        inviterUserId: UserIdSchema,
        status: z.string().min(1),
        revision: z.number().int().positive(),
      })
    ),
  }),
  vaultMetadata: z.strictObject({
    references: z.array(
      z.strictObject({
        referenceId: z.string().min(1),
        secretKind: z.string().min(1),
        status: z.string().min(1),
        currentVersion: z.number().int().nonnegative(),
        endedAt: z.string().nullable(),
        updatedAt: z.string(),
      })
    ),
    activeGrantIds: z.array(z.string().min(1)),
  }),
  inFlightWork: z.strictObject({
    unfinishedCount: z.number().int().nonnegative().nullable(),
    unfinishedTurnIds: z.array(z.string().min(1)),
    unknownEffectTurnIds: z.array(z.string().min(1)),
  }),
  capturedLiveWorkAllowGrantIds: z.array(z.string().min(1)).nullable(),
  legalHoldRecordIds: z.array(z.string().min(1)).nullable(),
});
export type WorkspaceInventorySnapshot = z.infer<typeof WorkspaceInventorySnapshotSchema>;

function emptyUnreadableInventory(reason: string): WorkspaceInventorySnapshot {
  return {
    readable: false,
    unreadableReason: reason,
    unreadableFamilies: [
      DATABASE_CHECK,
      'conversations',
      'materials',
      'Knowledge notebook',
      'Knowledge masks',
      'light apps',
      'settings',
      'policy',
      'data sources',
      'catalog',
      'schedules',
      'members and invitations',
      'Vault history',
      'in-flight work',
      'legal holds',
    ],
    conversations: [],
    permittedThreadIds: null,
    materials: [],
    files: [],
    externalLinks: [],
    knowledge: {
      knowledgeBaseId: null,
      headCommit: null,
      scopeSchemaVersion: null,
      scopeSchemaDigest: null,
      pages: [],
      activeMasks: [],
    },
    appData: [],
    settings: {
      workspaceName: null,
      workspaceConfigDigest: null,
      dataSourcesDigest: null,
      policyStatementsDigest: null,
      catalogRevision: null,
      catalogDigest: null,
      enabledSupplyTargets: [],
    },
    schedules: [],
    membership: { members: [], invitations: [] },
    vaultMetadata: { references: [], activeGrantIds: [] },
    inFlightWork: { unfinishedCount: null, unfinishedTurnIds: [], unknownEffectTurnIds: [] },
    capturedLiveWorkAllowGrantIds: null,
    legalHoldRecordIds: null,
  };
}

function walkSubdirFilesCanonical(
  rootDir: string,
  subdir: string
): Array<{ readonly path: string; readonly bytes: number; readonly sha256: string }> {
  const base = join(rootDir, subdir);
  // The Workspace layout always creates artifacts and files. Only sources is optional.
  if (subdir === 'sources' && !lstatSync(base, { throwIfNoEntry: false })) return [];
  assertCanonicalDirectory(base);
  const results: Array<{ readonly path: string; readonly bytes: number; readonly sha256: string }> =
    [];
  const visit = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (entry.isSymbolicLink()) throw new Error('Workspace inventory cannot follow links.');
      const absPath = join(absDir, entry.name);
      const relPath = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(absPath, relPath);
      } else if (entry.isFile()) {
        const measured = measureCanonicalFile(absPath);
        results.push({
          path: relPath,
          bytes: measured.byteLength,
          sha256: measured.contentDigest,
        });
      } else {
        throw new Error('Workspace inventory requires regular files.');
      }
    }
  };
  visit(base, subdir);
  return results;
}

/**
 * Reads and verifies the active scoped SQLite Workspace Policy revision inside one side's
 * Workspace database transaction (A-POL-35, A-POL-75). Rejects missing tables, missing or
 * wrong-owner heads/revisions, invalid documents, and digest mismatches.
 */
export function readScopedWorkspacePolicyForRestoreInTx(tx: StorageReadTx, workspaceId: string) {
  for (const table of WORKSPACE_POLICY_REVISION_TABLES) {
    if (!tx.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", table)) {
      throw new Error(`Workspace Policy table missing: ${table}`);
    }
  }
  const foreignHead = tx.get(
    "SELECT 1 FROM policy_heads WHERE scope_kind <> 'workspace' OR scope_id <> ? LIMIT 1",
    workspaceId
  );
  if (foreignHead) {
    throw new Error('Workspace database holds a policy_heads row for another scope.');
  }
  const foreignRevision = tx.get(
    "SELECT 1 FROM policy_revisions WHERE scope_kind <> 'workspace' OR scope_id <> ? LIMIT 1",
    workspaceId
  );
  if (foreignRevision) {
    throw new Error('Workspace database holds a policy_revisions row for another scope.');
  }
  const scope = { kind: 'workspace' as const, workspaceId };
  const headId = readPolicyHeadIdInTx(tx, scope);
  if (!headId) {
    throw new Error('Workspace Policy head is missing.');
  }
  const revision = readPolicyRevisionInTx(tx, scope, headId);
  if (!revision) {
    throw new Error('Workspace Policy head references a missing revision.');
  }
  return revision;
}

function extractWorkspaceInventoryFromTx(
  tx: StorageReadTx,
  rootDir: string,
  workspaceId: string,
  caller: UserStorageCaller,
  preview?: RestoreCopyInput['preview']
) {
  // Probe database readability and identity before per-family reads so a corrupt SQLite file
  // reports `readable: false` instead of masking SQLITE_NOTADB/SQLITE_CORRUPT inside family catches.
  const wsRow = tx.get<{ readonly id: string }>(
    'SELECT id FROM control_workspaces WHERE id = ?',
    workspaceId
  );
  if (!wsRow) {
    throw new Error('Workspace database is missing its control_workspaces row.');
  }
  const unreadableFamilies: string[] = [];

  // 1. Conversations (Threads + Turns + Product Entries -> contentDigest detects equal-length edits!)
  const conversations: WorkspaceInventorySnapshot['conversations'] = [];
  const parsedThreadsById = new Map<string, Thread>();
  try {
    const threadRows = tx.all<{
      readonly id: string;
      readonly status: string;
      readonly revision: number;
      readonly record_json: string;
    }>(
      'SELECT id, status, revision, record_json FROM control_threads WHERE workspace_id = ? ORDER BY id',
      workspaceId
    );
    for (const thread of threadRows) {
      let name: string | null = null;
      let visibility: string | null = null;
      try {
        const raw = JSON.parse(thread.record_json) as {
          readonly name?: unknown;
          readonly title?: unknown;
          readonly visibility?: unknown;
        };
        name =
          typeof raw.name === 'string'
            ? raw.name
            : typeof raw.title === 'string'
              ? raw.title
              : null;
        visibility = typeof raw.visibility === 'string' ? raw.visibility : null;
        const parsedThread = ThreadSchema.safeParse(raw);
        if (parsedThread.success && parsedThread.data.id === thread.id) {
          parsedThreadsById.set(thread.id, parsedThread.data);
        }
      } catch {
        // Keep raw JSON in digest even if name projection fails.
      }
      const turns = tx.all<{
        readonly id: string;
        readonly status: string;
        readonly revision: number;
        readonly record_json: string;
      }>(
        'SELECT id, status, revision, record_json FROM control_turns WHERE thread_id = ? ORDER BY admission_order, id',
        thread.id
      );
      const entries =
        turns.length > 0
          ? tx.all<{
              readonly kind: string;
              readonly turn_id: string;
              readonly sequence: number;
              readonly id: string;
              readonly revision: number;
              readonly content_json: string;
              readonly identity_json: string;
            }>(
              `SELECT kind, turn_id, sequence, id, revision, content_json, identity_json
               FROM control_product_entries
               WHERE turn_id IN (SELECT id FROM control_turns WHERE thread_id = ?)
               ORDER BY turn_id, kind, sequence`,
              thread.id
            )
          : [];
      const contentDigest = `sha256:${sha256CanonicalJson({
        thread: {
          id: thread.id,
          status: thread.status,
          revision: thread.revision,
          recordJson: thread.record_json,
        },
        turns,
        entries,
      })}`;
      conversations.push({
        threadId: thread.id,
        name,
        status: thread.status,
        visibility,
        revision: thread.revision,
        turnCount: turns.length,
        itemCount: entries.filter((entry) => entry.kind === 'item').length,
        contentDigest,
      });
    }
  } catch {
    unreadableFamilies.push('conversations');
  }

  // 2. Materials & Workspace Files (canonical bytes + SHA-256 digests)
  const materials: WorkspaceInventorySnapshot['materials'] = [];
  try {
    const matRows = tx.all<{
      readonly material_id: string;
      readonly title: string;
      readonly kind: string;
      readonly current_revision_id: string | null;
      readonly sensitivity: string;
    }>(
      `SELECT material_id, title, kind, current_revision_id, sensitivity
       FROM workspace_materials
       WHERE workspace_id = ?
       ORDER BY material_id`,
      workspaceId
    );
    for (const mat of matRows) {
      const revs = tx.all<{
        readonly revision_id: string;
        readonly content_digest: string;
        readonly media_type: string;
      }>(
        `SELECT revision_id, content_digest, media_type
         FROM workspace_material_revisions
         WHERE workspace_id = ? AND material_id = ?
         ORDER BY revision_id`,
        workspaceId,
        mat.material_id
      );
      materials.push({
        materialId: mat.material_id,
        title: mat.title,
        kind: mat.kind,
        currentRevisionId: mat.current_revision_id,
        sensitivity: mat.sensitivity,
        contentDigest: `sha256:${sha256CanonicalJson({ mat, revs })}`,
      });
    }
  } catch {
    unreadableFamilies.push('materials');
  }

  // 3. Knowledge (Notebook head, Scope Schema, visible pages with digests, active masks)
  let knowledgeBaseId: string | null = null;
  let headCommit: string | null = null;
  let scopeSchemaVersion: string | null = null;
  let scopeSchemaDigest: string | null = null;
  const pages: WorkspaceInventorySnapshot['knowledge']['pages'] = [];
  const activeMasks: WorkspaceInventorySnapshot['knowledge']['activeMasks'] = [];
  try {
    const heads = tx.all<{
      readonly knowledge_base_id: string;
      readonly notebook_commit: string;
    }>('SELECT knowledge_base_id, notebook_commit FROM notebook_heads ORDER BY knowledge_base_id');
    if (heads.length > 1) {
      unreadableFamilies.push('Knowledge notebook');
    } else if (heads.length === 1) {
      knowledgeBaseId = heads[0]!.knowledge_base_id;
      headCommit = heads[0]!.notebook_commit;
      const notebook = new KnowledgeNotebook({
        repositoryPath: join(rootDir, 'knowledge', 'notebook.git'),
        selectedRevision: headCommit,
      });
      const schemaText = notebook.readScopeSchema(headCommit);
      const parsedSchema = parseScopeKnowledgeSchema(schemaText);
      if (!parsedSchema.ok) unreadableFamilies.push('Knowledge notebook');
      if (parsedSchema.ok) {
        scopeSchemaVersion = parsedSchema.schema.schemaVersion;
        scopeSchemaDigest = `sha256:${sha256Hex(schemaText)}`;
      }
      const { files: nbFiles } = notebook.readRevision(headCommit);
      for (const path of Object.keys(nbFiles).sort(compareCodeUnits)) {
        if (!path.endsWith('.md') || path === 'index.md' || path === 'log.md') continue;
        const content = nbFiles[path]!;
        pages.push({
          pageId: path.slice(0, -'.md'.length),
          revision: headCommit,
          bytes: Buffer.byteLength(content, 'utf8'),
          contentDigest: `sha256:${sha256Hex(content)}`,
        });
      }
    }
  } catch {
    unreadableFamilies.push('Knowledge notebook');
  }
  try {
    // Decode the complete family before projecting anything. A malformed row is not an empty set.
    const masks = readNotebookSuppressionsInTx(tx, 'workspace', { activeOnly: false });
    for (const row of masks) {
      if (row.liftedAt !== null) continue;
      activeMasks.push({
        suppressionId: row.suppressionId,
        pageId: row.pageId,
        pageDigest: row.pageDigest,
        createdAt: row.createdAt,
        recordDigest: `sha256:${sha256CanonicalJson(row)}`,
      });
    }
  } catch {
    unreadableFamilies.push('Knowledge masks');
  }

  // 4. Light App Data
  const appData: WorkspaceInventorySnapshot['appData'] = [];
  try {
    const appsDir = join(rootDir, 'light-apps');
    if (existsSync(appsDir)) {
      for (const entry of readdirSync(appsDir, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnits(a.name, b.name)
      )) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const dbPath = join(appsDir, entry.name, LIGHT_APP_DB_BASENAME);
        if (!existsSync(dbPath)) continue;
        const measured = measureCanonicalFile(dbPath);
        appData.push({
          appId: entry.name,
          dbBytes: measured.byteLength,
          dbDigest: measured.contentDigest,
        });
      }
    }
  } catch {
    unreadableFamilies.push('light apps');
  }

  // 5. Settings, Policy statements digest, external links, and Catalog enabled targets (all SQLite)
  const configReadSql: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Workspace restore inventory configuration read is read-only.');
    },
  };
  let workspaceName: string | null = null;
  let workspaceConfigDigest: string | null = null;
  let dataSourcesDigest: string | null = null;
  let policyStatementsDigest: string | null = null;
  let sidePolicyReadable = false;
  let sideWorkspacePolicy: unknown;
  let catalogRevision: number | null = null;
  let catalogDigest: string | null = null;
  const externalLinks: WorkspaceInventorySnapshot['externalLinks'] = [];
  const enabledSupplyTargets: WorkspaceInventorySnapshot['settings']['enabledSupplyTargets'] = [];
  try {
    const identity = readWorkspaceIdentityInTx(tx, workspaceId);
    if (identity && identity.settingsHead) {
      workspaceName = identity.name;
      workspaceConfigDigest = identity.settingsHead.documentDigest;
    } else {
      unreadableFamilies.push('settings');
    }
  } catch {
    unreadableFamilies.push('settings');
  }
  try {
    const revision = readScopedWorkspacePolicyForRestoreInTx(tx, workspaceId);
    sideWorkspacePolicy = revision.document;
    policyStatementsDigest = policyDigest(revision.document);
    sidePolicyReadable = true;
  } catch {
    unreadableFamilies.push('policy');
  }
  try {
    const dsHead = readConfigHeadInTx(configReadSql, workspaceDataSourcesKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.data-sources',
      instanceId: 'default',
    });
    if (dsHead && !dsHead.removed && dsHead.document) {
      dataSourcesDigest = dsHead.documentDigest;
      for (const source of dsHead.document.sources) {
        externalLinks.push({
          id: source.id,
          kind: source.kind,
          locationDigest: `sha256:${sha256CanonicalJson(source.locator)}`,
        });
      }
      externalLinks.sort((a, b) => compareCodeUnits(a.id, b.id));
    }
  } catch {
    unreadableFamilies.push('data sources');
  }

  // Per-side Thread disclosure through M2's Policy Kernel (`A-POL-75`): fails closed to `null`
  // when this side's Policy or conversations cannot be read.
  let permittedThreadIds: string[] | null = null;
  if (sidePolicyReadable && !unreadableFamilies.includes('conversations')) {
    const getSideThread = (wsId: string, threadId: string): Thread => {
      if (wsId !== workspaceId) {
        throw new Error('Cross-workspace Thread lookup is forbidden during side inventory.');
      }
      const found = parsedThreadsById.get(threadId);
      if (!found) {
        throw new Error(`Thread ${threadId} is missing from side inventory.`);
      }
      return found;
    };
    const allowed: string[] = [];
    for (const conv of conversations) {
      const parsedThread = parsedThreadsById.get(conv.threadId);
      if (!parsedThread || !mayReadThreadRecord(parsedThread, caller)) continue;
      if (
        evaluateThreadVisibility({
          thread: parsedThread,
          workspaceId,
          userId: caller.userId,
          administratorEligible: caller.isDeploymentAdministrator,
          policy: sideWorkspacePolicy,
          operation: 'thread.read',
          getThread: getSideThread,
        })
      ) {
        allowed.push(conv.threadId);
      }
    }
    permittedThreadIds = allowed.sort(compareCodeUnits);
  }
  try {
    const projection = projectSupplyToolResetInTx(tx, {
      kind: 'workspace',
      workspaceId,
    });
    if (!projection.available) {
      unreadableFamilies.push('catalog');
    } else {
      const supplyHead = readConfigHeadInTx(configReadSql, supplyCatalogKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'supply.catalog',
        instanceId: 'default',
      });
      catalogDigest = supplyHead && !supplyHead.removed ? supplyHead.documentDigest : null;
      catalogRevision = projection.catalogRevision;
      for (const target of projection.disabledTargets) {
        enabledSupplyTargets.push({
          targetKind: target.targetKind,
          targetId: target.targetId,
          hasPersonActions: target.audiences.people,
        });
      }
      enabledSupplyTargets.sort(
        (a, b) =>
          compareCodeUnits(a.targetKind, b.targetKind) || compareCodeUnits(a.targetId, b.targetId)
      );
    }
  } catch {
    unreadableFamilies.push('catalog');
  }

  // 6. Schedules
  const schedules: WorkspaceInventorySnapshot['schedules'] = [];
  try {
    const rows = tx.all<{
      readonly id: string;
      readonly status: string;
      readonly revision: number;
      readonly responsible_user_id: string;
      readonly record_json: string;
    }>(
      `SELECT id, status, revision, responsible_user_id, record_json
       FROM recurring_schedules
       WHERE workspace_id = ?
       ORDER BY id`,
      workspaceId
    );
    for (const row of rows) {
      schedules.push({
        scheduleId: row.id,
        status: row.status,
        revision: row.revision,
        contentDigest: `sha256:${sha256CanonicalJson(row)}`,
      });
    }
  } catch {
    unreadableFamilies.push('schedules');
  }

  let membership: WorkspaceRestoreAuthorityProjectionInput['captured'] | null = null;
  // 7. Membership & Invitations (never exposes invitation secrets/code_digest)
  const members: WorkspaceInventorySnapshot['membership']['members'] = [];
  const invitations: WorkspaceInventorySnapshot['membership']['invitations'] = [];
  try {
    membership = readWorkspaceMembershipForRestoreInTx(tx, workspaceId);
    const { members: memberRows, invitations: invRows } = membership;
    for (const row of memberRows) {
      members.push({
        userId: row.user_id,
        status: row.status,
        membershipId:
          'membership_id' in row && typeof row.membership_id === 'string'
            ? row.membership_id
            : null,
        revision: row.revision,
      });
    }
    for (const row of invRows) {
      invitations.push({
        invitationId: row.invitation_id,
        inviteeUserId: row.invitee_user_id,
        inviterUserId: row.inviter_user_id,
        status: row.status,
        revision: row.revision,
      });
    }
  } catch {
    unreadableFamilies.push('members and invitations');
  }

  // The Vault owner reads only non-secret reference and grant metadata.
  const references: WorkspaceInventorySnapshot['vaultMetadata']['references'] = [];
  const activeGrantIds: string[] = [];
  try {
    const metadata = readVaultRestoreSideMetadata(tx);
    for (const ref of metadata.references)
      references.push({ ...ref, endedAt: ref.endedAt ?? null });
    activeGrantIds.push(...metadata.activeGrantIds);
  } catch {
    unreadableFamilies.push('Vault history');
  }

  // 9. In-flight work & doubtful external effects
  let inFlightWork: WorkspaceInventorySnapshot['inFlightWork'] = {
    unfinishedCount: null,
    unfinishedTurnIds: [],
    unknownEffectTurnIds: [],
  };
  try {
    inFlightWork = inspectRestoreWork(tx, workspaceId);
  } catch {
    unreadableFamilies.push('in-flight work');
  }

  // 9b. Captured live work-scoped allow grants for continuity narrowing parity (S3 §4.5, 9000)
  let capturedLiveWorkAllowGrantIds: string[] | null = null;
  try {
    capturedLiveWorkAllowGrantIds = [...listCapturedLiveWorkAllowGrantIdsInTx(tx)];
  } catch {
    unreadableFamilies.push('permission and audit history');
  }

  // 10. Legal holds
  let legalHoldRecordIds: string[] | null = null;
  try {
    const holds = new Set<string>();
    for (const row of tx.all<{ readonly evidence_bundle_id: string }>(
      `SELECT evidence_bundle_id FROM evidence_bundles
       WHERE workspace_id = ? AND retention_class = 'legal-hold'`,
      workspaceId
    )) {
      holds.add(row.evidence_bundle_id);
    }
    for (const row of tx.all<{ readonly id: string; readonly payloadJson: string }>(
      `SELECT quarantine_record_id AS id, payload_json AS payloadJson
       FROM workspace_quarantine_records
       WHERE workspace_id = ?`,
      workspaceId
    )) {
      try {
        const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
        if (parsed.retentionClass === 'legal-hold') holds.add(row.id);
      } catch {
        holds.add(row.id);
      }
    }
    legalHoldRecordIds = [...holds].sort(compareCodeUnits);
  } catch {
    unreadableFamilies.push('legal holds');
  }

  const policy = { readable: sidePolicyReadable, raw: sideWorkspacePolicy };
  const inventory: WorkspaceInventorySnapshot = {
    readable: true,
    unreadableReason: null,
    unreadableFamilies: [...new Set(unreadableFamilies)].sort(compareCodeUnits),
    conversations,
    permittedThreadIds,
    materials,
    files: [],
    externalLinks,
    knowledge: {
      knowledgeBaseId,
      headCommit,
      scopeSchemaVersion,
      scopeSchemaDigest,
      pages,
      activeMasks,
    },
    appData,
    settings: {
      workspaceName,
      workspaceConfigDigest,
      dataSourcesDigest,
      policyStatementsDigest,
      catalogRevision,
      catalogDigest,
      enabledSupplyTargets,
    },
    schedules,
    membership: { members, invitations },
    vaultMetadata: { references, activeGrantIds },
    inFlightWork,
    capturedLiveWorkAllowGrantIds,
    legalHoldRecordIds,
  };
  const liveAuthority = { members: membership?.members ?? null, policy };
  if (!preview) return { inventory, liveAuthority };
  if (!membership) throw new Error('Captured Workspace membership is unreadable.');
  const { authorityProjection, ...access } = mapWorkspaceRestoreAuthorityToEvidence({
    authorityInput: {
      workspaceId,
      captured: membership,
      capturedWorkspacePolicy: policy.raw,
      capturedWorkspacePolicyReadable: policy.readable,
      capturedThreadIds: new Set(parsedThreadsById.keys()),
      currentMembers: preview.live.members,
      ...preview.server,
    },
    liveWorkspacePolicy: preview.live.policy,
    knowledgeMaskChange: maskChanges(inventory, preview.liveMaskPageIds),
  });
  // Managed audiences and invitation proofs are not report fields.
  return {
    inventory,
    liveAuthority,
    projection: { access, digest: `sha256:${sha256CanonicalJson(authorityProjection)}` },
  };
}

function maskChanges(
  backup: WorkspaceInventorySnapshot,
  liveMaskPageIds: readonly string[] | null
) {
  const capturedMaskPageIds = backup.knowledge.activeMasks
    .map((m) => m.pageId)
    .sort(compareCodeUnits);
  const captured = new Set(capturedMaskPageIds);
  const live = liveMaskPageIds ? new Set(liveMaskPageIds) : null;
  return {
    capturedMaskPageIds,
    liveMaskPageIds,
    lostLaterMaskPageIds: liveMaskPageIds?.filter((id) => !captured.has(id)) ?? null,
    restoredMaskPageIds: live ? capturedMaskPageIds.filter((id) => !live.has(id)) : null,
  };
}

export type RestoreServerAuthority = Pick<
  WorkspaceRestoreAuthorityProjectionInput,
  'currentServerUsers' | 'currentServerPolicy' | 'currentRegistryOwnerUserId' | 'nowIso'
>;
interface LiveAuthority {
  readonly members: WorkspaceRestoreAuthorityProjectionInput['currentMembers'];
  readonly policy: { readonly readable: boolean; readonly raw: unknown };
}
export interface ClosedWorkspaceInventory {
  readonly inventory: WorkspaceInventorySnapshot;
  readonly liveAuthority: LiveAuthority;
}
export type InspectedRestoreCopy = WorkspaceHistoricalSideInventory & {
  readonly grants?: ReturnType<typeof projectWorkspaceGrantEndCount>;
  readonly secrets?: WorkspaceSavedSecrets | undefined;
  readonly projection?:
    | {
        readonly access: Omit<JoinedWorkspaceRestoreAccessProjection, 'authorityProjection'>;
        readonly digest: string;
      }
    | undefined;
};

interface InventoryInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: UserStorageCaller;
}

export interface RestoreCopyInput extends InventoryInput {
  /** A null side is a proved Vault failure, not an absent or failed inspection. */
  readonly vaultCurrent?:
    | { readonly kind: 'closed'; readonly generation: number }
    | {
        readonly kind: 'preservation';
        readonly backupId: string;
        readonly manifestDigest: string;
        readonly generation: number;
      }
    | null
    | undefined;
  readonly preview?: {
    readonly server: RestoreServerAuthority;
    readonly live: LiveAuthority;
    readonly liveMaskPageIds: readonly string[] | null;
  };
  readonly backupId: string;
  readonly expectedManifestDigest?: string | undefined;
  readonly predecessorGeneration?: number | undefined;
}

export interface ClosedWorkspaceInput extends InventoryInput {
  readonly generation: number | null;
}

/** Compare only the verified pair. Historical inspection cannot substitute an open generation. */
async function vaultFactsForCopy(copy: StorageReadTx, input: RestoreCopyInput) {
  const { dataRoot, workspaceId, vaultCurrent: side } = input;
  const project = (current: StorageReadTx | null | undefined) => ({
    secrets: projectWorkspaceSavedSecrets({ copy, current }),
    grants: projectWorkspaceGrantEndCount({ copy, current }),
  });
  if (!side) return project(side);
  const compare = async (current: StorageReadTx) => project(current);
  try {
    if (side.kind === 'closed') {
      if (input.expectedManifestDigest !== undefined || !input.preview)
        throw new Error('An attempt cannot compare current Vault state.');
      const root = workspaceLiveDir(dataRoot, workspaceId);
      assertCanonicalDirectory(root);
      return await readWorkspaceCopyDatabase(
        workspaceGenerationPath(root, workspaceId, side.generation),
        compare
      );
    }
    const bundleDir = workspaceBackupDir(dataRoot, workspaceId, side.backupId);
    const pinned = {
      bundleDir,
      expectedWorkspaceId: workspaceId,
      expectedBackupId: side.backupId,
      expectedSourceGeneration: side.generation,
      expectedManifestDigest: side.manifestDigest,
      expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      expectedPurposes: ['preservation'] as const,
    };
    await verifyReadableBackup(pinned);
    const facts = await readWorkspaceCopyDatabase(
      join(bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
      compare
    );
    verifyServerWorkspaceBackupSealSync(pinned);
    return facts;
  } catch {
    // A missing or substituted side suppresses counts, not the independently verified copy.
    return project(undefined);
  }
}

async function readInventory(
  rootDir: string,
  database: string,
  input: RestoreCopyInput | ClosedWorkspaceInput,
  closedOriginal: boolean
) {
  let result: ReturnType<typeof extractWorkspaceInventoryFromTx>;
  let vault: Awaited<ReturnType<typeof vaultFactsForCopy>> | undefined;
  try {
    result = await readWorkspaceCopyDatabase(database, async (tx) => {
      if ('backupId' in input && (input.preview || input.vaultCurrent !== undefined))
        vault = await vaultFactsForCopy(tx, input);
      return extractWorkspaceInventoryFromTx(
        tx,
        rootDir,
        input.workspaceId,
        input.caller,
        'preview' in input ? input.preview : undefined
      );
    });
  } catch (error) {
    if (!closedOriginal) throw error;
    result = {
      inventory: emptyUnreadableInventory('The closed Workspace database could not be read.'),
      liveAuthority: { members: null, policy: { readable: false, raw: null } },
    };
  }
  const snapshot = result.inventory;
  const { unreadableFamilies } = snapshot;
  const files: WorkspaceInventorySnapshot['files'] = [];
  try {
    for (const dir of ['artifacts', 'files', 'sources']) {
      files.push(...walkSubdirFilesCanonical(rootDir, dir));
    }
    files.sort((a, b) => compareCodeUnits(a.path, b.path));
  } catch {
    unreadableFamilies.push('files');
    files.length = 0;
  }

  return {
    ...result,
    ...vault,
    inventory: WorkspaceInventorySnapshotSchema.parse({ ...snapshot, files }),
  };
}

/** Only a closed generation may be read on the file worker. Never inspect an active store. */
export async function readClosedWorkspaceInventory(
  input: ClosedWorkspaceInput
): Promise<ClosedWorkspaceInventory> {
  if (input.generation === null) {
    const missing = emptyUnreadableInventory('There is no closed Workspace generation to inspect.');
    missing.unreadableFamilies.push('files');
    return {
      inventory: missing,
      liveAuthority: { members: null, policy: { readable: false, raw: null } },
    };
  }
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const root = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(root);
  const database = workspaceGenerationPath(root, workspaceId, input.generation);
  return readInventory(root, database, input, true);
}

/** Verify the actual sealed identity before classifying a substitution. */
export async function readRestoreCopy(input: RestoreCopyInput): Promise<InspectedRestoreCopy> {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const backupId = WorkspaceBackupIdSchema.parse(input.backupId);
  const { dataRoot, predecessorGeneration } = input;
  const expectedManifestDigest = input.expectedManifestDigest ?? null;
  const bundleDir = workspaceBackupDir(dataRoot, workspaceId, backupId);
  const identity = { backupId, expectedManifestDigest };
  const deployment = readDataRootLayoutMarker(dataRoot).deploymentId;
  try {
    if (!lstatSync(bundleDir, { throwIfNoEntry: false })) {
      return { ...identity, status: 'gone', reason: 'The stored bundle is no longer present.' };
    }
    assertCanonicalDirectory(bundleDir);
    const actual = ServerWorkspaceBackupManifestSchema.parse(
      JSON.parse(readCanonicalTextFile(join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE)))
    );
    const expected = {
      bundleDir,
      expectedWorkspaceId: actual.workspaceId,
      expectedBackupId: actual.backupId,
      expectedDeploymentId: actual.sourceDeploymentId,
    };
    const { manifest, manifestDigest } = verifyServerWorkspaceBackupSealSync({
      ...expected,
      mayBeAsFound: true,
    });
    if (
      manifest.workspaceId !== workspaceId ||
      manifest.backupId !== backupId ||
      manifest.sourceDeploymentId !== deployment ||
      (expectedManifestDigest !== null && manifestDigest !== expectedManifestDigest) ||
      (predecessorGeneration !== undefined &&
        (manifest.purpose !== 'preservation' ||
          manifest.sourceGeneration !== predecessorGeneration)) ||
      // Preview can explain why a MOVE is ineligible. A historical side must be restorable.
      (manifest.purpose !== 'backup' &&
        manifest.purpose !== 'preservation' &&
        !(manifest.purpose === 'move' && expectedManifestDigest === null))
    ) {
      return {
        ...identity,
        status: 'digest_mismatch',
        actualManifestDigest: manifestDigest,
        reason: 'The sealed identity or digest does not match this attempt.',
      };
    }
    if (manifest.asFound) {
      if (expectedManifestDigest !== null) {
        await verifyKeptWorkspace({
          dataRoot,
          workspaceId,
          kept: { backupId, sourceGeneration: manifest.sourceGeneration, manifestDigest },
        });
      }
      return {
        ...identity,
        status: 'damaged',
        asFound: true,
        reason:
          'The damaged original was preserved as found. No structured inventory is available.',
      };
    }
    const pinned = { ...expected, expectedManifestDigest: manifestDigest };
    await verifyReadableBackup(pinned);
    const { inventory, projection, secrets, grants } = await readInventory(
      bundleDir,
      join(bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
      input,
      false
    );
    verifyServerWorkspaceBackupSealSync(pinned);
    return {
      status: 'verified',
      backupId,
      purpose: manifest.purpose,
      capturedAt: manifest.createdAt,
      capturedRevision: manifest.capturedRevision,
      sourceDeploymentId: manifest.sourceDeploymentId,
      manifestDigest,
      asFound: false,
      omittedVolumes: manifest.omissions
        .filter((o) => o.what.startsWith('worker-volume:'))
        .map((o) => o.what.slice('worker-volume:'.length)),
      omittedProjections: manifest.omissions
        .filter((o) => o.what.startsWith('projection:'))
        .map((o) => o.what.slice('projection:'.length)),
      lostWorkerFiles: [...lostWorkerFilesOf(manifest)],
      inventory,
      ...(projection ? { projection } : {}),
      ...(secrets ? { secrets, grants: grants ?? null } : {}),
    };
  } catch (error) {
    if (input.preview) {
      const message = backupVersionMismatchMessage(
        error instanceof WorkerTaskError ? error.cause : error
      );
      if (message) throw new WorkerTaskError('recovery_required', message, { cause: error });
    }
    if (!provesDamage(error) && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return {
        ...identity,
        status: 'unknown',
        reason: 'The stored bundle could not be inspected.',
      };
    }
    return {
      ...identity,
      status: 'damaged',
      asFound: false,
      reason: 'The stored bundle failed verification.',
    };
  }
}
