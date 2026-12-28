// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { copyFileForCut, readCanonicalTextFileAsync, removePrivateTree } from '@openkit/storage';
import Database from 'better-sqlite3';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import ts from 'typescript6';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import type { RevisionScope } from '../config/index.js';
import { BootConfigError } from '../config/mode.js';
import { readAdmittedPolicyRevisionsOffMain } from '../policy/admitted-document.js';
import * as revisions from '../policy/policy-revision-sql.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  configuredCorePorts,
  copyRoot,
  disposeCores,
  fixtureRoot,
  freePort,
  joinWorkspace,
  ok,
  openSession,
  PASSWORD,
  type Person,
  removeMember,
  runRestoreCommand,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { DATA_ROOT_BACKUP_MANIFEST_FILE } from '../workspace/data-root-backup.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { runDataRootRestoreCli } from '../workspace/data-root-restore-cli.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, serverStoragePath, workspaceGenerationPath } from './fs-layout.js';
import { withPrivateReadOnlyDatabase, withReadOnlyTxInWorker } from './migrate.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';

const VAULT_REVIEW_NOTICE =
  'Vault withdrawals and rotations from readable owners are preserved. All Vault grants and shares have ended. Review restored settings with vault.restore-status and confirm them with vault.restore-confirm before use.';
const SRC_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_PASSWORD = PASSWORD;
const NEW_PASSWORD = 'openkit-rotated-password-456';

interface SeedFixture {
  readonly team: Awaited<ReturnType<typeof seedTeam>>;
  readonly backupRoot: string;
  readonly backupId: string;
  readonly afterBackupRoot: string;
  readonly deletedWorkspaceId: string;
  readonly deletedThreadId: string;
  readonly missingUserId: string;
  readonly revokedTokenSecret: string;
  readonly narrowedAdminTokenId: string;
  readonly narrowedAdminTokenSecret: string;
  readonly keptTokenSecret: string;
  readonly hostIdentityId: string;
  readonly hostTokenId: string;
  readonly pendingInvitationId: string;
  readonly vaultKeyPath: string;
  readonly unchangedVaultReferenceId: string;
}

let seeded: SeedFixture;

async function signInWithPassword(core: Core, email: string, password: string) {
  const response = await core.send('/api/auth/sign-in/email', {
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) {
    return { ok: false as const, status: response.status, body: await response.text() };
  }
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const json = (await response.json()) as { user: { id: string } };
  return { ok: true as const, status: response.status, userId: json.user.id, session: { cookie } };
}

async function changePassword(
  core: Core,
  person: Person,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  const response = await core.send('/api/auth/change-password', {
    headers: {
      'content-type': 'application/json',
      origin: WEB_ORIGIN,
      ...(person.session.cookie !== undefined ? { cookie: person.session.cookie } : {}),
    },
    body: JSON.stringify({
      currentPassword,
      newPassword,
      revokeOtherSessions: false,
    }),
  });
  expect(response.ok, `change-password failed: ${response.status} ${await response.text()}`).toBe(
    true
  );
}

const serverScope = { kind: 'server' } as const;

function policyDb(root: string, scope: RevisionScope) {
  if (scope.kind === 'server') return coreDbPath(root);
  const { workspaceId } = scope;
  const row = withReadOnlyTxInWorker(coreDbPath(root), (tx) =>
    tx.get<{ generation: number | null }>(
      'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id=?',
      workspaceId
    )
  );
  if (!row?.generation) throw new Error('Expected a selected Workspace database.');
  return workspaceGenerationPath(
    join(root, 'workspaces', workspaceId),
    workspaceId,
    row.generation
  );
}

/** Resolve and verify the exact selected revision, including its normalized content. */
function activePolicy(root: string, scope: RevisionScope) {
  return withReadOnlyTxInWorker(policyDb(root, scope), (tx) => {
    const id = revisions.readPolicyHeadIdInTx(tx, scope);
    if (!id) throw new Error('Expected an active Policy head.');
    const revision = revisions.readPolicyRevisionInTx(tx, scope, id);
    if (!revision) throw new Error('Expected the selected Policy revision.');
    return revision;
  });
}

/** Publish on the stopped deployment through its existing administrator and the real revision owner. */
async function installAdmittedServerPolicy(
  dataRoot: string,
  administratorId: string,
  statements: readonly Record<string, unknown>[]
): Promise<void> {
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const proposed = PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements });
  const current = activePolicy(dataRoot, serverScope);
  try {
    await publishServerPolicy(dataRoot, administratorId, proposed);
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
  expect(activePolicy(dataRoot, serverScope)).toMatchObject({
    origin: 'publication',
    predecessorRevisionId: current.revisionId,
    document: proposed,
  });
}

function serverProhibitUserStatement(
  id: string,
  authorId: string,
  targetUserId: string,
  actions: readonly string[]
) {
  return {
    id,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: authorId },
    authority: { kind: 'human', userId: authorId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    scope: {
      subjects: [{ kind: 'human', id: targetUserId }],
      actions: [...actions],
      resources: [
        {
          kind: 'container',
          container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
        },
      ],
    },
    lifetime: {
      anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
    },
  };
}

