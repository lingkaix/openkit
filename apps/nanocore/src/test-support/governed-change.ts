import { type Core, ok, type Person } from './core-process.js';

/**
 * One governed change that waits for a human decision: it restricts one shared Thread to named members.
 * Before it applies, every member reads the Thread. After it applies, a member without a named association does not.
 */
export interface Raised {
  readonly request: Readonly<Record<string, unknown>>;
  readonly target: string;
  readonly desk: string;
  readonly approvalRequestId: string;
  readonly turnId: string;
}

async function sharedThread(
  core: Core,
  workspaceId: string,
  name: string,
  author: Person
): Promise<string> {
  return ok(
    await core.call('thread.create', { workspaceId, name, visibility: 'workspace' }, author.session)
  ).id;
}

/**
 * The shared Thread that a change restricts, a new one by default, the members that it names, what
 * they may still do there, reading by default, and what an Agent may do there for them.
 */
export interface Restriction {
  readonly target?: string;
  readonly readers?: readonly Person[];
  readonly actions?: readonly string[];
  readonly agent?: { readonly agentId: string; readonly actions: readonly string[] };
}

/** One person asks, on a shared Thread of its own, to restrict another shared Thread. */
export async function raiseRestriction(
  core: Core,
  workspaceId: string,
  requester: Person,
  author: Person = requester,
  restriction: Restriction = {}
): Promise<Raised> {
  const target = restriction.target ?? (await sharedThread(core, workspaceId, 'Target', author));
  const desk = await sharedThread(core, workspaceId, 'Desk', author);
  const owner = { kind: 'workspace', workspaceId };
  const resources = [{ kind: 'container', container: { owner, kind: 'thread', id: target } }];
  const statement = {
    author: { kind: 'human', id: requester.userId },
    authority: { kind: 'human', userId: requester.userId },
    authoredAt: '2026-12-22T00:00:00.000Z',
    state: 'active',
    lifetime: { anchor: { owner, kind: 'workspace', id: workspaceId } },
  };
  const { readers: members = [], actions = ['thread.read'], agent } = restriction;
  const readers = members.flatMap(({ userId: id }, index) => {
    const allow = (name: string, allowed: readonly string[], grant: object) => ({
      ...statement,
      id: `${name}-${index}-${target}`,
      kind: 'permission',
      scope: { subjects: [{ kind: 'human', id }], actions: allowed, resources },
      effect: 'allow',
      grant,
    });
    const own = allow('reader', actions, { kind: 'ordinary' });
    if (!agent) return [own];
    const { agentId } = agent;
    return [own, allow('agent', agent.actions, { kind: 'agent-process', agentId })];
  });
  const request = {
    workspaceId,
    threadId: desk,
    change: {
      resource: { family: 'thread', id: target },
      replacement: {
        schemaVersion: 1,
        statements: [
          {
            ...statement,
            id: `boundary-${target}`,
            kind: 'managed-boundary',
            scope: { subjects: [], actions: [], resources },
          },
          ...readers,
        ],
      },
    },
  };
  const raised = ok(
    await core.call('workspace.resource-access-request', request, requester.session)
  );
  if (raised.status !== 'pending' || raised.threadId !== desk)
    throw new Error(`The governed change does not wait for a decision: ${JSON.stringify(raised)}`);
  return { request, target, desk, approvalRequestId: raised.id, turnId: raised.turnId };
}

/** Restricts one shared Thread to its named members: the person asks, grants and applies the change. */
export async function restrictThread(
  core: Core,
  workspaceId: string,
  person: Person,
  restriction: Restriction = {}
): Promise<string> {
  const { target, desk, turnId, approvalRequestId } = await raiseRestriction(
    core,
    workspaceId,
    person,
    person,
    restriction
  );
  const request = { workspaceId, threadId: desk, approvalRequestId };
  ok(
    await core.call('approval.respond', { ...request, turnId, decision: 'granted' }, person.session)
  );
  ok(
    await core.call(
      'workspace.resource-access-apply',
      { ...request, confirmation: 'APPLY WORKSPACE RESOURCE POLICY' },
      person.session
    )
  );
  return target;
}
