// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { raiseRestriction } from '../test-support/governed-change.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';

const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let restricted: string;
const NAME = 'Heron launch review';

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  const act = async (operation: string, input: object) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session, randomUUID()));
  const raised = await raiseRestriction(core, workspaceId, owner);
  const { approvalRequestId, desk, turnId } = raised;
  restricted = raised.target;
  await act('thread.update', { threadId: restricted, name: NAME });
  expect(await threads(team.member)).toContain(restricted);
  const decision = { threadId: desk, turnId, approvalRequestId, decision: 'granted' };
  await act('approval.respond', decision);
  await act('workspace.resource-access-apply', {
    threadId: desk,
    approvalRequestId,
    confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
  });
});
afterAll(disposeCores);

const threads = async (person: Person) =>
  ok(await core.call('thread.list', { workspaceId: team.workspaceId }, person.session)).items.map(
    ({ id }: { id: string }) => id
  );

describe('a shared Thread that a resource Policy restricts', () => {
  it('is in the list of nobody whom the Policy does not name, also not of an administrator', async () => {
    // A-POL-35, A-POL-54
    for (const person of [team.owner, team.member, team.administrator]) {
      const listed = await threads(person);
      expect(listed).not.toContain(restricted);
      expect(listed.length).toBeGreaterThan(0);
    }
  });

  it('shows its name to a member without access through no public read', async () => {
    const { workspaceId, member } = team;
    const fixed = { workspaceId, threadId: restricted, query: 'Heron', limit: 10, view: 'items' };
    const disclosing: string[] = [];
    for (const operation of PUBLISHED_OPERATIONS) {
      if (operation.query.length || CATALOG[operation.id]?.mutating !== false) continue;
      const input = publishedInput(operation, fixed);
      const { raw } = await core.call(operation.id, input, member.session);
      if (raw.includes(NAME)) disclosing.push(operation.id);
    }
    expect(disclosing).toEqual([]);
  });
});