/** Recursively chmods a directory tree (files and directories) for read-only disk testing. */
async function setTreeReadOnly(root: string, readOnly: boolean): Promise<void> {
  const dirs: string[] = [];
  const files: string[] = [];
  const walk = async (dir: string) => {
    dirs.push(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!readOnly) await chmod(full, 0o700);
        await walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  if (!readOnly) await chmod(root, 0o700);
  await walk(root);
  if (readOnly) {
    for (const file of files) await chmod(file, 0o444);
    for (const dir of dirs.reverse()) await chmod(dir, 0o555);
  } else {
    for (const file of files) await chmod(file, 0o600);
    for (const dir of dirs) await chmod(dir, 0o700);
  }
}

/** Builds an HTTP Authorization Bearer header caller from a raw OpenKit access token secret. */
function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Calls a public operation whose body carries a bound `requestId`, passing the same ID in the header. */
function callBound(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Parameters<Core['call']>[2]
) {
  const requestId = randomUUID();
  return core.call(operation, { ...input, requestId }, caller, requestId);
}

/** Configures NanoHost transport slots in server.jsonc so nanohost.enroll and decommission run end-to-end. */
async function configureNanoHostSlots(dataRoot: string): Promise<void> {
  const port = await freePort(await configuredCorePorts(dataRoot));
  const slots = join(dirname(dataRoot), `host-credentials-${randomUUID().slice(0, 8)}`);
  await mkdir(slots, { recursive: true });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  ) as { deploymentId: string };
  const configPath = join(dataRoot, 'config', 'server.jsonc');
  const authored = parseJsonc(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  await writeFile(
    configPath,
    JSON.stringify(
      {
        ...authored,
        nanohost: {
          bind: { host: '127.0.0.1', port },
          credentialRef: 'nanohost-transport:restore-endings-test',
          credentialSlots: {
            A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
            B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
          },
          deploymentId,
          identityId: 'stand-in-host',
          rendezvousUrl: `http://127.0.0.1:${port}`,
        },
      },
      null,
      2
    )
  );
}

beforeAll(async () => {
  const team = await seedTeam();
  await configureNanoHostSlots(team.dataRoot);
  const vaultKeyPath = await placeVaultKey(team.dataRoot);
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

  // The captured User survives even when the replaced deployment has no sign-in account.
  const vanished = await openSession(core, 'vanished', 'sign-up');

  // Create a second Workspace that will be deleted after backup, with a restricted Thread allowing member.
  const deletedWorkspaceId = ok(
    await core.call('workspace.create', { name: 'To Be Deleted' }, team.owner.session)
  ).id as string;
  await joinWorkspace(core, deletedWorkspaceId, team.owner, team.member);
  const deletedThreadId = ok(
    await core.call(
      'thread.create',
      {
        workspaceId: deletedWorkspaceId,
        name: 'Restricted Before Delete',
        visibility: 'workspace',
      },
      team.owner.session
    )
  ).id as string;
  await restrictThread(core, deletedWorkspaceId, team.owner, {
    target: deletedThreadId,
    readers: [team.member],
  });
  await restrictThread(core, team.workspaceId, team.owner, { readers: [team.owner] });

  // Issue Tokens: one to revoke, one server-admin Token with operations delegation to narrow, one to keep.
  const revokedToken = ok(
    await core.call(
      'token.create',
      {
        ownerUserId: team.owner.userId,
        scope: 'workspace',
        workspaceIds: [team.workspaceId],
        expiresAt: '2027-01-20T00:00:00.000Z',
      },
      team.administrator.session
    )
  ) as { token: string; record: { tokenId: string } };

  const narrowedAdmin = ok(
    await core.call(
      'token.create',
      {
        ownerUserId: team.administrator.userId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2027-01-20T00:00:00.000Z',
      },
      team.administrator.session
    )
  ) as { token: string; record: { tokenId: string } };
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: narrowedAdmin.record.tokenId, enabled: true },
      team.administrator.session
    )
  );

  const keptToken = ok(
    await core.call(
      'token.create',
      {
        ownerUserId: team.owner.userId,
        scope: 'workspace',
        workspaceIds: [team.workspaceId],
        expiresAt: '2027-01-20T00:00:00.000Z',
      },
      team.administrator.session
    )
  ) as { token: string; record: { tokenId: string } };

  // Create a pending Workspace invitation (invite outsider to team.workspaceId) that will be revoked after backup.
  const pendingInv = ok(
    await callBound(
      core,
      'workspace.invitation-create',
      {
        workspaceId: team.workspaceId,
        inviteeEmail: team.outsider.email,
      },
      team.owner.session
    )
  ) as { invitation: { invitationId: string; revision: number } };
  const pendingInvitationId = pendingInv.invitation.invitationId;

  // Enroll a NanoHost so nanohost_integration_identities & nanohost_transport_tokens exist in backup.
  const enrolledHost = ok(
    await core.call(
      'nanohost.enroll',
      { hostId: 'stand-in-host', targetSlot: 'A', expiresAt: '2027-01-20T00:00:00.000Z' },
      team.administrator.session
    )
  ) as { identityId: string; record: { tokenId: string } };
  const hostIdentityId = enrolledHost.identityId;

  // Store one Workspace Vault value that remains active and unchanged in both backup and replaced deployment.
  const unchangedSecret = ok(
    await core.call(
      'vault.secret-create',
      {
        workspaceId: team.workspaceId,
        secretKind: 'api-key',
        material: 'unchanged-vault-secret-value-1226',
      },
      team.administrator.session
    )
  ) as { referenceId: string };
  const unchangedVaultReferenceId = unchangedSecret.referenceId;

  await core.stop();

  // Seed one open verification code before backup.
  {
    const db = new Database(coreDbPath(team.dataRoot), { fileMustExist: true });
    try {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
         VALUES ('ver_open_1', 'email:owner', 'secret-code', ?, ?, ?)`
      ).run(nowMs + 600_000, nowMs, nowMs);
    } finally {
      db.close();
    }
  }

  // Create backup of the deployment.
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));
  ok(await core.call('backup.verify', { backupId }, team.administrator.session));
  const backupRoot = join(`${team.dataRoot}.backups`, backupId);

  // --- Post-backup endings and changes in the live deployment ---
  // 1. Owner changes password.
  await changePassword(core, team.owner, DEFAULT_PASSWORD, NEW_PASSWORD);
  // 2. Revoke revokedToken; narrow narrowedAdmin (revoke operations delegation).
  ok(
    await core.call(
      'credential.revoke',
      { kind: 'access-token', id: revokedToken.record.tokenId },
      team.administrator.session
    )
  );
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: narrowedAdmin.record.tokenId, enabled: false },
      team.administrator.session
    )
  );
  // 3. Disable outsider.
  ok(
    await callBound(
      core,
      'user.disable',
      { targetUserId: team.outsider.userId },
      team.administrator.session
    )
  );
  // 4. Remove member from team.workspaceId.
  await removeMember(core, team.workspaceId, team.owner, team.member);
  // 5. Revoke pending invitation.
  ok(
    await callBound(
      core,
      'workspace.invitation-revoke',
      {
        workspaceId: team.workspaceId,
        invitationId: pendingInvitationId,
        expectedRevision: pendingInv.invitation.revision,
      },
      team.owner.session
    )
  );
  // 6. Decommission NanoHost.
  ok(
    await core.call(
      'nanohost.decommission',
      { hostId: 'stand-in-host' },
      team.administrator.session
    )
  );
  // 7. Archive and permanently delete deletedWorkspaceId.
  ok(await core.call('workspace.archive', { workspaceId: deletedWorkspaceId }, team.owner.session));
  const listedBeforeDelete = ok(await core.call('workspace.list', {}, team.owner.session)) as {
    items: Array<{ workspace: { id: string }; registryRevision: number }>;
  };
  const deletedSummary = listedBeforeDelete.items.find(
    (entry) => entry.workspace.id === deletedWorkspaceId
  );
  expect(deletedSummary).toBeDefined();
  ok(
    await callBound(
      core,
      'workspace.delete',
      {
        workspaceId: deletedWorkspaceId,
        expectedRegistryRevision: deletedSummary!.registryRevision,
        confirmation: `permanently-delete-workspace:${deletedWorkspaceId}:${deletedSummary!.registryRevision}`,
      },
      team.owner.session
    )
  );
  await core.stop();

  // 8. Remove the vanished user from Core and add an admitted Server Policy that prohibits workspace.write.
  {
    const db = new Database(coreDbPath(team.dataRoot), { fileMustExist: true });
    try {
      db.prepare('DELETE FROM workspace_registry WHERE owner_user_id = ?').run(vanished.userId);
      db.prepare('DELETE FROM session WHERE user_id = ?').run(vanished.userId);
      db.prepare('DELETE FROM account WHERE user_id = ?').run(vanished.userId);
      db.prepare('DELETE FROM users WHERE id = ?').run(vanished.userId);
    } finally {
      db.close();
    }
  }
  await installAdmittedServerPolicy(team.dataRoot, team.administrator.userId, [
    serverProhibitUserStatement(
      'prohibit-owner-write',
      team.administrator.userId,
      team.owner.userId,
      ['workspace.write']
    ),
  ]);

  seeded = {
    team,
    backupRoot,
    backupId,
    afterBackupRoot: team.dataRoot,
    deletedWorkspaceId,
    deletedThreadId,
    missingUserId: vanished.userId,
    revokedTokenSecret: revokedToken.token,
    narrowedAdminTokenId: narrowedAdmin.record.tokenId,
    narrowedAdminTokenSecret: narrowedAdmin.token,
    keptTokenSecret: keptToken.token,
    hostIdentityId,
    hostTokenId: enrolledHost.record.tokenId,
    pendingInvitationId,
    vaultKeyPath,
    unchangedVaultReferenceId,
  };
});

afterAll(async () => {
  await disposeCores();
});

describe('whole-deployment restore preserves access endings', () => {
  it('completeness guard: every Core access table and every Workspace record family with a restore step is explicitly covered', async () => {
    const coreAccessCoverage = {
      session: 'auth/better-auth-native.ts (ended)',
      verification: 'auth/better-auth-native.ts (ended)',
      users: 'auth/better-auth-native.ts (captured)',
      account: 'auth/better-auth-native.ts (reconciled)',
      openkit_access_tokens: 'auth/identity-tx.ts and auth/channel-token-tx.ts',
      token_workspaces: 'auth/identity-tx.ts (Workspace scope of each access Token)',
      server_settings: 'auth/identity-tx.ts (default server admin token reconciled)',
      workspace_registry: 'workspace/data-root-restore-endings.ts (captured owner)',
      workspace_members: 'auth/membership-copy.ts (captured)',
      workspace_invitations: 'auth/membership-copy.ts (pending proofs revoked)',
      permission_decisions: 'policy/policy-storage.ts (captured Server Policy)',
      policy_heads: 'policy/policy-revision-sql.ts (captured active revisions)',
      policy_revisions: 'policy/policy-revision-sql.ts (verified content and provenance)',
      policy_revision_groups: 'policy/policy-revision-sql.ts (captured groups)',
      policy_revision_group_members:
        'policy/policy-revision-sql.ts (captured membership of groups)',
      policy_revision_statements: 'policy/policy-revision-sql.ts (captured statements)',
      policy_revision_statement_subjects: 'policy/policy-revision-sql.ts (subjects)',
      policy_revision_statement_actions: 'policy/policy-revision-sql.ts (actions)',
      policy_revision_statement_resources: 'policy/policy-revision-sql.ts (resources)',
      policy_revision_bindings: 'policy/policy-revision-sql.ts (bindings)',
      policy_revision_permissions: 'policy/policy-revision-sql.ts (permissions)',
      policy_revision_permission_values: 'policy/policy-revision-sql.ts (grant values)',
      policy_revision_delegations: 'policy/policy-revision-sql.ts (delegations)',
      policy_revision_agent_principals: 'policy/policy-revision-sql.ts (Agent principals)',
      mcp_tool_schema_snapshots:
        'capability/gateway-copy.ts (Workspace binding evidence, catalog tools disabled on restore)',
      pending_requests: 'policy/policy-revision-kind.ts (Workspace approval evidence)',
      control_workspaces: 'policy/policy-revision-kind.ts (target scope)',
      audit_events: 'audit-events.ts (captured Policy decisions and backup.restore)',
      nanohost_integration_identities: 'hosts/nanohost-transport-storage-ops.ts (reconciled)',
      nanohost_transport_tokens: 'hosts/nanohost-transport-storage-ops.ts (reconciled)',
      vault_references: 'workspace/data-root-restore-vault.ts (withdrawals and rotations)',
      vault_grants: 'workspace/data-root-restore-vault.ts (ended)',
      vault_use_records: 'workspace/data-root-restore-vault.ts (use and stop evidence)',
    } as const;

    const accessFiles = [
      'auth/identity-tx.ts',
      'auth/identity-storage.ts',
      'auth/better-auth-native.ts',
      'auth/identity-port.ts',
      'policy/authority-evaluator.ts',
      'policy/admitted-document.ts',
      'policy/policy-storage.ts',
      'policy/policy-revision-sql.ts',
      'policy/policy-revision-kind.ts',
      'auth/channel-token-tx.ts',
      'hosts/nanohost-transport-storage-ops.ts',
    ];
    // References that grant no access.
    const nonGranting = new Set([
      'sqlite_master',
      'json_each',
      'rotation_family',
      'idempotency_requests',
      'control_threads',
      'control_turns',
      'lifecycle_original_commits',
      'nanohost_runtime_targets',
    ]);
    const covered = new Set(Object.keys(coreAccessCoverage));
    const tableRefRe = /\b(?:FROM|JOIN)\s+[`"]?([a-z][a-z0-9_]*)[`"]?/gi;
    const uncovered: string[] = [];

    for (const rel of accessFiles) {
      const text = (await readFile(join(SRC_ROOT, rel), 'utf8')).replace(
        /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm,
        ''
      );
      for (const match of text.matchAll(tableRefRe)) {
        const table = match[1]!.toLowerCase();
        // Skip English prose words inside error strings (only real snake_case / known SQL tables matter).
        if (
          !table.includes('_') &&
          !['session', 'verification', 'users', 'account'].includes(table)
        ) {
          continue;
        }
        if (!covered.has(table) && !nonGranting.has(table)) {
          uncovered.push(`${rel}:${table}`);
        }
      }
    }
    expect([...new Set(uncovered)].sort()).toEqual([]);
    expect(WORKSPACE_RECORDS.find((family) => family.name === 'usage history')?.tables).toContain(
      'mcp_tool_schema_snapshots'
    );

    // Workspace record owners with a `restore` step are the authoritative list of Workspace state
    // that must not come back unchanged after a restore. Every such family must either invoke its
    // owner step in deployment restore or state its accepted reason for omission here.
    const workspaceRestoreSteps: Readonly<
      Record<
        string,
        | { readonly status: 'invoked'; readonly ownerSymbol: string }
        | { readonly status: 'documented-exception'; readonly reason: string }
      >
    > = {
      settings: {
        status: 'documented-exception',
        reason:
          'A-STO-123 resets Channel connections. A-STO-124 keeps later refusals only on a single Workspace restore.',
      },
      'members and invitations': {
        status: 'invoked',
        ownerSymbol: 'reconcileWorkspaceMembershipOnRestoreInTx',
      },
      'Knowledge masks': {
        status: 'documented-exception',
        reason:
          'A-KNW-28 allows whole-deployment restore to report mask loss without carrying masks.',
      },
      conversations: {
        status: 'invoked',
        ownerSymbol: 'settleRestoredWork',
      },
      Automations: {
        status: 'invoked',
        ownerSymbol: 'pauseRestoredAutomations',
      },
      catalog: {
        status: 'invoked',
        ownerSymbol: 'disableCatalogToolsOnRestore',
      },
      'permission and audit history': {
        status: 'invoked',
        ownerSymbol: 'restorePolicyHistoryInTx',
      },
      'usage history': {
        status: 'invoked',
        ownerSymbol: 'restoreGatewayHistoryInTx',
      },
      'Vault history': {
        status: 'invoked',
        ownerSymbol: 'restoreWorkspaceVault',
      },
      'temporary Channel message text': {
        status: 'invoked',
        ownerSymbol: 'deleteAllChannelMessageSourcesInTx',
      },
    };
    const endingsSource = await readFile(
      join(SRC_ROOT, 'workspace', 'data-root-restore-endings.ts'),
      'utf8'
    );
    const workspaceCalls = workspaceRestoreCalls(endingsSource);
    const withoutCatalog = endingsSource.replace(
      'const disabledWsTargets = disableCatalogToolsOnRestore(',
      'const disabledWsTargets = omitted('
    );
    expect(withoutCatalog).toContain('const disabledServerTargets = disableCatalogToolsOnRestore(');
    expect(workspaceRestoreCalls(withoutCatalog).has('disableCatalogToolsOnRestore')).toBe(false);
    const missingWorkspaceFamilies: string[] = [];
    for (const family of WORKSPACE_RECORDS) {
      if (!family.restore) continue;
      const entry = workspaceRestoreSteps[family.name];
      if (!entry) {
        missingWorkspaceFamilies.push(family.name);
        continue;
      }
      if (entry.status === 'invoked') {
        expect(
          workspaceCalls.has(entry.ownerSymbol),
          `Expected data-root-restore-endings.ts to invoke ${entry.ownerSymbol} for Workspace family "${family.name}"`
        ).toBe(true);
      }
    }
    expect(missingWorkspaceFamilies).toEqual([]);
  });

  it('restores captured Users, memberships, Workspaces and Policies while enforcing outside access endings', async () => {
    const dataRoot = await copyRoot(seeded.afterBackupRoot);
    const localBackup = await copyRoot(seeded.backupRoot);

    const run = await runRestoreCommand('--backup-root', localBackup, '--data-root', dataRoot);
    expect(run.code, run.output).toBe(0);
    const summary = JSON.parse(run.output) as {
      restored: boolean;
      notices: string[];
      reconciliation: {
        replacesMode: string;
        auditEventId: string;
        operatorAcceptedBackupAccess: boolean;
        disabledUsersMissingInReplaced: string[];
        counts: Record<string, number | boolean>;
      };
    };

    expect(summary.restored).toBe(true);
    expect(summary.reconciliation.replacesMode).toBe('target');
    expect(summary.reconciliation.operatorAcceptedBackupAccess).toBe(false);
    expect(summary.reconciliation.counts.disabledUsers).toBe(0);
    expect(summary.reconciliation.disabledUsersMissingInReplaced).toEqual([]);
    expect(summary.reconciliation.counts.disabledUsersMissingInReplaced).toBe(0);
    expect(
      summary.notices.some(
        (n) =>
          n.includes('Sign-in credentials were not restored') &&
          n.includes(seeded.missingUserId) &&
          n.includes(seeded.team.outsider.userId)
      )
    ).toBe(true);
    expect(summary.notices).toContain(VAULT_REVIEW_NOTICE);
    expect(summary.reconciliation.counts.endedSessions).toBeGreaterThan(0);
    expect(summary.reconciliation.counts.endedVerificationCodes).toBe(1);
    expect(summary.reconciliation.counts.reconciledUserAccounts).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.endedAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.narrowedAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.endedHostEnrolments).toBe(1);
    expect(summary.reconciliation.counts.endedHostTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.removedWorkspaceMembers).toBe(0);
    expect(summary.reconciliation.counts.updatedWorkspaceOwners).toBe(0);
    expect(summary.reconciliation.counts.revokedWorkspaceInvitations).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.serverPolicyApplied).toBe(false);
    expect(summary.reconciliation.counts.updatedWorkspacePolicies).toBe(0);
    expect(summary.reconciliation.counts.restrictedDeletedWorkspacePolicies).toBe(0);

    // No private read-only DB inspection directories may remain beside dataRoot or inside published dataRoot.
    expect(
      (await readdir(dirname(dataRoot))).filter((name) => name.startsWith('.openkit-restore-ro'))
    ).toEqual([]);
    expect(
      (await readdir(dataRoot)).filter((name) => name.startsWith('.openkit-restore-ro'))
    ).toEqual([]);

    // Inspect persisted sessions, verification codes, Host state and the restore Audit.
    {
      const coreDb = new Database(coreDbPath(dataRoot), { fileMustExist: true, readonly: true });
      try {
        for (const id of [seeded.missingUserId, seeded.team.outsider.userId]) {
          expect(
            coreDb.prepare('SELECT status, disabled_at FROM users WHERE id = ?').get(id)
          ).toEqual({
            status: 'active',
            disabled_at: null,
          });
          expect(coreDb.prepare('SELECT 1 FROM account WHERE user_id = ?').get(id)).toBeUndefined();
        }
        expect(coreDb.prepare('SELECT COUNT(*) AS n FROM session').get()).toEqual({ n: 0 });
        expect(coreDb.prepare('SELECT COUNT(*) AS n FROM verification').get()).toEqual({ n: 0 });
        expect(
          coreDb
            .prepare('SELECT principal_ref_json FROM openkit_access_tokens WHERE token_id = ?')
            .get(seeded.narrowedAdminTokenId)
        ).toEqual({ principal_ref_json: null });
        const audit = coreDb
          .prepare(
            'SELECT action, resource, outcome, summary FROM audit_events WHERE audit_event_id = ?'
          )
          .get(summary.reconciliation.auditEventId) as {
          action: string;
          resource: string;
          outcome: string;
          summary: string;
        };
        expect(audit.action).toBe('backup.restore');
        expect(audit.resource).toBe(`backup:${seeded.backupId}`);
        expect(audit.outcome).toBe('succeeded');
        const auditSummary = JSON.parse(audit.summary) as {
          backupId: string;
          operatorAcceptedBackupAccess: boolean;
          counts: Record<string, number | boolean>;
        };
        expect(auditSummary.backupId).toBe(seeded.backupId);
        expect(auditSummary.operatorAcceptedBackupAccess).toBe(false);
        expect(auditSummary.counts.endedSessions).toBe(summary.reconciliation.counts.endedSessions);
      } finally {
        coreDb.close();
      }
      const nhDb = new Database(serverStoragePath(dataRoot, 'nanohost'), {
        fileMustExist: true,
        readonly: true,
      });
      try {
        expect(
          nhDb
            .prepare('SELECT status FROM nanohost_integration_identities WHERE identity_id = ?')
            .get(seeded.hostIdentityId)
        ).toEqual({ status: 'decommissioned' });
        expect(
          nhDb
            .prepare('SELECT status FROM nanohost_transport_tokens WHERE token_id = ?')
            .get(seeded.hostTokenId)
        ).toEqual({ status: 'revoked' });
      } finally {
        nhDb.close();
      }
    }

    // Boot real Core and prove every ending through the public interface!
    const core = await startCore({ dataRoot, mode: 'server' });
    try {
      // 1. Pre-backup sessions are ended (401).
      const oldSessionReply = await core.call('workspace.list', {}, seeded.team.owner.session);
      expect(oldSessionReply.status).toBe(401);

      // 2. Owner's old password is refused, rotated password works.
      const oldPwAttempt = await signInWithPassword(
        core,
        seeded.team.owner.email,
        DEFAULT_PASSWORD
      );
      expect(oldPwAttempt.ok).toBe(false);
      const newPwAttempt = await signInWithPassword(core, seeded.team.owner.email, NEW_PASSWORD);
      expect(newPwAttempt.ok).toBe(true);
      const ownerSession = newPwAttempt.ok ? newPwAttempt.session : seeded.team.owner.session;

      // Captured status alone cannot prove the sign-in credentials of either User.
      expect(
        (await signInWithPassword(core, seeded.team.outsider.email, DEFAULT_PASSWORD)).ok
      ).toBe(false);
      expect(
        (await signInWithPassword(core, 'vanished@example.invalid', DEFAULT_PASSWORD)).ok
      ).toBe(false);

      // 4. Revoked Token is refused (401); unchanged active Token still works; narrowed admin Token works without delegation.
      const revokedReply = await core.call(
        'workspace.read',
        { workspaceId: seeded.team.workspaceId },
        bearer(seeded.revokedTokenSecret)
      );
      expect(revokedReply.status).toBe(401);
      const keptReply = await core.call(
        'workspace.read',
        { workspaceId: seeded.team.workspaceId },
        bearer(seeded.keptTokenSecret)
      );
      expect(keptReply.status).toBe(200);
      const adminTokenRead = await core.call(
        'workspace.list',
        {},
        bearer(seeded.narrowedAdminTokenSecret)
      );
      expect(adminTokenRead.status).toBe(200);

      // The member belonged to both Workspaces at capture, before removal and deletion.
      const memberSignIn = await signInWithPassword(
        core,
        seeded.team.member.email,
        DEFAULT_PASSWORD
      );
      expect(memberSignIn.ok).toBe(true);
      const memberSession = memberSignIn.ok ? memberSignIn.session : seeded.team.member.session;
      expect(
        (await core.call('workspace.read', { workspaceId: seeded.team.workspaceId }, memberSession))
          .status
      ).toBe(200);
      expect(
        (
          await core.call(
            'workspace.read',
            { workspaceId: seeded.deletedWorkspaceId },
            memberSession
          )
        ).status
      ).toBe(200);
      // The captured Policy still permits its named reader and hides the Thread from the owner.
      const restricted = {
        workspaceId: seeded.deletedWorkspaceId,
        threadId: seeded.deletedThreadId,
      };
      expect((await core.call('thread.read', restricted, memberSession)).status).toBe(200);
      expect((await core.call('thread.read', restricted, ownerSession)).status).toBe(404);
      expect(
        (
          await core.call(
            'workspace.read',
            { workspaceId: seeded.deletedWorkspaceId },
            ownerSession
          )
        ).status
      ).toBe(200);
      const remainingStatements = activePolicy(dataRoot, {
        kind: 'workspace',
        workspaceId: seeded.deletedWorkspaceId,
      }).document.statements;
      expect(remainingStatements.some((s) => s.kind === 'managed-boundary')).toBe(true);
      expect(remainingStatements.some((s) => s.kind === 'permission' && s.effect === 'allow')).toBe(
        true
      );

      // The Server prohibition postdates the copy. Both current credentials use the captured Policy.
      const sessionWrite = await core.call(
        'workspace.create',
        { name: 'Captured Policy Workspace' },
        ownerSession
      );
      expect(sessionWrite.status).toBe(201);
      const tokenWrite = await core.call(
        'thread.create',
        {
          workspaceId: seeded.team.workspaceId,
          name: 'Captured Policy Thread',
          visibility: 'workspace',
        },
        bearer(seeded.keptTokenSecret)
      );
      expect(tokenWrite.status).toBe(200);
    } finally {
      await core.stop();
    }
  });

  it('keeps a captured empty Server Policy decided and lets the captured owner change a disabled author’s restriction', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    await joinWorkspace(core, team.workspaceId, team.owner, team.outsider);

    // Owner authors a Workspace Policy restricting a Thread to member only.
    const restrictedThreadId = ok(
      await core.call(
        'thread.create',
        {
          workspaceId: team.workspaceId,
          name: 'Authored Before Transfer',
          visibility: 'workspace',
        },
        team.owner.session
      )
    ).id as string;
    const openThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Open Thread', visibility: 'workspace' },
        team.owner.session
      )
    ).id as string;
    await restrictThread(core, team.workspaceId, team.owner, {
      target: restrictedThreadId,
      readers: [team.member],
    });

    // Transfer Workspace ownership from owner -> member, then disable the original owner (who authored the Policy!).
    const listedForTransfer = ok(await core.call('workspace.list', {}, team.owner.session)) as {
      items: Array<{ workspace: { id: string }; registryRevision: number }>;
    };
    const wsSummary = listedForTransfer.items.find(
      (entry) => entry.workspace.id === team.workspaceId
    );
    expect(wsSummary).toBeDefined();
    ok(
      await callBound(
        core,
        'workspace.ownership-transfer',
        {
          workspaceId: team.workspaceId,
          targetUserId: team.member.userId,
          expectedRegistryRevision: wsSummary!.registryRevision,
        },
        team.owner.session
      )
    );
    ok(
      await callBound(
        core,
        'user.disable',
        { targetUserId: team.owner.userId },
        team.administrator.session
      )
    );
    await core.stop();

    // Write a Server Policy and then empty it so policyWriteEffect === 'took-effect' with empty statements.
    await installAdmittedServerPolicy(team.dataRoot, team.administrator.userId, [
      serverProhibitUserStatement('temp-rule', team.administrator.userId, team.outsider.userId, [
        'workspace.write',
      ]),
    ]);
    await installAdmittedServerPolicy(team.dataRoot, team.administrator.userId, []);
    const capturedPolicy = activePolicy(team.dataRoot, serverScope);
    expect(capturedPolicy.origin).toBe('publication');
    expect(capturedPolicy.document.statements).toEqual([]);

    // Capture the decided empty Policy and the disabled author's restriction together (A-POL-93).
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);
    await core.stop();
    await installAdmittedServerPolicy(team.dataRoot, team.administrator.userId, [
      serverProhibitUserStatement('later-rule', team.administrator.userId, team.member.userId, [
        'workspace.write',
      ]),
    ]);
    const restoreRun = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      team.dataRoot
    );
    expect(restoreRun.code, restoreRun.output).toBe(0);

    // A later rule cannot replace a captured, intentionally empty Policy with a new decision.
    const admission = await readAdmittedPolicyRevisionsOffMain(team.dataRoot);
    await shutdownCoreStorageClient(team.dataRoot, { drain: true });
    expect(admission.policyWriteEffect).toBe('took-effect');
    expect(activePolicy(team.dataRoot, serverScope)).toEqual(capturedPolicy);

    // The captured owner can use the Workspace and widen the restriction through the public flow.
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      expect((await signInWithPassword(core, team.owner.email, DEFAULT_PASSWORD)).ok).toBe(false);
      const presentOwner = await openSession(core, 'member', 'sign-in');
      const outsiderSession = (await openSession(core, 'outsider', 'sign-in')).session;
      const wsAfter = ok(
        await core.call('workspace.read', { workspaceId: team.workspaceId }, presentOwner.session)
      ) as { ownerUserId: string };
      expect(wsAfter.ownerUserId).toBe(team.member.userId);
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: openThreadId },
            presentOwner.session
          )
        ).status
      ).toBe(200);
      // Restriction authored by disabled former owner still closes restrictedThreadId for outsider (non-disclosure 404).
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: restrictedThreadId },
            outsiderSession
          )
        ).status
      ).toBe(404);
      // Present owner can update that Policy cleanly.
      await restrictThread(core, team.workspaceId, presentOwner, {
        target: restrictedThreadId,
        readers: [team.member, team.outsider],
      });
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: restrictedThreadId },
            outsiderSession
          )
        ).status
      ).toBe(200);
    } finally {
      await core.stop();
    }
  });

  it('ends unproved sign-in and Tokens on unreadable Core, allows administrator recovery and distinguishes Workspace damage', async () => {
    // An unreadable Core supplies no current credential proof, even with operator acceptance.
    const coreUnreadableRoot = await copyRoot(seeded.afterBackupRoot);
    const localBackup = await copyRoot(seeded.backupRoot);
    await writeFile(coreDbPath(coreUnreadableRoot), 'not-a-sqlite-db');

    const refusedCore = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      coreUnreadableRoot
    );
    expect(refusedCore.code).not.toBe(0);
    expect(refusedCore.output).toContain('core');
    expect(refusedCore.output).toMatch(/SQLite/i);
    expect(refusedCore.output).toContain('--allow-backup-access-for');
    // Target untouched on refusal.
    expect(await readFile(coreDbPath(coreUnreadableRoot), 'utf8')).toBe('not-a-sqlite-db');

    const allowMatch = /--allow-backup-access-for\s+([^\s.]+)/.exec(refusedCore.output);
    expect(allowMatch, refusedCore.output).not.toBeNull();

    const acceptedCore = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      coreUnreadableRoot,
      '--allow-backup-access-for',
      allowMatch![1]!
    );
    expect(acceptedCore.code, acceptedCore.output).toBe(0);
    const acceptedSummary = JSON.parse(acceptedCore.output) as {
      notices: string[];
      reconciliation: { operatorAcceptedBackupAccess: boolean };
    };
    expect(acceptedSummary.reconciliation.operatorAcceptedBackupAccess).toBe(true);
    expect(
      acceptedSummary.notices.some((n) =>
        /Users disabled and Workspace members removed after .* return to their captured state/i.test(
          n
        )
      )
    ).toBe(true);
    expect(
      acceptedSummary.notices.some(
        (n) =>
          n.includes('Core database endings were not compared') &&
          n.includes('Backup passwords cannot be used') &&
          n.includes('recover-access') &&
          n.includes('user.disable') &&
          n.includes('cannot be enabled again')
      )
    ).toBe(true);

    // user.disable requires a signed-in administrator. Sign up independently of the backup.
    const isolated = await startCore({ dataRoot: coreUnreadableRoot, mode: 'server' });
    let recoveryUser: Person;
    try {
      recoveryUser = await openSession(isolated, 'postrestoreadmin', 'sign-up');
    } finally {
      await isolated.stop();
    }
    const recover = async (ownerUserId: string) => {
      const recoveryOutputPath = join(await fixtureRoot(), 'recovery-envelope.json');
      const recoveryExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
      await runOpenKitOperatorCli(
        [
          'admin',
          'recover-access',
          '--data-root',
          coreUnreadableRoot,
          '--owner-user-id',
          ownerUserId,
          '--expires-at',
          recoveryExpiresAt,
          '--output',
          recoveryOutputPath,
          '--confirm',
          `issue-server-admin-token:${ownerUserId}:${recoveryExpiresAt}`,
        ],
        { write: () => undefined }
      );
      const envelope = JSON.parse(await readFile(recoveryOutputPath, 'utf8')) as {
        token: string;
      };
      expect(envelope.token).toMatch(/^okt_/);
      return bearer(envelope.token);
    };
    const ownerRead = await recover(seeded.team.owner.userId);
    const adminRead = await recover(recoveryUser.userId);
    const coreA = await startCore({ dataRoot: coreUnreadableRoot, mode: 'server' });
    try {
      // Pre-backup session AND pre-backup active Token are BOTH ended (401)!
      expect((await coreA.call('workspace.list', {}, seeded.team.owner.session)).status).toBe(401);
      expect(
        (
          await coreA.call(
            'workspace.read',
            { workspaceId: seeded.team.workspaceId },
            bearer(seeded.keptTokenSecret)
          )
        ).status
      ).toBe(401);
      for (const person of [seeded.team.owner, seeded.team.administrator]) {
        expect((await signInWithPassword(coreA, person.email, DEFAULT_PASSWORD)).ok).toBe(false);
      }
      expect((await coreA.call('workspace.list', {}, adminRead)).status).toBe(200);
      const adminSignInA = await openSession(coreA, 'postrestoreadmin', 'sign-in');
      expect(adminSignInA.userId).toBe(recoveryUser.userId);
      const disabled = ok(
        await callBound(
          coreA,
          'user.disable',
          { targetUserId: seeded.team.member.userId },
          adminSignInA.session
        )
      );
      expect(disabled).toMatchObject({
        user: { userId: seeded.team.member.userId, status: 'disabled' },
      });
      expect((await signInWithPassword(coreA, seeded.team.member.email, DEFAULT_PASSWORD)).ok).toBe(
        false
      );
      // Renewed authority permits the Workspace read but the captured restriction still hides the Thread.
      expect(
        (await coreA.call('workspace.read', { workspaceId: seeded.deletedWorkspaceId }, ownerRead))
          .status
      ).toBe(200);
      // deletedThreadId was restricted to readers: [team.member], excluding active owner (non-disclosure 404).
      expect(
        (
          await coreA.call(
            'thread.read',
            { workspaceId: seeded.deletedWorkspaceId, threadId: seeded.deletedThreadId },
            ownerRead
          )
        ).status
      ).toBe(404);
    } finally {
      await coreA.stop();
    }

    // A changed statement no longer agrees with the selected Server revision's digest.
    const unadmittedRoot = await copyRoot(seeded.afterBackupRoot);
    damagePolicy(unadmittedRoot, serverScope, (update) => {
      update('policy_revision_statements', "statement_id='forged-unadmitted'", 1);
    });
    const refusedPolicy = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      unadmittedRoot
    );
    expect(refusedPolicy.code).not.toBe(0);
    expect(refusedPolicy.output).toContain('server-policy');
    expect(refusedPolicy.output).toContain('policy-revision-content-digest-mismatch');

    // The unreadable Workspace also holds its Policy. Core credentials are still independently proved.
    const wsUnreadableRoot = await copyRoot(seeded.afterBackupRoot);
    const wsDbDir = join(wsUnreadableRoot, 'workspaces', seeded.team.workspaceId, 'db');
    for (const file of await readdir(wsDbDir)) {
      if (file.endsWith('.sqlite')) {
        await writeFile(join(wsDbDir, file), 'corrupted-workspace-db');
      }
    }
    const refusedWs = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      wsUnreadableRoot
    );
    expect(refusedWs.code).not.toBe(0);
    expect(refusedWs.output).toContain(`workspace:${seeded.team.workspaceId}`);
    expect(refusedWs.output).toContain(`workspace-policy:${seeded.team.workspaceId}`);
    expect(refusedWs.output).toMatch(/SQLite/i);
    expect(refusedWs.output).not.toContain('- core:');

    const acceptedWs = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      wsUnreadableRoot,
      '--allow-backup-access-for',
      `workspace:${seeded.team.workspaceId},workspace-policy:${seeded.team.workspaceId}`
    );
    expect(acceptedWs.code, acceptedWs.output).toBe(0);
    const acceptedWsSummary = JSON.parse(acceptedWs.output) as { notices: string[] };
    expect(
      acceptedWsSummary.notices.some(
        (n) =>
          n.includes(seeded.team.workspaceId) &&
          /Workspace members removed from .* after .* return to their captured state/i.test(n) &&
          n.includes('The replaced Workspace database could not be compared')
      )
    ).toBe(true);

    const coreC = await startCore({ dataRoot: wsUnreadableRoot, mode: 'server' });
    try {
      // No sign-in proof survives for the User disabled in the replaced deployment.
      expect(
        (await signInWithPassword(coreC, seeded.team.outsider.email, DEFAULT_PASSWORD)).ok
      ).toBe(false);
    } finally {
      await coreC.stop();
    }
  });

  it('enforces --replaces rules: missing/other-deployment refusal, none beside sibling refusal, kept-root ordering across both dirs and .restore-previous, repaired kept-root notice, running Core lock, and read-only disk', async () => {
    const localBackup = await copyRoot(seeded.backupRoot);

    // 1. Missing/empty target without --replaces is refused and leaves target empty.
    const emptyTarget = join(await fixtureRoot(), 'empty-target');
    const missingReplaces = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      emptyTarget
    );
    expect(missingReplaces.code).not.toBe(0);
    expect(missingReplaces.output).toContain('--replaces');

    // 2. Target of another deployment (an empty deployment Core just created) requires --replaces.
    const otherDeploymentDir = join(await fixtureRoot(), 'other-deployment');
    const otherCore = await startCore({ dataRoot: otherDeploymentDir, mode: 'server' });
    await otherCore.stop();
    const otherRefused = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      otherDeploymentDir
    );
    expect(otherRefused.code).not.toBe(0);
    expect(otherRefused.output).toContain('--replaces');

    // 3. --replaces naming another deployment or missing path is refused.
    const wrongReplaces = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      emptyTarget,
      '--replaces',
      otherDeploymentDir
    );
    expect(wrongReplaces.code).not.toBe(0);
    expect(wrongReplaces.output).toMatch(/does not match backup deployment/i);

    // 4. --replaces none beside a kept root of the same deployment is refused naming that sibling.
    const siblingDir = await fixtureRoot();
    const siblingKept = join(siblingDir, 'any-kept-name');
    await fsSync.promises.cp(seeded.afterBackupRoot, siblingKept, { recursive: true });
    const siblingTarget = join(siblingDir, 'fresh-sibling');
    const noneBesideKept = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      siblingTarget,
      '--replaces',
      'none'
    );
    expect(noneBesideKept.code).not.toBe(0);
    expect(noneBesideKept.output).toContain(siblingKept);

    // 5. Two kept roots (.replaced-T1 and .replaced-T2): older refused naming later, both on old target
    //    and on a fresh target in ANOTHER directory, even when T2's core.sqlite is unreadable!
    const keptDir = await fixtureRoot();
    const olderKept = join(keptDir, 'data.replaced-20261226T000001Z-aaaaaaaa');
    const newerKept = join(keptDir, 'data.replaced-20261226T000002Z-bbbbbbbb');
    await fsSync.promises.cp(seeded.afterBackupRoot, olderKept, { recursive: true });
    await fsSync.promises.cp(seeded.afterBackupRoot, newerKept, { recursive: true });
    // Corrupt newerKept's core.sqlite to prove kept-root order does not read databases!
    await writeFile(coreDbPath(newerKept), 'unreadable-core-bytes');

    // Refused with fresh target in a DIFFERENT directory!
    const otherDirTarget = join(await fixtureRoot(), 'recovered-in-other-dir');
    const olderRefusedOtherDir = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      otherDirTarget,
      '--replaces',
      olderKept
    );
    expect(olderRefusedOtherDir.code).not.toBe(0);
    expect(olderRefusedOtherDir.output).toContain(newerKept);

    // Refused with the old target path too!
    const olderRefusedOldTarget = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      join(keptDir, 'data'),
      '--replaces',
      olderKept
    );
    expect(olderRefusedOldTarget.code).not.toBe(0);
    expect(olderRefusedOldTarget.output).toContain(newerKept);

    // Restore newerKept's core.sqlite and verify newerKept IS accepted!
    await fsSync.promises.copyFile(coreDbPath(seeded.afterBackupRoot), coreDbPath(newerKept));
    const newerAccepted = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      otherDirTarget,
      '--replaces',
      newerKept
    );
    expect(newerAccepted.code, newerAccepted.output).toBe(0);

    // 6. .restore-previous counts as later than every .replaced-* of the same path.
    const restorePrev = join(keptDir, 'data.restore-previous');
    await fsSync.promises.cp(seeded.afterBackupRoot, restorePrev, { recursive: true });
    const freshAfterPrev = join(await fixtureRoot(), 'recovered-after-prev');
    const refusedBehindPrev = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      freshAfterPrev,
      '--replaces',
      newerKept
    );
    expect(refusedBehindPrev.code).not.toBe(0);
    expect(refusedBehindPrev.output).toContain(restorePrev);

    const acceptedPrev = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      freshAfterPrev,
      '--replaces',
      restorePrev
    );
    expect(acceptedPrev.code, acceptedPrev.output).toBe(0);

    // 7. Repaired kept root named while the present Data Root lies at the old path: ACCEPTED with notice!
    const repairedDir = await fixtureRoot();
    const presentOldPath = join(repairedDir, 'data');
    const repairedKept = join(repairedDir, 'data.replaced-20261226T000010Z-cccccccc');
    await fsSync.promises.cp(seeded.afterBackupRoot, presentOldPath, { recursive: true });
    await fsSync.promises.cp(seeded.afterBackupRoot, repairedKept, { recursive: true });
    const repairedTarget = join(await fixtureRoot(), 'repaired-fresh');
    const repairedRun = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      repairedTarget,
      '--replaces',
      repairedKept
    );
    expect(repairedRun.code, repairedRun.output).toBe(0);
    const repairedSummary = JSON.parse(repairedRun.output) as { notices: string[] };
    expect(
      repairedSummary.notices.some(
        (n) =>
          n.includes(presentOldPath) &&
          /later/i.test(n) &&
          /endings are not carried/i.test(n) &&
          /backup of the kept root/i.test(n)
      )
    ).toBe(true);

    // 8. --replaces naming a Data Root held by a running Core is REFUSED.
    const liveRoot = await copyRoot(seeded.afterBackupRoot);
    const liveCore = await startCore({ dataRoot: liveRoot, mode: 'server' });
    try {
      const targetBesideLive = join(await fixtureRoot(), 'target-for-live-replaces');
      const liveRefused = await runRestoreCommand(
        '--backup-root',
        localBackup,
        '--data-root',
        targetBesideLive,
        '--replaces',
        liveRoot
      );
      expect(liveRefused.code).not.toBe(0);
      expect(liveRefused.output).toMatch(/in use by NanoCore|locked/i);
    } finally {
      await liveCore.stop();
    }

    // 9. --replaces naming a kept root on a read-only (0555/0444) directory tree is ACCEPTED without writing to it!
    const roRoot = await copyRoot(seeded.afterBackupRoot);
    const roTarget = join(await fixtureRoot(), 'target-from-ro');
    await setTreeReadOnly(roRoot, true);
    try {
      const roRun = await runRestoreCommand(
        '--backup-root',
        localBackup,
        '--data-root',
        roTarget,
        '--replaces',
        roRoot
      );
      expect(roRun.code, roRun.output).toBe(0);
      expect(fsSync.existsSync(join(roRoot, 'server', 'runtime', 'nanocore.lock'))).toBe(false);
    } finally {
      await setTreeReadOnly(roRoot, false);
      await rm(roRoot, { recursive: true, force: true });
    }

    // An isolated empty destination has no independent sign-in proof.
    const isolatedEmpty = join(await fixtureRoot(), 'isolated-empty-none');
    const noneResult = await restoreDataRootBackup({
      backupRoot: localBackup,
      dataRoot: isolatedEmpty,
      replaces: 'none',
    });
    expect(noneResult.replacedDataRoot).toBeNull();
    expect(noneResult.reconciliation.replacesMode).toBe('none');
    expect(noneResult.reconciliation.operatorAcceptedBackupAccess).toBe(true);
    expect(
      noneResult.reconciliation.notices.some(
        (n) => n.includes('recover-access') && n.includes('Backup passwords cannot be used')
      )
    ).toBe(true);
    expect(
      noneResult.reconciliation.notices.some((n) =>
        /Users disabled and Workspace members removed after .* return to their captured state/i.test(
          n
        )
      )
    ).toBe(true);
    expect(noneResult.reconciliation.notices).toContain(VAULT_REVIEW_NOTICE);
    const manifest = JSON.parse(
      await readFile(join(localBackup, DATA_ROOT_BACKUP_MANIFEST_FILE), 'utf8')
    );
    expect(manifest.backupStartedAt).toEqual(expect.any(String));
    expect(
      noneResult.reconciliation.notices.some((notice) =>
        notice.includes(`Vault changes since ${manifest.backupStartedAt} are unknown for:`)
      )
    ).toBe(true);
  });

  it('aborts on local copy/staging errors instead of reporting an unreadable source owner and offering --allow-backup-access-for', async () => {
    const stagingCopy = await copyRoot(seeded.backupRoot);
    const replacedCopy = await copyRoot(seeded.afterBackupRoot);
    // Pre-create `.openkit-restore-ro` inside stagingCopy as an unwritable directory so creating
    // the private copy fails on the copy side (EACCES) while the replaced source DBs are healthy.
    const scratchDir = join(stagingCopy, '.openkit-restore-ro');
    await mkdir(scratchDir, { mode: 0o500 });
    try {
      let thrown: unknown;
      try {
        await reconcileStagedRestoreEndings({
          stagingRoot: stagingCopy,
          replacesSource: {
            mode: 'target',
            replacedPath: replacedCopy,
            lockDistinctPath: null,
            notices: [],
          },
          backupId: seeded.backupId,
          backupCreatedAt: '2026-12-26T00:00:00.000Z',
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).not.toContain('--allow-backup-access-for');
      expect((thrown as Error).message).not.toContain('unreadable owner');
    } finally {
      await chmod(scratchDir, 0o700).catch(() => undefined);
    }

    // Also verify withPrivateReadOnlyDatabase does NOT misclassify a programming TypeError inside the reader callback.
    const scratchOk = await fixtureRoot();
    await expect(
      withPrivateReadOnlyDatabase(
        coreDbPath(replacedCopy),
        () => {
          throw new TypeError('simulated internal reader fault');
        },
        scratchOk
      )
    ).rejects.toThrow(TypeError);
  });

  it('restores the captured owner and both Policies without importing a later owner or restrictions', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    await joinWorkspace(core, team.workspaceId, team.owner, team.outsider);

    // Pre-backup Thread that will be restricted AFTER backup.
    const preBackupThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Pre-backup Thread', visibility: 'workspace' },
        team.owner.session
      )
    ).id as string;

    const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);

    // After backup: a brand-new person signs up, joins, and becomes owner of team.workspaceId.
    const newcomer = await openSession(core, 'newowner', 'sign-up');
    await joinWorkspace(core, team.workspaceId, team.owner, newcomer);
    const listedForTransfer = ok(await core.call('workspace.list', {}, team.owner.session)) as {
      items: Array<{ workspace: { id: string }; registryRevision: number }>;
    };
    const wsSummary = listedForTransfer.items.find(
      (entry) => entry.workspace.id === team.workspaceId
    );
    expect(wsSummary).toBeDefined();
    ok(
      await callBound(
        core,
        'workspace.ownership-transfer',
        {
          workspaceId: team.workspaceId,
          targetUserId: newcomer.userId,
          expectedRegistryRevision: wsSummary!.registryRevision,
        },
        team.owner.session
      )
    );

    // New owner changes Workspace Policy after backup: restricts preBackupThreadId AND a post-backup Thread to [newcomer, member].
    const postBackupThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Post-backup Thread', visibility: 'workspace' },
        newcomer.session
      )
    ).id as string;
    await restrictThread(core, team.workspaceId, newcomer, {
      target: preBackupThreadId,
      readers: [newcomer, team.member],
    });
    await restrictThread(core, team.workspaceId, newcomer, {
      target: postBackupThreadId,
      readers: [newcomer],
    });
    await core.stop();

    // Server Policy prohibits a person absent from the backup AND existing member on workspace.write.
    await installAdmittedServerPolicy(team.dataRoot, team.administrator.userId, [
      serverProhibitUserStatement(
        'prohibit-post-backup-user',
        team.administrator.userId,
        'usr_00000000-0000-7000-8000-000000000099',
        ['workspace.write']
      ),
      serverProhibitUserStatement(
        'prohibit-member-write',
        team.administrator.userId,
        team.member.userId,
        ['workspace.write']
      ),
    ]);

    const restoreRun = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      team.dataRoot
    );
    expect(restoreRun.code, restoreRun.output).toBe(0);

    const restoredCore = new Database(coreDbPath(team.dataRoot), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(
        restoredCore.prepare('SELECT 1 FROM users WHERE id = ?').get(newcomer.userId)
      ).toBeUndefined();
    } finally {
      restoredCore.close();
    }
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      expect((await signInWithPassword(core, newcomer.email, DEFAULT_PASSWORD)).ok).toBe(false);
      const capturedOwner = await openSession(core, 'owner', 'sign-in');
      const outsiderAfter = await openSession(core, 'outsider', 'sign-in');
      const memberAfter = await openSession(core, 'member', 'sign-in');

      const wsAfter = ok(
        await core.call('workspace.read', { workspaceId: team.workspaceId }, capturedOwner.session)
      ) as { ownerUserId: string };
      expect(wsAfter.ownerUserId).toBe(team.owner.userId);
      const readThread = (reader: Person, threadId: string) =>
        core.call('thread.read', { workspaceId: team.workspaceId, threadId }, reader.session);
      for (const reader of [capturedOwner, outsiderAfter, memberAfter]) {
        expect((await readThread(reader, preBackupThreadId)).status).toBe(200);
      }
      expect((await readThread(capturedOwner, postBackupThreadId)).status).toBe(404);

      // Neither the later Workspace restriction nor the later Server prohibition was captured.
      expect(
        (
          await core.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: 'Member Write', visibility: 'workspace' },
            memberAfter.session
          )
        ).status
      ).toBe(200);
      const restoredServerConfig = JSON.stringify(
        activePolicy(team.dataRoot, serverScope).document
      );
      expect(restoredServerConfig).not.toContain('prohibit-post-backup-user');
      expect(restoredServerConfig).not.toContain('usr_00000000-0000-7000-8000-000000000099');
      expect(restoredServerConfig).not.toContain('prohibit-member-write');

      await restrictThread(core, team.workspaceId, capturedOwner, {
        target: preBackupThreadId,
        readers: [capturedOwner, memberAfter],
      });
      expect((await readThread(capturedOwner, preBackupThreadId)).status).toBe(200);
      expect((await readThread(memberAfter, preBackupThreadId)).status).toBe(200);
      expect((await readThread(outsiderAfter, preBackupThreadId)).status).toBe(404);
    } finally {
      await core.stop();
    }
  });
});

