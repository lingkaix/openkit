import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  ApplyKnowledgeSchemaResponseSchema,
  KnowledgeDerivedIndexesResponseSchema,
  KnowledgeManagerHealthCheckResponseSchema,
  KnowledgeManagerSuggestRepairResponseSchema,
} from '@openkit/app-api-schemas';
import { canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type KnowledgeSchemaReviewReport,
  KnowledgeSchemaReviewReportSchema,
} from '@openkit/protocol/retained';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerWriteAtomic } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { knowledgeStorageOperations } from '../storage-operations/knowledge.js';
import {
  assertPagesUnchanged,
  type KnowledgeAsker,
  knowledgeAsker,
  pageTitle,
} from './knowledge-retrieval.js';
import { NotebookError } from './notebook-error.js';
import { projectWorkspaceKnowledgeIndexes } from './notebook-index-projection.js';
import {
  type NotebookPage,
  type NotebookPages,
  OVERVIEW_PAGE_ID,
  readNotebookPages,
} from './notebook-pages.js';
import { stringFrontmatterField } from './okf.js';
import {
  previewNotebookSchemaContent,
  previewSchemaIndexImpact,
  schemaCandidateTreeNeedsReview,
} from './scope-schema-impact.js';
import {
  mapKnowledgeError,
  readHeadOffMain,
  withWorkspaceKnowledgeWrite,
  writeImmutableContentFileAsync,
} from './workspace-knowledge-service.js';

/*
 * How a person looks after a Workspace notebook: its derived indexes, its health, repair suggestions,
 * and changes of its scope schema.
 *
 * A read shows only the pages and Sources that are open to the caller, and says so. A schema change
 * needs a report on the complete notebook, so a caller who cannot read all of it gets no report.
 */

type Inventory = KnowledgeSchemaReviewReport['dependencyInventory'][number];
type Suggestion = ReturnType<
  typeof KnowledgeManagerSuggestRepairResponseSchema.parse
>['suggestions'][number];

const digestOf = (value: unknown): string => `sha256:${sha256Hex(canonicalJsonText(value))}`;

/** The current notebook, and the pages of it that the caller may read. */
async function readOpenPages(asker: KnowledgeAsker): Promise<{
  readonly notebook: NotebookPages;
  readonly open: readonly NotebookPage[];
}> {
  await asker.assertCurrent();
  const notebook = await readNotebookPages(asker.scope, asker.work?.threadId ?? null);
  const all = notebook.overview
    ? [notebook.overview, ...notebook.pages.values()]
    : [...notebook.pages.values()];
  return { notebook, open: all.filter(({ isOpen }) => isOpen) };
}

/** Throws unless the caller may still read these pages and they did not change. */
async function assertStillCurrent(
  asker: KnowledgeAsker,
  notebook: NotebookPages,
  pages: Iterable<NotebookPage>
): Promise<void> {
  await asker.assertCurrent();
  const current = await notebook.refresh();
  if (current.revision !== notebook.revision) throw new NotebookError('conflict', current.revision);
  assertPagesUnchanged(current, pages);
}

const sourceDigests = ({ sources }: NotebookPages): ReadonlyMap<string, string> =>
  new Map([...sources].map(([id, { source }]) => [id, source.contentDigest]));

/** The derived indexes of the pages that the caller may read, built now from the notebook. */
async function readIndexes(asker: KnowledgeAsker) {
  const { workspaceId } = asker.scope.owner;
  const { notebook, open } = await readOpenPages(asker);
  const { records, references, edges } = projectWorkspaceKnowledgeIndexes({
    pages: new Map(open.map(({ id, content }) => [id, content])),
    pageScopeId: notebook.pageScopeId,
    scopeSchemaText: notebook.scopeSchemaText,
    registeredSources: sourceDigests(notebook),
  });
  await assertStillCurrent(asker, notebook, open);
  const index = { schemaVersion: 1, workspaceId, rebuiltAt: new Date().toISOString() } as const;
  return KnowledgeDerivedIndexesResponseSchema.parse({
    linkGraph: { ...index, edges },
    validation: { ...index, records },
    sourceReferences: { ...index, references },
  });
}

