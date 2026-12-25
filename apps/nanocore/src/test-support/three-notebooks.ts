import { randomUUID } from 'node:crypto';
import { type Caller, type Core, ok, type Person, type Reply } from './core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
} from './model-provider-stub.js';
import { page } from './workspace-content.js';

/** The new text of each named page, or null for a page that goes. */
export type PageChanges = Readonly<Record<string, string | null>>;

/** What a person has read of a Proposal and decides about. */
export interface ShownProposal {
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly baseRevision: string;
  readonly candidateRevision: string;
}

/** The team of `seedTeam`, with a stand-in model that Core uses for the Knowledge Manager. */
interface Arranged {
  readonly core: () => Core;
  readonly provider: ModelProvider;
  readonly team: {
    readonly workspaceId: string;
    readonly owner: Person;
    readonly administrator: Person;
  };
}

/**
 * Workspace Knowledge, Memory and Server Knowledge in the same words, for a promise that holds for each
 * of them. The Knowledge Manager proposes, a person who may decide decides, and what the notebook holds
 * is what a search finds in it.
 */
export function openThreeNotebooks({ core, provider, team }: Arranged) {
  const { workspaceId, owner, administrator } = team;
  const inWorkspace = { workspaceId };
  const kinds = {
    'Workspace Knowledge': {
      person: owner,
      of: { kind: 'workspace', workspaceId } as const,
      maintain: ['knowledge.maintain', inWorkspace],
      proposal: ['knowledge.proposal', inWorkspace],
      list: ['knowledge.notebook.list', inWorkspace],
      restore: ['knowledge.notebook.restore', inWorkspace],
      search: ['knowledge.retrieval', { workspaceId, sourceScope: 'workspace' }],
      hider: administrator,
      hide: ['knowledge.notebook.mask', { ...inWorkspace, reason: 'It names a partner.' }],
    },
    Memory: {
      person: owner,
      of: { kind: 'user', userId: owner.userId } as const,
      maintain: ['memory.maintain', inWorkspace],
      proposal: ['memory.proposal', {}],
      list: ['memory.list', {}],
      restore: ['memory.notebook.restore', {}],
      search: ['memory.search', inWorkspace],
      hider: owner,
      hide: ['memory.forget', {}],
    },
    'Server Knowledge': {
      person: administrator,
      of: { kind: 'server' } as const,
      maintain: ['knowledge.server.maintain', {}],
      proposal: ['knowledge.server.proposal', {}],
      list: null,
      restore: ['knowledge.server.restore', {}],
      search: ['knowledge.retrieval', { sourceScope: 'server' }],
      hider: administrator,
      hide: ['knowledge.server.mask', { reason: 'It names a partner.' }],
    },
  } as const;

  function open(kind: (typeof kinds)[keyof typeof kinds]) {
    const { person, of } = kind;
    const [proposals, named] = kind.proposal;
    const call = (
      operation: string,
      input: object,
      caller: Caller = person.session,
      requestId?: string
    ) => core().call(operation, { ...input }, caller, requestId);
    const read = async (proposalId: string): Promise<ShownProposal> => {
      const shown = ok(await call(`${proposals}.read`, { ...named, proposalId }));
      const { versionNumber, baseRevision, candidateRevision } = shown;
      return { proposalId, versionNumber, baseRevision, candidateRevision };
    };
    /** The operation of a decision and its input, for another way in. */
    const decisionOn = (
      { proposalId, candidateRevision }: ShownProposal,
      decision: 'accepted' | 'rejected' | 'deferred'
    ) => [`${proposals}.decide`, { ...named, proposalId, candidateRevision, decision }] as const;
    /** The operation that hides one page from everybody, as the person saw it in this revision. */
    const hidingOf = (baseRevision: string, pageId: string) => {
      const [operation, where] = kind.hide;
      return [operation, { ...where, baseRevision, pageId }] as const;
    };
    return {
      person,
      /**
       * Lets the Knowledge Manager hand in these changes, and answers what became of the run. With a
       * Proposal, they are its next version.
       */
      async maintain(
        changes: PageChanges,
        summary = `Change ${Object.keys(changes)}`,
        proposalId?: string
      ) {
        const textOf = (id: string, body: string) =>
          id === 'index' ? `---\nokf_version: "0.3"\n---\n${body}\n` : page(id, body, of);
        const refusal = playEdit(provider, changes, textOf, summary);
        const [operation, input] = kind.maintain;
        const reply = await call(operation, { ...input, instruction: summary, proposalId });
        if (refusal()) throw new Error(refusal());
        return ok(reply);
      },
      /** The same for a change that waits for a decision, as a person reads it. */
      async propose(changes: PageChanges, summary?: string): Promise<ShownProposal> {
        const result = await this.maintain(changes, summary);
        if (result.outcome !== 'review-required')
          throw new Error(`The change does not wait for a decision: ${JSON.stringify(result)}`);
        return await read(result.proposalId);
      },
      read,
      /** The text of one page as the person reads it in a Proposal. */
      async textIn(proposalId: string, id: string): Promise<string> {
        const input = { ...named, proposalId, path: `${id}.md` };
        return ok(await call(`${proposals}.read`, input)).after;
      },
      decide: (
        shown: ShownProposal,
        decision: 'accepted' | 'rejected' | 'deferred',
        caller?: Caller,
        requestId?: string
      ): Promise<Reply> => {
        const [operation, input] = decisionOn(shown, decision);
        return call(operation, input, caller, requestId);
      },
      decisionOn,
      /** Puts these changes into the notebook, and answers its new revision. */
      async publish(changes: PageChanges, summary?: string): Promise<string> {
        const decided = ok(await this.decide(await this.propose(changes, summary), 'accepted'));
        return decided.notebookRevision ?? decided.application.notebookRevision;
      },
      /** The one who may hide a page here: the person of a Memory, else an administrator. */
      hider: kind.hider,
      hidingOf,
      /** Hides one page after its confirmation, and answers what was sent for it and what came back. */
      async hide(baseRevision: string, pageId: string) {
        const [operation, input] = hidingOf(baseRevision, pageId);
        const { session } = kind.hider;
        const asked = await call(operation, input, session);
        const confirmationDigest = asked.body?.details?.confirmationDigest;
        if (asked.status !== 409 || !confirmationDigest)
          throw new Error(`${operation} asked for no confirmation: ${asked.raw}`);
        const requestId = randomUUID();
        const send = () => call(operation, { ...input, confirmationDigest }, session, requestId);
        return { body: ok(await send()), repeat: send };
      },
      /** The revision that the notebook has now. */
      async revision(): Promise<string> {
        // No operation lists Server Knowledge, but a new Proposal names the revision it starts from.
        if (kind.list === null)
          return (await this.propose({ probe: 'Asks for the revision.' })).baseRevision;
        const [operation, where] = kind.list;
        return ok(await call(operation, where)).notebookRevision;
      },
      /** The operation that brings back pages of an earlier revision, and its input. */
      restoreOf: (baseRevision: string, fromRevision: string, ...pageIds: string[]) => {
        const [operation, where] = kind.restore;
        const summary = `Bring back ${pageIds}`;
        return [operation, { ...where, baseRevision, fromRevision, pageIds, summary }] as const;
      },
      call,
      /** The ids of the pages that hold this word now. */
      async holding(word: string): Promise<readonly string[]> {
        const [operation, where] = kind.search;
        const input = { workspaceId: await workspaceOf(core(), person), ...where, query: word };
        const { selected } = ok(await call(operation, input));
        return selected.map(({ reference }: { reference: { objectId: string } }) =>
          String(reference.objectId)
        );
      },
    };
  }

  return {
    'Workspace Knowledge': open(kinds['Workspace Knowledge']),
    Memory: open(kinds.Memory),
    'Server Knowledge': open(kinds['Server Knowledge']),
  };
}

