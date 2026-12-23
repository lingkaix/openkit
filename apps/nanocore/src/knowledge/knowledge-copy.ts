import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import type {
  WorkspaceCopy,
  WorkspaceExportWriter,
  WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { decodeRawProposalRow } from '../storage-operations/knowledge.js';
import { type ControlKnowledgeHead, decodeControlKnowledgeHeadRow } from './knowledge-records.js';
import { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import { parseScopeKnowledgeSchema } from './okf.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';

type HeadRow = NonNullable<Parameters<typeof decodeControlKnowledgeHeadRow>[2]>;
const HEAD = `workspace_id AS workspaceId, knowledge_base_id AS knowledgeBaseId,
  record_json AS recordJson, 1 AS unambiguous`;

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

type SourceContent = SourcePointer['fields']['contentRef'];

/** Whether the Workspace keeps the original of a Source itself. */
const hasOriginal = ({ availability, locator }: SourceContent) =>
  availability === 'available' && locator.path.startsWith('sources/');

/** The pages and Sources of the Notebook as people accepted them last, with their originals. */
async function exportNotebook(copy: WorkspaceCopy, out: WorkspaceExportWriter): Promise<void> {
  const { workspaceId } = copy;
  const [row] = [...copy.rows<HeadRow>('knowledge_notebook_heads', HEAD)];
  if (!row) return;
  const head = decodeControlKnowledgeHeadRow(workspaceId, undefined, row)!;
  const { knowledgeBaseId, notebookCommit } = head;
  const scopeSchemaText = readContent(copy, knowledgeBaseId, head.schemaContent);
  await out.text('workspace-files/knowledge/schema/scope-schema.yaml', scopeSchemaText);
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(copy.root, 'knowledge', 'notebook.git'),
    selectedRevision: notebookCommit,
  });
  const { files } = await notebook.readRevisionAsync(notebookCommit);
  const pages: unknown[] = [];
  for (const path of Object.keys(files).sort(compareCodeUnits)) {
    const content = files[path]!;
    await out.text(`knowledge/pages/${path}`, content);
    const digest = `sha256:${sha256Hex(content)}`;
    pages.push({ path, revision: notebookCommit, digest, bytes: Buffer.byteLength(content) });
  }
  await out.lines('records/knowledge-pages.jsonl', pages);

  const pointers = await notebook.readSourcePointersAsync(notebookCommit);
  const sources: unknown[] = [];
  for (const id of Object.keys(pointers).sort(compareCodeUnits)) {
    const content = pointers[id]!;
    await out.text(`knowledge/sources/${id}.md`, content);
    const ownerScope = { kind: 'workspace' as const, workspaceId };
    const { source, fields } = decodeSourcePointer({
      ownerScope,
      knowledgeBaseId,
      scopeSchemaText,
      id,
      content,
    });
    const { availability, locator } = fields.contentRef;
    sources.push({ ...source, originalAvailability: availability, locatorPath: locator.path });
    if (hasOriginal(fields.contentRef))
      await out.file(
        `workspace-files/knowledge/raw/${locator.path}`,
        `knowledge/raw/${locator.path}`
      );
  }
  await out.lines('records/knowledge-sources.jsonl', sources);
  out.knowledgeNotebookRevision = notebookCommit;
}

/** The Notebook with its history, its Sources, and the Proposals that wait for a decision. */
const notebooks: WorkspaceRecords = {
  name: 'Knowledge',
  tables: ['knowledge_notebook_heads', 'knowledge_notebook_proposals'],
  paths: ['knowledge'],
  verify: (copy) => {
    const { workspaceId } = copy;
    const repositoryPath = join(copy.root, 'knowledge', 'notebook.git');
    for (const row of copy.rows<HeadRow>('knowledge_notebook_heads', HEAD)) {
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
        if (hasOriginal(contentRef))
          copy.requireBytes(`knowledge/raw/${contentRef.locator.path}`, {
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
  exports: {
    written: ['knowledge_notebook_heads', 'knowledge'],
    write: exportNotebook,
    leftOut: {
      knowledge_notebook_proposals: 'An export holds the Knowledge that people accepted.',
    },
  },
};

export const knowledgeCopy: readonly WorkspaceRecords[] = [notebooks];