/** Pages that share one title. Archived and superseded pages keep their titles on purpose. */
function duplicateTitles(pages: readonly NotebookPage[]): Suggestion[] {
  const groups = new Map<string, NotebookPage[]>();
  for (const page of pages) {
    const state = page.document && stringFrontmatterField(page.document, 'openkit_status');
    if (page.id === OVERVIEW_PAGE_ID || state === 'archived' || state === 'superseded') continue;
    const key = pageTitle(page).replace(/\s+/g, ' ').trim().toLowerCase();
    const group = groups.get(key);
    if (group) group.push(page);
    else groups.set(key, [page]);
  }
  return [...groups]
    .filter(([, group]) => group.length > 1)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, group]) => ({
      id: `repair_duplicate_title_${sha256Hex(key).slice(0, 16)}`,
      kind: 'duplicate-title' as const,
      title: `Duplicate title: ${pageTitle(group[0]!).replace(/\s+/g, ' ').trim()}`,
      detail: `${group.length} pages share this title.`,
      affectedKnowledgeEntryIds: group.map(({ id }) => id).sort(compareCodeUnits),
      autoApplicable: false as const,
      reviewRequired: true as const,
    }));
}

/** Repair suggestions for the pages that the caller may read. Nothing is changed. */
async function inspectHealth(asker: KnowledgeAsker) {
  const { notebook, open } = await readOpenPages(asker);
  const pages = open.filter(({ id }) => id !== OVERVIEW_PAGE_ID);
  const suggestions = duplicateTitles(pages);
  await assertStillCurrent(asker, notebook, open);
  return { pages: pages.length, suggestions };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

async function suggestRepairs(asker: KnowledgeAsker, limit: number) {
  const { suggestions } = await inspectHealth(asker);
  return KnowledgeManagerSuggestRepairResponseSchema.parse({
    operationId: randomUUID(),
    operation: 'suggest-repair',
    workspaceId: asker.scope.owner.workspaceId,
    caller: asker.caller,
    outcome: suggestions.length > 0 ? 'suggested' : 'healthy',
    suggestions: suggestions.slice(0, limit),
  });
}

async function checkHealth(asker: KnowledgeAsker, limit: number) {
  const { pages, suggestions } = await inspectHealth(asker);
  const found = suggestions.length;
  const shown = suggestions.slice(0, limit);
  const read = plural(pages, 'page that you can read', 'pages that you can read');
  return KnowledgeManagerHealthCheckResponseSchema.parse({
    operationId: randomUUID(),
    operation: 'health-check',
    workspaceId: asker.scope.owner.workspaceId,
    caller: asker.caller,
    outcome: found > 0 ? 'needs-attention' : 'healthy',
    summary: `Checked ${read}: ${plural(found, 'repair suggestion', 'repair suggestions')}.`,
    checks: [
      {
        code: 'knowledge-present',
        status: pages > 0 ? 'pass' : 'warn',
        detail: pages > 0 ? `${read}.` : 'No page that you can read.',
      },
      {
        code: 'repair-suggestions',
        status: found > 0 ? 'warn' : 'pass',
        detail:
          found > shown.length
            ? `${plural(found, 'repair suggestion', 'repair suggestions')}, ${shown.length} shown.`
            : found > 0
              ? `${plural(found, 'repair suggestion', 'repair suggestions')}.`
              : 'No repair suggestion.',
      },
    ],
    repairSuggestions: shown,
  });
}

/** One family of records that may depend on the scope schema, all of them read. */
function inventory(
  family: Inventory['family'],
  rows: readonly { readonly id: string; readonly needsReview: boolean; readonly fact: unknown }[]
): Inventory {
  const sorted = [...rows].sort((left, right) => compareCodeUnits(left.id, right.id));
  return {
    family,
    complete: true,
    records: sorted.map(({ id, needsReview }) => ({
      id,
      status: needsReview ? 'needs-review' : 'valid',
      diagnostics: needsReview ? [{ code: 'schema.eligibility_changed' }] : [],
    })),
    diagnostics: [],
    inventoryDigest: digestOf(sorted.map(({ fact }) => fact)),
  };
}

/**
 * Reports what a candidate schema does to the current notebook, without a change.
 *
 * Maintenance runs and retrieval traces are history that a schema change does not alter. A trace
 * needs review only when a page that it cites changes its state, and the page records show that.
 * So these two families have no record that depends on the schema.
 */
async function inspectSchema(
  asker: KnowledgeAsker,
  dataRoot: string,
  baseRevision: string,
  candidateSchemaText: string
): Promise<KnowledgeSchemaReviewReport> {
  const { workspaceId } = asker.scope.owner;
  const { signal, caller } = asker.scope;
  const { notebook, open } = await readOpenPages(asker);
  if (notebook.revision !== baseRevision) throw new NotebookError('conflict', notebook.revision);
  const files = await notebook.notebook.readContentAsync(notebook.revision);
  const pageCount = notebook.pages.size + (notebook.overview ? 1 : 0);
  const closedSource = Object.keys(files).some(
    (path) => path.startsWith('@sources/') && !notebook.sources.has(path.slice(9, -3))
  );
  if (open.length !== pageCount || closedSource)
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      'A schema report covers the whole notebook, and some of it is closed to you.',
      WORKSPACE_ACCESS_DENIED.status
    );
  const facts = {
    files,
    scopeSchemaText: notebook.scopeSchemaText,
    candidateSchemaText,
    pageScopeId: notebook.pageScopeId,
    registeredSources: sourceDigests(notebook),
  };
  const pages = previewNotebookSchemaContent({
    ...facts,
    workspaceId,
    notebookRevision: baseRevision,
  });
  const indexes = previewSchemaIndexImpact(facts).map(({ id, needsReview, before, after }) => ({
    id,
    needsReview,
    fact: { id, before, after },
  }));

  // Undecided Proposals publish later; each complete candidate tree is checked against the candidate.
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const listed = await getCoreStorageClient(dataRoot).read(
    target,
    knowledgeStorageOperations.ops.proposalListRows,
    { workspaceId, caller },
    { signal }
  );
  const proposals: { id: string; needsReview: boolean; fact: unknown }[] = [];
  for (const { proposal, reviews } of listed.proposals) {
    const decision = reviews.at(-1)?.decision;
    if (decision === 'accepted' || decision === 'rejected') continue;
    const { proposalId, baseRevision: base, candidateRevision } = proposal;
    const candidate = await notebook.notebook.readContentAsync(candidateRevision);
    proposals.push({
      id: proposalId,
      needsReview: schemaCandidateTreeNeedsReview({
        workspaceId,
        files: candidate,
        candidateSchemaText,
      }),
      fact: { proposalId, baseRevision: base, candidateRevision, decision: decision ?? null },
    });
  }

  await assertStillCurrent(asker, notebook, open);
  return KnowledgeSchemaReviewReportSchema.parse({
    ...pages,
    coverage: 'workspace',
    inventoryComplete: true,
    dependencyInventory: [
      inventory('maintenance', []),
      inventory('proposals', proposals),
      inventory('indexes', indexes),
      inventory('trace-references', []),
    ],
  });
}

