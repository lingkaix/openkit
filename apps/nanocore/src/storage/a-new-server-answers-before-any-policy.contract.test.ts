// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { switchOf } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

// A-POL-15: a new installation answers in private and shared conversations until somebody decides otherwise.

const ANSWERED = { status: 200, answer: 'Good morning.' };
const REFUSED = { status: 403, answer: 'context_permission_denied' };
const UNKNOWN = { status: 503, answer: 'policy_admission_unavailable' };

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let threads: { readonly private: string; readonly shared: string };

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'Good morning.' });
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  threads = { private: await talk(team.owner), shared: await talk(team.member) };
  await core.stop();
  // The Assistant starts no shared conversation any more, but it goes on in those of earlier releases.
  const { dbPath } = await workspaceTarget(team.dataRoot, team.workspaceId);
  change(
    dbPath,
    1,
    `UPDATE control_threads SET record_json = json_remove(
    json_set(record_json, '$.visibility', 'workspace'), '$.privateOwnerUserId')
    WHERE id = '${threads.shared}'`
  );
});

/** Changes stored records of a stopped Core. */
function change(dbPath: string, rows: number, sql: string): void {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    expect(db.prepare(sql).run().changes).toBe(rows);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/** Starts the private Thread of a person, with an answer of the Assistant that nobody had to permit. */
async function talk(person: Person): Promise<string> {
  const thread = { workspaceId: team.workspaceId, name: 'Talk', visibility: 'private' };
  const { id } = ok(await core.call('thread.create', thread, person.session));
  expect(await say(id, person)).toEqual(ANSWERED);
  return id;
}

beforeEach(async () => {
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Says good morning in one Thread. */
async function say(threadId: string, person: Person = team.owner) {
  const { workspaceId } = team;
  const input = { workspaceId, threadId, input: 'Hello', targetRef: 'internal-role:assistant' };
  const { status, body } = await core.call('conversation.submit', input, person.session);
  return { status, answer: body.item?.text ?? body.code };
}

/** Says good morning in the private Thread and in the one that the whole Workspace sees. */
const greet = async () => ({
  private: await say(threads.private),
  shared: await say(threads.shared),
});

type Statement = { readonly id: string };

/** What the administrator reads about the Policy, as the administration conversation gets it. */
async function readPolicy(administrator: Person = team.administrator) {
  const before = provider.answer;
  // biome-ignore lint/suspicious/noExplicitAny: The case asserts the members that it names.
  let read: any;
  provider.answer = (request) => {
    read = lastToolResult(request);
    if (read) return { text: 'This is the Policy.' };
    const target = { targetFamily: 'policy', targetId: 'server' };
    return { toolCalls: [{ name: 'administration_configuration_read', arguments: target }] };
  };
  try {
    const input = { input: 'Show the Policy.' };
    ok(await core.call('administration.conversation-submit', input, administrator.session));
  } finally {
    provider.answer = before;
  }
  return read;
}

/** Applies a Policy with the kept defaults and the added statements, over the public operations. */
async function applyPolicy(kept: readonly string[], ...added: readonly object[]) {
  const proposal = await proposePolicy(core, provider, team.administrator, (document, shipped) => ({
    ...document,
    statements: [
      ...document.statements,
      ...shipped.filter(({ id }: Statement) => kept.includes(id)),
      ...added,
    ],
  }));
  const { session } = team.administrator;
  return ok(await core.call('administration.configuration-apply', proposal, session));
}

async function restart(arrange: (dataRoot: string) => Promise<void> = async () => undefined) {
  await core.stop();
  await arrange(core.dataRoot);
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

const ALL = ['owner-direct', 'workspace-members', 'agent-initiated'].map(
  (id) => `context-preset.${id}`
);
const unrelated = () => switchOf(team.administrator.userId, 'channel');

it('answers a person although nobody has written a Policy', async () => {
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  const { configuration, shippedDefaults } = await readPolicy();
  expect(configuration.statements).toEqual([]);
  expect(shippedDefaults.state).toBe('active');
});

it('goes on after a first Policy that keeps the defaults beside another statement', async () => {
  expect(await applyPolicy(ALL, unrelated())).toMatchObject({ persisted: true, reload: 'applied' });
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  expect(await readPolicy()).not.toHaveProperty('shippedDefaults');
});

it('ends the default that the first Policy leaves out, also after a restart', async () => {
  await applyPolicy(['context-preset.owner-direct'], unrelated());
  const ended = { private: ANSWERED, shared: REFUSED };
  expect(await greet()).toEqual(ended);
  await restart();
  expect(await greet()).toEqual(ended);
});

it('stays silent after an administrator has emptied the Policy, also after a restart', async () => {
  await applyPolicy(ALL);
  const proposal = await proposePolicy(core, provider, team.administrator, (document) => ({
    ...document,
    statements: [],
  }));
  const { session } = team.administrator;
  ok(await core.call('administration.configuration-apply', proposal, session));
  const silent = { private: REFUSED, shared: REFUSED };
  expect(await greet()).toEqual(silent);
  await restart();
  expect(await greet()).toEqual(silent);
});

// A-POL-15/33/34. Refuse the actual head advance after the decision, before commit.
it('goes on after a first Policy that was refused after its decision, and accepts the next one', async () => {
  const { administrator } = team;
  const proposal = await proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: [unrelated()],
  }));
  const db = new Database(coreTarget(core.dataRoot).dbPath, { fileMustExist: true });
  try {
    const head = db
      .prepare(
        "SELECT revision_id FROM policy_heads WHERE scope_kind='server' AND scope_id='server'"
      )
      .pluck();
    const revisions = db
      .prepare("SELECT count(*) FROM policy_revisions WHERE scope_kind='server'")
      .pluck();
    const before = head.get();
    expect(before).toEqual(expect.any(String));
    expect(revisions.get()).toBe(1);
    // Keep the fault inside the already running fixture. A failed compare-and-set changes zero rows.
    db.exec(`CREATE TRIGGER refuse_first_policy BEFORE UPDATE ON policy_heads
       WHEN OLD.scope_kind='server' AND EXISTS (
         SELECT 1 FROM policy_revisions r JOIN permission_decisions d ON r.decision_id=d.decision_id
         WHERE r.revision_id=NEW.revision_id AND r.predecessor_revision_id=OLD.revision_id
       ) BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const reply = await core.call(
        'administration.configuration-apply',
        proposal,
        administrator.session
      );
      expect({ status: reply.status, code: reply.body.code }).toEqual({
        status: 409,
        code: 'conflict',
      });
    } finally {
      db.exec('DROP TRIGGER refuse_first_policy');
    }
    expect(head.get()).toBe(before);
    expect(revisions.get()).toBe(1);
  } finally {
    db.close();
  }
  await restart();
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  await applyPolicy(ALL, unrelated());
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  // A saved Policy no longer has the shipped defaults beside it.
  expect(await readPolicy()).not.toHaveProperty('shippedDefaults');
});

it.each([
  // As a candidate from before the update.
  ['none', (body: { shippedDefaults?: object }) => delete body.shippedDefaults],
  [
    'only some',
    (body: { shippedDefaults: { ended: string[] } }) =>
      expect(body.shippedDefaults.ended.splice(1, 1)).toEqual(['workspace-members']),
  ],
])('refuses a candidate that names %s of the defaults that it ends', async (_which, leaveOut) => {
  const { session } = team.administrator;
  const located = await core.call('administration.conversation-submit', { input: 'Hi' }, session);
  const { dbPath } = await workspaceTarget(core.dataRoot, ok(located).originatingWorkspaceId);
  const { candidate, confirmation } = (await proposePolicy(
    core,
    provider,
    team.administrator,
    (document) => ({ ...document, statements: [unrelated()] })
  )) as {
    readonly candidate: { readonly artifactId: string; readonly contentDigest: string };
    readonly confirmation: object;
  };
  let contentDigest = '';
  await restart(async () => {
    const root = join(dirname(dbPath), '..', 'artifacts', candidate.artifactId);
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    const rewrite = async (revise: (text: string) => string) => {
      for (const file of files) {
        const text = await readFile(file, 'utf8');
        await rm(file);
        await writeFile(file, revise(text), { mode: 0o600 });
      }
    };
    await rewrite((text) => {
      if (!text.startsWith('{"targetFamily"')) return text;
      const body = JSON.parse(text);
      expect(body.shippedDefaults.ended).toHaveLength(3);
      leaveOut(body);
      const less = JSON.stringify(body);
      contentDigest = `sha256:${createHash('sha256').update(less).digest('hex')}`;
      return less;
    });
    await rewrite((text) => text.replaceAll(candidate.contentDigest, contentDigest));
    change(
      dbPath,
      1,
      `UPDATE artifact_version_heads SET content_digest = '${contentDigest}'
       WHERE artifact_id = '${candidate.artifactId}'`
    );
  });
  const changed = {
    candidate: { ...candidate, contentDigest },
    confirmation: { ...confirmation, contentDigest },
  };
  const { status, body } = await core.call('administration.configuration-apply', changed, session);
  expect({ status, code: body.code }).toEqual({
    status: 409,
    code: 'configuration_candidate_conflict',
  });
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
});

it('answers nobody with an unproved active Policy and accepts a new publication after recovery', async () => {
  // A-POL-15/33/34. The head and its normalized content disagree. An Audit cannot supply a default.
  await core.stop();
  const intact = await copyRoot(core.dataRoot);
  change(
    coreTarget(core.dataRoot).dbPath,
    1,
    `INSERT INTO policy_revision_groups (scope_kind,scope_id,revision_id,group_ordinal,group_id)
      SELECT scope_kind,scope_id,revision_id,1,'unproved'
      FROM policy_heads WHERE scope_kind='server' AND scope_id='server'`
  );
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect(await greet()).toEqual({ private: UNKNOWN, shared: UNKNOWN });
  const unavailable = await core.call(
    'administration.conversation-submit',
    { input: 'Show the Policy.' },
    team.administrator.session
  );
  expect(unavailable).toMatchObject({
    status: 503,
    body: { code: 'policy_admission_unavailable' },
  });
  // Only a proven head can be the basis of the next publication.
  await core.stop();
  core = await startCore({ dataRoot: intact, mode: 'server' });
  expect((await readPolicy()).shippedDefaults).toMatchObject({
    state: 'active',
    statements: ALL.map((id) => ({ id })),
  });
  await applyPolicy(ALL);
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  expect(await readPolicy()).not.toHaveProperty('shippedDefaults');
});
