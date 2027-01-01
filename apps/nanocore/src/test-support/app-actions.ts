import { randomUUID } from 'node:crypto';
import { type Core, ok, type Person } from './core-process.js';
import type { connectAgent, Issue } from './outside-agent.js';

const field = (name: string, type: string, required: boolean) => ({
  name,
  type,
  required,
  description: name,
});

/** What an App exports as one Action, unless a case says otherwise. */
const COUNT_BIRDS = {
  id: 'count_birds',
  purpose: 'Record how many birds of one kind were seen.',
  objectType: 'sighting',
  command: 'kernel.records.create',
  collection: 'birds',
  fields: [
    { field: 'kind', dataClass: 'workspace' },
    { field: 'seen', dataClass: 'workspace' },
    { field: 'place', dataClass: 'workspace' },
  ],
};

const DEFINITION = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Birds',
  purpose: 'Count birds.',
};

type Agent = Awaited<ReturnType<typeof connectAgent>>;

/**
 * One App of a Workspace that exports the Action `count_birds`, which can name a place. Its field `checked` belongs to the
 * exported collection but not to the Action, and its collection `places` is not exported at all.
 */
export class BirdApp {
  private constructor(
    readonly core: Core,
    readonly workspaceId: string,
    readonly appId: string,
    readonly person: Person
  ) {}

  static async create(
    core: Core,
    workspaceId: string,
    person: Person,
    action: object = {},
    title = DEFINITION.title
  ): Promise<BirdApp> {
    const collection = (name: string, fields: readonly object[]) => ({
      name,
      type: 'base',
      description: name,
      fields,
      indexes: [],
    });
    const { appId } = ok(
      await core.call(
        'kernel.apps.create',
        {
          workspaceId,
          ...DEFINITION,
          title,
          exports: [{ ...COUNT_BIRDS, ...action }],
          collections: [
            collection('birds', [
              field('kind', 'text', true),
              field('seen', 'number', false),
              field('checked', 'bool', false),
              { ...field('place', 'relation', false), options: { collection: 'places' } },
            ]),
            collection('places', [field('name', 'text', true)]),
          ],
        },
        person.session
      )
    );
    return new BirdApp(core, workspaceId, appId, person);
  }

  /** Gives the App another definition, with the same collections and the same Action. */
  async redefine(purpose: string): Promise<void> {
    const app = { workspaceId: this.workspaceId, appId: this.appId };
    const call = async (operation: string, input: object) =>
      ok(await this.core.call(operation, { ...app, ...input }, this.person.session));
    const { appRevision, schemaRevision, schema } = await call('kernel.apps.get', {});
    const { collections, exports } = schema;
    await call('kernel.schema.update', {
      expectedAppRevision: appRevision,
      expectedSchemaRevision: schemaRevision,
      schema: { ...DEFINITION, purpose, collections, exports },
    });
  }

  /** The same App in a Core that started again on the same data. */
  in(core: Core): BirdApp {
    return new BirdApp(core, this.workspaceId, this.appId, this.person);
  }

  /** Finds the Action as an agent does, and gives the input of a call that it can send. */
  async find(agent: Agent): Promise<(values: object, requestId?: string) => Issue> {
    const { workspaceId } = this;
    const { answer } = await agent.read('action.search', {
      workspaceId,
      query: 'birds',
      limit: 50,
    });
    const found = answer.items.find(
      ({ key }: { key: { appId: string } }) => key.appId === this.appId
    );
    if (!found) throw new Error(`The agent finds no Action of this App: ${JSON.stringify(answer)}`);
    const { key, version, bindingRevision } = found;
    return (values, requestId = randomUUID()) => ({
      workspaceId,
      key,
      version,
      bindingRevision,
      requestId,
      arguments: values,
    });
  }

  /** Writes one record without the Action. */
  add(collection: string, data: object, person = this.person, requestId?: string) {
    const { appId, workspaceId } = this;
    return this.core.call(
      'kernel.records.create',
      { workspaceId, appId, collection, schemaRevision: 1, data },
      person.session,
      requestId
    );
  }

  batch(requests: readonly object[], person = this.person) {
    const { appId, workspaceId } = this;
    return this.core.call(
      'kernel.records.batch',
      { workspaceId, appId, schemaRevision: 1, requests },
      person.session
    );
  }

  /** The records that a reader sees, in the order of their values. */
  async records(collection = 'birds') {
    const { appId, workspaceId } = this;
    const call = async (operation: string, input: object) =>
      ok(await this.core.call(operation, { workspaceId, appId, ...input }, this.person.session));
    const { schemaRevision } = await call('kernel.apps.get', {});
    const wanted = { collection, schemaRevision, perPage: 100 };
    const { items } = await call('kernel.records.list', wanted);
    return items as { id: string; data: Readonly<Record<string, unknown>> }[];
  }

  async values(): Promise<string[]> {
    return (await this.records()).map(({ data }) => `${data.kind} ${data.seen}`).sort();
  }
}
