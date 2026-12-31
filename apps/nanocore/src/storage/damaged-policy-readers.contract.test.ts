// openkit-test-platform: posix

import { readFile, rm, writeFile } from 'node:fs/promises';
import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import {
  allocateEntityId,
  POLICY_EVALUATED_RULES_MAX_ENTRIES,
  type PolicyDocumentV1,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { readWorkspacePolicyHeadForResourceRequest } from '../policy/resource-policy-requests.js';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import {
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  seedTeam,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { workspaceDbPath } from './db.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { coreTarget } from './workspace-target.js';

// A-POL-21/22/33/39/75. Only a stopped copy can have a foreign Workspace revision or a Server head with inconsistent group rows.
let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterEach(async () => {
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('PermissionDecision evaluated rules contract (sprint-access 4.1)', () => {
  it('serves permission.decision-read with document, rulesTruncated, independent Server vs Workspace unknown state, and admin-only visibility on a real Core', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core } = await openWorkers(seed);
    const thread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Policy comparison thread', visibility: 'workspace' },
        owner.session
      )
    );
    const threadContainer = {
      kind: 'container' as const,
      container: {
        owner: { kind: 'workspace' as const, workspaceId },
        kind: 'thread' as const,
        id: thread.id,
      },
    };
    const workspaceAnchor = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    };

    // 1. Admit a Server Policy statement with id `shared-rule`.
    const candidate = await proposePolicy(core, provider, administrator, () => ({
      schemaVersion: 1,
      statements: [
        {
          id: 'shared-rule',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
          scope: {
            subjects: [{ kind: 'human', id: owner.userId }],
            actions: ['vault.use'],
            resources: [{ kind: 'container', container: workspaceAnchor }],
          },
        },
      ],
    }));
    ok(await core.call('administration.configuration-apply', candidate, administrator.session));
    const savedServerDoc = await readAdmittedPolicyDocumentOffMain(core.dataRoot);
    const savedServerStmt = savedServerDoc.statements.find((s) => s.id === 'shared-rule')!;

    // 2. Write a valid Workspace Policy document with the SAME statement id `shared-rule`.
    const workspaceBoundary: PolicyDocumentV1['statements'][number] = {
      id: 'managed-thread-boundary',
      kind: 'managed-boundary',
      state: 'active',
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: { subjects: [], actions: [], resources: [threadContainer] },
      lifetime: { anchor: workspaceAnchor },
    };
    const workspaceRule: PolicyDocumentV1['statements'][number] = {
      id: 'shared-rule',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      grant: { kind: 'ordinary' },
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['workspace.write'],
        resources: [threadContainer],
      },
      lifetime: { anchor: workspaceAnchor },
    };
    await joinWorkspace(core, workspaceId, owner, administrator);
    const desk = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Policy review', visibility: 'workspace' },
        administrator.session
      )
    );
    const raised = ok(
      await core.call(
        'workspace.resource-access-request',
        {
          workspaceId,
          threadId: desk.id,
          change: {
            resource: { family: 'thread', id: thread.id },
            replacement: { schemaVersion: 1, statements: [workspaceBoundary, workspaceRule] },
          },
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'approval.respond',
        {
          workspaceId,
          threadId: desk.id,
          approvalRequestId: raised.id,
          turnId: raised.turnId,
          decision: 'granted',
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'workspace.resource-access-apply',
        {
          workspaceId,
          threadId: desk.id,
          approvalRequestId: raised.id,
          confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
        },
        administrator.session
      )
    );
    // Publication stamps the author and time. Compare the two actually stored rules.
    const { document: workspaceDoc, headRevisionId } =
      await readWorkspacePolicyHeadForResourceRequest({ dataRoot: core.dataRoot }, workspaceId);
    const savedWorkspaceStmt = workspaceDoc.statements.find((s) => s.id === 'shared-rule')!;
    const ordinaryAdminToken = await issueToken(core, administrator, administrator, {
      scope: 'workspace-readonly',
      workspaceIds: [workspaceId],
    });
    const serverAdminToken = await issueToken(core, administrator, administrator, {
      scope: 'server-admin',
    });
    const ordinaryAdminBearer = { authorization: `Bearer ${ordinaryAdminToken.token}` };
    const serverAdminBearer = { authorization: `Bearer ${serverAdminToken.token}` };

    await core.stop();

    // 3. Record three Workspace decisions: shared-rule (both documents), truncated (64 entries), legacy NULL.
    const workspaceDb = { scope: 'workspace' as const, dataRoot: core.dataRoot, workspaceId };
    const sharedDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: sharedDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'workspace.write',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'deny',
      reasonCode: 'prohibited',
      enforcementPoint: 'vault.binding-deliver@decide',
      evaluatedRules: {
        schemaVersion: 1,
        entries: [
          {
            document: 'server',
            statementId: 'shared-rule',
            digest: effectivePolicyStatementDigest(savedServerStmt, savedServerDoc),
            role: 'decided',
          },
          {
            document: 'workspace',
            statementId: 'shared-rule',
            digest: effectivePolicyStatementDigest(savedWorkspaceStmt, workspaceDoc),
            role: 'matched',
          },
        ],
        truncated: false,
      },
      auditActor: { kind: 'user', id: owner.userId },
    });

    const truncatedDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: truncatedDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'vault.use',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'deny',
      reasonCode: 'prohibited',
      enforcementPoint: 'vault.binding-deliver@decide',
      evaluatedRules: {
        schemaVersion: 1,
        entries: Array.from({ length: POLICY_EVALUATED_RULES_MAX_ENTRIES }, (_, index) => ({
          document: 'server' as const,
          statementId: `bulk-${String(index).padStart(2, '0')}`,
          digest: policyDigest(`bulk-${index}`),
          role: 'decided' as const,
        })),
        truncated: true,
      },
      auditActor: { kind: 'user', id: owner.userId },
    });

    const legacyDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: legacyDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'vault.use',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'vault.binding-deliver@decide',
      auditActor: { kind: 'user', id: owner.userId },
    });

    // 4. Restart Core with both valid Server Policy and valid Workspace Policy.
    await shutdownAllCoreStorageClients();
    const live = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const adminReadShared = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        administrator.session
      )
    );
    expect(adminReadShared.rules).toEqual([
      { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
      { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'same' },
    ]);
    expect(adminReadShared.rulesTruncated).toBe(false);
    expect(adminReadShared.permissionDecision).not.toHaveProperty('evaluatedRules');

    // Administrator with active server-admin Token gets rules and rulesTruncated.
    const adminTokenRead = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        serverAdminBearer
      )
    );
    expect(adminTokenRead.rules).toEqual(adminReadShared.rules);
    expect(adminTokenRead.rulesTruncated).toBe(false);

    // Truncated decision reports rulesTruncated: true; legacy NULL decision omits rulesTruncated.
    const adminReadTruncated = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: truncatedDecisionId },
        administrator.session
      )
    );
    expect(adminReadTruncated.rulesTruncated).toBe(true);
    expect(adminReadTruncated.rules).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);

    const adminReadLegacy = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: legacyDecisionId },
        administrator.session
      )
    );
    expect(adminReadLegacy.rules).toBeNull();
    expect('rulesTruncated' in adminReadLegacy).toBe(false);

    // Non-administrators (member, owner) and an administrator presenting a non-admin Token get neither field.
    for (const caller of [member.session, owner.session, ordinaryAdminBearer] as const) {
      const nonAdminRead = ok(
        await live.call(
          'permission.decision-read',
          { workspaceId, decisionId: sharedDecisionId },
          caller
        )
      );
      expect('rules' in nonAdminRead).toBe(false);
      expect('rulesTruncated' in nonAdminRead).toBe(false);
    }

    // Revoking the server-admin Token immediately refuses access and leaks no rules.
    ok(
      await live.call(
        'credential.revoke',
        { kind: 'access-token', id: serverAdminToken.tokenId },
        administrator.session
      )
    );
    const endedTokenRead = await live.call(
      'permission.decision-read',
      { workspaceId, decisionId: sharedDecisionId },
      serverAdminBearer
    );
    expect([401, 403]).toContain(endedTokenRead.status);
    expect(endedTokenRead.raw).not.toContain('shared-rule');

    // 5. Make only Workspace Policy unreadable (anchored to a different Workspace ID, valid JSON/schema)
    // and restart Core -> Server rule stays 'same', Workspace rule becomes 'unknown' on a real Core.
    await live.stop();
    const otherWorkspaceId = allocateEntityId('ws');
    const otherOwner = { kind: 'workspace', workspaceId: otherWorkspaceId };
    const otherDocument = parseWorkspacePolicyDocument(otherWorkspaceId, {
      ...workspaceDoc,
      statements: workspaceDoc.statements.map((rule) => ({
        ...rule,
        scope: {
          ...rule.scope,
          resources: [
            { kind: 'container', container: { ...threadContainer.container, owner: otherOwner } },
          ],
        },
        lifetime: { anchor: { ...workspaceAnchor, owner: otherOwner, id: otherWorkspaceId } },
      })),
    });
    const db = new Database(workspaceDbPath(core.dataRoot, workspaceId), { fileMustExist: true });
    try {
      // Damage only ownership on the stopped copy. Keep the content digest valid and restore each trigger in the transaction.
      db.transaction(() => {
        const update = (table: string, change: string, count: number, ...values: string[]) => {
          const trigger = `${table}_no_update`;
          const original = db
            .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?")
            .pluck()
            .get(trigger);
          if (typeof original !== 'string') throw new Error('Missing Policy immutability trigger.');
          db.exec(`DROP TRIGGER ${trigger}`);
          const result = db
            .prepare(
              `UPDATE ${table} SET ${change} WHERE scope_kind='workspace' AND scope_id=? AND revision_id=?`
            )
            .run(...values, workspaceId, headRevisionId);
          expect(result.changes).toBe(count);
          db.exec(original);
        };
        update(
          'policy_revision_statements',
          'lifetime_anchor_owner_id=?, lifetime_anchor_id=?',
          2,
          otherWorkspaceId,
          otherWorkspaceId
        );
        update('policy_revision_statement_resources', 'container_owner_id=?', 2, otherWorkspaceId);
        update('policy_revisions', 'content_digest=?', 1, policyDigest(otherDocument));
      })();
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    const withUnreadableWorkspacePolicy = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
    });
    const readWithUnknownWorkspace = ok(
      await withUnreadableWorkspacePolicy.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        administrator.session
      )
    );
    expect(readWithUnknownWorkspace.rules).toEqual([
      { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
      { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'unknown' },
    ]);
    expect(readWithUnknownWorkspace.rulesTruncated).toBe(false);
  });
});