/** A report can be applied only when every record in it is valid. */
const applicable = (report: KnowledgeSchemaReviewReport): boolean =>
  report.inventoryComplete &&
  report.schemaDiagnostics.length === 0 &&
  [...report.records, ...report.dependencyInventory.flatMap(({ records }) => records)].every(
    ({ status, diagnostics }) => status === 'valid' && diagnostics.length === 0
  ) &&
  report.dependencyInventory.every(({ diagnostics }) => diagnostics.length === 0);

/**
 * Applies a candidate schema whose report a person reviewed, when the notebook still gives exactly
 * that report. The notebook pages do not change.
 */
async function applySchema(
  asker: KnowledgeAsker,
  dataRoot: string,
  context: AdmittedOperationContext,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly baseRevision: string;
    readonly schemaText: string;
    readonly reviewedReport: KnowledgeSchemaReviewReport;
  }
) {
  const { workspaceId, requestId, baseRevision, schemaText, reviewedReport } = input;
  const { signal } = context;
  const candidateSchemaDigest = `sha256:${sha256Hex(schemaText)}`;
  if (
    reviewedReport.workspaceId !== workspaceId ||
    reviewedReport.notebookRevision !== baseRevision ||
    reviewedReport.candidateSchemaDigest !== candidateSchemaDigest
  )
    throw new OperationError(
      'invalid_request',
      'The reviewed report belongs to another schema or revision.',
      400
    );
  if (!applicable(reviewedReport))
    throw new OperationError(
      'invalid_request',
      'Only a report in which every record is valid can be applied.',
      400
    );
  const request = {
    workspaceId,
    caller: context.caller,
    requestId,
    actor: context.actorRef,
    baseRevision,
    baseSchemaDigest: reviewedReport.baseSchemaDigest,
    candidateSchemaDigest,
    reportDigest: digestOf(reviewedReport),
  };
  const apply = knowledgeStorageOperations.ops.schemaApplyCommit;
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
    const client = getCoreStorageClient(dataRoot);
    const replay = await client.findReplay(target, apply, request, { signal });
    if (replay) return ApplyKnowledgeSchemaResponseSchema.parse(replay.value);

    const { head } = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
      target,
      signal,
    });
    if (
      !head ||
      head.notebookCommit !== baseRevision ||
      head.schemaContent.reference.contentDigest !== request.baseSchemaDigest
    )
      throw new NotebookError('conflict', head?.notebookCommit);
    const report = await inspectSchema(asker, dataRoot, baseRevision, schemaText);
    if (digestOf(report) !== request.reportDigest)
      throw new OperationError(
        'conflict',
        'The notebook gives another schema report now. Review the new report.',
        409,
        { details: { report } }
      );
    const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
    const schemaContent = await writeImmutableContentFileAsync(
      workspaceRoot,
      head.knowledgeBaseId,
      workspaceId,
      Buffer.from(schemaText, 'utf8'),
      'text/yaml',
      signal
    );
    await asker.assertCurrent();
    const committed = await client.write(
      target,
      apply,
      { ...request, expectedHead: head, nextHead: { ...head, schemaContent } },
      { signal }
    );
    // The readable copy of the schema beside the notebook follows the head.
    await fileWorkerWriteAtomic(
      join(workspaceRoot, 'knowledge', 'schema', 'scope-schema.yaml'),
      schemaText,
      { signal }
    );
    return ApplyKnowledgeSchemaResponseSchema.parse(committed.value);
  });
}

