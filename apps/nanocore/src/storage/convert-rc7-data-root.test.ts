// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  allocateEntityId,
  deriveEntityId,
  KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ConvertRc7DataRootReport,
  convertRc7DataRoot,
  runConvertRc7Cli,
} from '../../scripts/convert-rc7-data-root.js';
import { type AdminRecoveryUser, runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import {
  copyRoot,
  disposeCores,
  fixtureRoot,
  freePort,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';

const FORGOTTEN_TEXT_SENTINEL = 'PRIVATE_FORGOTTEN_TEXT_SENTINEL_1225_DO_NOT_LEAK';
const FORGOTTEN_PAGE_NAME_SENTINEL = 'secret-personal-diary-page-1225';
const SEALED_EXPECTED_TAR_SHA256 =
  '352d5a8f4362a2ba7f208c9768ad1d53a5a919c9785e6b0ebb47ba147960005b';

const RC7_CORE_TIMESTAMPS = [
  1794664200000, 1797974400000, 1798000000000, 1798010000000, 1798020000000, 1798030000000,
] as const;
const RC7_USER_TIMESTAMPS = [1789709608694, 1798060800000] as const;
const RC7_WORKSPACE_TIMESTAMPS = [
  1794664200000, 1797724800000, 1797974400000, 1798000000000,
] as const;

const RC7_SCHEMA_V1_TEXT = [
  'schema_version: "openkit-scope-knowledge-schema-v1"',
  'status: "active"',
  'allowed_types: ["SourceSummary","KnowledgePage","Entity","Topic","Observation","Claim","Decision","Lesson","Proposal","Index","Log","Rule","Effect","Objective"]',
  'allowed_statuses: ["draft","active","archived","superseded","invalid","deleted"]',
  'allowed_review_states: ["unreviewed","user-authored","delegated","accepted","rejected","deferred","needs-review"]',
  'allowed_sensitivities: ["public","normal","internal","confidential"]',
  'allowed_freshness: ["evergreen","time-bound","stale","expired","unknown","current"]',
  'maintainer: "OpenKit"',
  'created_at: "2026-12-01T00:00:00.000Z"',
  'updated_at: "2026-12-01T00:00:00.000Z"',
  'extension_points: ["allowed_types","allowed_statuses","allowed_review_states","allowed_sensitivities","allowed_freshness"]',
  'validation_rules: ["openkit-knowledge-profile-v1"]',
  'review_requirements: ["active_retrieval","required_fields","sensitivity","source_reference_shape","review_rules"]',
  '',
].join('\n');

const RC7_RETENTION = {
  suppression:
    'Remove active content and block normal historical retrieval and resurrection of this page identity.',
  git: 'Prior Git objects, including prepared and rejected candidates, remain retained. This is not physical erasure.',
  source:
    'This source-free page has no registered Source lineage. Independently retained Source records are not deleted by forgetting this page.',
  evidence:
    'Confirmation, Proposal, Review and other evidence bytes follow their existing retention rules and cannot supply future model retrieval.',
  backup:
    'Existing backup bytes remain subject to their separate retention rules. Published external copies are not erased.',
} as const;

interface TreeDigestEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Measures every regular file under a directory without modifying it. */
async function digestTree(root: string): Promise<readonly TreeDigestEntry[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: TreeDigestEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = join(entry.parentPath, entry.name);
    const bytes = await readFile(fullPath);
    files.push({
      path: relative(root, fullPath),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/** Searches every regular file in a directory tree for forbidden raw byte needles. */
async function treeContainsBytes(root: string, needle: string): Promise<string[]> {
  const needleBuf = Buffer.from(needle, 'utf8');
  const hits: string[] = [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = join(entry.parentPath, entry.name);
    const bytes = await readFile(fullPath);
    if (bytes.includes(needleBuf)) hits.push(relative(root, fullPath));
  }
  return hits;
}

/** Runs git with isolated config inside a bare repository. */
function gitExec(repoDir: string, args: readonly string[], input?: string): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.logAllRefUpdates=false',
      '-c',
      'commit.gpgSign=false',
      `--git-dir=${repoDir}`,
      ...args,
    ],
    {
      encoding: 'utf8',
      input,
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'OpenKit',
        GIT_AUTHOR_EMAIL: 'openkit',
        GIT_AUTHOR_DATE: '2026-12-20T00:00:00Z',
        GIT_COMMITTER_NAME: 'OpenKit',
        GIT_COMMITTER_EMAIL: 'openkit',
        GIT_COMMITTER_DATE: '2026-12-20T00:00:00Z',
      },
    }
  ).trim();
}

/** Creates a genuine v0.2.0-rc.7 SHA-1 + files bare Git notebook with OKF 0.2 pages. */
function createRc7Sha1Notebook(input: {
  readonly notebookParentDir: string;
  readonly ownerScope:
    | { readonly kind: 'workspace'; readonly workspaceId: string }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'server' };
  readonly actorId: string;
  readonly requestId: string;
  readonly pages: Readonly<Record<string, string>>;
}): { readonly commitSha1: string; readonly inputDigest: string; readonly schemaDigest: string } {
  const repoDir = join(input.notebookParentDir, 'notebook.git');
  const schemaDir = join(input.notebookParentDir, 'schema');
  if (existsSync(repoDir)) {
    execFileSync('rm', ['-rf', repoDir]);
  }
  mkdirSync(schemaDir, { recursive: true });
  writeFileSync(join(schemaDir, 'scope-schema.yaml'), RC7_SCHEMA_V1_TEXT, 'utf8');
  execFileSync(
    'git',
    [
      'init',
      '--bare',
      '--object-format=sha1',
      '--ref-format=files',
      '--initial-branch=published',
      repoDir,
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

  const pageBlobs: string[] = [];
  const allPages: Record<string, string> = {
    'index.md': '---\nokf_version: "0.2"\n---\n# Notebook\n',
    ...input.pages,
  };
  for (const [name, content] of Object.entries(allPages)) {
    const oid = gitExec(repoDir, ['hash-object', '-w', '--stdin'], content);
    pageBlobs.push(`100644 blob ${oid}\t${name}\0`);
  }
  const pagesTree = gitExec(repoDir, ['mktree', '-z'], pageBlobs.join(''));
  const rootTree = gitExec(repoDir, ['mktree', '-z'], `040000 tree ${pagesTree}\tpages\0`);

  const inputDigest = `sha256:${sha256Hex(JSON.stringify(allPages))}`;
  const commitMessage = `${JSON.stringify({
    schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
    summary: 'Seed rc.7 notebook revision.',
    changeRequest: { requestId: input.requestId, inputDigest },
    producer: { kind: 'user', id: input.actorId },
    authority: { kind: 'direct', instructionReference: `seed:${input.requestId}` },
    sourceReferences: [],
  })}\n`;
  const commitSha1 = gitExec(repoDir, ['commit-tree', rootTree, '-F', '-'], commitMessage);
  gitExec(repoDir, ['update-ref', 'refs/heads/published', commitSha1]);
  return {
    commitSha1,
    inputDigest,
    schemaDigest: `sha256:${sha256Hex(RC7_SCHEMA_V1_TEXT)}`,
  };
}

/** Formats an rc.7 OKF 0.2 Knowledge page. */
function rc7Okf02Page(input: {
  readonly title: string;
  readonly ownerScope:
    | { readonly kind: 'workspace'; readonly workspaceId: string }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'server' };
  readonly body: string;
  readonly sensitivity?: string;
}): string {
  const scopeYaml =
    input.ownerScope.kind === 'workspace'
      ? `  kind: workspace\n  workspaceId: ${JSON.stringify(input.ownerScope.workspaceId)}`
      : input.ownerScope.kind === 'user'
        ? `  kind: user\n  userId: ${JSON.stringify(input.ownerScope.userId)}`
        : '  kind: server';
  return [
    '---',
    'okf_version: "0.2"',
    'type: KnowledgePage',
    `title: ${JSON.stringify(input.title)}`,
    'schema_version: "openkit-scope-knowledge-schema-v1"',
    'openkit_status: "active"',
    'scope:',
    scopeYaml,
    'required_features:',
    '  - "openkit.knowledge-owner-scope.v1"',
    '  - "openkit.knowledge-git-notebook.v1"',
    'source_refs: []',
    'review_state: "user-authored"',
    `sensitivity: ${JSON.stringify(input.sensitivity ?? 'internal')}`,
    'freshness: "current"',
    'created_at: "2026-12-20T00:00:00.000Z"',
    'updated_at: "2026-12-20T00:00:00.000Z"',
    '---',
    input.body,
    '',
  ].join('\n');
}

/** Replaces the __drizzle_migrations table with exact v0.2.0-rc.7 timestamps. */
function setRc7Journal(sqlite: Database.Database, timestamps: readonly number[]): void {
  sqlite.exec('DELETE FROM __drizzle_migrations');
  const insert = sqlite.prepare(
    'INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)'
  );
  for (const when of timestamps) {
    insert.run(sha256Hex(`rc7-${when}`), when);
  }
}

/** Drops post-rc.7 columns and scope-owner triggers so the DB matches exact rc.7 schema. */
function dropAuditDelegatedBy(sqlite: Database.Database): void {
  const triggerRows = sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE '%_owner_insert' OR name LIKE '%_owner_update' OR name LIKE '%_owner_id_immutable')`
    )
    .all() as Array<{ name: string }>;
  for (const row of triggerRows) {
    sqlite.exec(`DROP TRIGGER IF EXISTS "${row.name}"`);
  }
  const cols = sqlite.pragma('table_info(audit_events)') as Array<{ name: string }>;
  if (!cols.some((col) => col.name === 'delegated_by_json')) return;
  sqlite.pragma('foreign_keys = OFF');
  sqlite.exec('ALTER TABLE audit_events DROP COLUMN delegated_by_json');
  sqlite.pragma('foreign_keys = ON');
}

describe('offline rc.7 -> v0.2.0 Data Root conversion (a1-format-conversion-1224)', () => {
  let rc7SourceRoot: string;
  let workspaceId: string;
  let threadId: string;
  let vaultReferenceId: string;
  let ownerUserId: string;
  let memberUserId: string;
  let openForgetRequestId: string;
  let finishedForgetRequestId: string;
  let team: Awaited<ReturnType<typeof seedTeam>>;

  beforeAll(async () => {
    team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    workspaceId = team.workspaceId;
    ownerUserId = team.owner.userId;
    memberUserId = team.member.userId;

    // Seed real retained Threads, Artifacts, and Vault references using live Core.
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    try {
      const createdThread = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Retained migration thread', visibility: 'workspace' },
          team.owner.session
        )
      );
      threadId = createdThread.id as string;

      // Seed a workspace Vault reference via public API.
      const createdSecret = ok(
        await core.call(
          'vault.secret-create',
          {
            workspaceId,
            secretKind: 'api-key',
            material: 'rc7-placeholder-secret-value',
          },
          team.administrator.session
        )
      );
      vaultReferenceId = createdSecret.referenceId as string;

      // Initialize owner's user.sqlite and users/<owner>/config/user.jsonc via memory.create, then downgrade to rc.7 below.
      ok(
        await core.call(
          'memory.create',
          {
            baseRevision: null,
            pageId: 'seed-temp',
            summary: 'Seed user memory config',
            content: [
              '---',
              'type: KnowledgePage',
              'title: "Seed Temp"',
              'status: stable',
              'sources: []',
              `generated:\n  by: "human:${ownerUserId}"\n  at: "2026-12-20T00:00:00.000Z"`,
              'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
              `x-openkit-scope:\n  kind: user\n  userId: ${JSON.stringify(ownerUserId)}`,
              'x-openkit-required-features:\n  - "openkit.knowledge-owner-scope.v1"\n  - "openkit.knowledge-git-notebook.v1"',
              'x-openkit-review-state: "user-authored"',
              'x-openkit-sensitivity: "confidential"',
              'x-openkit-freshness: "evergreen"',
              '---',
              'Temporary seed.',
              '',
            ].join('\n'),
          },
          team.owner.session
        )
      );
    } finally {
      await core.stop();
    }

    // Downgrade a clean copy of the Data Root into a faithful v0.2.0-rc.7 Data Root.
    rc7SourceRoot = await copyRoot(team.dataRoot);

    // 1. Create SHA-1 + files OKF 0.2 notebooks for Workspace, Owner Memory, and Server Knowledge.
    const wsKbId = allocateEntityId('kb');
    const wsReqId = randomUUID();
    const wsNotebook = createRc7Sha1Notebook({
      notebookParentDir: join(rc7SourceRoot, 'workspaces', workspaceId, 'knowledge'),
      ownerScope: { kind: 'workspace', workspaceId },
      actorId: ownerUserId,
      requestId: wsReqId,
      pages: {
        'architecture-guide.md': rc7Okf02Page({
          title: 'Architecture Guide',
          ownerScope: { kind: 'workspace', workspaceId },
          body: '# Architecture Guide\n\nRetained workspace knowledge from rc.7.',
        }),
      },
    });

    const ownerUserDbPeek = new Database(userDbPath(rc7SourceRoot, ownerUserId), {
      readonly: true,
    });
    let userKbId: string;
    try {
      const headRow = ownerUserDbPeek
        .prepare('SELECT knowledge_base_id FROM notebook_heads LIMIT 1')
        .get() as { knowledge_base_id: string };
      userKbId = headRow.knowledge_base_id;
    } finally {
      ownerUserDbPeek.close();
    }
    const userReqId = randomUUID();
    const userNotebook = createRc7Sha1Notebook({
      notebookParentDir: join(rc7SourceRoot, 'users', ownerUserId, 'memory'),
      ownerScope: { kind: 'user', userId: ownerUserId },
      actorId: ownerUserId,
      requestId: userReqId,
      pages: {
        'working-preferences.md': rc7Okf02Page({
          title: 'Working Preferences',
          ownerScope: { kind: 'user', userId: ownerUserId },
          body: '# Working Preferences\n\nPrefer short summaries.',
          sensitivity: 'confidential',
        }),
      },
    });

    // Write a real rc.7 on-disk forgotten-memory suppression observation JSONL for Owner.
    const suppressedPageId = 'forgotten-before-upgrade';
    const suppressionReqId = randomUUID();
    const suppressionPayload = {
      pageId: suppressedPageId,
      lastRevision: userNotebook.commitSha1,
      digest: `sha256:${sha256Hex('old-forgotten-page-bytes')}`,
      sourceFingerprints: [] as string[],
      actorId: ownerUserId,
    };
    const suppressionEnvelope = {
      id: suppressionReqId,
      kind: 'user-memory-suppression',
      schemaVersion: 1,
      requiredFeatures: ['openkit.user-memory-suppression.v1'],
      createdAt: '2026-12-20T01:00:00.000Z',
      updatedAt: '2026-12-20T01:00:00.000Z',
      contentDigest: `sha256:${sha256Hex(JSON.stringify(suppressionPayload))}`,
      lineage: {
        userId: ownerUserId,
        knowledgeId: suppressedPageId,
        requestId: suppressionReqId,
      },
      payload: suppressionPayload,
    };
    const obsDir = join(rc7SourceRoot, 'users', ownerUserId, 'memory', 'observations');
    await mkdir(obsDir, { recursive: true });
    await writeFile(
      join(obsDir, '202612.jsonl'),
      `${JSON.stringify(suppressionEnvelope)}\n`,
      'utf8'
    );

    const srvKbId = allocateEntityId('kb');
    const srvReqId = randomUUID();
    const srvNotebook = createRc7Sha1Notebook({
      notebookParentDir: join(rc7SourceRoot, 'server', 'knowledge'),
      ownerScope: { kind: 'server' },
      actorId: team.administrator.userId,
      requestId: srvReqId,
      pages: {
        'deployment-handbook.md': rc7Okf02Page({
          title: 'Deployment Handbook',
          ownerScope: { kind: 'server' },
          body: '# Deployment Handbook\n\nRetained server knowledge from rc.7.',
        }),
      },
    });

    // 2. Downgrade Core DB to exact rc.7 schema & journal, adding server_knowledge_heads + admit audit.
    const coreDb = new Database(coreDbPath(rc7SourceRoot));
    try {
      dropAuditDelegatedBy(coreDb);
      coreDb.exec(`
        CREATE TABLE server_knowledge_heads (
          knowledge_base_id text PRIMARY KEY NOT NULL,
          notebook_commit text NOT NULL,
          scope_schema_digest text NOT NULL,
          schema_version integer DEFAULT 1 NOT NULL,
          created_at text NOT NULL,
          updated_at text NOT NULL
        );
        CREATE TABLE server_knowledge_proposals (
          proposal_id text PRIMARY KEY NOT NULL,
          proposal_digest text NOT NULL,
          record_json text NOT NULL,
          reviews_json text NOT NULL,
          schema_version integer DEFAULT 1 NOT NULL,
          created_at text NOT NULL,
          updated_at text NOT NULL
        );
      `);
      coreDb
        .prepare(
          `INSERT INTO server_knowledge_heads (knowledge_base_id, notebook_commit, scope_schema_digest, schema_version, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`
        )
        .run(
          srvKbId,
          srvNotebook.commitSha1,
          srvNotebook.schemaDigest,
          '2026-12-20T00:00:00.000Z',
          '2026-12-20T00:00:00.000Z'
        );
      coreDb
        .prepare(
          `INSERT INTO audit_events (
             audit_event_id, workspace_id, category, action, resource, outcome, severity, summary,
             created_at, occurred_at, request_id, actor_json, notebook_admission_json, schema_version
           ) VALUES (?, NULL, 'knowledge', 'knowledge.notebook.admit', ?, 'succeeded', 'info', 'Admitted server notebook.', ?, ?, ?, ?, ?, 1)`
        )
        .run(
          deriveEntityId('aud', ['server-seed', srvReqId]),
          `knowledge-notebook:${srvNotebook.commitSha1}`,
          '2026-12-20T00:00:00.000Z',
          '2026-12-20T00:00:00.000Z',
          srvReqId,
          JSON.stringify({ kind: 'user', id: team.administrator.userId }),
          JSON.stringify({
            ownerScope: { kind: 'server' },
            requestId: srvReqId,
            inputDigest: srvNotebook.inputDigest,
            baseRevision: null,
            candidateRevision: srvNotebook.commitSha1,
            producer: { kind: 'user', id: team.administrator.userId },
            authority: { kind: 'direct', instructionReference: `seed:${srvReqId}` },
            sourceReferences: [],
          })
        );
      setRc7Journal(coreDb, RC7_CORE_TIMESTAMPS);
      coreDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      coreDb.close();
    }

    // 3. Downgrade User DBs to exact rc.7 schema & journal.
    for (const userId of [
      team.administrator.userId,
      ownerUserId,
      memberUserId,
      team.outsider.userId,
    ]) {
      const uPath = userDbPath(rc7SourceRoot, userId);
      if (!existsSync(uPath)) continue;
      const uDb = new Database(uPath);
      try {
        dropAuditDelegatedBy(uDb);
        uDb.exec(`
          DROP TABLE IF EXISTS notebook_suppressions;
          DROP TABLE IF EXISTS notebook_decisions;
          DROP TABLE IF EXISTS notebook_proposals;
          DROP TABLE IF EXISTS notebook_heads;
          CREATE TABLE user_memory_heads (
            user_id text PRIMARY KEY NOT NULL,
            knowledge_base_id text NOT NULL,
            notebook_commit text NOT NULL,
            schema_version integer DEFAULT 1 NOT NULL,
            created_at text NOT NULL,
            updated_at text NOT NULL
          );
          CREATE TABLE user_memory_proposals (
            user_id text NOT NULL,
            proposal_id text NOT NULL,
            proposal_digest text NOT NULL,
            base_revision text NOT NULL,
            candidate_revision text NOT NULL,
            content_digest text NOT NULL,
            record_json text NOT NULL,
            reviews_json text NOT NULL,
            schema_version integer DEFAULT 1 NOT NULL,
            created_at text NOT NULL,
            updated_at text NOT NULL,
            PRIMARY KEY (user_id, proposal_id)
          );
        `);
        if (userId === ownerUserId) {
          uDb.exec(`DELETE FROM audit_events WHERE action = 'knowledge.notebook.admit'`);
          uDb
            .prepare(
              `INSERT INTO user_memory_heads (user_id, knowledge_base_id, notebook_commit, schema_version, created_at, updated_at)
               VALUES (?, ?, ?, 1, ?, ?)`
            )
            .run(
              ownerUserId,
              userKbId,
              userNotebook.commitSha1,
              '2026-12-20T00:00:00.000Z',
              '2026-12-20T00:00:00.000Z'
            );
          uDb
            .prepare(
              `INSERT INTO audit_events (
                 audit_event_id, workspace_id, category, action, resource, outcome, severity, summary,
                 created_at, occurred_at, request_id, actor_json, notebook_admission_json, schema_version
               ) VALUES (?, NULL, 'knowledge', 'knowledge.notebook.admit', ?, 'succeeded', 'info', 'Admitted user memory.', ?, ?, ?, ?, ?, 1)`
            )
            .run(
              deriveEntityId('aud', ['user-seed', userReqId]),
              `knowledge-notebook:${userNotebook.commitSha1}`,
              '2026-12-20T00:00:00.000Z',
              '2026-12-20T00:00:00.000Z',
              userReqId,
              JSON.stringify({ kind: 'user', id: ownerUserId }),
              JSON.stringify({
                ownerScope: { kind: 'user', userId: ownerUserId },
                requestId: userReqId,
                inputDigest: userNotebook.inputDigest,
                baseRevision: null,
                candidateRevision: userNotebook.commitSha1,
                producer: { kind: 'user', id: ownerUserId },
                authority: { kind: 'direct', instructionReference: `seed:${userReqId}` },
                sourceReferences: [],
              })
            );
        }
        setRc7Journal(uDb, RC7_USER_TIMESTAMPS);
        uDb.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        uDb.close();
      }
    }

    // 4. Downgrade all Workspace DBs to exact rc.7 schema & journal, and seed open + finished memory.forget requests.
    const wsDirs = await readdir(join(rc7SourceRoot, 'workspaces'));
    for (const wsId of wsDirs) {
      const wsDbFile = workspaceGenerationPath(join(rc7SourceRoot, 'workspaces', wsId), wsId, 1);
      if (!existsSync(wsDbFile)) continue;
      const wsDb = new Database(wsDbFile);
      try {
        dropAuditDelegatedBy(wsDb);
        wsDb.exec(`
          DROP TABLE IF EXISTS notebook_suppressions;
          DROP TABLE IF EXISTS notebook_decisions;
          DROP TABLE IF EXISTS notebook_proposals;
          DROP TABLE IF EXISTS notebook_heads;
          CREATE TABLE IF NOT EXISTS backend_workspace_handles (
            workspace_id text NOT NULL,
            handle_id text NOT NULL,
            PRIMARY KEY (workspace_id, handle_id)
          );
          CREATE TABLE knowledge_notebook_heads (
            workspace_id text NOT NULL,
            knowledge_base_id text NOT NULL,
            record_json text NOT NULL,
            PRIMARY KEY (workspace_id, knowledge_base_id)
          );
          CREATE TABLE knowledge_notebook_proposals (
            workspace_id text NOT NULL,
            knowledge_base_id text NOT NULL,
            proposal_id text NOT NULL,
            record_json text NOT NULL,
            reviews_json text NOT NULL,
            PRIMARY KEY (workspace_id, knowledge_base_id, proposal_id)
          );
        `);
        if (wsId === workspaceId) {
          wsDb
            .prepare(
              'INSERT INTO backend_workspace_handles (workspace_id, handle_id) VALUES (?, ?)'
            )
            .run(workspaceId, 'legacy_handle_001');
          const headRecordJson = JSON.stringify({
            schemaVersion: 1,
            requiredFeatures: [],
            workspaceId,
            knowledgeBaseId: wsKbId,
            notebookCommit: wsNotebook.commitSha1,
            schemaContent: {
              reference: {
                knowledgeBaseId: wsKbId,
                contentDigest: wsNotebook.schemaDigest,
                range: null,
                availability: 'available',
                locator: {
                  mount: 'workspace',
                  path: `knowledge/schema/sha256/${wsNotebook.schemaDigest.slice(7)}`,
                  ownerScope: { kind: 'workspace', workspaceId },
                },
              },
              byteLength: Buffer.byteLength(RC7_SCHEMA_V1_TEXT),
              mediaType: 'application/yaml',
            },
          });
          wsDb
            .prepare(
              'INSERT INTO knowledge_notebook_heads (workspace_id, knowledge_base_id, record_json) VALUES (?, ?, ?)'
            )
            .run(workspaceId, wsKbId, headRecordJson);
          wsDb
            .prepare(
              `INSERT INTO audit_events (
                 audit_event_id, workspace_id, category, action, resource, outcome, severity, summary,
                 created_at, occurred_at, request_id, actor_json, notebook_admission_json, schema_version
               ) VALUES (?, ?, 'knowledge', 'knowledge.notebook.admit', ?, 'succeeded', 'info', 'Admitted workspace notebook.', ?, ?, ?, ?, ?, 1)`
            )
            .run(
              deriveEntityId('aud', ['ws-seed', wsReqId]),
              workspaceId,
              `knowledge-notebook:${wsNotebook.commitSha1}`,
              '2026-12-20T00:00:00.000Z',
              '2026-12-20T00:00:00.000Z',
              wsReqId,
              JSON.stringify({ kind: 'user', id: ownerUserId }),
              JSON.stringify({
                ownerScope: { kind: 'workspace', workspaceId },
                requestId: wsReqId,
                inputDigest: wsNotebook.inputDigest,
                baseRevision: null,
                candidateRevision: wsNotebook.commitSha1,
                producer: { kind: 'user', id: ownerUserId },
                authority: { kind: 'direct', instructionReference: `seed:${wsReqId}` },
                sourceReferences: [],
              })
            );

          // Seed a Turn, product entries, and BOTH an open and a finished memory.forget pending_request!
          const turnId = allocateEntityId('tu');
          const openItemId = allocateEntityId('it');
          const finishedItemId = allocateEntityId('it');
          openForgetRequestId = randomUUID();
          finishedForgetRequestId = randomUUID();
          const turnTime = '2026-12-20T02:00:00.000Z';

          wsDb
            .prepare(
              `INSERT INTO control_turns (id, thread_id, status, admission_order, thread_read_order, schema_version, revision, record_json)
               VALUES (?, ?, 'Completed', 1, 1, 1, 1, ?)`
            )
            .run(
              turnId,
              threadId,
              JSON.stringify(
                writeRetainedV1({
                  id: turnId,
                  threadId,
                  owner: { kind: 'workspace', workspaceId },
                  triggerActor: { kind: 'user', id: ownerUserId },
                  error: null,
                  configVersion: null,
                  createdAt: turnTime,
                  updatedAt: turnTime,
                  startedAt: turnTime,
                  completedAt: turnTime,
                  durationMs: 1,
                })
              )
            );

          for (const [itemId, reqId, seq] of [
            [openItemId, openForgetRequestId, 1],
            [finishedItemId, finishedForgetRequestId, 2],
          ] as const) {
            const itemObj = {
              id: itemId,
              owner: { kind: 'workspace', workspaceId },
              threadId,
              turnId,
              status: 'completed',
              createdAt: turnTime,
              completedAt: turnTime,
              type: 'approval-request',
              approvalRequestId: reqId,
              title: `Forget memory page ${FORGOTTEN_PAGE_NAME_SENTINEL}`,
              description: `Remove ${FORGOTTEN_PAGE_NAME_SENTINEL} containing ${FORGOTTEN_TEXT_SENTINEL}`,
              kind: 'destructive-action',
            };
            const itemBody = JSON.stringify(writeRetainedV1(itemObj));
            wsDb
              .prepare(
                `INSERT INTO control_product_entries (
                   kind, turn_id, sequence, id, revision, is_current,
                   turn_admission_order, item_order,
                   schema_version, content_json, identity_json, read_metadata_json
                 ) VALUES ('item', ?, ?, ?, 1, 1, 1, ?, 1, ?, ?, '{}')`
              )
              .run(
                turnId,
                seq,
                itemId,
                seq,
                JSON.stringify({
                  reference: {
                    representation: 'inline',
                    body: itemBody,
                    contentDigest: `sha256:${sha256Hex(Buffer.from(itemBody, 'utf8'))}`,
                    ownerScope: { kind: 'workspace', workspaceId },
                  },
                  byteLength: Buffer.byteLength(itemBody, 'utf8'),
                  mediaType: 'application/json',
                }),
                JSON.stringify({
                  id: itemId,
                  owner: { kind: 'workspace', workspaceId },
                  threadId,
                  turnId,
                  type: 'approval-request',
                  status: 'completed',
                  createdAt: turnTime,
                  completedAt: turnTime,
                })
              );

            // Also seed an item-completed stream event wrapping the approval-request item to prove events are scrubbed too.
            const eventSeq = seq;
            const eventId = `${turnId}:${eventSeq}`;
            const eventBody = JSON.stringify(
              writeRetainedV1({
                protocolVersion: PROTOCOL_VERSION,
                event: 'item.completed',
                sequence: eventSeq,
                requestId: null,
                timestamp: turnTime,
                workspaceId,
                threadId,
                turnId,
                data: {
                  type: 'item-completed',
                  item: itemObj,
                },
              })
            );
            wsDb
              .prepare(
                `INSERT INTO control_product_entries (
                   kind, turn_id, sequence, id, revision, is_current,
                   turn_admission_order, item_order,
                   schema_version, content_json, identity_json, read_metadata_json
                 ) VALUES ('event', ?, ?, ?, 1, 1, 1, 0, 1, ?, ?, ?)`
              )
              .run(
                turnId,
                eventSeq,
                eventId,
                JSON.stringify({
                  reference: {
                    representation: 'inline',
                    body: eventBody,
                    contentDigest: `sha256:${sha256Hex(Buffer.from(eventBody, 'utf8'))}`,
                    ownerScope: { kind: 'workspace', workspaceId },
                  },
                  byteLength: Buffer.byteLength(eventBody, 'utf8'),
                  mediaType: 'application/json',
                }),
                JSON.stringify({
                  id: eventId,
                  workspaceId,
                  threadId,
                  turnId,
                  type: 'item-completed',
                }),
                JSON.stringify({ timestamp: turnTime })
              );
          }

          const buildForgetIntent = (reqId: string) =>
            JSON.stringify({
              operation: 'memory.forget',
              requestId: reqId,
              ownerScope: { kind: 'user', userId: ownerUserId },
              pageId: FORGOTTEN_PAGE_NAME_SENTINEL,
              notebookRevision: userNotebook.commitSha1,
              digest: `sha256:${sha256Hex(FORGOTTEN_TEXT_SENTINEL)}`,
              content: FORGOTTEN_TEXT_SENTINEL,
              sourceFingerprints: [],
              disclosure: RC7_RETENTION,
            });

          // Open memory.forget request (state = 'pending')
          wsDb
            .prepare(
              `INSERT INTO pending_requests (
                request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                kind, requester_kind, responsible_user_id, state,
                governed_intent_json, approval_kind, title, description,
                claim, delivery, created_at, updated_at, schema_version
              ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', ?, 'destructive-action', ?, ?, 'unclaimed', 'undelivered', ?, ?, 1)`
            )
            .run(
              openForgetRequestId,
              workspaceId,
              threadId,
              turnId,
              openItemId,
              ownerUserId,
              buildForgetIntent(openForgetRequestId),
              `Forget ${FORGOTTEN_PAGE_NAME_SENTINEL}`,
              `Forgotten preview: ${FORGOTTEN_TEXT_SENTINEL}`,
              '2026-12-20T02:00:01.000Z',
              '2026-12-20T02:00:01.000Z'
            );

          // Finished memory.forget request (state = 'resolved', resolution = 'granted')
          wsDb
            .prepare(
              `INSERT INTO pending_requests (
                request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                kind, requester_kind, responsible_user_id, state, resolution,
                deciding_actor_kind, deciding_actor_id, decided_at,
                governed_intent_json, approval_kind, title, description,
                claim, disposition, delivery, created_at, updated_at, schema_version
              ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'resolved', 'granted', 'user', ?, ?, ?, 'destructive-action', ?, ?, 'finished', 'approved-executed', 'delivered', ?, ?, 1)`
            )
            .run(
              finishedForgetRequestId,
              workspaceId,
              threadId,
              turnId,
              finishedItemId,
              ownerUserId,
              ownerUserId,
              '2026-12-20T02:01:00.000Z',
              buildForgetIntent(finishedForgetRequestId),
              `Forget ${FORGOTTEN_PAGE_NAME_SENTINEL}`,
              `Forgotten preview: ${FORGOTTEN_TEXT_SENTINEL}`,
              '2026-12-20T02:00:02.000Z',
              '2026-12-20T02:01:00.000Z'
            );
        }
        setRc7Journal(wsDb, RC7_WORKSPACE_TIMESTAMPS);
        wsDb.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        wsDb.close();
      }
    }

    // Seed an open notification_attention row in Core for the open memory.forget request.
    const coreDb2 = new Database(coreDbPath(rc7SourceRoot));
    try {
      coreDb2
        .prepare(
          `INSERT INTO notification_attention (id, workspace_id, thread_id, source_kind, request_id, recipient_user_id, created_at)
           VALUES (?, ?, ?, 'approval-request', ?, ?, ?)`
        )
        .run(
          `ntf_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
          workspaceId,
          threadId,
          openForgetRequestId,
          ownerUserId,
          '2026-12-20T02:00:01.000Z'
        );
      coreDb2.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      coreDb2.close();
    }

    // Seed a pre-reset Workspace backup directory and a rebuildable indexes directory.
    await mkdir(join(rc7SourceRoot, 'server', 'backups', 'workspaces', workspaceId, 'bk_old'), {
      recursive: true,
    });
    await writeFile(
      join(
        rc7SourceRoot,
        'server',
        'backups',
        'workspaces',
        workspaceId,
        'bk_old',
        'manifest.json'
      ),
      '{}',
      'utf8'
    );
    await mkdir(join(rc7SourceRoot, 'workspaces', workspaceId, 'indexes'), { recursive: true });
    await writeFile(
      join(rc7SourceRoot, 'workspaces', workspaceId, 'indexes', 'stale.idx'),
      'stale',
      'utf8'
    );
  });

  afterAll(async () => {
    await disposeCores();
  });

  it('refuses an unconverted rc.7 Data Root in current Core before writing anything and says what to do (Standard 3)', async () => {
    const unconvertedCopy = await copyRoot(rc7SourceRoot);
    const before = await digestTree(unconvertedCopy);

    let bootError = '';
    try {
      const core = await startCore({ dataRoot: unconvertedCopy, mode: 'server' });
      await core.stop();
    } catch (error) {
      bootError = error instanceof Error ? error.message : String(error);
    }

    expect(bootError).toMatch(/Unsupported Core baseline|fresh v0\.2\.0 installation is required/i);
    // Core must not modify any file in the unconverted rc.7 Data Root before refusing.
    expect(await digestTree(unconvertedCopy)).toEqual(before);
  });

  it('converts a complete rc.7 Data Root cleanly, starts real Core, reads back all records via public API, ends & scrubs memory.forget requests for all callers, and produces a clean new backup (Standards 2, 3, 5)', async () => {
    const sourceCopy = await copyRoot(rc7SourceRoot);
    const beforeSource = await digestTree(sourceCopy);
    const targetDir = join(await fixtureRoot(), 'converted-v020');

    const report: ConvertRc7DataRootReport = convertRc7DataRoot({
      sourceDir: sourceCopy,
      targetDir,
    });

    // Source is completely untouched byte-for-byte.
    expect(await digestTree(sourceCopy)).toEqual(beforeSource);

    // Content-free report counts everything accurately and leaks zero personal content.
    expect(report.dryRun).toBe(false);
    expect(report.verified).toBe(true);
    expect(report.ownerScopeViolationsChecked).toBe(0);
    expect(report.databases.core).toBe(1);
    expect(report.databases.serverKnowledge).toBe(1);
    expect(report.databases.workspaces).toBeGreaterThanOrEqual(1);
    expect(report.notebooks.converted).toBe(3);
    expect(report.notebooks.suppressionsMigrated).toBe(1);
    expect(report.omittedTables.backend_workspace_handles).toBe(1);
    expect(report.omittedOldBackups).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(targetDir, 'server', 'backups'))).toBe(false);
    expect(report.omittedRebuildableIndexes).toBeGreaterThanOrEqual(1);
    expect(report.memoryForgetRequests.openEnded).toBe(1);
    expect(report.memoryForgetRequests.finishedScrubbed).toBe(1);
    expect(report.memoryForgetRequests.contentRemoved).toBe(2);
    expect(report.memoryForgetRequests.pageIdScrubbed).toBe(2);
    expect(report.memoryForgetRequests.notificationsClosed).toBe(1);
    expect(report.memoryForgetRequests.remainingViolations).toBe(0);

    const reportJson = JSON.stringify(report);
    expect(reportJson).not.toContain(FORGOTTEN_TEXT_SENTINEL);
    expect(reportJson).not.toContain(FORGOTTEN_PAGE_NAME_SENTINEL);
    expect(reportJson).not.toContain('Architecture Guide');
    expect(reportJson).not.toContain('Working Preferences');

    // Zero forgotten text or personal Memory page name anywhere in the converted Data Root.
    expect(await treeContainsBytes(targetDir, FORGOTTEN_TEXT_SENTINEL)).toEqual([]);
    expect(await treeContainsBytes(targetDir, FORGOTTEN_PAGE_NAME_SENTINEL)).toEqual([]);

    // Start real current Core on the converted Data Root and read back via public operations!
    const core = await startCore({ dataRoot: targetDir, mode: 'server', identified: true });
    try {
      const owner = await openSession(core, 'owner', 'sign-in');
      const member = await openSession(core, 'member', 'sign-in');
      const admin = await openSession(core, 'administrator', 'sign-in');

      // Threads readback.
      const threadList = ok(await core.call('thread.list', { workspaceId }, owner.session));
      expect(JSON.stringify(threadList)).toContain(threadId);

      // Workspace Knowledge readback (upgraded OKF 0.3 + SHA-256 + in-tree schema v2).
      const wsKnowledge = ok(
        await core.call('knowledge.notebook.list', { workspaceId }, owner.session)
      );
      expect(JSON.stringify(wsKnowledge)).toContain('architecture-guide');
      const wsHistory = ok(
        await core.call('knowledge.notebook.history', { workspaceId }, owner.session)
      );
      expect(wsHistory.revisions.length).toBeGreaterThanOrEqual(1);

      // User Memory readback + migrated suppression from rc.7 observations JSONL.
      const memList = ok(await core.call('memory.list', {}, owner.session));
      expect(JSON.stringify(memList)).toContain('working-preferences');
      expect(JSON.stringify(memList)).not.toContain('forgotten-before-upgrade');
      const memPage = ok(
        await core.call('memory.read', { pageId: 'working-preferences' }, owner.session)
      );
      expect(JSON.stringify(memPage)).toContain('Prefer short summaries.');

      // Server Knowledge readback (moved cleanly to server/knowledge/knowledge.sqlite).
      const srvMasks = ok(await core.call('knowledge.server.masks', {}, admin.session));
      expect(srvMasks.masks).toEqual([]);

      // Vault references, Permission decisions, Artifacts, & Audit readback.
      const vaultRefs = ok(await core.call('vault.reference-list', { workspaceId }, owner.session));
      expect(JSON.stringify(vaultRefs)).toContain(vaultReferenceId);
      const decisions = ok(
        await core.call('permission.workspace-list', { workspaceId }, owner.session)
      );
      expect(Array.isArray(decisions.permissionDecisions)).toBe(true);
      const artifacts = ok(await core.call('artifact.list', { workspaceId }, owner.session));
      expect(Array.isArray(artifacts.items)).toBe(true);
      const auditList = ok(await core.call('audit.workspace-list', { workspaceId }, owner.session));
      expect(Array.isArray(auditList.auditEvents)).toBe(true);

      // Standard #5: Read back both open (now ended) and finished memory.forget requests
      // by the Memory owner, by another Workspace member, AND by the deployment administrator!
      for (const [role, caller] of [
        ['owner', owner],
        ['member', member],
        ['admin', admin],
      ] as const) {
        const dashboard = ok(
          await core.call('thread.dashboard', { workspaceId, threadId }, caller.session)
        );
        const dashboardJson = JSON.stringify(dashboard);
        expect(dashboardJson).not.toContain(FORGOTTEN_TEXT_SENTINEL);
        expect(dashboardJson).not.toContain(FORGOTTEN_PAGE_NAME_SENTINEL);

        if (role === 'owner' || role === 'admin') {
          const openReq = (dashboard.pendingRequests as Array<Record<string, unknown>>).find(
            (entry) => entry.requestId === openForgetRequestId
          );
          const finishedReq = (dashboard.pendingRequests as Array<Record<string, unknown>>).find(
            (entry) => entry.requestId === finishedForgetRequestId
          );
          expect(openReq).toBeDefined();
          expect(openReq?.state).toBe('ended');
          expect(openReq?.ending).toBe('invalidated');
          expect(openReq?.canRespond).toBe(false);
          expect(finishedReq).toBeDefined();
          expect(finishedReq?.state).toBe('resolved');
        }

        const timeline = ok(
          await core.call('thread.timeline', { workspaceId, threadId }, caller.session)
        );
        const timelineJson = JSON.stringify(timeline);
        expect(timelineJson).not.toContain(FORGOTTEN_TEXT_SENTINEL);
        expect(timelineJson).not.toContain(FORGOTTEN_PAGE_NAME_SENTINEL);
        expect(timelineJson).toContain('Forget a personal Memory page');
      }

      // Confirming the ended memory.forget request must be refused.
      const lateConfirm = await core.call(
        'approval.respond',
        { workspaceId, requestId: openForgetRequestId, decision: 'granted' },
        owner.session
      );
      expect(lateConfirm.status).toBeGreaterThanOrEqual(400);
      expect(lateConfirm.status).toBeLessThan(500);

      // Take and verify a brand-new v0.2.0 deployment backup on the converted Data Root!
      const { backupId } = ok(await core.call('backup.create', {}, admin.session));
      ok(await core.call('backup.verify', { backupId }, admin.session));
      const newBackupDir = join(`${targetDir}.backups`, backupId);
      expect(await treeContainsBytes(newBackupDir, FORGOTTEN_TEXT_SENTINEL)).toEqual([]);
      expect(await treeContainsBytes(newBackupDir, FORGOTTEN_PAGE_NAME_SENTINEL)).toEqual([]);
    } finally {
      await core.stop();
    }
  });

  it('fails closed before writing on corrupt DB or owner-scope violation, and restarts safely after an interrupted staging directory (Standard 2)', async () => {
    // 1. Corrupt source database -> refuses before creating targetDir.
    const corruptSource = await copyRoot(rc7SourceRoot);
    await writeFile(coreDbPath(corruptSource), 'not-a-sqlite-file', 'utf8');
    const corruptTarget = join(await fixtureRoot(), 'corrupt-target');
    expect(() =>
      convertRc7DataRoot({ sourceDir: corruptSource, targetDir: corruptTarget })
    ).toThrow(/integrity|corrupt|could not read/i);
    expect(existsSync(corruptTarget)).toBe(false);

    // 2. Owner-scope violation in source DB -> stops with count before writing anything.
    const foreignOwnerSource = await copyRoot(rc7SourceRoot);
    const foreignCore = new Database(coreDbPath(foreignOwnerSource));
    try {
      foreignCore
        .prepare(
          `INSERT INTO permission_decisions (
             decision_id, owner_scope, workspace_id, policy_engine_version, policy_snapshot_id,
             subject_summary_json, action, resource_summary_json, context_summary_json,
             result, reason_code, enforcement_point, created_at, schema_version
           ) VALUES (?, 'workspace', ?, '1', 'snap_1', '{}', 'thread.read', '{}', '{}', 'allow', 'ok', 'api', ?, 1)`
        )
        .run('pd_foreign_001', workspaceId, '2026-12-20T00:00:00.000Z');
      foreignCore.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      foreignCore.close();
    }
    const foreignTarget = join(await fixtureRoot(), 'foreign-owner-target');
    expect(() =>
      convertRc7DataRoot({ sourceDir: foreignOwnerSource, targetDir: foreignTarget })
    ).toThrow(/owner-scope preflight.*violation/i);
    expect(existsSync(foreignTarget)).toBe(false);

    // 3. Interrupted earlier run left <target>.converting -> restart cleans it up and succeeds cleanly!
    const restartSource = await copyRoot(rc7SourceRoot);
    const beforeRestart = await digestTree(restartSource);
    const restartTarget = join(await fixtureRoot(), 'restart-target');
    const leftoverStaging = `${restartTarget}.converting`;
    await mkdir(leftoverStaging, { recursive: true });
    await writeFile(join(leftoverStaging, 'partial.tmp'), 'leftover-from-crash', 'utf8');

    const report = convertRc7DataRoot({ sourceDir: restartSource, targetDir: restartTarget });
    expect(report.verified).toBe(true);
    expect(existsSync(leftoverStaging)).toBe(false);
    expect(existsSync(join(restartTarget, 'server', 'db', 'core.sqlite'))).toBe(true);
    expect(await digestTree(restartSource)).toEqual(beforeRestart);

    // 4. --dry-run via CLI validates the full conversion without publishing targetDir and prints a content-free report.
    const dryTarget = join(await fixtureRoot(), 'dry-run-target');
    const cliLines: string[] = [];
    const dryReport = runConvertRc7Cli(
      ['--source', restartSource, '--target', dryTarget, '--dry-run'],
      (line) => {
        cliLines.push(line);
      }
    );
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.verified).toBe(true);
    expect(existsSync(dryTarget)).toBe(false);
    expect(existsSync(`${dryTarget}.converting`)).toBe(false);
    const cliOutput = cliLines.join('');
    expect(cliOutput).not.toContain(FORGOTTEN_TEXT_SENTINEL);
    expect(cliOutput).not.toContain(FORGOTTEN_PAGE_NAME_SENTINEL);
    expect(await digestTree(restartSource)).toEqual(beforeRestart);

    // 5. Unsettled workspaces/.restore staging tree -> refuses before creating targetDir.
    const unsettledRestoreSource = await copyRoot(rc7SourceRoot);
    await mkdir(
      join(unsettledRestoreSource, 'workspaces', '.restore', workspaceId, '1', 'candidate'),
      {
        recursive: true,
      }
    );
    const unsettledTarget = join(await fixtureRoot(), 'unsettled-restore-target');
    expect(() =>
      convertRc7DataRoot({ sourceDir: unsettledRestoreSource, targetDir: unsettledTarget })
    ).toThrow(/unsettled Workspace restore/i);
    expect(existsSync(unsettledTarget)).toBe(false);
  });

  it.runIf(process.env.OPENKIT_RC7_SEALED_FIXTURE_TAR !== undefined)(
    'converts a temporary copy of the sealed rc.7 Data Root, proves unconverted refusal, starts real Core, reads back records without printing personal content, and verifies a new backup (Standard 3)',
    async () => {
      const tarPath = process.env.OPENKIT_RC7_SEALED_FIXTURE_TAR!;
      const hashFile = async (filePath: string) =>
        createHash('sha256')
          .update(await readFile(filePath))
          .digest('hex');

      const tarShaBefore = await hashFile(tarPath);
      expect(tarShaBefore).toBe(SEALED_EXPECTED_TAR_SHA256);

      const scratch = await mkdtemp(join(tmpdir(), 'openkit-sealed-rc7-proof-'));
      try {
        const extractedRoot = join(scratch, 'extracted');
        await mkdir(extractedRoot, { recursive: true });
        execFileSync('tar', ['-xf', tarPath, '-C', extractedRoot], { stdio: 'ignore' });
        // Unwrap single top-level directory if the archive wraps the Data Root.
        const topEntries = await readdir(extractedRoot);
        const sourceRoot =
          topEntries.length === 1 &&
          existsSync(join(extractedRoot, topEntries[0]!, 'server', 'db', 'core.sqlite'))
            ? join(extractedRoot, topEntries[0]!)
            : extractedRoot;

        // 1. Unconverted copy refused by current Core before writing anything.
        const unconvertedCopy = join(scratch, 'unconverted');
        execFileSync('cp', ['-a', sourceRoot, unconvertedCopy], { stdio: 'ignore' });
        const beforeUnconverted = await digestTree(unconvertedCopy);
        let refusalText = '';
        try {
          const core = await startCore({ dataRoot: unconvertedCopy, mode: 'server' });
          await core.stop();
        } catch (error) {
          refusalText = error instanceof Error ? error.message : String(error);
        }
        expect(refusalText).toMatch(
          /Unsupported Core baseline|fresh v0\.2\.0 installation is required/i
        );
        expect(await digestTree(unconvertedCopy)).toEqual(beforeUnconverted);

        // 2. Convert copy -> targetDir, verifying source untouched.
        const beforeSource = await digestTree(sourceRoot);
        const convertedDir = join(scratch, 'converted');
        const report = convertRc7DataRoot({ sourceDir: sourceRoot, targetDir: convertedDir });
        expect(report.verified).toBe(true);
        expect(report.ownerScopeViolationsChecked).toBe(0);
        expect(report.databases.core).toBe(1);
        expect(report.databases.workspaces).toBeGreaterThanOrEqual(1);
        expect(await digestTree(sourceRoot)).toEqual(beforeSource);

        // 3. Mint an ephemeral server-admin recovery token via the stopped-server operator CLI (never printed),
        // then start real Core in server mode with an ephemeral self-signed localhost TLS cert for any configured NanoHost listener.
        const users = (await runOpenKitOperatorCli(
          ['admin', 'recovery-users', '--data-root', convertedDir],
          { write: () => {} }
        )) as readonly AdminRecoveryUser[];
        expect(users.length).toBeGreaterThanOrEqual(1);
        const recoveryUserId = users[0]!.userId;
        const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
        const recoveryOutPath = join(scratch, 'recovery-token.json');
        await runOpenKitOperatorCli(
          [
            'admin',
            'recover-access',
            '--data-root',
            convertedDir,
            '--owner-user-id',
            recoveryUserId,
            '--expires-at',
            expiresAt,
            '--output',
            recoveryOutPath,
            '--confirm',
            `issue-server-admin-token:${recoveryUserId}:${expiresAt}`,
          ],
          { write: () => {} }
        );
        const recoveryEnvelope = JSON.parse(await readFile(recoveryOutPath, 'utf8')) as {
          token: string;
        };
        const adminCaller = { authorization: `Bearer ${recoveryEnvelope.token}` };

        // Rebind any configured NanoHost listener in the temporary test copy to an ephemeral free loopback port
        // so starting Core on the converted copy never collides with a live service already bound on this host.
        const serverConfigPath = join(convertedDir, 'config', 'server.jsonc');
        if (existsSync(serverConfigPath)) {
          const rawConfig = await readFile(serverConfigPath, 'utf8');
          const parsedConfig = parseJsonc(rawConfig) as {
            nanohost?: { bind?: { host?: unknown; port?: unknown } };
          } | null;
          if (parsedConfig?.nanohost?.bind) {
            const ephemeralNanoHostPort = await freePort();
            let updatedConfig = applyEdits(
              rawConfig,
              modify(rawConfig, ['nanohost', 'bind', 'host'], '127.0.0.1', {})
            );
            updatedConfig = applyEdits(
              updatedConfig,
              modify(updatedConfig, ['nanohost', 'bind', 'port'], ephemeralNanoHostPort, {})
            );
            await writeFile(serverConfigPath, updatedConfig, 'utf8');
          }
        }

        const tlsCertPath = join(scratch, 'nanohost-tls.crt');
        const tlsKeyPath = join(scratch, 'nanohost-tls.key');
        execFileSync(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'ec',
            '-pkeyopt',
            'ec_paramgen_curve:prime256v1',
            '-nodes',
            '-keyout',
            tlsKeyPath,
            '-out',
            tlsCertPath,
            '-subj',
            '/CN=localhost',
            '-days',
            '1',
          ],
          { stdio: 'ignore' }
        );
        const core = await startCore({
          dataRoot: convertedDir,
          mode: 'server',
          identified: true,
          env: {
            OPENKIT_TLS_CERT_FILE: tlsCertPath,
            OPENKIT_TLS_KEY_FILE: tlsKeyPath,
          },
        });
        try {
          const workspaces = ok(await core.call('workspace.list', {}, adminCaller));
          const items = workspaces.items as Array<{ workspace: { id: string } }>;
          expect(items.length).toBeGreaterThanOrEqual(1);
          for (const item of items) {
            const wsId = item.workspace.id;
            const threads = ok(await core.call('thread.list', { workspaceId: wsId }, adminCaller));
            expect(Array.isArray(threads.items)).toBe(true);
            const knowledge = ok(
              await core.call('knowledge.notebook.list', { workspaceId: wsId }, adminCaller)
            );
            expect(Array.isArray(knowledge.pages)).toBe(true);
            const artifacts = ok(
              await core.call('artifact.list', { workspaceId: wsId }, adminCaller)
            );
            expect(Array.isArray(artifacts.items)).toBe(true);
            const decisions = ok(
              await core.call('permission.workspace-list', { workspaceId: wsId }, adminCaller)
            );
            expect(Array.isArray(decisions.permissionDecisions)).toBe(true);
            const vaultReply = await core.call(
              'vault.reference-list',
              { workspaceId: wsId },
              adminCaller
            );
            // Sealed backup archives exclude external Vault keys; 423 vault_locked or 200 are both truthful readbacks.
            expect([200, 423]).toContain(vaultReply.status);
            if (vaultReply.status === 200) {
              expect(Array.isArray(vaultReply.body.items)).toBe(true);
            }
            const audit = ok(
              await core.call('audit.workspace-list', { workspaceId: wsId }, adminCaller)
            );
            expect(Array.isArray(audit.auditEvents)).toBe(true);
          }

          const serverAudit = ok(await core.call('audit.server-list', {}, adminCaller));
          expect(Array.isArray(serverAudit.auditEvents)).toBe(true);

          // Fresh deployment backup + verify on the converted Data Root.
          const { backupId } = ok(await core.call('backup.create', {}, adminCaller));
          ok(await core.call('backup.verify', { backupId }, adminCaller));
        } finally {
          await core.stop();
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }

      // Sealed source archive is byte-for-byte untouched.
      expect(await hashFile(tarPath)).toBe(SEALED_EXPECTED_TAR_SHA256);
    },
    180_000
  );
});
