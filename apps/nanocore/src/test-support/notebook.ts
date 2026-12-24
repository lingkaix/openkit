import { formatReferenceUri } from '@openkit/protocol';
import { type Core, ok, type Person, type Reply } from './core-process.js';
import { contentDigest, page } from './workspace-content.js';

/** One stored page as a reader of the notebook sees it. */
export interface ListedPage {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
}

/** The notebook of one Workspace, changed and read through the public operations by one person each. */
export function openNotebook(core: () => Core, workspaceId: string, author: Person) {
  const call = (operation: string, input: object = {}, person: Person = author): Promise<Reply> =>
    core().call(operation, { workspaceId, ...input }, person.session);
  const list = async (person?: Person): Promise<readonly ListedPage[]> =>
    ok(await call('knowledge.notebook.list', {}, person)).pages;
  const revision = async (): Promise<string> =>
    ok(await call('knowledge.notebook.list')).notebookRevision;
  const text = (id: string, body: string, cites: readonly string[] = []) =>
    page(id, body, { kind: 'workspace', workspaceId }, cites);
  /** Decides a Proposal that `knowledge.proposal.read` showed. */
  const decide = (
    { proposalId, proposalDigest, baseRevision, candidateRevision }: ReadProposal,
    decision: 'accepted' | 'rejected' | 'deferred',
    person?: Person
  ) =>
    call(
      'knowledge.proposal.decide',
      { proposalId, proposalDigest, baseRevision, candidateRevision, decision },
      person
    );

  return {
    call,
    list,
    revision,
    text,
    /** The ids of the pages that this person sees. */
    ids: async (person?: Person) => (await list(person)).map(({ id }) => id),
    thread: async (visibility: 'private' | 'workspace', person?: Person): Promise<string> =>
      ok(await call('thread.create', { name: 'Talk', visibility }, person)).id,
    /** Keeps what somebody said in a Thread as a Source, and returns how a page cites it. */
    async source(originatingThreadId: string, person?: Person): Promise<string> {
      const input = {
        kind: 'transcript',
        title: 'Notes',
        content: `Said in ${originatingThreadId}.`,
      };
      const { source } = ok(
        await call('knowledge.source.register', { ...input, originatingThreadId }, person)
      );
      return `source:${source.id}@${source.contentDigest}`;
    },
    /** How a page cites the text that another page has now. */
    async citing(id: string): Promise<string> {
      const { knowledgeBaseId, pages } = ok(await call('knowledge.notebook.list'));
      const found = pages.find((entry: ListedPage) => entry.id === id);
      const scopeId = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
      return formatReferenceUri({ scopeId, objectId: id }, found.contentDigest);
    },
    create: async (id: string, content: string, person?: Person) =>
      call(
        'knowledge.notebook.create',
        { baseRevision: await revision(), path: `${id}.md`, summary: `Add ${id}`, content },
        person
      ),
    update: async (id: string, content: string, person?: Person) =>
      call(
        'knowledge.notebook.update',
        {
          baseRevision: await revision(),
          changes: [{ path: `${id}.md`, content }],
          summary: `Change ${id}`,
        },
        person
      ),
    remove: async (id: string, expectedContentDigest: string, person?: Person) =>
      call(
        'knowledge.notebook.delete',
        {
          baseRevision: await revision(),
          path: `${id}.md`,
          expectedContentDigest,
          confirmRemoval: true,
          summary: `Remove ${id}`,
        },
        person
      ),
    restore: async (id: string, fromRevision: string, person?: Person) =>
      call(
        'knowledge.notebook.restore',
        {
          baseRevision: await revision(),
          fromRevision,
          pageIds: [id],
          confirmRemoval: true,
          summary: `Bring back ${id}`,
        },
        person
      ),
    /** Asks for a Review of one page. A Proposal always names what it was made from. */
    propose: async (id: string, content: string, cites: readonly string[], person?: Person) =>
      call(
        'knowledge.proposal.draft',
        {
          baseRevision: await revision(),
          knowledgePageId: id,
          canonicalPageBytes: content,
          contentDigest: contentDigest(content),
          sourceReferences: cites,
          rationale: `Why ${id}`,
          confidence: 0.9,
        },
        person
      ),
    /** What `knowledge.proposal.read` shows of a Proposal that was just made. */
    readProposal: async (drafted: Reply, person?: Person): Promise<ReadProposal> =>
      ok(await call('knowledge.proposal.read', { proposalId: ok(drafted).proposal.id }, person)),
    decide,
    accept: (read: ReadProposal, person?: Person) => decide(read, 'accepted', person),
  };
}

/** What a person has read of a Proposal and sends with the decision. */
export interface ReadProposal {
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
}
