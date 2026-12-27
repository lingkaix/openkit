// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
  WorkspacePolicyDocumentSchema,
} from '@openkit/config-schema';
import { allocateEntityId, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { copyFileForCut, readCanonicalTextFileAsync, removePrivateTree } from '@openkit/storage';
import Database from 'better-sqlite3';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import ts from 'typescript6';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordServerAuditEvent } from '../audit-events.js';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { BootConfigError } from '../config/mode.js';
import { readAdmittedPolicyRevisionsOffMain } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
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
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { runDataRootRestoreCli } from '../workspace/data-root-restore-cli.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { withPrivateReadOnlyDatabase } from './migrate.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';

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
  readonly discordBindingRevision: string;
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

/** Records an admitted Server Policy document directly on a stopped deployment for test setup. */
async function installAdmittedServerPolicy(
  dataRoot: string,
  administratorId: string,
  statements: readonly Record<string, unknown>[]
): Promise<void> {
  const document = { schemaVersion: 1 as const, statements: [...statements] };
  const configPath = join(dataRoot, 'config', 'server.jsonc');
  const before = await readFile(configPath, 'utf8');
  const after = applyEdits(
    before,
    modify(before, ['policy', 'mediation'], document, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    })
  );
  await writeFile(configPath, after, 'utf8');
  const policyRevision = policyDigest(document);
  const decisionId = allocateEntityId('pd');
  await recordProductPermissionDecision({
    coreDb: { dataRoot },
    decisionId,
    ownerScope: 'server',
    policyEngineVersion: 'openkit-policy-kernel:v1',
    policySnapshotId: policyRevision,
    subjectSummary: { kind: 'human', id: administratorId },
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy-document', policyRevision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'policy_write_admitted',
    enforcementPoint: 'administration.configuration.apply',
  } as Parameters<typeof recordProductPermissionDecision>[0]);
  const nowIso = new Date().toISOString();
  await recordServerAuditEvent(dataRoot, {
    action: 'policy.write',
    actor: { kind: 'user', id: administratorId },
    category: 'system',
    outcome: 'succeeded',
    permissionDecisionId: decisionId,
    resource: 'policy:server',
    policyWriteOutcome: {
      candidate: {
        artifactId: allocateEntityId('ar'),
        version: 1,
        digest: policyRevision,
      },
      decider: { kind: 'human', id: administratorId },
      decidedAt: nowIso,
      approval: {
        proposalDigest: policyRevision,
        policyRevision,
        authorizationRevision: policyRevision,
      },
      validation: 'valid',
      persistedRevision: policyRevision,
      activeRevision: policyRevision,
      outcome: 'active',
    },
    summary: 'Admitted Server Policy applied.',
  });
  await shutdownCoreStorageClient(dataRoot, { drain: true });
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

  // Extra active user that will be absent from the replaced deployment to test missing-user disablement.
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

  // Seed one active Discord binding, one open pairing challenge, one disclosure, and one verification code before backup.
  const discordBindingRevision = randomUUID();
  {
    const db = new Database(coreDbPath(team.dataRoot), { fileMustExist: true });
    try {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO channel_account_bindings (revision, channel_kind, external_account_id, user_id, paired_at, revoked_at)
         VALUES (?, 'discord', '123456789012345678', ?, ?, NULL)`
      ).run(discordBindingRevision, team.member.userId, nowMs);
      db.prepare(
        `INSERT INTO channel_pairing_challenges (digest, channel_kind, user_id, expires_at, consumed_at)
         VALUES (?, 'discord', ?, ?, NULL)`
      ).run('a'.repeat(64), team.member.userId, nowMs + 600_000);
      db.prepare(
        `INSERT INTO channel_disclosures (token_digest, channel_kind, external_account_id, binding_revision, workspace_id, thread_id, pending_request_id, kind, content_digest, expires_at)
         VALUES (?, 'discord', '123456789012345678', ?, ?, ?, 'apr_00000000-0000-7000-8000-000000000001', 'approval', ?, ?)`
      ).run(
        'b'.repeat(64),
        discordBindingRevision,
        team.workspaceId,
        deletedThreadId,
        'c'.repeat(64),
        nowMs + 600_000
      );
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

  // 8. Unbind Discord binding & remove vanished user from replaced Core (simulating absent user)
  //    & add an admitted Server Policy prohibiting owner from workspace.write.
  {
    const db = new Database(coreDbPath(team.dataRoot), { fileMustExist: true });
    try {
      db.prepare('UPDATE channel_account_bindings SET revoked_at = ? WHERE revision = ?').run(
        Date.now(),
        discordBindingRevision
      );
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
    discordBindingRevision,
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
      users: 'auth/better-auth-native.ts (reconciled)',
      account: 'auth/better-auth-native.ts (reconciled)',
      openkit_access_tokens: 'auth/identity-tx.ts (reconciled / ended on unreadable Core)',
      server_settings: 'auth/identity-tx.ts (default server admin token reconciled)',
      channel_account_bindings: 'channels/discord-storage.ts (reconciled)',
      channel_pairing_challenges: 'channels/discord-storage.ts (ended)',
      channel_disclosures: 'channels/discord-storage.ts (ended)',
      workspace_registry: 'workspace/data-root-restore-endings.ts (present owner carried)',
      workspace_members: 'auth/membership-copy.ts (reconciled)',
      workspace_invitations: 'auth/membership-copy.ts (reconciled)',
      permission_decisions: 'policy/policy-storage.ts (admitted Server policy.write carried)',
      audit_events: 'audit-events.ts (admitted Server policy.write carried + backup.restore)',
      nanohost_integration_identities: 'hosts/nanohost-transport-storage-ops.ts (reconciled)',
      nanohost_transport_tokens: 'hosts/nanohost-transport-storage-ops.ts (reconciled)',
    } as const;

    const accessFiles = [
      'auth/identity-tx.ts',
      'auth/identity-storage.ts',
      'auth/better-auth-native.ts',
      'auth/identity-port.ts',
      'policy/authority-evaluator.ts',
      'policy/admitted-document.ts',
      'policy/policy-storage.ts',
      'channels/discord-storage.ts',
      'hosts/nanohost-transport-storage-ops.ts',
    ];
    // Tables read by those files that are NOT access-granting state (or explicitly deferred to vault-2b).
    const nonGrantingOrDeferred = new Set([
      'sqlite_master',
      'json_each',
      'rotation_family',
      'idempotency_requests',
      'control_threads',
      'control_turns',
      'lifecycle_original_commits',
      'nanohost_runtime_targets',
      'vault_references',
      'vault_grants',
      'vault_injection_plans',
      'vault_injection_receipts',
      'vault_use_records',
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
        if (!covered.has(table) && !nonGrantingOrDeferred.has(table)) {
          uncovered.push(`${rel}:${table}`);
        }
      }
    }
    expect([...new Set(uncovered)].sort()).toEqual([]);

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
      'Vault history': {
        status: 'documented-exception',
        reason:
          'Vault restore reconciliation and open emergency stop carry-over land separately because older launches require proof from the Host; restore output warns that backup credentials and post-backup emergency stops have to be checked on the Host.',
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

  it('keeps ended sessions, passwords, Tokens, delegations, Users, Host enrolments, pairings, memberships, invitations, Policies, and deleted Workspaces ended through the public interface', async () => {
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
    expect(summary.reconciliation.disabledUsersMissingInReplaced).toEqual([seeded.missingUserId]);
    expect(summary.notices.some((n) => n.includes(seeded.missingUserId))).toBe(true);
    expect(
      summary.notices.some((n) =>
        /Credentials and their permissions are those of the backup.*have to be checked.*Emergency credential stops requested after that backup are not known to the restored Core.*checked and removed on the Host/i.test(
          n
        )
      )
    ).toBe(true);
    expect(summary.reconciliation.counts.endedSessions).toBeGreaterThan(0);
    expect(summary.reconciliation.counts.endedVerificationCodes).toBe(1);
    expect(summary.reconciliation.counts.reconciledUserAccounts).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.endedAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.narrowedAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.endedHostEnrolments).toBe(1);
    expect(summary.reconciliation.counts.endedHostTokens).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.endedChannelBindings).toBe(1);
    expect(summary.reconciliation.counts.endedChannelChallenges).toBe(1);
    expect(summary.reconciliation.counts.endedChannelDisclosures).toBe(1);
    expect(summary.reconciliation.counts.removedWorkspaceMembers).toBeGreaterThanOrEqual(2);
    expect(summary.reconciliation.counts.revokedWorkspaceInvitations).toBeGreaterThanOrEqual(1);
    expect(summary.reconciliation.counts.serverPolicyApplied).toBe(true);
    expect(summary.reconciliation.counts.restrictedDeletedWorkspacePolicies).toBe(1);

    // No private read-only DB inspection directories may remain beside dataRoot or inside published dataRoot.
    expect(
      (await readdir(dirname(dataRoot))).filter((name) => name.startsWith('.openkit-restore-ro'))
    ).toEqual([]);
    expect(
      (await readdir(dataRoot)).filter((name) => name.startsWith('.openkit-restore-ro'))
    ).toEqual([]);

    // Inspect stored rows directly for tables without read endpoints (verification, channel bindings/challenges/disclosures, nanohost, restore audit).
    {
      const coreDb = new Database(coreDbPath(dataRoot), { fileMustExist: true, readonly: true });
      try {
        expect(coreDb.prepare('SELECT COUNT(*) AS n FROM session').get()).toEqual({ n: 0 });
        expect(coreDb.prepare('SELECT COUNT(*) AS n FROM verification').get()).toEqual({ n: 0 });
        expect(
          coreDb
            .prepare('SELECT revoked_at FROM channel_account_bindings WHERE revision = ?')
            .get(seeded.discordBindingRevision)
        ).toEqual({ revoked_at: expect.any(Number) });
        expect(
          coreDb
            .prepare(
              'SELECT COUNT(*) AS n FROM channel_pairing_challenges WHERE consumed_at IS NULL'
            )
            .get()
        ).toEqual({ n: 0 });
        expect(coreDb.prepare('SELECT COUNT(*) AS n FROM channel_disclosures').get()).toEqual({
          n: 0,
        });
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

      // 3. Disabled outsider and missing vanished user cannot sign in.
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

      // 5. Removed member still has no access to team.workspaceId AND no access to deletedWorkspaceId (owner only!).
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
      ).toBe(403);
      expect(
        (
          await core.call(
            'workspace.read',
            { workspaceId: seeded.deletedWorkspaceId },
            memberSession
          )
        ).status
      ).toBe(403);
      // Owner still has access to deletedWorkspaceId, and Core accepted the restricted Workspace Policy
      // (allow permission dropped, managed-boundary restriction kept!).
      expect(
        (
          await core.call(
            'workspace.read',
            { workspaceId: seeded.deletedWorkspaceId },
            ownerSession
          )
        ).status
      ).toBe(200);
      const deletedWsConfig = parseJsonc(
        await readFile(
          join(dataRoot, 'workspaces', seeded.deletedWorkspaceId, 'config', 'workspace.jsonc'),
          'utf8'
        )
      ) as {
        workspace: {
          policy?: { mediation?: { statements: Array<{ kind: string; effect?: string }> } };
        };
      };
      const remainingStatements = deletedWsConfig.workspace.policy?.mediation?.statements ?? [];
      expect(remainingStatements.some((s) => s.kind === 'managed-boundary')).toBe(true);
      expect(remainingStatements.some((s) => s.kind === 'permission' && s.effect === 'allow')).toBe(
        false
      );

      // 6. Server Policy prohibition on owner (`workspace.write`) is enforced through BOTH session and Token!
      const blockedBySession = await core.call(
        'workspace.create',
        { name: 'Blocked By Server Policy' },
        ownerSession
      );
      expect(blockedBySession.status).toBe(403);
      const blockedByToken = await core.call(
        'thread.create',
        {
          workspaceId: seeded.team.workspaceId,
          name: 'Blocked Token Thread',
          visibility: 'workspace',
        },
        bearer(seeded.keptTokenSecret)
      );
      expect(blockedByToken.status).toBe(403);
    } finally {
      await core.stop();
    }
  });

  it('keeps an emptied decided Server Policy decided (shipped defaults do not return), carries present Workspace ownership, and keeps restrictions authored by a disabled user usable by the present owner', async () => {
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

    // Take backup BEFORE any Server Policy write and BEFORE ownership transfer + disable.
    const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);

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

    const restoreRun = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      team.dataRoot
    );
    expect(restoreRun.code, restoreRun.output).toBe(0);

    // 1. Emptied Server Policy stays decided (`policyWriteEffect === 'took-effect'`), so shipped defaults do NOT return.
    const admission = await readAdmittedPolicyRevisionsOffMain(team.dataRoot);
    await shutdownCoreStorageClient(team.dataRoot, { drain: true });
    expect(admission.policyWriteEffect).toBe('took-effect');

    // 2. Present owner (member) still owns the Workspace, can open Threads, and can change the Policy
    //    authored by the now-disabled former owner (A-POL-93), while the restriction holds against outsider.
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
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

  it('handles unreadable owners separately: Core unreadable ends all Tokens and supports recover-access -> user.disable; single unreadable Workspace DB still keeps disabled users disabled', async () => {
    // Part A: Core DB unreadable -> refuses without statement, succeeds with statement, keeps backup passwords,
    // ends all sessions & Tokens (A-FLT-74), and proves recover-access Token can run user.disable.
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
        /Users disabled and Workspace members removed after .* have access again/i.test(n)
      )
    ).toBe(true);
    expect(
      acceptedSummary.notices.some(
        (n) => n.includes('recover-access') && n.includes('user.disable') && /enable/i.test(n)
      )
    ).toBe(true);

    // Issue recovery admin Token with openkit-operator while Core is stopped so the administrator
    // regains active server-admin authority after A-FLT-74 ended all Tokens.
    const recoveryOutputPath = join(await fixtureRoot(), 'recovery-envelope.json');
    const recoveryExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await runOpenKitOperatorCli(
      [
        'admin',
        'recover-access',
        '--data-root',
        coreUnreadableRoot,
        '--owner-user-id',
        seeded.team.administrator.userId,
        '--expires-at',
        recoveryExpiresAt,
        '--output',
        recoveryOutputPath,
        '--confirm',
        `issue-server-admin-token:${seeded.team.administrator.userId}:${recoveryExpiresAt}`,
      ],
      { write: () => undefined }
    );
    const envelope = JSON.parse(await readFile(recoveryOutputPath, 'utf8')) as {
      token: string;
    };
    expect(envelope.token).toMatch(/^okt_/);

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
      // Backup password still works on sign-in, and the recovery Token grants administrator authority
      // to the administrator's signed-in session (and authenticates Token reads).
      expect((await signInWithPassword(coreA, seeded.team.owner.email, DEFAULT_PASSWORD)).ok).toBe(
        true
      );
      expect((await coreA.call('workspace.list', {}, bearer(envelope.token))).status).toBe(200);
      const adminSignInA = await signInWithPassword(
        coreA,
        seeded.team.administrator.email,
        DEFAULT_PASSWORD
      );
      expect(adminSignInA.ok).toBe(true);
      const disabled = ok(
        await callBound(
          coreA,
          'user.disable',
          { targetUserId: seeded.team.member.userId },
          adminSignInA.ok ? adminSignInA.session : bearer(envelope.token)
        )
      );
      expect(disabled).toBeDefined();
      expect((await signInWithPassword(coreA, seeded.team.member.email, DEFAULT_PASSWORD)).ok).toBe(
        false
      );
      // Even with all Tokens ended on operator acceptance, a backup Workspace restriction still holds
      // against an active member of that Workspace whom the restriction excludes!
      const ownerSignInA = await signInWithPassword(
        coreA,
        seeded.team.owner.email,
        DEFAULT_PASSWORD
      );
      expect(ownerSignInA.ok).toBe(true);
      if (ownerSignInA.ok) {
        expect(
          (
            await coreA.call(
              'workspace.read',
              { workspaceId: seeded.deletedWorkspaceId },
              ownerSignInA.session
            )
          ).status
        ).toBe(200);
        // deletedThreadId was restricted to readers: [team.member], excluding active owner (non-disclosure 404).
        expect(
          (
            await coreA.call(
              'thread.read',
              { workspaceId: seeded.deletedWorkspaceId, threadId: seeded.deletedThreadId },
              ownerSignInA.session
            )
          ).status
        ).toBe(404);
      }
    } finally {
      await coreA.stop();
    }

    // Part B: Tampered unadmitted Server Policy in replaced refuses naming server-policy.
    const unadmittedRoot = await copyRoot(seeded.afterBackupRoot);
    await writeFile(
      join(unadmittedRoot, 'config', 'server.jsonc'),
      applyEdits(
        await readFile(join(unadmittedRoot, 'config', 'server.jsonc'), 'utf8'),
        modify(
          await readFile(join(unadmittedRoot, 'config', 'server.jsonc'), 'utf8'),
          ['policy', 'mediation'],
          {
            schemaVersion: 1,
            statements: [
              serverProhibitUserStatement(
                'forged-unadmitted',
                seeded.team.administrator.userId,
                seeded.team.member.userId,
                ['workspace.write']
              ),
            ],
          },
          { formattingOptions: { insertSpaces: true, tabSize: 2 } }
        )
      ),
      'utf8'
    );
    const refusedPolicy = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      unadmittedRoot
    );
    expect(refusedPolicy.code).not.toBe(0);
    expect(refusedPolicy.output).toContain('server-policy');
    expect(refusedPolicy.output).toMatch(/no admitted policy\.write decision/i);

    // Part C: Single unreadable Workspace DB while Core is readable -> refuses ONLY that Workspace
    // naming the SQLite reason, emits a removed-members notice on acceptance, and still keeps outsider disabled!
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
    expect(refusedWs.output).toMatch(/SQLite/i);
    expect(refusedWs.output).not.toContain('- core:');

    const acceptedWs = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      wsUnreadableRoot,
      '--allow-backup-access-for',
      `workspace:${seeded.team.workspaceId}`
    );
    expect(acceptedWs.code, acceptedWs.output).toBe(0);
    const acceptedWsSummary = JSON.parse(acceptedWs.output) as { notices: string[] };
    expect(
      acceptedWsSummary.notices.some(
        (n) =>
          n.includes(seeded.team.workspaceId) &&
          /Workspace members removed from .* after .* have access again/i.test(n)
      )
    ).toBe(true);

    const coreC = await startCore({ dataRoot: wsUnreadableRoot, mode: 'server' });
    try {
      // Disabled outsider STILL cannot sign in because Core WAS compared!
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

    // 10. Direct API restoreDataRootBackup with replaces: 'none' on an isolated empty directory succeeds
    //     and emits both password-backup notice and temporary credentials notice.
    const isolatedEmpty = join(await fixtureRoot(), 'isolated-empty-none');
    const noneResult = await restoreDataRootBackup({
      backupRoot: localBackup,
      dataRoot: isolatedEmpty,
      replaces: 'none',
    });
    expect(noneResult.replacedDataRoot).toBeNull();
    expect(noneResult.reconciliation.replacesMode).toBe('none');
    expect(noneResult.reconciliation.operatorAcceptedBackupAccess).toBe(true);
    expect(noneResult.reconciliation.notices.some((n) => n.includes('recover-access'))).toBe(true);
    expect(
      noneResult.reconciliation.notices.some((n) =>
        /Users disabled and Workspace members removed after .* have access again/i.test(n)
      )
    ).toBe(true);
    expect(
      noneResult.reconciliation.notices.some((n) =>
        /Credentials and their permissions are those of the backup/i.test(n)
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

  it('carries a post-backup new Workspace owner, post-backup Workspace Policy changes, and Server Policy prohibitions for post-backup and existing members', async () => {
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

    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const newcomerAfter = await openSession(core, 'newowner', 'sign-in');
      const formerOwnerAfter = await openSession(core, 'owner', 'sign-in');
      const outsiderAfter = await openSession(core, 'outsider', 'sign-in');
      const memberAfter = await openSession(core, 'member', 'sign-in');

      // New owner owns the Workspace, opens Threads, and can change Workspace Policy.
      const wsAfter = ok(
        await core.call('workspace.read', { workspaceId: team.workspaceId }, newcomerAfter.session)
      ) as { ownerUserId: string };
      expect(wsAfter.ownerUserId).toBe(newcomer.userId);
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: preBackupThreadId },
            newcomerAfter.session
          )
        ).status
      ).toBe(200);

      // Former owner and outsider do NOT see the post-backup restricted Thread (404).
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: preBackupThreadId },
            formerOwnerAfter.session
          )
        ).status
      ).toBe(404);
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: preBackupThreadId },
            outsiderAfter.session
          )
        ).status
      ).toBe(404);

      // Prohibited member gets 403 on write, and the carried Server Policy retains the post-backup prohibition.
      expect(
        (
          await core.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: 'Blocked Write', visibility: 'workspace' },
            memberAfter.session
          )
        ).status
      ).toBe(403);
      const restoredServerConfig = await readFile(
        join(team.dataRoot, 'config', 'server.jsonc'),
        'utf8'
      );
      expect(restoredServerConfig).toContain('prohibit-post-backup-user');
      expect(restoredServerConfig).toContain('usr_00000000-0000-7000-8000-000000000099');

      // New owner can change Workspace Policy cleanly after restore.
      await restrictThread(core, team.workspaceId, newcomerAfter, {
        target: preBackupThreadId,
        readers: [newcomerAfter, team.member, formerOwnerAfter],
      });
      expect(
        (
          await core.call(
            'thread.read',
            { workspaceId: team.workspaceId, threadId: preBackupThreadId },
            formerOwnerAfter.session
          )
        ).status
      ).toBe(200);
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

async function setWorkspaceMediation(root: string, document: unknown) {
  const path = join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc');
  const before = await readFile(path, 'utf8');
  await writeFile(
    path,
    applyEdits(before, modify(before, ['workspace', 'policy', 'mediation'], document, {}))
  );
}

async function setServerControls(root: string, kind: string, ids: string[]) {
  const path = join(root, 'config', 'server.jsonc');
  const before = await readFile(path, 'utf8');
  const author = seeded.team.administrator.userId;
  const statements = ids.map((id, index) => {
    const control = serverProhibitUserStatement(`control-${index}`, author, author, [
      'workspace.configure',
    ]);
    if (kind === 'context-preset') control.effect = 'allow';
    control.scope.resources[0]!.container = { owner: { kind: 'server' }, kind, id };
    return control;
  });
  const document = PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements });
  await writeFile(path, applyEdits(before, modify(before, ['policy', 'mediation'], document, {})));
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

async function putWorkspaceProhibition(root: string, withBoundary: boolean) {
  const {
    workspaceId,
    owner: { userId },
  } = seeded.team;
  const owner = { kind: 'workspace', workspaceId };
  const resources = [
    { kind: 'container', container: { owner, kind: 'thread', id: allocateEntityId('th') } },
  ];
  const envelope = {
    author: { kind: 'human', id: userId },
    authority: { kind: 'human', userId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    state: 'active',
    lifetime: { anchor: { owner, kind: 'workspace', id: workspaceId } },
  };
  const boundary = {
    ...envelope,
    kind: 'managed-boundary',
    id: 'private-thread',
    scope: { subjects: [], actions: [], resources },
  };
  const prohibition = {
    ...envelope,
    kind: 'permission',
    id: 'deny-thread',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    scope: { subjects: [{ kind: 'human', id: userId }], actions: ['thread.read'], resources },
  };
  const statements = [boundary, prohibition];
  const config = {
    schemaVersion: 1,
    requiredFeatures: [WORKSPACE_RESOURCE_POLICY_FEATURE],
    workspace: { name: 'Private', policy: { mediation: { schemaVersion: 1, statements } } },
  };
  WorkspaceConfigSchema.parse(config);
  prohibition.scope.actions = ['future.operation'];
  if (!withBoundary) statements.shift();
  await writeFile(
    join(root, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
    JSON.stringify(config)
  );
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
      await setWorkspaceMediation(root, { schemaVersion: 1, statements: [] });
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
        if (site === 'server')
          vi.spyOn(PolicyDocumentV1Schema, 'safeParse').mockImplementation(fail);
        if (site === 'workspace' || site === 'mixed')
          vi.spyOn(WorkspacePolicyDocumentSchema, 'safeParse').mockImplementation(fail);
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
    await putWorkspaceProhibition(root, true);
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
      } else {
        const path = workspace
          ? join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc')
          : join(root, 'config', 'server.jsonc');
        const before = await readFile(path, 'utf8');
        const key = kind.endsWith('-policy')
          ? [...(workspace ? ['workspace'] : []), 'policy', 'mediation']
          : [];
        await writeFile(
          path,
          applyEdits(before, modify(before, [...key, 'schemaVersion'], 42, {}))
        );
      }
      const owner = workspace
        ? `workspace-policy:${seeded.team.workspaceId}`
        : kind === 'record'
          ? await allOwners()
          : 'server-policy';
      await expectInspectionStop(root, owner, 'Use the release of the deployment being replaced');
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
      const policy = {
        schemaVersion: 1,
        statements: [{ id: 'new-form', kind: 'future-restriction' }],
      };
      if (scope === 'workspace') await setWorkspaceMediation(root, policy);
      else {
        const path = join(root, 'config', 'server.jsonc');
        const before = await readFile(path, 'utf8');
        await writeFile(
          path,
          applyEdits(before, modify(before, ['policy', 'mediation'], policy, {}))
        );
      }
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
    else if (kind === 'workspace-no-boundary') await putWorkspaceProhibition(root, false);
    else if (kind === 'server-missing-version') {
      const path = join(root, 'config', 'server.jsonc');
      const before = await readFile(path, 'utf8');
      await writeFile(path, applyEdits(before, modify(before, ['schemaVersion'], undefined, {})));
    } else if (kind === 'workspace-owner') {
      const path = join(
        seeded.backupRoot,
        'workspaces',
        seeded.deletedWorkspaceId,
        'config',
        'workspace.jsonc'
      );
      const config = await readFile(path, 'utf8');
      const document = WorkspacePolicyDocumentSchema.parse(
        parseJsonc(config).workspace.policy.mediation
      );
      expect(document.statements.length).toBeGreaterThan(0);
      await writeFile(
        join(root, 'workspaces', seeded.team.workspaceId, 'config', 'workspace.jsonc'),
        config
      );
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
      await setWorkspaceMediation(root, { schemaVersion: 1, statements: [{}] });
    else if (kind === 'server') await writeFile(join(root, 'config', 'server.jsonc'), '{');
    else {
      const db = new Database(coreDbPath(root));
      try {
        if (kind === 'table') db.prepare('ALTER TABLE users RENAME TO missing_users').run();
        else if (kind === 'version')
          db.prepare('UPDATE openkit_access_tokens SET schema_version=0').run();
        else if (kind === 'decision')
          db.prepare(
            "UPDATE permission_decisions SET resource_summary_json='{' WHERE action='workspace.configure' AND json_extract(context_summary_json,'$.operation')='policy.write'"
          ).run();
        else db.prepare("UPDATE openkit_access_tokens SET workspace_ids_json = '{'").run();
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

  it('opens a Vault value unchanged in both backup and replaced deployment after whole-deployment restore and warns about backup Vault values', async () => {
    const root = await copyRoot(seeded.afterBackupRoot);
    const result = await runDataRootRestoreCli(restoreArgs(root), () => {});
    expect(
      result.reconciliation.notices.some((notice) =>
        /Vault values, credentials and their permissions are those of the backup.*including any withdrawn or replaced after that backup.*withdraw or rotate any affected secret/i.test(
          notice
        )
      )
    ).toBe(true);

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
