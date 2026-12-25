import { join } from 'node:path';
import { compareCodeUnits, deriveEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { WorkspaceRestoreKnowledgeSchemaChange } from '@openkit/protocol/retained';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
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
  insertNotebookSuppressionRowInTx,
  liftNotebookSuppressionRowInTx,
  updateNotebookHeadCommitInTx,
} from '../storage-operations/knowledge.js';
import { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import { extractOkfSourceReferences, parseOkfDocument, parseScopeKnowledgeSchema } from './okf.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';
import {
  indexActiveSuppressions,
  isNavigationFile,
  RESTORE_UNREADABLE_MASK_REASON,
  stripSuppressedNavigationLinks,
} from './suppression-impact.js';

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
 * Carries active masks over into a staged Workspace restore, or conservatively masks every backup
 * history page absent from the live notebook (or all backup pages when the live notebook cannot be
 * read either) when live mask records are damaged (`A-KNW-28`). Also compares the restored and
 * replaced Scope Schemas (`A-KNW-29`).
 */
function restoreWorkspaceKnowledge(restore: WorkspaceRestore): void {
  const { copy, replaced } = restore;
  const stagedHeads = [...copy.rows<RawHeadRow>('notebook_heads')].map((row) =>
    decodeNotebookHeadRow(row)
  );
  if (stagedHeads.length > 1) throw new NotebookError('recovery_required');
  const stagedHead = stagedHeads[0] ?? null;
  const stagedRepoPath = join(copy.root, 'knowledge', 'notebook.git');
  const restoredSchema = stagedHead
    ? readSchemaIdentity(copy.root, stagedHead.notebookCommit)
    : null;

  // 1. Compare restored and replaced Scope Schemas (versions, digests, and state only).
  restore.knowledgeSchemaChange = computeKnowledgeSchemaChange(restoredSchema, replaced);

  // 2. Carry over live masks when readable, or conservatively mask backup history when damaged.
  const masksReadable = replaced !== null && replaced.isReadable(KNOWLEDGE_MASKS_FAMILY);
  if (masksReadable) {
    carryOverLiveMasks(restore, stagedHead, stagedRepoPath);
  } else if (stagedHead !== null) {
    maskBackupPagesOnUnreadableLiveMasks(restore, stagedHead, stagedRepoPath);
  }

  // 3. Enforce invariant: the restored published head never holds an actively masked page.
  if (stagedHead !== null) {
    pruneActiveMasksFromStagedHead(restore, stagedHead, stagedRepoPath);
  }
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

function carryOverLiveMasks(
  { copy, replaced, now, restoredBy }: WorkspaceRestore,
  stagedHead: { readonly knowledgeBaseId: string; readonly notebookCommit: string } | null,
  stagedRepoPath: string
): void {
  if (replaced === null) return;
  const liveActiveRaw = replaced.tx.all<RawSuppressionRow>(
    `SELECT * FROM notebook_suppressions
     WHERE lifted_at IS NULL
     ORDER BY knowledge_base_id, page_id`
  );
  // Deduplicate live active masks by page_id, preferring a row already matching the restored KB.
  const liveByPageId = new Map<string, RawSuppressionRow>();
  for (const liveRow of liveActiveRaw) {
    decodeNotebookSuppressionRow(liveRow, 'workspace');
    const existing = liveByPageId.get(liveRow.page_id);
    if (
      !existing ||
      (stagedHead !== null && liveRow.knowledge_base_id === stagedHead.knowledgeBaseId)
    ) {
      liveByPageId.set(liveRow.page_id, liveRow);
    }
  }

  let stagedHistory: {
    readonly notebook: KnowledgeNotebook;
    readonly refs: ReadonlyMap<string, { readonly lastRevision: string; readonly blobOid: string }>;
  } | null = null;
  const lookupStagedHistoryRef = (pageId: string) => {
    if (stagedHead === null) return null;
    if (stagedHistory === null) {
      const notebook = new KnowledgeNotebook({
        repositoryPath: stagedRepoPath,
        selectedRevision: stagedHead.notebookCommit,
      });
      stagedHistory = {
        notebook,
        refs: notebook.listAllHistoricalPageRefsSync(stagedHead.notebookCommit),
      };
    }
    const ref = stagedHistory.refs.get(pageId);
    return ref ? { notebook: stagedHistory.notebook, ref } : null;
  };

  const createdCountByKb = new Map<string, number>();
  for (const pageId of [...liveByPageId.keys()].sort(compareCodeUnits)) {
    const liveRow = liveByPageId.get(pageId)!;
    const decodedLive = decodeNotebookSuppressionRow(liveRow, 'workspace');
    // When the restored Workspace has a notebook, every active mask belongs to that notebook.
    // A backup without a notebook keeps the live notebook ID.
    const targetKbId = stagedHead ? stagedHead.knowledgeBaseId : liveRow.knowledge_base_id;
    const crossNotebook = liveRow.knowledge_base_id !== targetKbId;

    if (crossNotebook) {
      const existingActive = copy.tx.get<{ readonly suppression_id: string }>(
        `SELECT suppression_id FROM notebook_suppressions
         WHERE knowledge_base_id = ? AND page_id = ? AND lifted_at IS NULL`,
        targetKbId,
        liveRow.page_id
      );
      if (existingActive) {
        // The restored notebook already holds an active mask for this page.
        continue;
      }
      const historyMatch = lookupStagedHistoryRef(liveRow.page_id);
      let lastRevision = stagedHead!.notebookCommit;
      let pageDigest = liveRow.page_digest;
      let sourceReferencesJson = liveRow.source_references_json;
      if (historyMatch) {
        lastRevision = historyMatch.ref.lastRevision;
        const blobContent = historyMatch.notebook
          .readHistoricalBlobsSync([historyMatch.ref.blobOid])
          .get(historyMatch.ref.blobOid);
        if (blobContent !== undefined) {
          pageDigest = `sha256:${sha256Hex(blobContent)}`;
          const parsedPage = parseOkfDocument({
            path: `${liveRow.page_id}.md`,
            content: blobContent,
          });
          const stagedRefs = parsedPage.ok
            ? (extractOkfSourceReferences(parsedPage.document) ?? [])
            : [];
          const mergedRefs = [...new Set([...decodedLive.sourceReferences, ...stagedRefs])].sort(
            compareCodeUnits
          );
          sourceReferencesJson = JSON.stringify(mergedRefs);
        }
      }
      const replacementId = deriveEntityId('ksup', [
        'workspace',
        copy.workspaceId,
        targetKbId,
        'mask-carryover',
        liveRow.page_id,
        liveRow.suppression_id,
        restoredBy.userId,
        restoredBy.requestId,
      ]);
      insertNotebookSuppressionRowInTx(copy.tx, {
        ...liveRow,
        suppression_id: replacementId,
        knowledge_base_id: targetKbId,
        last_revision: lastRevision,
        page_digest: pageDigest,
        source_references_json: sourceReferencesJson,
        actor_id: restoredBy.userId,
        request_id: restoredBy.requestId,
        created_at: now,
        lifted_at: null,
        lifted_by: null,
        lifted_request_id: null,
      });
      createdCountByKb.set(targetKbId, (createdCountByKb.get(targetKbId) ?? 0) + 1);
      continue;
    }

    const existingSameId = copy.tx.get<{
      readonly suppression_id: string;
      readonly lifted_at: string | null;
    }>(
      'SELECT suppression_id, lifted_at FROM notebook_suppressions WHERE suppression_id = ?',
      liveRow.suppression_id
    );
    if (existingSameId && existingSameId.lifted_at === null) continue;
    // If the backup holds an older active mask for this page that was later lifted and re-masked
    // in live, lift the superseded backup row first so the lift-only trigger and active unique
    // index both hold cleanly.
    const existingActive = copy.tx.get<{ readonly suppression_id: string }>(
      `SELECT suppression_id FROM notebook_suppressions
       WHERE page_id = ? AND lifted_at IS NULL`,
      liveRow.page_id
    );
    if (existingActive) {
      const liveLifted = replaced.tx.get<{
        readonly lifted_at: string | null;
        readonly lifted_by: string | null;
        readonly lifted_request_id: string | null;
      }>(
        'SELECT lifted_at, lifted_by, lifted_request_id FROM notebook_suppressions WHERE suppression_id = ?',
        existingActive.suppression_id
      );
      liftNotebookSuppressionRowInTx(copy.tx, {
        suppressionId: existingActive.suppression_id,
        liftedAt: liveLifted?.lifted_at ?? now,
        liftedBy: liveLifted?.lifted_by ?? restoredBy.userId,
        liftedRequestId: liveLifted?.lifted_request_id ?? restoredBy.requestId,
      });
    }
    if (existingSameId) {
      // The backup holds the same suppression_id as LIFTED (e.g. mask -> B1 -> unmask -> B2 ->
      // restore B1 -> restore B2). A lifted row cannot be un-lifted, so insert a new active mask
      // record attributed to the person performing this restore while keeping the mask reason.
      const replacementId = deriveEntityId('ksup', [
        'workspace',
        copy.workspaceId,
        targetKbId,
        'mask-carryover',
        liveRow.page_id,
        liveRow.suppression_id,
        restoredBy.userId,
        restoredBy.requestId,
      ]);
      insertNotebookSuppressionRowInTx(copy.tx, {
        ...liveRow,
        suppression_id: replacementId,
        knowledge_base_id: targetKbId,
        actor_id: restoredBy.userId,
        request_id: restoredBy.requestId,
        created_at: now,
        lifted_at: null,
        lifted_by: null,
        lifted_request_id: null,
      });
      createdCountByKb.set(targetKbId, (createdCountByKb.get(targetKbId) ?? 0) + 1);
    } else {
      insertNotebookSuppressionRowInTx(copy.tx, liveRow);
    }
  }
  const auditTimestamp = new Date(now);
  for (const [knowledgeBaseId, count] of [...createdCountByKb.entries()].sort(([a], [b]) =>
    compareCodeUnits(a, b)
  )) {
    const resource = `knowledge-notebook:${knowledgeBaseId}`;
    appendAuditEvent(
      copy.tx,
      prepareAuditEvent({
        auditEventId: deriveEntityId('aud', [
          'workspace',
          copy.workspaceId,
          'knowledge.notebook.mask',
          resource,
          restoredBy.userId,
          restoredBy.requestId,
        ]),
        workspaceId: copy.workspaceId,
        action: 'knowledge.notebook.mask',
        category: 'knowledge',
        actor: { kind: 'user', id: restoredBy.userId },
        requestId: restoredBy.requestId,
        outcome: 'succeeded',
        resource,
        resourceRevision: null,
        severity: 'info',
        summary:
          count === 1
            ? 'Carried over 1 active Knowledge mask across Workspace restore.'
            : `Carried over ${count} active Knowledge masks across Workspace restore.`,
        now: auditTimestamp,
        occurredAt: auditTimestamp,
      })
    );
  }
}

function maskBackupPagesOnUnreadableLiveMasks(
  { copy, replaced, now, restoredBy }: WorkspaceRestore,
  stagedHead: { readonly knowledgeBaseId: string; readonly notebookCommit: string },
  stagedRepoPath: string
): void {
  const stagedNotebook = new KnowledgeNotebook({
    repositoryPath: stagedRepoPath,
    selectedRevision: stagedHead.notebookCommit,
  });
  const backupHistoryRefs = stagedNotebook.listAllHistoricalPageRefsSync(stagedHead.notebookCommit);

  // When the live notebook is still readable, pages currently visible there stay visible.
  // Otherwise, every page ever held by the backup comes back masked.
  let liveVisiblePageIds: ReadonlySet<string> | null = null;
  if (replaced !== null && replaced.isReadable(KNOWLEDGE_NOTEBOOK_FAMILY)) {
    try {
      const liveHeadRows = replaced.tx.all<RawHeadRow>('SELECT * FROM notebook_heads');
      if (liveHeadRows.length === 0) {
        liveVisiblePageIds = new Set();
      } else if (liveHeadRows.length === 1) {
        const liveHead = decodeNotebookHeadRow(liveHeadRows[0]!);
        const liveNotebook = new KnowledgeNotebook({
          repositoryPath: join(replaced.root, 'knowledge', 'notebook.git'),
          selectedRevision: liveHead.notebookCommit,
        });
        const inspected = liveNotebook.inspectRevision(liveHead.notebookCommit);
        liveVisiblePageIds = new Set(
          Object.keys(inspected.entries)
            .filter((path) => !isNavigationFile(path))
            .map((path) => path.slice(0, -'.md'.length))
        );
      }
    } catch {
      liveVisiblePageIds = null;
    }
  }

  const existingActiveIds = new Set(
    copy.tx
      .all<{ readonly page_id: string }>(
        'SELECT page_id FROM notebook_suppressions WHERE knowledge_base_id = ? AND lifted_at IS NULL',
        stagedHead.knowledgeBaseId
      )
      .map((row) => row.page_id)
  );

  const pageIdsToMask = [...backupHistoryRefs.keys()]
    .filter(
      (pageId) =>
        !existingActiveIds.has(pageId) &&
        (liveVisiblePageIds === null || !liveVisiblePageIds.has(pageId))
    )
    .sort(compareCodeUnits);

  const blobsToMask = stagedNotebook.readHistoricalBlobsSync(
    pageIdsToMask.map((pageId) => backupHistoryRefs.get(pageId)!.blobOid)
  );

  for (const pageId of pageIdsToMask) {
    const ref = backupHistoryRefs.get(pageId)!;
    const content = blobsToMask.get(ref.blobOid)!;
    const parsedPage = parseOkfDocument({ path: `${pageId}.md`, content });
    const sourceReferences = parsedPage.ok
      ? [...(extractOkfSourceReferences(parsedPage.document) ?? [])]
      : [];
    const suppressionId = deriveEntityId('ksup', [
      'workspace',
      copy.workspaceId,
      stagedHead.knowledgeBaseId,
      'mask',
      pageId,
      restoredBy.userId,
      restoredBy.requestId,
    ]);
    insertNotebookSuppressionRowInTx(copy.tx, {
      suppression_id: suppressionId,
      knowledge_base_id: stagedHead.knowledgeBaseId,
      page_id: pageId,
      kind: 'mask',
      last_revision: ref.lastRevision,
      page_digest: `sha256:${sha256Hex(content)}`,
      source_references_json: JSON.stringify(sourceReferences),
      actor_id: restoredBy.userId,
      request_id: restoredBy.requestId,
      reason: RESTORE_UNREADABLE_MASK_REASON,
      created_at: now,
      lifted_at: null,
      lifted_by: null,
      lifted_request_id: null,
      schema_version: 1,
    });
  }

  if (pageIdsToMask.length > 0) {
    const auditTimestamp = new Date(now);
    appendAuditEvent(
      copy.tx,
      prepareAuditEvent({
        auditEventId: deriveEntityId('aud', [
          'workspace',
          copy.workspaceId,
          'knowledge.notebook.mask',
          `knowledge-notebook:${stagedHead.knowledgeBaseId}`,
          restoredBy.userId,
          restoredBy.requestId,
        ]),
        workspaceId: copy.workspaceId,
        action: 'knowledge.notebook.mask',
        category: 'knowledge',
        actor: { kind: 'user', id: restoredBy.userId },
        requestId: restoredBy.requestId,
        outcome: 'succeeded',
        resource: `knowledge-notebook:${stagedHead.knowledgeBaseId}`,
        resourceRevision: null,
        severity: 'info',
        summary:
          pageIdsToMask.length === 1
            ? 'Masked 1 restored Knowledge page because the mask records could not be read.'
            : `Masked ${pageIdsToMask.length} restored Knowledge pages because the mask records could not be read.`,
        now: auditTimestamp,
        occurredAt: auditTimestamp,
      })
    );
  }
}

function pruneActiveMasksFromStagedHead(
  { copy, now, restoredBy }: WorkspaceRestore,
  stagedHead: { readonly knowledgeBaseId: string; readonly notebookCommit: string },
  stagedRepoPath: string
): void {
  const activePageIds = new Set(
    copy.tx
      .all<{ readonly page_id: string }>(
        'SELECT page_id FROM notebook_suppressions WHERE knowledge_base_id = ? AND lifted_at IS NULL',
        stagedHead.knowledgeBaseId
      )
      .map((row) => row.page_id)
  );
  if (activePageIds.size === 0) return;

  const stagedNotebook = new KnowledgeNotebook({
    repositoryPath: stagedRepoPath,
    selectedRevision: stagedHead.notebookCommit,
  });
  const current = stagedNotebook.readRevision(stagedHead.notebookCommit);
  const changes: Record<string, string | null> = Object.create(null);
  const remaining: Record<string, string> = Object.create(null);
  for (const [path, content] of Object.entries(current.files)) {
    if (!isNavigationFile(path) && activePageIds.has(path.slice(0, -'.md'.length))) {
      changes[path] = null;
    } else {
      remaining[path] = content;
    }
  }
  const { changed: navChanged } = stripSuppressedNavigationLinks(remaining, activePageIds);
  for (const [path, content] of Object.entries(navChanged)) {
    changes[path] = content;
  }
  const changedPaths = Object.keys(changes).sort(compareCodeUnits);
  if (changedPaths.length === 0) return;

  const inputDigest = `sha256:${sha256CanonicalJson({
    command: 'workspace.backup-restore',
    workspaceId: copy.workspaceId,
    knowledgeBaseId: stagedHead.knowledgeBaseId,
    baseRevision: stagedHead.notebookCommit,
    changedPaths,
  })}`;
  const producer = { kind: 'user' as const, id: restoredBy.userId };
  const authority = {
    kind: 'direct' as const,
    instructionReference: `workspace.backup-restore:${restoredBy.requestId}`,
  };
  const nextRevision = stagedNotebook.prepareAndPublishSync({
    baseRevision: stagedHead.notebookCommit,
    changes,
    metadata: {
      summary: 'Remove masked Knowledge pages during Workspace restore.',
      changeRequest: { requestId: restoredBy.requestId, inputDigest },
      producer,
      authority,
      sourceReferences: [],
    },
  });
  updateNotebookHeadCommitInTx(copy.tx, stagedHead.knowledgeBaseId, nextRevision);
  const auditTimestamp = new Date(now);
  appendAuditEvent(
    copy.tx,
    prepareAuditEvent({
      auditEventId: deriveEntityId('aud', [
        'workspace',
        copy.workspaceId,
        'knowledge.notebook.admit',
        `knowledge-notebook:${nextRevision}`,
        restoredBy.userId,
        restoredBy.requestId,
      ]),
      workspaceId: copy.workspaceId,
      action: 'knowledge.notebook.admit',
      category: 'knowledge',
      actor: producer,
      requestId: restoredBy.requestId,
      outcome: 'succeeded',
      resource: `knowledge-notebook:${nextRevision}`,
      resourceRevision: null,
      severity: 'info',
      summary: 'Admitted Knowledge notebook revision.',
      notebookAdmission: {
        ownerScope: { kind: 'workspace', workspaceId: copy.workspaceId },
        requestId: restoredBy.requestId,
        inputDigest,
        baseRevision: stagedHead.notebookCommit,
        candidateRevision: nextRevision,
        producer,
        authority,
        sourceReferences: [],
      },
      now: auditTimestamp,
      occurredAt: auditTimestamp,
    })
  );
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

/** Active and historical mask records of the Workspace notebook, restored independently of notebook files. */
const knowledgeMasks: WorkspaceRecords = {
  name: KNOWLEDGE_MASKS_FAMILY,
  tables: ['notebook_suppressions'],
  paths: [],
  restore: restoreWorkspaceKnowledge,
  restoreWarning: (isReadable) => {
    if (isReadable(KNOWLEDGE_MASKS_FAMILY)) return null;
    if (isReadable(KNOWLEDGE_NOTEBOOK_FAMILY)) {
      return 'The list of masked pages cannot be read, so backup pages not shown in the live notebook will come back masked until an administrator unmasks them.';
    }
    return 'The list of masked pages and the live notebook cannot be read, so all backup pages will come back masked until an administrator unmasks them.';
  },
  verify: (copy) => {
    for (const row of copy.rows<RawSuppressionRow>('notebook_suppressions')) {
      // last_revision may name a pre-restore commit not present in the restored Git graph;
      // validating the structured suppression row itself proves storage integrity.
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

export const knowledgeCopy: readonly WorkspaceRecords[] = [knowledgeMasks, knowledgeNotebook];
