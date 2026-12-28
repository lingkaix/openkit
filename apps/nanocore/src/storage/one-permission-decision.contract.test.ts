// openkit-test-platform: posix
import {
  allocateEntityId,
  buildPolicyEvaluatedRules,
  PolicyDocumentV1Schema,
  type PolicyEvaluatedRulesV1,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  readActiveServerPolicyOffMain,
  recordPermissionDecisionOffMain,
} from '../policy/policy-storage.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

// A-POL-69, A-POL-85: a member reads a decision as the list gives it; only an administrator gets its comparison with the present Policy.
// It is a storage test because no operation can make a damaged record of a decision, and a reader must not learn that one exists.

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let secondWorkspaceId: string;
let decisions: Awaited<ReturnType<typeof recordDecisions>>;

/** A gate that stops the owner from giving out grants, as an administrator writes it. */
function gate(id: string, order = 0, timeoutMs = 1_000) {
  const { workspaceId, administrator, owner } = team;
  const container = {
    owner: { kind: 'workspace', workspaceId },
    kind: 'workspace',
    id: workspaceId,
  };
  const scope = {
    subjects: [{ kind: 'human', id: owner.userId }],
    actions: ['vault.admin'],
    resources: [{ kind: 'container', container }],
  };
  return {
    id,
    kind: 'binding',
    state: 'active',
    operation: 'vault.grant-issue',
    stage: 'decide',
    mode: 'gate',
    participant: { kind: 'deterministic', id, version: policyDigest({ gate: id }) },
    author: { kind: 'human', id: administrator.userId },
    authority: { kind: 'human', userId: administrator.userId },
    authoredAt: '2026-12-22T00:00:00.000Z',
    scope,
    inputDisclosure: scope,
    order,
    timeoutMs,
    failure: 'error',
    circuit: { failures: 2, recoveryAfterMs: 1_000 },
    lifetime: { anchor: container },
  };
}

const reference = (statement: { readonly id: string }) => ({
  id: statement.id,
  digest: effectivePolicyStatementDigest(statement),
});

const serverRules = (role: 'decided' | 'matched', ...statements: ReturnType<typeof reference>[]) =>
  buildPolicyEvaluatedRules(
    statements.map(({ id, digest }) => ({ document: 'server', statementId: id, digest, role }))
  );

/** The statement as Core saved it, with the author and the time that it added. */
async function savedStatement(id: string): Promise<{ readonly id: string }> {
  const active = await readActiveServerPolicyOffMain(team.dataRoot, CORE_CALLER);
  const statement = active.document?.statements.find((entry) => entry.id === id);
  if (!active.headRevisionId || !statement) throw new Error(`Missing active statement ${id}.`);
  return statement;
}

