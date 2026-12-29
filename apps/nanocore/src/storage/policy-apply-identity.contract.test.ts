// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { providerKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { configurationOutcomeArtifactId } from '../history/artifact-storage-operations.js';
import { recordConfigApplyStartOffMain } from '../policy/policy-storage.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  proposeConversationDefaults,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { coreTarget } from './workspace-target.js';

const operation = 'administration.configuration-apply';
const displayName = 'Renamed by the confirmed candidate';
let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let workspaceId: string;
let policy: Record<string, unknown>;
let file: Record<string, unknown>;
const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const core = await start(team.dataRoot);
  await configureModelProvider(core, team.administrator.session, provider);
  policy = await proposeConversationDefaults(core, provider, team.administrator);
  const target = { targetFamily: 'provider', targetId: 'provider_stand_in' };
  provider.answer = (request) => {
    const result = lastToolResult(request) as Record<string, unknown> | undefined;
    if (!result)
      return { toolCalls: [{ name: 'administration_configuration_read', arguments: target }] };
    if (result.candidate) {
      file = { candidate: result.candidate, confirmation: result.confirmation };
      return { text: 'The candidate is ready.' };
    }
    if (!result.expectedRevision) throw new Error('No Provider base.');
    return {
      toolCalls: [
        {
          name: 'administration_configuration_propose',
          arguments: {
            ...target,
            expectedRevision: result.expectedRevision,
            readSet: result.readSet,
            changes: { displayName },
          },
        },
      ],
    };
  };
  workspaceId = ok(
    await core.call(
      'administration.conversation-submit',
      { input: 'Rename this Provider.' },
      team.administrator.session
    )
  ).originatingWorkspaceId;
  expect(file).toBeDefined();
  await core.stop();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function apply(core: Core, candidate: Record<string, unknown>, requestId: string) {
  return core.call(operation, candidate, team.administrator.session, requestId);
}
function stopped<T>(root: string, run: (db: Database.Database) => T): T {
  const db = new Database(coreTarget(root).dbPath, { fileMustExist: true });
  try {
    return run(db);
  } finally {
    db.close();
  }
}
function readOnlyConfigSql(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: () => {
      throw new Error('Read-only inspection handle cannot execute writes.');
    },
  };
}
function effects(root: string, id: string) {
  const { counts, renamed } = stopped(root, (db) => {
    const counts = db
      .prepare(`SELECT
    (SELECT count(*) FROM policy_revisions WHERE request_key='policy.publish:server:'||@id) AS revisions,
    (SELECT count(*) FROM permission_decisions WHERE json_extract(context_summary_json,'$.requestKey')='policy.publish:server:'||@id) AS decisions,
    (SELECT count(*) FROM policy_revisions r JOIN audit_events a USING(audit_event_id) WHERE r.request_key='policy.publish:server:'||@id AND a.permission_decision_id=r.decision_id) AS links,
    (SELECT count(*) FROM audit_events WHERE request_id=@id AND action='administration.configuration.apply.start') AS starts,
    (SELECT count(*) FROM audit_events WHERE request_id=@id AND action='administration.configuration.apply') AS finishes,
    (SELECT count(*) FROM idempotency_requests WHERE request_id=@id AND command_name IN ('administration.configuration.apply','config-revision.policy.server.publish')) AS receipts`)
      .get({ id });
    const head = readConfigHeadInTx(readOnlyConfigSql(db), providerKindDescriptor, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_stand_in',
    });
    return { counts, renamed: head?.document?.displayName === displayName };
  });
  const outcome = configurationOutcomeArtifactId({
    actor: { kind: 'user', id: team.administrator.userId },
    workspaceId,
    requestId: id,
  });
  const history = new Database(
    workspaceGenerationPath(join(root, 'workspaces', workspaceId), workspaceId, 1),
    { readonly: true }
  );
  try {
    return {
      ...(counts as object),
      artifacts: history
        .prepare('SELECT count(*) FROM artifact_version_heads WHERE artifact_id=?')
        .pluck()
        .get(outcome),
      renamed,
    };
  } finally {
    history.close();
  }
}
const policyEffects = {
  revisions: 1,
  decisions: 1,
  links: 1,
  starts: 0,
  finishes: 0,
  receipts: 1,
  artifacts: 0,
  renamed: false,
};
const fileEffects = {
  revisions: 0,
  decisions: 0,
  links: 0,
  starts: 1,
  finishes: 1,
  receipts: 1,
  artifacts: 1,
  renamed: true,
};