// A-FLT-98. Only a failure proved by the replaced data can be accepted.
vi.mock(import('@openkit/storage'), async (load) => {
  const storage = await load();
  return {
    ...storage,
    copyFileForCut: vi.fn(storage.copyFileForCut),
    readCanonicalTextFileAsync: vi.fn(storage.readCanonicalTextFileAsync),
    removePrivateTree: vi.fn(storage.removePrivateTree),
  };
});

function workspaceRestoreCalls(text: string) {
  const calls = new Set<string>();
  const source = ts.createSourceFile('endings.ts', text, ts.ScriptTarget.Latest);
  function visit(node: ts.Node, inWorkspace: boolean) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (inWorkspace) calls.add(node.expression.text);
      const scope = node.arguments[1];
      if (
        node.expression.text === 'withStagedDatabaseWrite' &&
        scope &&
        ts.isStringLiteral(scope) &&
        scope.text === 'workspace'
      ) {
        visit(node.arguments[2]!, true);
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inWorkspace));
  }
  visit(source, false);
  return calls;
}

function restoreArgs(root: string, accepted?: string) {
  const args = ['--backup-root', seeded.backupRoot, '--data-root', root];
  if (accepted) args.push('--allow-backup-access-for', accepted);
  return args;
}

function restoreTargetDigest(root: string) {
  const hash = createHash('sha256');
  for (const name of fsSync.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    const path = join(root, name);
    if (fsSync.lstatSync(path).isFile()) hash.update(name).update(fsSync.readFileSync(path));
  }
  return hash.digest('hex');
}