/** Records decisions as Core does, the last one with a record that is damaged afterwards. */
async function recordDecisions(threads: { readonly shared: string; readonly hidden: string }) {
  const { dataRoot, workspaceId, owner } = team;
  const kept = reference(await savedStatement('kept'));
  const target = await workspaceTarget(dataRoot, workspaceId);
  const subject = {
    principal: { kind: 'human', id: owner.userId },
    onBehalfOf: null,
    actor: { kind: 'user', id: owner.userId },
    process: null,
    credentialKind: 'session',
    responsibleHumanId: owner.userId,
  };
  const envelope = {
    operation: 'vault.grant-issue',
    stage: 'decide',
    proposalDigest: policyDigest('proposal'),
    authorizationRevision: policyDigest('authorization'),
    subject,
    invocations: [],
  };
  const record = async (
    threadId: string,
    result: 'allow' | 'deny',
    recorded: {
      readonly evaluatedRules?: PolicyEvaluatedRulesV1;
      readonly associations?: readonly string[];
      readonly prohibitions?: readonly string[];
      readonly mediation?: {
        readonly role: string;
        readonly consumedStatements: readonly ReturnType<typeof reference>[];
        readonly binding?: ReturnType<typeof reference>;
        readonly kernel?: object;
      };
    }
  ): Promise<string> => {
    const decisionId = allocateEntityId('pd');
    const { associations, prohibitions, mediation } = recorded;
    await recordPermissionDecisionOffMain(dataRoot, target, {
      ownerScope: 'workspace',
      workspaceId,
      decision: {
        decisionId,
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: policyDigest('policy'),
        subjectSummary: { userId: owner.userId },
        action: 'vault.admin',
        resourceSummary: { kind: 'workspace', id: workspaceId },
        contextSummary: {
          threadId,
          ...(associations || prohibitions
            ? {
                kernelTrace: {
                  matchedAssociations: associations ?? [],
                  matchedProhibitions: prohibitions ?? [],
                },
              }
            : {}),
        },
        result,
        reasonCode: result === 'allow' ? 'granted' : 'prohibited',
        enforcementPoint: 'vault.grant-issue@decide',
        ...(recorded.evaluatedRules ? { evaluatedRules: recorded.evaluatedRules } : {}),
        ...(mediation ? { mediation: { ...envelope, ...mediation } as never } : {}),
        ...(mediation?.consumedStatements.length
          ? { uses: mediation.consumedStatements.map((statement) => ({ statement, limit: 5 })) }
          : {}),
        now: '2026-12-22T10:00:00.000Z',
      },
    });
    return decisionId;
  };
  const allowedBy = (...consumedStatements: ReturnType<typeof reference>[]) => ({
    role: 'final',
    kernel: { effect: 'allow', reason: 'association-grant' },
    consumedStatements,
  });
  const role = {
    associations: ['assoc:workspace-active-member'],
    evaluatedRules: buildPolicyEvaluatedRules([]),
  };
  const gateDecision = {
    mediation: { role: 'gate', binding: kept, consumedStatements: [] },
    evaluatedRules: serverRules('decided', kept),
  };
  const uses = [reference(gate('revised', 1)), reference(gate('removed'))];
  const { shared, hidden } = threads;
  const recorded = {
    byGate: await record(shared, 'deny', gateDecision),
    byUses: await record(shared, 'allow', {
      ...role,
      mediation: allowedBy(...uses),
      evaluatedRules: serverRules('matched', ...uses),
    }),
    byGrantWithUse: await record(shared, 'allow', {
      associations: ['kept:0', 'kept:1'],
      mediation: allowedBy(kept),
      evaluatedRules: serverRules('decided', kept),
    }),
    byRole: await record(shared, 'allow', role),
    byThreadAccess: await record(shared, 'deny', { prohibitions: ['prohibition:resource:0'] }),
    byNothingRecorded: await record(shared, 'allow', {}),
    hidden: await record(hidden, 'allow', role),
    hiddenDamaged: await record(hidden, 'allow', role),
    hiddenSubjectDamaged: await record(hidden, 'allow', role),
    hiddenMediationDamaged: await record(hidden, 'deny', gateDecision),
  };
  await shutdownCoreStorageClient(dataRoot);
  const db = new Database(target.dbPath, { fileMustExist: true });
  try {
    for (const [column, decisionId] of [
      ['resource_summary_json', recorded.hiddenDamaged],
      ['subject_summary_json', recorded.hiddenSubjectDamaged],
      ['mediation_json', recorded.hiddenMediationDamaged],
    ]) {
      const damage = db.prepare(
        `UPDATE permission_decisions SET ${column} = '{' WHERE decision_id = ?`
      );
      expect(damage.run(decisionId).changes).toBe(1);
    }
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  return recorded;
}

beforeAll(async () => {
  provider = await startModelProvider();
  team = await seedTeam();
  const { dataRoot, workspaceId, administrator, owner } = team;
  const setup = await startCore({ dataRoot, mode: 'server' });
  await configureModelProvider(setup, administrator.session, provider);
  await setup.stop();
  try {
    const { document } = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    if (!document) throw new Error('Missing initial Server Policy.');
    await publishServerPolicy(
      dataRoot,
      administrator.userId,
      PolicyDocumentV1Schema.parse({
        ...document,
        statements: [...document.statements, gate('kept'), gate('revised', 1, 2_000)],
      })
    );
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
  core = await startCore({ dataRoot, mode: 'server' });
  const thread = async (visibility: string): Promise<string> =>
    ok(await core.call('thread.create', { workspaceId, name: 'Notes', visibility }, owner.session))
      .id;
  const threads = { shared: await thread('workspace'), hidden: await thread('private') };
  secondWorkspaceId = ok(await core.call('workspace.create', { name: 'Second' }, owner.session)).id;
  await core.stop();
  decisions = await recordDecisions(threads);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const read = (decisionId: string, caller: Caller, workspaceId = team.workspaceId) =>
  core.call('permission.decision-read', { workspaceId, decisionId }, caller);

const rulesFor = async (name: keyof typeof decisions) =>
  ok(await read(decisions[name], team.administrator.session)).rules;

it('gives a member and the owner of the Workspace the decision as the list gives it, and the comparison with the present Policy only to an administrator', async () => {
  const { workspaceId, member, owner, administrator } = team;
  const whole = ok(await read(decisions.byGate, administrator.session));
  expect(whole.permissionDecision).toMatchObject({
    decisionId: decisions.byGate,
    result: 'deny',
    reasonCode: 'prohibited',
  });
  expect(whole.rules).toEqual([
    { document: 'server', statementId: 'kept', role: 'decided', state: 'same' },
  ]);
  const { permissionDecisions } = ok(
    await core.call('permission.workspace-list', { workspaceId }, member.session)
  );
  expect(permissionDecisions).toContainEqual(whole.permissionDecision);
  for (const { session } of [member, owner]) {
    expect(ok(await read(decisions.byGate, session))).toEqual({
      workspaceId,
      permissionDecision: whole.permissionDecision,
    });
  }
});

it('compares consumed statements and keeps the deciding role when a statement was also consumed', async () => {
  expect(await rulesFor('byUses')).toEqual([
    { document: 'server', statementId: 'removed', role: 'consumed', state: 'gone' },
    { document: 'server', statementId: 'revised', role: 'consumed', state: 'changed' },
  ]);
  expect(await rulesFor('byGrantWithUse')).toEqual([
    { document: 'server', statementId: 'kept', role: 'decided', state: 'same' },
  ]);
});

it('tells a decision without a statement from a record that cannot name one', async () => {
  expect(await rulesFor('byRole')).toEqual([]);
  expect(await rulesFor('byThreadAccess')).toBeNull();
  expect(await rulesFor('byNothingRecorded')).toBeNull();
});

it('gives one same answer for every decision that a member may not read', async () => {
  const { administrator, member, owner, workspaceId } = team;
  const { permissionDecisions } = ok(
    await core.call('permission.server-list', { limit: 1 }, administrator.session)
  );
  const unknown = await read(allocateEntityId('pd'), member.session);
  expect(unknown).toMatchObject({ status: 404, body: { code: 'not_found' } });
  const { status, body } = unknown;
  for (const id of [
    decisions.hidden,
    decisions.hiddenDamaged,
    decisions.hiddenSubjectDamaged,
    decisions.hiddenMediationDamaged,
    permissionDecisions[0].decisionId as string,
  ])
    expect(await read(id, member.session)).toMatchObject({ status, body });
  expect(await read(decisions.byRole, owner.session, secondWorkspaceId)).toMatchObject({
    status,
    body,
  });

  ok(await read(decisions.hidden, owner.session));
  const listed = ok(
    await core.call('permission.workspace-list', { workspaceId }, member.session)
  ).permissionDecisions.map(({ decisionId }: { decisionId: string }) => decisionId);
  expect(listed).toContain(decisions.byRole);
  expect(listed).not.toContain(decisions.hidden);
  for (const damaged of [
    decisions.hiddenDamaged,
    decisions.hiddenSubjectDamaged,
    decisions.hiddenMediationDamaged,
  ])
    expect(listed).not.toContain(damaged);
});

it('gives no decision to anybody while the present Policy cannot be read', async () => {
  await core.stop();
  const db = new Database(coreTarget(team.dataRoot).dbPath, { fileMustExist: true });
  try {
    const trigger = db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'policy_revision_bindings_no_update'"
      )
      .pluck()
      .get() as string;
    db.exec('BEGIN IMMEDIATE; DROP TRIGGER policy_revision_bindings_no_update');
    const damage = db.prepare(`UPDATE policy_revision_bindings SET timeout_ms = 3000
      WHERE scope_kind = 'server' AND scope_id = 'server' AND timeout_ms = 2000
        AND (revision_id, statement_ordinal) IN (
          SELECT revision_id, statement_ordinal FROM policy_heads
          JOIN policy_revision_statements USING (scope_kind, scope_id, revision_id)
          WHERE scope_kind = 'server' AND scope_id = 'server' AND statement_id = 'revised'
        )`);
    expect(damage.run().changes).toBe(1);
    db.exec(trigger);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

  for (const { session } of [team.administrator, team.member])
    expect(await read(decisions.byGate, session)).toMatchObject({
      status: 503,
      body: { code: 'policy_admission_unavailable' },
    });
});
