// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];
let automationId: string;
/** The Workspace of a person who has no access to the shared Workspace. */
let ownId: string;
/** The real identity of every piece of content in the shared Workspace. */
let foreign: Readonly<Record<string, unknown>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner, outsider } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner);
  foreign = Object.assign({}, ...content.map(({ input }) => input));
  automationId = ok(
    await core.call(
      'automation.create',
      {
        workspaceId,
        threadId: foreign.threadId,
        name: 'Report wagtail',
        intervalSeconds: 3600,
        prompt: 'Report wagtail',
      },
      owner.session
    )
  ).id;
  ownId = ok(await core.call('workspace.create', { name: 'Own' }, outsider.session)).id;
});

afterAll(disposeCores);

/** Everything that the shared Workspace holds, as its owner reads it. */
async function held(): Promise<unknown[]> {
  const { workspaceId, owner } = team;
  const { session } = owner;
  const replies = [
    ...(await Promise.all(
      content.map(({ operation, input }) => core.call(operation, input, session))
    )),
    await core.call('thread.list', { workspaceId }, session),
    await core.call('artifact.list', { workspaceId }, session),
    await core.call('material.list', { workspaceId }, session),
    await core.call('automation.list', {}, session),
  ];
  return replies.map(ok);
}

const discloses = ({ raw }: Reply) =>
  raw.includes('wagtail') || content.some(({ marker }) => raw.includes(marker));

/** A reply such as an empty list says that the caller's own Workspace has nothing under this identity. */
const saysNothing = ({ body }: Reply) =>
  Object.values(body).every((value) => value === null || (Array.isArray(value) && !value.length));

describe('a Workspace', () => {
  it('does not read or change the content of another Workspace that a caller names by its identity', async () => {
    // A-POL-23, A-POL-26, A-PRT-17
    const { outsider } = team;
    const before = await held();
    const named = { ...foreign, automationId, limit: 50 };
    let calls = 0;
    const found: string[] = [];
    for (const operation of PUBLISHED_OPERATIONS) {
      const names = operation.query.length
        ? operation.query
        : Object.keys(publishedInput(operation, { ...named, workspaceId: ownId }));
      if (
        !names.some((name) => name !== 'workspaceId' && name in foreign) &&
        !names.includes('automationId')
      )
        continue;
      calls += 1;
      const reply = operation.query.length
        ? await core.request(
            `/api/app/operations/${operation.id}?${new URLSearchParams(
              operation.query.map((name) => [
                name,
                String({ artifactVersion: 1, ...named, workspaceId: ownId }[name] ?? '1'),
              ])
            )}`,
            {
              method: operation.method,
              headers: { 'x-openkit-request-id': randomUUID() },
              ...(operation.method === 'GET' ? {} : { body: '' }),
            },
            outsider.session
          )
        : await core.call(
            operation.id,
            publishedInput(operation, { ...named, workspaceId: ownId }),
            outsider.session
          );
      if ((reply.status < 400 && !saysNothing(reply)) || discloses(reply))
        found.push(`${operation.id}: ${reply.status} ${reply.raw.split('\n\n')[1]?.slice(0, 200)}`);
    }
    expect(calls).toBeGreaterThan(30);
    expect(found).toEqual([]);
    expect(await held()).toEqual(before);
  });

  it('does not lend its authority to a person who owns both Workspaces', async () => {
    // A-PRT-17, A-DOC-17: the content belongs to one Workspace, also for a caller who may read it there.
    const { owner } = team;
    const { id } = ok(await core.call('workspace.create', { name: 'Second' }, owner.session));
    for (const { name, operation, input } of content) {
      const reply = await core.call(operation, { ...input, workspaceId: id }, owner.session);
      expect(reply.status, `${name}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
      expect(discloses(reply), name).toBe(false);
    }
  });

  it('does not show its Knowledge through another Workspace, not even to a person who owns both', async () => {
    // A-PRT-17, A-DOC-17, A-POL-23
    const { workspaceId, owner, outsider } = team;
    const knowledge = await writeKnowledge(core, workspaceId, owner);
    const { id } = ok(await core.call('workspace.create', { name: 'Third' }, owner.session));
    for (const [{ session }, own] of [
      [owner, id],
      [outsider, ownId],
    ] as const)
      for (const { name, operation, input } of knowledge) {
        const reply = await core.call(operation, { ...input, workspaceId: own }, session);
        for (const { marker } of knowledge) expect(reply.raw, name).not.toContain(marker);
        // A list of pages is empty there; a source has an identity that only its own Workspace knows.
        if (operation === 'knowledge.source.read')
          expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
        else ok(reply);
      }
  });
});