describe('Server Policy restricts named Users across credentials and contexts', () => {
  it('keeps own credential management and own Turn interruption available when Server Policy is unadmitted while refusing operations on others with 503', async () => {
    // A-POL-39, A-POL-75
    const { workspaceId, administrator, owner, member } = seed.team;
    const before = await openBeforeTheHost(seed);
    const memberOwnToken = await issueToken(before.core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const otherToken = await issueToken(before.core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const memberExtraSession = await openSession(before.core, 'member', 'sign-in');
    const memberTurn = await startTask(
      before.core,
      workspaceId,
      member,
      undefined,
      'Own waiting task under unadmitted policy.'
    );
    const ownerTurn = await startTask(
      before.core,
      workspaceId,
      owner,
      undefined,
      'Another person waiting task under unadmitted policy.'
    );
    const beforeMemberCreds = ok(
      await before.core.call('credential.list', {}, memberExtraSession.session)
    ) as { items: { kind: string; id: string; current?: boolean }[] };
    const extraSessionId = beforeMemberCreds.items.find(
      (item) => item.kind === 'auth-session' && item.current
    )?.id;
    expect(extraSessionId).toBeTruthy();

    const dataRoot = before.core.dataRoot;
    // Keep work paused while checking which interruption and credential operations remain available.
    await pauseAgentWork(before.core, administrator, true);
    await before.core.stop();

    // Keep the head and damage its normalized group evidence on the stopped Core.
    const db = new Database(coreTarget(dataRoot).dbPath, { fileMustExist: true });
    try {
      const changed = db
        .prepare(
          `INSERT INTO policy_revision_groups (scope_kind, scope_id, revision_id, group_ordinal, group_id)
         SELECT scope_kind, scope_id, revision_id, 1, 'unadmitted-hand-edit'
         FROM policy_heads WHERE scope_kind = 'server' AND scope_id = 'server'`
        )
        .run();
      expect(changed.changes).toBe(1);
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }

    const core = await startCore({ dataRoot, mode: 'server' });

    // Listing own credentials stays available (200) and hides server-wide credentials.
    const memberList = ok(await core.call('credential.list', {}, member.session)) as {
      canManageServerCredentials: boolean;
      items: { kind: string; id: string }[];
    };
    expect(memberList.canManageServerCredentials).toBe(false);
    expect(memberList.items.some((item) => item.id === memberOwnToken.tokenId)).toBe(true);
    expect(memberList.items.some((item) => item.id === otherToken.tokenId)).toBe(false);

    const adminList = ok(await core.call('credential.list', {}, administrator.session)) as {
      canManageServerCredentials: boolean;
      canManageOperationsDelegation: boolean;
      items: { kind: string; id: string }[];
    };
    expect(adminList.canManageServerCredentials).toBe(false);
    expect(adminList.canManageOperationsDelegation).toBe(false);
    expect(adminList.items.some((item) => item.id === otherToken.tokenId)).toBe(false);
    expect(adminList.items.some((item) => item.kind === 'nanohost-transport')).toBe(false);

    // Revoking an own Token and an own session stay available (200).
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: memberOwnToken.tokenId },
        member.session
      )
    );
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'auth-session', id: extraSessionId },
        member.session
      )
    );

    // Stopping an own Turn stays available (200).
    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: memberTurn.threadId, turnId: memberTurn.turnId },
        member.session
      )
    );

    // Operations on other people's credentials or Turns fail closed with typed 503.
    const revokeOther = await core.call(
      'credential.revoke',
      { kind: 'access-token', id: otherToken.tokenId },
      administrator.session
    );
    expect(revokeOther.status, revokeOther.raw).toBe(503);
    expect(revokeOther.body.code).toBe('policy_admission_unavailable');

    const interruptOther = await core.call(
      'turn.interrupt',
      { workspaceId, threadId: ownerTurn.threadId, turnId: ownerTurn.turnId },
      administrator.session
    );
    expect(interruptOther.status, interruptOther.raw).toBe(503);
    expect(interruptOther.body.code).toBe('policy_admission_unavailable');

    // Each accepted request had its effect, and each refused one had none.
    expect((await core.call('credential.list', {}, memberExtraSession.session)).status).toBe(401);
    const tokensOf = async (person: typeof member) =>
      (
        ok(await core.call('credential.list', {}, person.session)) as {
          items: { kind: string; id: string; record: { status: string } }[];
        }
      ).items.filter(({ kind }) => kind === 'access-token');
    expect(await tokensOf(member)).toEqual([
      expect.objectContaining({
        id: memberOwnToken.tokenId,
        record: expect.objectContaining({ status: 'revoked' }),
      }),
    ]);
    expect(await tokensOf(owner)).toEqual([
      expect.objectContaining({
        id: otherToken.tokenId,
        record: expect.objectContaining({ status: 'active' }),
      }),
    ]);
    const turns = new Database(workspaceDbPath(dataRoot, workspaceId), { readonly: true });
    try {
      const statusOf = (turnId: string) =>
        turns.prepare('SELECT status FROM control_turns WHERE id = ?').pluck().get(turnId);
      expect([statusOf(memberTurn.turnId), statusOf(ownerTurn.turnId)]).toEqual([
        'Cancelled',
        'Queued',
      ]);
    } finally {
      turns.close();
    }
  });
});

