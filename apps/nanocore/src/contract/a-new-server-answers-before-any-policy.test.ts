// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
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
  lastToolResult,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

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
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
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

/** Applies a first Policy and leaves the records and the file as an attempt that ended earlier does. */
async function attemptThatEnded(records: string) {
  const path = join(core.dataRoot, 'config', 'server.jsonc');
  const before = await readFile(path);
  await applyPolicy([], unrelated());
  await withRecords(records, 1, () => writeFile(path, before));
}

const REFUSED_WRITE = `UPDATE audit_events SET outcome = 'failed', policy_write_outcome_json =
     json_set(policy_write_outcome_json, '$.persistedRevision', NULL, '$.outcome', 'failed')
   WHERE action = 'policy.write' AND policy_write_outcome_json IS NOT NULL`;

/** Restarts Core with changed records of its Policy writes. */
async function withRecords(records: string, changes: number, before?: () => Promise<void>) {
  await restart(async (dataRoot) => {
    await before?.();
    change(coreTarget(dataRoot).dbPath, changes, records);
  });
}

it('goes on after a first Policy that was refused after its decision, and accepts the next one', async () => {
  await attemptThatEnded(REFUSED_WRITE);
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
  await applyPolicy(ALL, unrelated());
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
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

it('answers nobody while it is unknown whether a Policy took effect, until the next one is applied', async () => {
  await attemptThatEnded(
    `DELETE FROM audit_events WHERE action = 'policy.write' AND policy_write_outcome_json IS NOT NULL`
  );
  expect(await greet()).toEqual({ private: UNKNOWN, shared: UNKNOWN });
  expect((await readPolicy()).shippedDefaults).toMatchObject({
    state: 'unknown',
    statements: ALL.map((id) => ({ id })),
  });
  await applyPolicy(ALL);
  expect(await greet()).toEqual({ private: ANSWERED, shared: ANSWERED });
});