function workspaceScope() {
  return { kind: 'workspace', workspaceId: seeded.team.workspaceId } as const;
}

type PolicyTable =
  | 'policy_revisions'
  | 'policy_revision_statements'
  | 'policy_revision_statement_subjects'
  | 'policy_revision_statement_resources'
  | 'policy_revision_statement_actions'
  | 'policy_revision_permissions';

/** Inject damage only into the selected revision of a stopped, disposable copy. Restore its exact schema before inspection. */
function damagePolicy(
  root: string,
  scope: RevisionScope,
  damage: (
    update: (table: PolicyTable, change: string, count: number, ...values: string[]) => void
  ) => void
) {
  const { revisionId } = activePolicy(root, scope);
  const db = new Database(policyDb(root, scope), { fileMustExist: true });
  try {
    db.transaction(() => {
      damage((table, change, count, ...values) => {
        const trigger = `${table}_no_update`;
        const original = db
          .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?")
          .pluck()
          .get(trigger);
        if (typeof original !== 'string') throw new Error('Missing Policy immutability trigger.');
        db.exec(`DROP TRIGGER ${trigger}`);
        const result = db
          .prepare(`UPDATE ${table} SET ${change} WHERE revision_id=?`)
          .run(...values, revisionId);
        expect(result.changes).toBe(count);
        db.exec(original);
      });
    })();
  } finally {
    db.close();
  }
}