/** The operations with which a person looks after a Workspace notebook. */
export function createKnowledgeUpkeepOperations({
  dataRoot,
  serverId,
}: {
  readonly dataRoot: string;
  readonly serverId: string;
}): Pick<
  OperationImplementations,
  | 'knowledge.indexes'
  | 'knowledge.health.check'
  | 'knowledge.repair.suggest'
  | 'knowledge.schema.preview'
  | 'knowledge.schema.apply'
> {
  const asker = (workspaceId: string, context: AdmittedOperationContext) =>
    knowledgeAsker(dataRoot, serverId, workspaceId, context);
  return {
    'knowledge.indexes': ({ workspaceId }, context) =>
      readIndexes(asker(workspaceId, context)).catch(mapKnowledgeError),
    'knowledge.health.check': ({ workspaceId, limit }, context) =>
      checkHealth(asker(workspaceId, context), limit).catch(mapKnowledgeError),
    'knowledge.repair.suggest': ({ workspaceId, limit }, context) =>
      suggestRepairs(asker(workspaceId, context), limit).catch(mapKnowledgeError),
    'knowledge.schema.preview': ({ workspaceId, baseRevision, schemaText }, context) =>
      inspectSchema(asker(workspaceId, context), dataRoot, baseRevision, schemaText).catch(
        mapKnowledgeError
      ),
    'knowledge.schema.apply': (input, context) =>
      applySchema(asker(input.workspaceId, context), dataRoot, context, input).catch(
        mapKnowledgeError
      ),
  };
}
