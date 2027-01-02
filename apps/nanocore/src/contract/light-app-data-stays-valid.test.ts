// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  waitForPublishedSnapshot,
  waitForSnapshotStage,
} from '../test-support/light-app-snapshot-stage.js';

const DEFINITION = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Birds',
  purpose: 'Count birds.',
};
const field = (name: string, type: string, required: boolean) => ({
  name,
  type,
  required,
  description: name,
});
const NOTE = field('note', 'text', true);
const COUNT = field('count', 'number', false);
const BIRDS = { name: 'birds', type: 'base', description: 'Birds.', indexes: [] };
const URL = '/api/collections/birds/records';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let owner: Person;
let member: Person;

beforeAll(async () => {
  team = await seedTeam();
  ({ owner, member } = team);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

/** One Light App of the shared Workspace, as a person uses it. */
class Birds {
  private constructor(readonly appId: string) {}

  /** Creates the app with one record for each note. */
  static async create(...notes: readonly string[]): Promise<Birds> {
    const input = { ...DEFINITION, collections: [{ ...BIRDS, fields: [NOTE, COUNT] }] };
    const birds = new Birds(ok(await Birds.call('kernel.apps.create', input, owner)).appId);
    for (const note of notes) ok(await birds.add({ note }));
    return birds;
  }

  static call(operation: string, input: object, { session }: Person) {
    return core.call(operation, { workspaceId: team.workspaceId, ...input }, session);
  }

  call(operation: string, input: object = {}, person = owner) {
    return Birds.call(operation, { appId: this.appId, ...input }, person);
  }

  add(data: object, schemaRevision = 1) {
    return this.call('kernel.records.create', { collection: 'birds', schemaRevision, data });
  }

  edit(recordId: string, expectedRecordRevision: number, data: object, person = owner) {
    const record = { collection: 'birds', schemaRevision: 1, recordId };
    return this.call('kernel.records.update', { ...record, expectedRecordRevision, data }, person);
  }

  batch(...requests: readonly object[]) {
    return this.call('kernel.records.batch', { schemaRevision: 1, requests });
  }

  /** The current definition, and a proposal for the next one with other fields. */
  async define(change: (fields: readonly { name: string }[]) => readonly object[]) {
    const app = ok(await this.call('kernel.apps.get'));
    const [stored] = (app.schema ?? app.definition).collections;
    return {
      expectedAppRevision: app.appRevision,
      expectedSchemaRevision: app.schemaRevision,
      schema: { ...DEFINITION, collections: [{ ...stored, fields: change(stored.fields) }] },
    };
  }

  /** Everything that a reader sees: the definition and all records. */
  async read() {
    const { schema, definition, schemaRevision } = ok(await this.call('kernel.apps.get'));
    const page = { collection: 'birds', schemaRevision, perPage: 100 };
    const { items } = ok(await this.call('kernel.records.list', page));
    return { fields: (schema ?? definition).collections[0].fields, schemaRevision, items };
  }

  async notes(): Promise<string[]> {
    const { items } = await this.read();
    return items.map(({ data }: { data: { note: string } }) => data.note).sort();
  }
}

/** Core says that the request was wrong, and that it did nothing. */
function expectRefused(...replies: readonly Reply[]): void {
  for (const { status, raw } of replies) {
    expect(status, raw).toBeGreaterThanOrEqual(400);
    expect(status, raw).toBeLessThan(500);
  }
}

describe('the data of a Light App', () => {
  it('takes one of several edits that start from the same revision, and refuses the others', async () => {
    // A-GEN-17, A-GEN-28, A-POL-24, A-GEN-35
    const birds = await Birds.create('heron');
    const [record] = (await birds.read()).items;
    const replies = await Promise.all(
      [owner, member, owner, member].map((person, index) =>
        birds.edit(record.id, 1, { note: `edit ${index}` }, person)
      )
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
    const winner = replies.findIndex(({ status }) => status === 200);
    expect(await birds.notes()).toEqual([`edit ${winner}`]);

    // A later edit from the old revision is refused as well.
    expect((await birds.edit(record.id, 1, { note: 'late' }, member)).status).toBe(409);
    expect(await birds.notes()).toEqual([`edit ${winner}`]);
    ok(await birds.edit(record.id, 2, { note: 'next' }, member));
    expect(await birds.notes()).toEqual(['next']);
  });

  it('takes a set of changes completely or not at all', async () => {
    // A-GEN-17, A-GEN-28
    const birds = await Birds.create('heron', 'curlew');
    const before = await birds.read();
    const [first, second] = before.items;
    const add = (data: object) => ({ method: 'POST', url: URL, body: { data } });
    const edit = (id: string, expectedRecordRevision: number, note: string) => ({
      method: 'PATCH',
      url: `${URL}/${id}`,
      body: { expectedRecordRevision, data: { note } },
    });
    expectRefused(
      await birds.batch(add({ note: 'new' }), edit(first.id, 1, 'one'), edit(second.id, 7, 'two')),
      await birds.batch(edit(first.id, 1, 'one'), add({ count: 3 }))
    );
    expect(await birds.read()).toEqual(before);

    ok(
      await birds.batch(add({ note: 'new' }), edit(first.id, 1, 'one'), edit(second.id, 1, 'two'))
    );
    expect(await birds.notes()).toEqual(['new', 'one', 'two']);
  });

  it('refuses values that its definition does not allow', async () => {
    // A-GEN-17, A-GEN-28
    const birds = await Birds.create('heron');
    const before = await birds.read();
    const [record] = before.items;
    expectRefused(
      await birds.add({ count: 1 }),
      await birds.add({ note: 7 }),
      await birds.add({ note: 'curlew', count: 'many' }),
      await birds.add({ note: 'curlew', color: 'red' }),
      await birds.edit(record.id, 1, { count: 'many' }),
      await birds.edit(record.id, 1, { note: null })
    );
    expect(await birds.read()).toEqual(before);
  });

  it('gets another definition only from the current one, and none that its records do not meet', async () => {
    // A-GEN-16, A-GEN-29
    const birds = await Birds.create('heron');
    const place = field('place', 'text', false);
    const accepted = await birds.define((fields) => [...fields, place]);
    const stale = await birds.define((fields) => [...fields, field('color', 'text', false)]);
    const unmet = await birds.define((fields) => [...fields, field('ring', 'text', true)]);
    const other = await birds.define(([note, count]) => [{ ...note, type: 'number' }, count!]);
    const before = await birds.read();
    for (const proposal of [unmet, other]) {
      expectRefused(await birds.call('kernel.schema.update', proposal));
      expect(await birds.read()).toEqual(before);
    }

    ok(await birds.call('kernel.schema.update', accepted));
    const changed = await birds.read();
    expect(changed.fields.map(({ name }: { name: string }) => name)).toEqual([
      'note',
      'count',
      'place',
    ]);
    expect((await birds.call('kernel.schema.update', stale)).status).toBe(409);
    expect(await birds.read()).toEqual(changed);
    expect(await birds.notes()).toEqual(['heron']);
  });

  it('has the former or the new definition with all records, never something between, after a crash', async () => {
    // A-GEN-29, A-GEN-14
    const notes = Array.from({ length: 60 }, (_, index) => `bird ${index}`).sort();
    const birds = await Birds.create(...notes);
    const before = await birds.read();
    const summarizeFields = (items: readonly { name: string; type: string; required: boolean }[]) =>
      items.map(({ name, type, required }) => ({ name, type, required }));
    const formerFields = summarizeFields(before.fields);
    const place = field('place', 'text', false);
    const expectedNewFields = [...formerFields, { name: 'place', type: 'text', required: false }];
    const proposal = await birds.define((fields) => [...fields, place]);
    await core.stop();
    const original = core.dataRoot;
    const verifyRecovered = async (requireCommitted: boolean) => {
      const { fields, schemaRevision } = await birds.read();
      expect([1, 2]).toContain(schemaRevision);
      expect(summarizeFields(fields)).toEqual(
        schemaRevision === 1 ? formerFields : expectedNewFields
      );
      if (requireCommitted) expect(schemaRevision).toBe(2);
      expect(await birds.notes()).toEqual(notes);
      // The definition that a reader sees is the one that holds for the next record.
      const next = { note: 'next', ...(schemaRevision === 1 ? {} : { place: 'nest' }) };
      ok(await birds.add(next, schemaRevision));
    };
    const maxAttempts = 5;
    try {
      // Crash while the snapshot stage is active before the commit begins.
      let interruptedStage = false;
      for (let attempt = 0; attempt < maxAttempts && !interruptedStage; attempt += 1) {
        core = await startCore({ dataRoot: await copyRoot(original), mode: 'server' });
        const stage = waitForSnapshotStage(core.dataRoot, team.workspaceId);
        let settled = false;
        const replyPromise = birds
          .call('kernel.schema.update', proposal)
          .finally(() => {
            settled = true;
          })
          .catch(() => undefined);
        let observed: Awaited<typeof stage.entered>;
        try {
          observed = await stage.entered;
        } finally {
          stage.close();
        }
        const unfinishedAtKill = !settled && observed.stillPresent();
        await core.kill();
        const answered = (await replyPromise)?.status === 200;
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
        await verifyRecovered(answered);
        await core.stop();
        if (unfinishedAtKill) interruptedStage = true;
      }
      expect(interruptedStage).toBe(true);

      // Crash inside the schema-update write transaction when publishSnapshot moves the copy into snapshots/<id>.sqlite.
      let interruptedCommit = false;
      for (let attempt = 0; attempt < maxAttempts && !interruptedCommit; attempt += 1) {
        core = await startCore({ dataRoot: await copyRoot(original), mode: 'server' });
        const published = waitForPublishedSnapshot(core.dataRoot, team.workspaceId, birds.appId);
        let settled = false;
        const replyPromise = birds
          .call('kernel.schema.update', proposal)
          .finally(() => {
            settled = true;
          })
          .catch(() => undefined);
        try {
          await published.published;
        } finally {
          published.close();
        }
        const unfinishedAtKill = !settled;
        await core.kill();
        const answered = (await replyPromise)?.status === 200;
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
        await verifyRecovered(answered);
        await core.stop();
        if (unfinishedAtKill) interruptedCommit = true;
      }
      expect(interruptedCommit).toBe(true);

      // Crash immediately after a committed schema update returns so revision 2 must survive restart.
      core = await startCore({ dataRoot: await copyRoot(original), mode: 'server' });
      ok(await birds.call('kernel.schema.update', proposal));
      await core.kill();
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      await verifyRecovered(true);
      await core.stop();
    } finally {
      core = await startCore({ dataRoot: original, mode: 'server' });
    }
  });

  it('stays readable after its retirement, and takes no more changes', async () => {
    // A-GEN-18
    const birds = await Birds.create('heron');
    const before = await birds.read();
    const proposal = await birds.define((fields) => [...fields, field('place', 'text', false)]);
    const { appRevision } = ok(await birds.call('kernel.apps.get'));
    ok(await birds.call('kernel.apps.retire', { expectedAppRevision: appRevision }));
    expectRefused(
      await birds.add({ note: 'curlew' }),
      await birds.edit(before.items[0].id, 1, { note: 'late' }),
      await birds.batch({ method: 'POST', url: URL, body: { data: { note: 'curlew' } } }),
      await birds.call('kernel.schema.update', proposal)
    );
    expect(await birds.read()).toEqual(before);
  });
});
