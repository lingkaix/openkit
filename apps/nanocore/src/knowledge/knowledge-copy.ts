import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { WorkspaceRestoreKnowledgeSchemaChange } from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type {
  WorkspaceCopy,
  WorkspaceExportWriter,
  WorkspaceRecords,
  WorkspaceRestore,
} from '../storage/workspace-copy.js';
import {
  decodeNotebookDecisionRow,
  decodeNotebookHeadRow,
  decodeNotebookProposalVersionRow,
  decodeNotebookSuppressionRow,
  readNotebookSuppressionsInTx,
} from './knowledge-storage-operations.js';
import { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import { parseScopeKnowledgeSchema } from './okf.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';
import { indexActiveSuppressions } from './suppression-impact.js';

type RawHeadRow = Parameters<typeof decodeNotebookHeadRow>[0];
type RawProposalRow = Parameters<typeof decodeNotebookProposalVersionRow>[0];
type RawDecisionRow = Parameters<typeof decodeNotebookDecisionRow>[0];
type RawSuppressionRow = Parameters<typeof decodeNotebookSuppressionRow>[0];

type SourceContent = SourcePointer['fields']['contentRef'];

const KNOWLEDGE_MASKS_FAMILY = 'Knowledge masks';
const KNOWLEDGE_NOTEBOOK_FAMILY = 'Knowledge notebook';

/** Whether the Workspace keeps the original of a Source itself. */
const hasOriginal = ({ availability, locator }: SourceContent) =>
  availability === 'available' && locator.path.startsWith('sources/');

/** Reads the Scope Schema version and digest of a notebook commit without exposing schema text. */
function readSchemaIdentity(
  root: string,
  commit: string
): { readonly version: string; readonly digest: string } {
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(root, 'knowledge', 'notebook.git'),
    selectedRevision: commit,
  });
  const text = notebook.readScopeSchema(commit);
  const parsed = parseScopeKnowledgeSchema(text);
  if (!parsed.ok) throw new NotebookError('recovery_required');
  return {
    version: parsed.schema.schemaVersion,
    digest: `sha256:${sha256Hex(text)}`,
  };
}

/**
 * Restores Workspace Knowledge at the backup's capture point (`A-KNW-28`): captured pages and
 * captured masks return together without merging live masks, and the restored Scope Schema is
 * compared against the replaced Scope Schema (`A-KNW-29`).
 */
function restoreWorkspaceKnowledge(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  const stagedHeads = [...copy.rows<RawHeadRow>('notebook_heads')].map((row) =>
    decodeNotebookHeadRow(row)
  );
  if (stagedHeads.length > 1) throw new NotebookError('recovery_required');
  const stagedHead = stagedHeads[0] ?? null;
  const restoredSchema = stagedHead
    ? readSchemaIdentity(copy.root, stagedHead.notebookCommit)
    : null;

  restore.knowledgeSchemaChange = computeKnowledgeSchemaChange(restoredSchema, replaced);
}

function computeKnowledgeSchemaChange(
  restoredSchema: { readonly version: string; readonly digest: string } | null,
  replaced: WorkspaceRestore['replaced']
): WorkspaceRestoreKnowledgeSchemaChange {
  if (replaced === null || !replaced.isReadable(KNOWLEDGE_NOTEBOOK_FAMILY)) {
    return {
      status: 'live_unreadable',
      restoredSchemaVersion: restoredSchema?.version ?? null,
      restoredSchemaDigest: restoredSchema?.digest ?? null,
      replacedSchemaVersion: null,
      replacedSchemaDigest: null,
    };
  }
  try {
    const liveHeadRows = replaced.tx.all<RawHeadRow>('SELECT * FROM notebook_heads');
    if (liveHeadRows.length > 1) {
      return {
        status: 'live_unreadable',
        restoredSchemaVersion: restoredSchema?.version ?? null,
        restoredSchemaDigest: restoredSchema?.digest ?? null,
        replacedSchemaVersion: null,
        replacedSchemaDigest: null,
      };
    }
    const liveHead = liveHeadRows[0] ? decodeNotebookHeadRow(liveHeadRows[0]) : null;
    const replacedSchema = liveHead
      ? readSchemaIdentity(replaced.root, liveHead.notebookCommit)
      : null;
    const unchanged =
      (restoredSchema?.version ?? null) === (replacedSchema?.version ?? null) &&
      (restoredSchema?.digest ?? null) === (replacedSchema?.digest ?? null);
    return {
      status: unchanged ? 'unchanged' : 'changed',
      restoredSchemaVersion: restoredSchema?.version ?? null,
      restoredSchemaDigest: restoredSchema?.digest ?? null,
      replacedSchemaVersion: replacedSchema?.version ?? null,
      replacedSchemaDigest: replacedSchema?.digest ?? null,
    };
  } catch {
    return {
      status: 'live_unreadable',
      restoredSchemaVersion: restoredSchema?.version ?? null,
      restoredSchemaDigest: restoredSchema?.digest ?? null,
      replacedSchemaVersion: null,
      replacedSchemaDigest: null,
    };
  }
}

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

/** Active and historical mask records of the Workspace notebook, restored as captured with the backup. */
const knowledgeMasks: WorkspaceRecords = {
  name: KNOWLEDGE_MASKS_FAMILY,
  tables: ['notebook_suppressions'],
  paths: [],
  restore: restoreWorkspaceKnowledge,
  verify: (copy) => {
    for (const row of copy.rows<RawSuppressionRow>('notebook_suppressions')) {
      decodeNotebookSuppressionRow(row, 'workspace');
    }
  },
  exports: {
    leftOut: {
      notebook_suppressions:
        'Masks name hidden pages and administrator reasons, which stay out of exports.',
    },
  },
};

/** The Notebook with its history, Sources, open Proposals, and human decisions. */
const knowledgeNotebook: WorkspaceRecords = {
  name: KNOWLEDGE_NOTEBOOK_FAMILY,
  tables: ['notebook_heads', 'notebook_proposals', 'notebook_decisions'],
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
  },
  exports: {
    written: ['notebook_heads', 'knowledge'],
    write: exportNotebook,
    leftOut: {
      notebook_proposals: 'An export holds the Knowledge that people accepted.',
      notebook_decisions: 'An export holds the Knowledge that people accepted.',
    },
  },
};

/** Active Workspace Knowledge mask record projected for restore inventory after validating every mask row. */
export interface WorkspaceRestoreMaskRecord {
  readonly suppressionId: string;
  readonly pageId: string;
  readonly pageDigest: string;
  readonly createdAt: string;
  readonly recordDigest: string;
}

/** Decodes every Workspace Knowledge mask row in `tx` and returns active masks with canonical digests. */
export function readWorkspaceRestoreMasksInTx(
  tx: StorageReadTx
): readonly WorkspaceRestoreMaskRecord[] {
  const masks = readNotebookSuppressionsInTx(tx, 'workspace', { activeOnly: false });
  const activeMasks: WorkspaceRestoreMaskRecord[] = [];
  for (const row of masks) {
    if (row.liftedAt !== null) continue;
    activeMasks.push({
      suppressionId: row.suppressionId,
      pageId: row.pageId,
      pageDigest: row.pageDigest,
      createdAt: row.createdAt,
      recordDigest: `sha256:${sha256CanonicalJson(row)}`,
    });
  }
  return activeMasks;
}

export const knowledgeCopy: readonly WorkspaceRecords[] = [knowledgeMasks, knowledgeNotebook];