/** The names of the three, for `describe.each` and `it.each`. */
export const THREE_NOTEBOOKS = ['Workspace Knowledge', 'Memory', 'Server Knowledge'] as const;

/** A search always names a Workspace; any one that the person is a member of does. */
export async function workspaceOf(core: Core, person: Person): Promise<string> {
  return ok(await core.call('workspace.list', {}, person.session)).items[0].workspace.id;
}

/**
 * Plays one run of the Knowledge Manager: it reads each page that is there already, because Core takes
 * no change of a page that the run did not read, then makes all changes and hands them in. Answers what
 * Core said when it did not take the changes.
 */
function playEdit(
  provider: ModelProvider,
  changes: PageChanges,
  textOf: (id: string, body: string) => string,
  summary: string
): () => string | undefined {
  let refusal: string | undefined;
  let unread: string[] | undefined;
  const steps = [
    () =>
      call('knowledge_notebook_edit', {
        changes: Object.entries(changes).map(([id, body]) =>
          body === null
            ? { path: `${id}.md`, remove: true }
            : { path: `${id}.md`, content: textOf(id, body) }
        ),
      }),
    () => call('knowledge_notebook_update', { summary }),
  ];
  provider.answer = (request): ModelReply => {
    unread ??= task(request)
      .pages.filter(({ path }) => Object.hasOwn(changes, path.replace(/\.md$/, '')))
      .map(({ pageId }) => pageId);
    const pageId = unread.shift();
    if (pageId !== undefined) return call('knowledge_page_read', { pageId });
    const step = steps.shift();
    if (step) return step();
    refusal ??= `Core did not take the changes: ${JSON.stringify(lastToolResult(request))}`;
    return { text: 'I stop here.' };
  };
  return () => refusal;
}

const call = (name: string, input: object): ModelReply => ({
  toolCalls: [{ name, arguments: input }],
});

/** The task that Core gave to the Knowledge Manager at the start of the run. */
function task(request: ModelRequest): {
  readonly pages: readonly { readonly path: string; readonly pageId: string }[];
} {
  for (const [text] of JSON.stringify(request.body).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value: string = JSON.parse(text);
    if (value.startsWith('{"task":"maintenance"')) return JSON.parse(value);
  }
  throw new Error('The model got no task.');
}