it.each(['Provider', 'Policy'])(
  'A-PRT-102–106: %s first excludes the other family through restart and ordinary receipt expiry',
  async (first) => {
    const root = await copyRoot(team.dataRoot);
    const core = await start(root);
    const id = randomUUID();
    const [winner, loser] =
      first === 'Policy' ? ([policy, file] as const) : ([file, policy] as const);
    const original = ok(await apply(core, winner, id));
    expect(original.persisted).toBe(true);
    const opposite = await apply(core, loser, id);
    expect(opposite.status).toBe(409);
    expect(opposite.body.code).toBe('idempotency_key_conflict');
    await core.stop();
    const expected = first === 'Policy' ? policyEffects : fileEffects;
    expect(effects(root, id)).toEqual(expected);
    stopped(root, (db) => {
      db.prepare(
        `UPDATE idempotency_requests SET created_at='2019-12-25T00:00:00.000Z',expires_at='2020-01-01T00:00:00.000Z' WHERE request_id=?`
      ).run(id); // write-time-exception: simulate ordinary 7-day receipt expiry before restart replay
      expect(db.prepare('SELECT changes()').pluck().get()).toBe(first === 'Policy' ? 1 : 2);
    });
    const next = await start(root);
    expect((await apply(next, loser, id)).body.code).toBe('idempotency_key_conflict');
    expect(ok(await apply(next, winner, id))).toEqual(original);
    ok(
      await next.call(
        'credential.revoke',
        { kind: 'access-token', id: team.setup.record.tokenId },
        team.administrator.session
      )
    );
    expect((await apply(next, winner, id)).status).toBe(403);
    expect((await apply(next, loser, id)).status).toBe(403);
    await next.stop();
    // Expired receipts are pruned on startup. Replay must not create a replacement.
    expect(effects(root, id)).toEqual({ ...expected, receipts: 0 });
  }
);

it('A-PRT-104: overlapping confirmed requests cannot commit both effects', async () => {
  const root = await copyRoot(team.dataRoot);
  const core = await start(root);
  const id = randomUUID();
  const replies = await Promise.all([apply(core, policy, id), apply(core, file, id)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  const wonPolicy = replies[0].status === 200;
  const refusal = wonPolicy ? replies[1] : replies[0];
  expect(
    wonPolicy ? ['idempotency_key_conflict'] : ['idempotency_key_conflict', 'recovery_required']
  ).toContain(refusal.body.code);
  expect((await apply(core, wonPolicy ? file : policy, id)).body.code).toBe(
    'idempotency_key_conflict'
  );
  await core.stop();
  expect(effects(root, id)).toEqual(wonPolicy ? policyEffects : fileEffects);
});

it('A-PRT-106: an interrupted Provider start forbids publication under the same command identity', async () => {
  const root = await copyRoot(team.dataRoot);
  const id = randomUUID();
  const actorId = team.administrator.userId;
  await recordConfigApplyStartOffMain(root, {
    caller: { kind: 'user', userId: actorId, isDeploymentAdministrator: true },
    sender: { actor: { kind: 'user', id: actorId } },
    requestId: id,
    scope: { workspaceId, actorId },
    semanticInput: { request: { ...file, requestId: id } },
    resource: 'provider:provider_stand_in',
    summary: 'Provider update admitted.',
  });
  await shutdownCoreStorageClient(root);
  const core = await start(root);
  for (const proposal of [policy, file])
    expect((await apply(core, proposal, id)).body.code).toBe('recovery_required');
  await core.stop();
  expect(effects(root, id)).toEqual({
    ...policyEffects,
    starts: 1,
    revisions: 0,
    links: 0,
    decisions: 0,
    receipts: 0,
  });
});

it('A-PRT-106: a broken Policy decision backlink is not a conflict or permission to update a file', async () => {
  const root = await copyRoot(team.dataRoot);
  const core = await start(root);
  const id = randomUUID();
  ok(await apply(core, policy, id));
  await core.stop();
  stopped(root, (db) => {
    db.prepare(
      `UPDATE audit_events SET permission_decision_id=NULL WHERE audit_event_id=(SELECT audit_event_id FROM policy_revisions WHERE request_key='policy.publish:server:'||?)`
    ).run(id); // write-time-exception: break Policy decision backlink to verify A-PRT-106 recovery_required
    expect(db.prepare('SELECT changes()').pluck().get()).toBe(1);
  });
  const next = await start(root);
  for (const proposal of [file, policy])
    expect((await apply(next, proposal, id)).body.code).toBe('recovery_required');
  await next.stop();
  expect(effects(root, id)).toEqual({ ...policyEffects, links: 0 });
});