/**
 * Changes exactly one row of one stored Policy table in a stopped copy, as a disk fault would.
 * The append-only guards of that table are lifted for the change and put back before Core reopens.
 */
function damageOneRow(
  db: Database.Database,
  table: string,
  change: (head: string) => number
): void {
  const head = (
    db.prepare(`SELECT revision_id FROM policy_heads WHERE scope_kind = 'workspace'`).get() as {
      revision_id: string;
    }
  ).revision_id;
  const guards = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as { name: string; sql: string }[];
  for (const { name } of guards) db.exec(`DROP TRIGGER "${name}"`);
  expect(change(head)).toBe(1);
  for (const { sql } of guards) db.exec(sql);
}

/** What the Policy owner answers for the selected Workspace Policy head of a stopped root. */
async function ownerReadsHead(dataRoot: string, workspaceId: string): Promise<string> {
  try {
    return (await readWorkspacePolicyHeadForResourceRequest({ dataRoot }, workspaceId))
      .headRevisionId;
  } finally {
    await shutdownAllCoreStorageClients();
  }
}

// A-EVO-88, A-FLT-62, A-POL-31: unknown content in the selected Workspace Policy fails closed inside its Workspace.
describe('a selected Workspace Policy with unknown content', () => {
  let team: Awaited<ReturnType<typeof seedTeam>>;
  let otherId: string;
  let restrictedId: string;

  beforeAll(async () => {
    team = await seedTeam();
    const { workspaceId, owner } = team;
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    otherId = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    restrictedId = await restrictThread(core, workspaceId, owner);
    await core.stop();
  });

  it.each([
    [
      'has an unknown authority key',
      (db: Database.Database) =>
        damageOneRow(
          db,
          'policy_revisions',
          (head) =>
            db
              .prepare(
                `UPDATE policy_revisions SET extensions_json = ? WHERE scope_kind = 'workspace' AND revision_id = ?`
              )
              .run(JSON.stringify({ schemaVersion: 1, onlyDuring: 'working hours' }), head).changes
        ),
    ],
    [
      'has a restriction of an unknown kind',
      (db: Database.Database) => {
        db.pragma('ignore_check_constraints = ON');
        damageOneRow(
          db,
          'policy_revision_statements',
          (head) =>
            db
              .prepare(
                `UPDATE policy_revision_statements SET kind = 'working-hours-boundary'
               WHERE rowid = (SELECT rowid FROM policy_revision_statements
                 WHERE scope_kind = 'workspace' AND revision_id = ? AND kind = 'managed-boundary' LIMIT 1)`
              )
              .run(head).changes
        );
      },
    ],
  ])('never opens a restricted Thread when it %s', async (_what, damage) => {
    const { workspaceId, owner, member } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    const path = workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1);
    const head = await ownerReadsHead(dataRoot, workspaceId);
    const original = await readFile(path);
    const db = new Database(path);
    try {
      db.pragma('foreign_keys = OFF');
      damage(db);
    } finally {
      db.close();
    }
    await expect(ownerReadsHead(dataRoot, workspaceId)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    let core = await startCore({ dataRoot, mode: 'server' });
    const read = async ({ session }: Person) =>
      (await core.call('thread.read', { workspaceId, threadId: restrictedId }, session)).status;
    expect(await read(member)).toBeGreaterThanOrEqual(400);
    const listed = await core.call('thread.list', { workspaceId }, member.session);
    expect(listed.raw).not.toContain(restrictedId);
    // The other Workspace of the owner does not depend on this Workspace's Policy.
    ok(await core.call('thread.create', { workspaceId: otherId, name: 'Healthy' }, owner.session));

    await core.stop();
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    await writeFile(path, original);
    expect(await ownerReadsHead(dataRoot, workspaceId)).toBe(head);
    core = await startCore({ dataRoot, mode: 'server' });
    ok(await core.call('thread.list', { workspaceId }, member.session));
    expect(await read(member)).toBeGreaterThanOrEqual(400);
  });
});
