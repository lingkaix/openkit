import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type {
  WorkspaceCopy,
  WorkspaceExportWriter,
  WorkspaceRecords,
} from '../storage/workspace-copy.js';
import {
  decodeNotebookDecisionRow,
  decodeNotebookHeadRow,
  decodeNotebookProposalVersionRow,
  decodeNotebookSuppressionRow,
} from '../storage-operations/knowledge.js';
import { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import { indexActiveSuppressions } from './notebook-suppressions.js';
import { parseScopeKnowledgeSchema } from './okf.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';

type RawHeadRow = Parameters<typeof decodeNotebookHeadRow>[0];
type RawProposalRow = Parameters<typeof decodeNotebookProposalVersionRow>[0];
type RawDecisionRow = Parameters<typeof decodeNotebookDecisionRow>[0];
type RawSuppressionRow = Parameters<typeof decodeNotebookSuppressionRow>[0];

type SourceContent = SourcePointer['fields']['contentRef'];

/** Whether the Workspace keeps the original of a Source itself. */
const hasOriginal = ({ availability, locator }: SourceContent) =>
  availability === 'available' && locator.path.startsWith('sources/');

/** The pages and Sources of the Notebook as people accepted them last, with their originals. */
async function exportNotebook(copy: WorkspaceCopy, out: WorkspaceExportWriter): Promise<void> {
  const { workspaceId } = copy;
  const rows = [...copy.rows<RawHeadRow>('notebook_heads')];
  if (rows.length === 0) return;
  if (rows.length > 1) throw new NotebookError('recovery_required');
  const { knowledgeBaseId, notebookCommit } = decodeNotebookHeadRow(rows[0]!);
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(copy.root, 'knowledge', 'notebook.git'),
    selectedRevision: notebookCommit,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(notebookCommit);
  await out.text('workspace-files/knowledge/schema/scope-schema.yaml', scopeSchemaText);
  const { files: rawFiles } = await notebook.readRevisionAsync(notebookCommit);
  const suppressionRows = [...copy.rows<RawSuppressionRow>('notebook_suppressions')].map((row) =>
    decodeNotebookSuppressionRow(row, 'workspace')
  );
  const files = indexActiveSuppressions('workspace', suppressionRows).filterVisibleFiles(rawFiles);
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

/** The Notebook with its history, Sources, open Proposals, decisions, and active masks. */
const notebooks: WorkspaceRecords = {
  name: 'Knowledge',
  tables: ['notebook_heads', 'notebook_proposals', 'notebook_decisions', 'notebook_suppressions'],
  paths: ['knowledge'],
  verify: (copy) => {
    const { workspaceId } = copy;
    const repositoryPath = join(copy.root, 'knowledge', 'notebook.git');
    const heads = [...copy.rows<RawHeadRow>('notebook_heads')].map((row) =>
      decodeNotebookHeadRow(row)
    );
    if (heads.length > 1) throw new NotebookError('recovery_required');
    for (const head of heads) {
      const notebook = new KnowledgeNotebook({
        repositoryPath,
        selectedRevision: head.notebookCommit,
      });
      notebook.validateRetainedGraph();
      const scopeSchemaText = notebook.readScopeSchema(head.notebookCommit);
      if (!parseScopeKnowledgeSchema(scopeSchemaText).ok)
        throw new NotebookError('recovery_required');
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
    const proposalRevisions = new Map<string, Set<number>>();
    for (const row of copy.rows<RawProposalRow>('notebook_proposals')) {
      const version = decodeNotebookProposalVersionRow(row, 'workspace');
      const notebook = new KnowledgeNotebook({ repositoryPath });
      notebook.readRevision(version.baseRevision);
      notebook.readRevision(version.proposedRevision);
      const set = proposalRevisions.get(version.proposalId) ?? new Set<number>();
      set.add(version.versionNumber);
      proposalRevisions.set(version.proposalId, set);
    }
    for (const row of copy.rows<RawDecisionRow>('notebook_decisions')) {
      const decision = decodeNotebookDecisionRow(row);
      if (!proposalRevisions.get(decision.proposalId)?.has(decision.versionNumber)) {
        throw new NotebookError('recovery_required');
      }
      if (decision.publishedRevision) {
        const notebook = new KnowledgeNotebook({ repositoryPath });
        notebook.readRevision(decision.publishedRevision);
      }
    }
    for (const row of copy.rows<RawSuppressionRow>('notebook_suppressions')) {
      // last_revision may name a pre-restore commit not present in the restored Git graph;
      // validating the structured suppression row itself proves storage integrity.
      decodeNotebookSuppressionRow(row, 'workspace');
    }
  },
  exports: {
    written: ['notebook_heads', 'knowledge'],
    write: exportNotebook,
    leftOut: {
      notebook_proposals: 'An export holds the Knowledge that people accepted.',
      notebook_decisions: 'An export holds the Knowledge that people accepted.',
      notebook_suppressions:
        'Masks name hidden pages and administrator reasons, which stay out of exports.',
    },
  },
};

export const knowledgeCopy: readonly WorkspaceRecords[] = [notebooks];