/** A later release can supply new control targets in a well-formed revision. Its digest must agree. */
async function setServerControls(root: string, kind: string, ids: string[]) {
  const { administrator, owner, member } = seeded.team;
  const statements = ids.map((_, i) =>
    serverProhibitUserStatement(
      `control-${i}`,
      administrator.userId,
      i === 0 ? owner.userId : member.userId,
      ['workspace.configure']
    )
  );
  await installAdmittedServerPolicy(root, administrator.userId, statements);
  const preset = kind === 'context-preset';
  for (const [i, control] of statements.entries()) {
    control.scope.subjects[0]!.id = administrator.userId;
    if (preset) control.effect = 'allow';
    control.scope.resources[0]!.container = { owner: { kind: 'server' }, kind, id: ids[i]! };
  }
  const document = PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements });
  damagePolicy(root, serverScope, (update) => {
    update(
      'policy_revision_statement_resources',
      'container_kind=?, container_id=?',
      ids.length,
      kind,
      ids[0]!
    );
    update(
      'policy_revision_statement_subjects',
      'principal_id=?',
      ids.length,
      administrator.userId
    );
    if (preset) update('policy_revision_permissions', "effect='allow'", ids.length);
    update('policy_revisions', 'content_digest=?', 1, policyDigest(document));
  });
}

