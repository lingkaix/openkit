import { join } from 'node:path';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import type { WorkspaceCopy, WorkspaceRecords } from '../storage/workspace-copy.js';
import { decodeRawProposalRow } from '../storage-operations/knowledge.js';
import { type ControlKnowledgeHead, decodeControlKnowledgeHeadRow } from './knowledge-records.js';
import { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import { parseScopeKnowledgeSchema } from './okf.js';
import { decodeSourcePointer } from './source-pointers.js';

/** Reads the exact text that a head or a Proposal names. */
function readContent(
  copy: WorkspaceCopy,
  knowledgeBaseId: string,
  content: ControlKnowledgeHead['schemaContent']
): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    readImmutableContentBytes(
      {
        root: join(copy.root, 'knowledge', 'content'),
        knowledgeBaseId,
        mount: content.reference.locator.mount,
      },
      copy.owner,
      content,
      content.byteLength
    )
  );
}

/** The Notebook with its history, its Sources, and the Proposals that wait for a decision. */
const notebooks: WorkspaceRecords = {
  name: 'Knowledge',
  tables: ['knowledge_notebook_heads', 'knowledge_notebook_proposals'],
  paths: ['knowledge'],
  verify: (copy) => {
    const { workspaceId } = copy;
    const repositoryPath = join(copy.root, 'knowledge', 'notebook.git');
    for (const row of copy.rows<NonNullable<Parameters<typeof decodeControlKnowledgeHeadRow>[2]>>(
      'knowledge_notebook_heads',
      `workspace_id AS workspaceId, knowledge_base_id AS knowledgeBaseId,
       record_json AS recordJson, 1 AS unambiguous`
    )) {
      const head = decodeControlKnowledgeHeadRow(workspaceId, undefined, row)!;
      const scopeSchemaText = readContent(copy, head.knowledgeBaseId, head.schemaContent);
      if (!parseScopeKnowledgeSchema(scopeSchemaText).ok)
        throw new NotebookError('recovery_required');
      const notebook = new KnowledgeNotebook({
        repositoryPath,
        selectedRevision: head.notebookCommit,
      });
      notebook.validateRetainedGraph();
      const pointers = notebook.readSourcePointers(head.notebookCommit);
      for (const [id, content] of Object.entries(pointers)) {
        const { contentRef, byteLength } = decodeSourcePointer({
          ownerScope: { kind: 'workspace', workspaceId },
          knowledgeBaseId: head.knowledgeBaseId,
          scopeSchemaText,
          id,
          content,
        }).fields;
        const { path } = contentRef.locator;
        if (contentRef.availability === 'available' && path.startsWith('sources/'))
          copy.requireBytes(`knowledge/raw/${path}`, {
            contentDigest: contentRef.contentDigest,
            byteLength,
          });
      }
    }
    for (const row of copy.rows<Parameters<typeof decodeRawProposalRow>[1]>(
      'knowledge_notebook_proposals'
    )) {
      const { proposal } = decodeRawProposalRow(workspaceId, row).state;
      readContent(copy, proposal.knowledgeBaseId, proposal.documentContent);
      const notebook = new KnowledgeNotebook({ repositoryPath });
      notebook.readRevision(proposal.baseRevision);
      notebook.readRevision(proposal.candidateRevision);
    }
  },
};

export const knowledgeCopy: readonly WorkspaceRecords[] = [notebooks];