async function setRequiredFeature(root: string, scope: string, feature: unknown) {
  const path =
    scope === 'server'
      ? join(root, 'config', 'server.jsonc')
      : join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc');
  const before = await readFile(path, 'utf8');
  const features = parseJsonc(before).requiredFeatures ?? [];
  await writeFile(
    path,
    applyEdits(before, modify(before, ['requiredFeatures'], [...features, feature], {}))
  );
}

function putWorkspaceProhibition(root: string, withBoundary: boolean) {
  const scope = workspaceScope();
  const active = activePolicy(root, scope);
  expect(active.document.statements.map((row) => row.kind)).toEqual([
    'managed-boundary',
    'permission',
  ]);
  damagePolicy(root, scope, (update) => {
    update('policy_revision_permissions', "effect='prohibit'", 1);
    update('policy_revision_statement_actions', "action_name='future.operation'", 1);
    if (!withBoundary)
      update(
        'policy_revision_statements',
        "state=CASE WHEN kind='managed-boundary' THEN 'inactive' ELSE state END",
        2
      );
  });
}

describe('restore inspection at the command boundary', () => {
  async function allOwners() {
    const owners = ['core', 'server-policy', 'nanohost'];
    for (const id of await readdir(join(seeded.backupRoot, 'workspaces'))) {
      owners.push(`workspace:${id}`, `workspace-policy:${id}`);
    }
    return owners.join(',');
  }

  it.each([
    ['denied', 'EACCES'],
    ['permission', 'EPERM'],
    ['vanished', 'ENOENT'],
    ['source', 'EIO'],
    ['copy', 'ENOSPC'],
    ['open', 'SQLITE_CANTOPEN'],
    ['integrity', 'SQLITE_IOERR_READ'],
    ['query-only', 'SQLITE_AUTH'],
    ['query', 'SQLITE_IOERR_WRITE'],
    ['sql', 'no such column'],
    ['nested', 'reader stopped'],
    ['unexpected', 'statement unavailable'],
    ['syntax', 'record reader stopped'],
    ['refusal', 'Operation conflict.'],
    ['ledger', 'migration unavailable'],
    ['close', 'close failed'],
    ['cleanup', 'cleanup failed'],
    ['server', 'Duplicate route-group switch control.'],
    ['workspace', 'Workspace Policy belongs to a different owner.'],
    ['mixed', 'Workspace parser stopped'],
  ])(
    'reports %s failure before publication with or without prior acceptance',
    async (site, reason) => {
      const root = await copyRoot(seeded.afterBackupRoot);
      const core = coreDbPath(root);
      if (site === 'mixed') await writeFile(core, 'not a database');
      const before = restoreTargetDigest(root);
      const storage = await vi.importActual<typeof import('@openkit/storage')>('@openkit/storage');
      let privateFile = '';
      const fail = vi.fn((): never => {
        if (site === 'syntax') throw new SyntaxError(reason);
        if (site === 'ledger') throw new BootConfigError('migration_missing', reason);
        if (site === 'refusal') throw new StorageOperationRefusalError('conflict');
        if (site === 'nested')
          throw new Error(reason, { cause: new Database.SqliteError('inner', 'SQLITE_CORRUPT') });
        if (reason.startsWith('SQLITE_')) throw new Database.SqliteError(reason, reason);
        if (['copy', 'source', 'denied', 'permission', 'vanished'].includes(site))
          throw Object.assign(new Error(reason), { code: reason });
        throw new TypeError(reason);
      });
      const { pragma, prepare, close } = Database.prototype;
      try {
        vi.mocked(readCanonicalTextFileAsync).mockImplementation((path, ...args) => {
          if (
            site === 'mixed' &&
            path === join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc')
          )
            fail();
          if (
            ['source', 'denied', 'permission', 'vanished'].includes(site) &&
            path === join(root, 'config', 'server.jsonc')
          )
            fail();
          return storage.readCanonicalTextFileAsync(path, ...args);
        });
        vi.mocked(copyFileForCut).mockImplementation(async (input) => {
          if (input.sourcePath !== core) return storage.copyFileForCut(input);
          if (site === 'copy') fail();
          privateFile = input.destinationPath;
          const result = await storage.copyFileForCut(input);
          if (site === 'open') await rm(privateFile);
          return result;
        });
        vi.mocked(removePrivateTree).mockImplementation(async (path) => {
          if (site === 'cleanup' && privateFile && path === dirname(privateFile)) fail();
          return storage.removePrivateTree(path);
        });
        vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
          this: Database.Database,
          sql,
          options
        ) {
          if (this.name === privateFile && sql === 'integrity_check' && site === 'integrity')
            fail();
          if (this.name === privateFile && sql === 'query_only = ON' && site === 'query-only')
            fail();
          return pragma.call(this, sql, options);
        });
        vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
          this: Database.Database,
          sql
        ) {
          if (this.name === privateFile) {
            if (['query', 'nested', 'unexpected', 'syntax', 'refusal', 'ledger'].includes(site))
              fail();
            if (site === 'sql') return prepare.call(this, 'SELECT absent_column FROM users');
          }
          return prepare.call(this, sql);
        });
        vi.spyOn(Database.prototype, 'close').mockImplementation(function (
          this: Database.Database
        ) {
          const result = close.call(this);
          if (this.name === privateFile && site === 'close') fail();
          return result;
        });
        if (site === 'server' || site === 'workspace') {
          const read = revisions.readPolicyRevisionInTx;
          vi.spyOn(revisions, 'readPolicyRevisionInTx').mockImplementation((tx, scope, id) => {
            if (
              scope.kind === site &&
              (scope.kind === 'server' || scope.workspaceId === seeded.team.workspaceId)
            )
              fail();
            return read(tx, scope, id);
          });
        }
        for (const accepted of [undefined, await allOwners()]) {
          const write = vi.fn();
          const message = await runDataRootRestoreCli(restoreArgs(root, accepted), write).then(
            () => '',
            (error: Error) => error.message
          );
          expect(message).toContain(reason);
          expect(message).toMatch(/database|Policy/i);
          expect(message).not.toMatch(/--allow-backup-access-for|unreadable owner/);
          expect(write).not.toHaveBeenCalled();
          expect(restoreTargetDigest(root)).toBe(before);
        }
        if (site !== 'sql' && site !== 'open') expect(fail).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
        vi.mocked(copyFileForCut).mockReset();
        vi.mocked(readCanonicalTextFileAsync).mockReset();
        vi.mocked(removePrivateTree).mockReset();
      }
      if (site === 'open') {
        const result = await runDataRootRestoreCli(restoreArgs(root), () => {});
        expect(result.reconciliation.acceptedBackupAccessOwners).toEqual([]);
      }
    },
    60000
  );

  async function expectInspectionStop(root: string, owner: string, reason: string) {
    const before = restoreTargetDigest(root);
    for (const accepted of [undefined, owner]) {
      const write = vi.fn();
      const message = await runDataRootRestoreCli(restoreArgs(root, accepted), write).then(
        () => '',
        (error: Error) => error.message
      );
      expect(message).toContain(reason);
      expect(message).not.toMatch(/--allow-backup-access-for|unreadable owner/);
      expect(write).not.toHaveBeenCalled();
      expect(restoreTargetDigest(root)).toBe(before);
    }
  }

  it.each([
    ['route-group-switch', 'Route-group switch group is unavailable.'],
    ['context-preset', 'Context preset is unavailable.'],
  ])('refuses an unavailable %s even with prior acceptance', async (kind, reason) => {
    const root = await copyRoot(seeded.afterBackupRoot);
    await setServerControls(root, kind, ['unshipped-example']);
    await expectInspectionStop(root, 'server-policy', reason);
  });

  it('refuses an unavailable Workspace operation even with prior acceptance', async () => {
    const root = await copyRoot(seeded.afterBackupRoot);
    putWorkspaceProhibition(root, true);
    await expectInspectionStop(
      root,
      `workspace-policy:${seeded.team.workspaceId}`,
      'Workspace Policy operation is unavailable'
    );
  });

  it.each(['record', 'server', 'workspace', 'server-policy', 'workspace-policy'])(
    'refuses a newer %s format even with prior acceptance',
    async (kind) => {
      const root = await copyRoot(seeded.afterBackupRoot);
      const workspace = kind.startsWith('workspace');
      if (kind === 'record') {
        const db = new Database(coreDbPath(root));
        try {
          expect(
            db.prepare('UPDATE openkit_access_tokens SET schema_version=42').run().changes
          ).toBeGreaterThan(0);
        } finally {
          db.close();
        }
      } else if (kind.endsWith('-policy')) {
        // A future extension version is valid SQLite but unreadable to this release.
        damagePolicy(root, workspace ? workspaceScope() : serverScope, (update) => {
          update('policy_revisions', 'extensions_json=?', 1, JSON.stringify({ schemaVersion: 42 }));
        });
      } else {
        const path = workspace
          ? join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc')
          : join(root, 'config', 'server.jsonc');
        const before = await readFile(path, 'utf8');
        await writeFile(path, applyEdits(before, modify(before, ['schemaVersion'], 42, {})));
      }
      const owner = workspace
        ? `workspace-policy:${seeded.team.workspaceId}`
        : kind === 'record'
          ? await allOwners()
          : 'server-policy';
      await expectInspectionStop(
        root,
        owner,
        kind.endsWith('-policy')
          ? 'Policy uses a newer or unsupported format'
          : 'Use the release of the deployment being replaced'
      );
    }
  );

  it.each(['server', 'workspace'])(
    'refuses a %s feature unavailable to this release even with prior acceptance',
    async (scope) => {
      const root = await copyRoot(seeded.afterBackupRoot);
      const feature = 'example.extension.v2';
      await setRequiredFeature(root, scope, feature);
      const owner =
        scope === 'server' ? 'server-policy' : `workspace-policy:${seeded.team.workspaceId}`;
      await expectInspectionStop(root, owner, feature);
    }
  );

  it.each(['server', 'workspace'])(
    'checks a required %s feature before interpreting a new Policy kind',
    async (scope) => {
      const root = await copyRoot(seeded.afterBackupRoot);
      const feature = 'example.extension.v2';
      damagePolicy(root, scope === 'workspace' ? workspaceScope() : serverScope, (update) => {
        update(
          'policy_revisions',
          'extensions_json=?',
          1,
          JSON.stringify({ schemaVersion: 1, kind: 'future-restriction' })
        );
      });
      await setRequiredFeature(root, scope, feature);
      await expectInspectionStop(
        root,
        scope === 'server' ? 'server-policy' : `workspace-policy:${seeded.team.workspaceId}`,
        feature
      );
    }
  );

  it.each(['server', 'workspace'])(
    'checks a required %s feature beside a malformed declaration',
    async (scope) => {
      const root = await copyRoot(seeded.afterBackupRoot);
      const feature = 'example.extension.v2';
      const entries = scope === 'server' ? [42, feature] : [feature, 42];
      for (const entry of entries) await setRequiredFeature(root, scope, entry);
      await expectInspectionStop(
        root,
        scope === 'server' ? 'server-policy' : `workspace-policy:${seeded.team.workspaceId}`,
        feature
      );
    }
  );

  it('refuses a damaged backup even with prior acceptance', async () => {
    const backup = await copyRoot(seeded.backupRoot);
    const root = await copyRoot(seeded.afterBackupRoot);
    const before = restoreTargetDigest(root);
    await writeFile(coreDbPath(backup), 'invalid backup');
    const message = await runDataRootRestoreCli(
      [
        '--backup-root',
        backup,
        '--data-root',
        root,
        '--allow-backup-access-for',
        'core,server-policy',
      ],
      () => {}
    ).then(
      () => '',
      (error: Error) => error.message
    );
    expect(message).toMatch(/backup|inventory|digest/i);
    expect(message).not.toContain('--allow-backup-access-for');
    expect(restoreTargetDigest(root)).toBe(before);
  });

  it.each([
    'server',
    'workspace',
    'server-shape',
    'server-duplicate',
    'workspace-syntax',
    'workspace-owner',
    'workspace-no-boundary',
    'server-feature',
    'workspace-feature',
    'server-missing-version',
    'empty',
    'missing',
    'directory',
    'sidecar',
    'record',
    'channel-expiry',
    'channel-lifecycle',
    'channel-scope',
    'version',
    'table',
    'decision',
  ])('requires explicit acceptance for damaged %s input', async (kind) => {
    const root = await copyRoot(seeded.afterBackupRoot);
    if (kind === 'empty') await writeFile(coreDbPath(root), '');
    else if (kind === 'missing' || kind === 'directory') {
      await rm(coreDbPath(root));
      if (kind === 'directory') await mkdir(coreDbPath(root));
    } else if (kind === 'sidecar') await mkdir(`${coreDbPath(root)}-journal`);
    else if (kind === 'server-feature') await setRequiredFeature(root, 'server', 42);
    else if (kind === 'workspace-feature') await setRequiredFeature(root, 'workspace', 42);
    else if (kind === 'workspace-no-boundary') putWorkspaceProhibition(root, false);
    else if (kind === 'server-missing-version') {
      const path = join(root, 'config', 'server.jsonc');
      const before = await readFile(path, 'utf8');
      await writeFile(path, applyEdits(before, modify(before, ['schemaVersion'], undefined, {})));
    } else if (kind === 'workspace-owner') {
      const other = seeded.deletedWorkspaceId;
      const { document } = activePolicy(await copyRoot(seeded.backupRoot), {
        kind: 'workspace',
        workspaceId: other,
      });
      expect(document.statements.length).toBeGreaterThan(0);
      damagePolicy(root, workspaceScope(), (update) => {
        update(
          'policy_revision_statements',
          'lifetime_anchor_owner_id=?, lifetime_anchor_id=?',
          2,
          other,
          other
        );
        update('policy_revision_statement_resources', 'container_owner_id=?', 2, other);
      });
    } else if (kind === 'workspace-syntax')
      await writeFile(
        join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc'),
        '{'
      );
    else if (kind === 'server-duplicate')
      await setServerControls(root, 'context-preset', ['owner-direct', 'owner-direct']);
    else if (kind === 'server-shape')
      await writeFile(join(root, 'config', 'server.jsonc'), '{"policy":false}');
    else if (kind === 'workspace')
      damagePolicy(root, workspaceScope(), (update) => {
        update('policy_revision_statement_actions', 'item_ordinal=9', 1);
      });
    else if (kind === 'server') await writeFile(join(root, 'config', 'server.jsonc'), '{');
    else {
      const db = new Database(coreDbPath(root));
      try {
        if (kind === 'table') db.prepare('ALTER TABLE users RENAME TO missing_users').run();
        else if (kind === 'version')
          db.prepare('UPDATE openkit_access_tokens SET schema_version=0').run();
        else if (kind === 'decision')
          expect(
            db
              .prepare(
                `UPDATE permission_decisions SET resource_summary_json='{' WHERE decision_id=(
              SELECT r.decision_id FROM policy_heads h JOIN policy_revisions r ON r.revision_id=h.revision_id
              WHERE h.scope_kind='server' AND h.scope_id='server'
            )`
              )
              .run().changes
          ).toBe(1);
        else if (kind.startsWith('channel-')) {
          const owner = seeded.team.administrator.userId;
          const id = 'channel-fixture';
          const channel = { id: 'fixture', ends: `sha256:${'0'.repeat(64)}` };
          db.prepare(
            `INSERT INTO openkit_access_tokens
             (token_id, token_hash, owner_user_id, scope, status, issued_at,
              expires_at, revoked_at, issuer_ref_json, principal_ref_json)
             VALUES (?, 'fixture', ?, ?, 'active', '2026-12-26T00:00:00Z', ?, ?, ?, ?)`
          ).run(
            id,
            owner,
            kind === 'channel-scope' ? 'workspace-readonly' : 'user',
            kind === 'channel-expiry' ? 'invalid' : '2027-12-26T00:00:00Z',
            kind === 'channel-lifecycle' ? '2026-12-27T00:00:00Z' : null,
            JSON.stringify({ kind: 'user', id: owner }),
            JSON.stringify({ kind: 'integration', id, channel })
          );
        } else {
          // A server-admin Token cannot have a Workspace binding.
          expect(
            db
              .prepare(
                `INSERT INTO token_workspaces (token_id, workspace_id)
                 SELECT token_id, ? FROM openkit_access_tokens
                 WHERE token_id = ? AND scope = 'server-admin'`
              )
              .run(seeded.team.workspaceId, seeded.narrowedAdminTokenId).changes
          ).toBe(1);
        }
      } finally {
        db.close();
      }
    }
    const before = restoreTargetDigest(root);
    const message = await runDataRootRestoreCli(restoreArgs(root), () => {}).then(
      () => '',
      (error: Error) => error.message
    );
    const list = /--allow-backup-access-for\s+([^\s.]+)/.exec(message)?.[1];
    if (kind === 'server-duplicate') expect(message).toContain('Server Policy is invalid');
    if (kind === 'table') expect(message).toContain('required table users is missing');
    if (kind === 'workspace-owner') expect(message).toContain('Policy is invalid');
    expect(message).toContain(
      'only access Tokens proved usable in both Core databases may survive'
    );
    const coreDamage = [
      'record',
      'channel-expiry',
      'channel-lifecycle',
      'channel-scope',
      'version',
      'decision',
      'table',
      'missing',
      'empty',
      'directory',
      'sidecar',
    ].includes(kind);
    if (coreDamage) expect(list?.split(',')).toContain('core');
    else
      expect(list).toBe(
        kind.startsWith('server') ? 'server-policy' : `workspace-policy:${seeded.team.workspaceId}`
      );
    expect(restoreTargetDigest(root)).toBe(before);
    const result = await runDataRootRestoreCli(restoreArgs(root, list), () => {});
    expect(result.reconciliation.acceptedBackupAccessOwners).toEqual(list?.split(','));
    const db = new Database(coreDbPath(root), { readonly: true });
    try {
      expect(db.prepare('SELECT 1 FROM session LIMIT 1').get()).toBeUndefined();
      if (coreDamage)
        expect(
          db.prepare("SELECT 1 FROM openkit_access_tokens WHERE status='active' LIMIT 1").get()
        ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('opens an unchanged Vault value after whole-deployment restore and reports ended grants and shares and required review', async () => {
    const root = await copyRoot(seeded.afterBackupRoot);
    const result = await runDataRootRestoreCli(restoreArgs(root), () => {});
    expect(result.reconciliation.notices).toContain(VAULT_REVIEW_NOTICE);

    const vaultState = createVaultUnlockState({ dataRoot: root });
    try {
      await vaultState.unlock({ keyFilePath: seeded.vaultKeyPath });
      const opened = await vaultState.backend().resolve({
        referenceId: seeded.unchangedVaultReferenceId,
        version: 1,
        owner: { ownerScope: 'workspace', workspaceId: seeded.team.workspaceId },
      });
      const text = typeof opened === 'string' ? opened : Buffer.from(opened).toString('utf8');
      if (opened instanceof Uint8Array) opened.fill(0);
      expect(text).toBe('unchanged-vault-secret-value-1226');
    } finally {
      vaultState.lock();
      await shutdownCoreStorageClient(root);
    }
  });
});
