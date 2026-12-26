import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  ApplyKnowledgeSchemaResponse,
  KnowledgeManagerSuggestRepairResponse,
  PreviewKnowledgeSchemaResponse,
} from '@openkit/app-api-schemas';
import {
  canonicalJsonText,
  compareCodeUnits,
  type KnowledgeNotebookAdmission,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { KnowledgeSchemaReviewReportSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerReadVerifiedText, fileWorkerSyncTree } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  SCHEMA_REPORT_RESOURCE,
  workspaceNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import {
  knowledgeAsker,
  pageTitle,
  receiveNotebookInfluence,
  type WorkspaceKnowledgeAsker,
} from './knowledge-retrieval.js';
import { compareForReader, comparisonOfProposal } from './notebook-audience.js';
import { NotebookError } from './notebook-error.js';
import {
  type NotebookIndexProjectionInput,
  projectWorkspaceKnowledgeIndexes,
} from './notebook-index-projection.js';
import { workReference } from './notebook-origins.js';
import { type NotebookPage, type NotebookPages, readNotebookPages } from './notebook-pages.js';
import { parseScopeKnowledgeSchema, stringFrontmatterField } from './okf.js';
import {
  checkSchemaRecords,
  previewSchemaIndexImpact,
  schemaDiagnostics,
} from './scope-schema-impact.js';
import {
  mapKnowledgeError,
  readHeadOffMain,
  withWorkspaceKnowledgeWrite,
  writeImmutableContentFileAsync,
} from './workspace-knowledge-service.js';

/*
 * Care for the notebook of a Workspace: what its pages look like as a whole, what is wrong with them,
 * and how a change of its Scope Schema is checked and applied.
 *
 * A reader learns nothing about pages and Proposals that came from something that they may not see.
 * In the lists they are absent. A schema report says that it is incomplete, and an incomplete report
 * cannot be applied.
 */

type SchemaReport = PreviewKnowledgeSchemaResponse;
type RepairSuggestions = KnowledgeManagerSuggestRepairResponse['suggestions'];

/** The part of a notebook that its reader may see. */
interface VisibleNotebook {
  readonly pages: readonly NotebookPage[];
  readonly isComplete: boolean;
  /** The same as input for the indexes. */
  readonly projected: NotebookIndexProjectionInput & { readonly scopeSchemaText: string };
}

function visiblePart(notebook: NotebookPages, toModel: boolean): VisibleNotebook {
  const withheld = notebook.withheldPages(toModel);
  const pages = [...notebook.pages.values()].filter(({ id }) => !withheld.has(id));
  return {
    pages,
    isComplete: withheld.size === 0 && !notebook.withholdsSources,
    projected: {
      pages: new Map(pages.map(({ id, content }) => [id, content])),
      navigationIds: notebook.navigationIds,
      pageScopeId: notebook.pageScopeId,
      scopeSchemaText: notebook.scopeSchemaText,
      registeredSources: new Map(
        [...notebook.sources].map(([id, { source }]) => [id, source.contentDigest])
      ),
      // A visible page cites only work that its reader may see, so that work was found.
      resolvedWork: new Set(
        pages.flatMap(({ sourceReferences }) => sourceReferences.filter(workReference))
      ),
    },
  };
}

/** Computes an answer from the notebook, and gives it out only while the asker may still have it. */
async function inspectNotebook<T>(
  asker: WorkspaceKnowledgeAsker,
  inspect: (notebook: NotebookPages) => Promise<T>
): Promise<T> {
  const { scope, toModel, work } = asker;
  const pinned = await readNotebookPages(scope, work?.threadId ?? null);
  const answer = await inspect(pinned);
  await asker.assertCurrent();
  const now = await pinned.refresh();
  const known = pinned.withheldPages(toModel);
  if (
    now.revision !== pinned.revision ||
    now.scopeSchemaText !== pinned.scopeSchemaText ||
    now.sources.size < pinned.sources.size ||
    [...now.withheldPages(toModel)].some((id) => !known.has(id))
  )
    throw new OperationError(
      'conflict',
      'The notebook changed during this request. Ask again.',
      409,
      { details: { currentRevision: now.revision } }
    );
  if (toModel) await receiveNotebookInfluence(scope, work?.turnId, pinned);
  return answer;
}

const collapsed = (title: string) => title.replace(/\s+/g, ' ').trim();

/** Finds pages that share a title. Pages that were put aside do not count. */
function duplicateTitles(pages: readonly NotebookPage[]): RepairSuggestions {
  const byTitle = new Map<string, NotebookPage[]>();
  for (const page of pages) {
    const state = page.document && stringFrontmatterField(page.document, 'status');
    if (!page.document || state === 'deprecated') continue;
    const key = collapsed(pageTitle(page)).toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), page]);
  }
  return [...byTitle]
    .filter(([, same]) => same.length > 1)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, same]) => ({
      id: `repair_duplicate_title_${sha256Hex(key).slice(0, 16)}`,
      kind: 'duplicate-title',
      title: `Duplicate title: ${collapsed(pageTitle(same[0] as NotebookPage))}`,
      detail: `${same.length} pages have the same title.`,
      affectedKnowledgeEntryIds: same.map(({ id }) => id).sort(compareCodeUnits),
      autoApplicable: false,
      reviewRequired: true,
    }));
}

const counted = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;

/** Checks a candidate schema against everything in the current notebook that depends on a schema. */
async function reportOnSchema(
  asker: WorkspaceKnowledgeAsker,
  notebook: NotebookPages,
  schemaText: string
): Promise<SchemaReport> {
  const { dataRoot, owner, caller, signal } = asker.scope;
  const { workspaceId } = owner;
  const { revision, scopeSchemaText } = notebook;
  const candidate = parseScopeKnowledgeSchema(schemaText);
  const { pages, isComplete, projected } = visiblePart(notebook, asker.toModel);
  const records = await checkSchemaRecords(
    workspaceId,
    new Map([
      ...pages.map(({ id, content }) => [`${id}.md`, content] as const),
      ...[...notebook.sourceTexts].map(([id, text]) => [`@sources/${id}.md`, text] as const),
    ]),
    candidate
  );
  const { before, after, impact } = await previewSchemaIndexImpact(
    projected,
    schemaText,
    candidate.ok
  );

  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const { proposals, damagedProposalIds } = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceNotebookStorageOperations.ops.read,
    { workspaceId, caller, includeProposals: true },
    { signal }
  );
  const openProposals = proposals
    .filter(({ status }) => status === 'pending' || status === 'deferred')
    .map(({ latestVersion }) => latestVersion);
  const headEntries = openProposals.some(({ baseRevision }) => baseRevision !== revision)
    ? (await notebook.notebook.inspectRevisionAsync(revision)).entries
    : null;
  const inspectedAll = await Promise.all(
    openProposals.map(async (version) => {
      const [meta, changedPaths] = await Promise.all([
        notebook.notebook.inspectRevisionAsync(version.proposedRevision),
        notebook.notebook.changedPagePathsAsync(version.baseRevision, version.proposedRevision),
      ]);
      if (changedPaths.some((path) => notebook.suppressions.suppressedPaths.has(path))) {
        return null;
      }
      if (version.baseRevision !== revision) {
        const baseEntries = (await notebook.notebook.inspectRevisionAsync(version.baseRevision))
          .entries;
        if (changedPaths.some((path) => baseEntries[path] !== headEntries?.[path])) {
          return null;
        }
      }
      return {
        version,
        changedPaths,
        comparison: comparisonOfProposal(
          {
            baseRevision: version.baseRevision,
            proposedRevision: version.proposedRevision,
            changedPaths,
          },
          { sourceReferences: meta.metadata.sourceReferences }
        ),
      };
    })
  );
  const inspected = inspectedAll.filter((entry) => entry !== null);
  const current = inspected;
  const { knowledgeBaseId, ownerScope } = notebook;
  const seen = await compareForReader(
    {
      scope: asker.scope,
      repoPath: notebook.notebook.path,
      identity: { ownerScope, knowledgeBaseId, scopeSchemaText },
    },
    inspected.map(({ comparison }) => comparison),
    asker.work?.threadId ?? null
  );
  const pending = inspected.filter((_, index) => seen[index]?.isVisible);
  const proposalsComplete = damagedProposalIds.length === 0 && pending.length === current.length;
  const showsAll = isComplete && proposalsComplete;
  const proposalRecords = [];
  for (const { version, changedPaths } of pending) {
    const { files } = await notebook.notebook.readRevisionWithSourcesAsync(
      version.proposedRevision,
      {
        pageIds: changedPaths.map((path) => path.slice(0, -'.md'.length)),
        sources: false,
      }
    );
    const checked = await checkSchemaRecords(
      workspaceId,
      new Map(Object.entries(files)),
      candidate
    );
    proposalRecords.push({
      id: version.proposalId,
      status: checked.every(({ status }) => status === 'valid')
        ? ('valid' as const)
        : ('needs-review' as const),
      diagnostics: checked.flatMap(({ diagnostics }) => diagnostics),
    });
  }

  const complete = (
    family: SchemaReport['dependencyInventory'][number]['family'],
    entries: SchemaReport['dependencyInventory'][number]['records'],
    facts: unknown
  ) => ({
    family,
    complete: true,
    records: entries,
    diagnostics: [],
    inventoryDigest: `sha256:${sha256CanonicalJson(facts)}`,
  });
  // What is missing would tell the reader about something that they may not see.
  const incomplete = (family: 'proposals' | 'indexes') => ({
    family,
    complete: false,
    records: [],
    diagnostics: [{ code: 'schema.inventory_unavailable' }],
  });
  return {
    workspaceId,
    notebookRevision: revision,
    baseSchemaDigest: digestOf(scopeSchemaText),
    candidateSchemaDigest: digestOf(schemaText),
    coverage: 'workspace',
    inventoryComplete: showsAll,
    dependencyInventory: [
      // A record of maintenance names what an Agent did, and never the schema that applied then. So
      // no schema can make one invalid, and there is nothing to list.
      complete('maintenance', [], []),
      proposalsComplete
        ? complete(
            'proposals',
            proposalRecords,
            pending.map(({ version: { proposalId, proposedRevision } }) => ({
              proposalId,
              candidateRevision: proposedRevision,
            }))
          )
        : incomplete('proposals'),
      isComplete
        ? complete(
            'indexes',
            impact.map(({ id, changes, needsReview }) => ({
              id,
              status: needsReview ? 'needs-review' : 'valid',
              diagnostics: changes || needsReview ? [{ code: INDEX_CHANGED }] : [],
            })),
            { before, after }
          )
        : incomplete('indexes'),
      // A trace is history: it names the exact bytes that were selected. A schema changes no history.
      complete('trace-references', [], []),
    ],
    completeMigration: false,
    schemaDiagnostics: schemaDiagnostics(candidate.errors),
    records,
  };
}

/** What an index says when a schema only adds to it. It asks for no repair. */
const INDEX_CHANGED = 'schema.eligibility_changed';

/** Whether the report shows for each family which records it looked at, and that it saw them all. */
const provesItsInventory = (report: SchemaReport): boolean =>
  report.inventoryComplete &&
  report.dependencyInventory.every(
    ({ complete, inventoryDigest, diagnostics }) =>
      complete && inventoryDigest !== undefined && diagnostics.length === 0
  );

/** Whether every record stays usable under the candidate, as far as the report knows. */
const allowsApplication = (report: SchemaReport): boolean =>
  provesItsInventory(report) &&
  report.schemaDiagnostics.length === 0 &&
  report.records.every(
    ({ status, diagnostics }) => status === 'valid' && diagnostics.length === 0
  ) &&
  report.dependencyInventory.every(({ family, records }) =>
    records.every(
      ({ status, diagnostics }) =>
        status === 'valid' &&
        diagnostics.every(({ code }) => family === 'indexes' && code === INDEX_CHANGED)
    )
  );

/** What stays behind after a change of the schema: the report that a person read, and the real one. */
const appliedReportSchema = z.object({
  requiredFeatures: z.array(z.string()).max(0),
  reviewedReport: KnowledgeSchemaReviewReportSchema,
  actualReport: KnowledgeSchemaReviewReportSchema,
});

const invalid = (message: string) => new OperationError('invalid_request', message, 400);

/** Refuses a report that does not belong to this request, or that no schema can be applied on. */
function assertReviewed(
  report: SchemaReport,
  request: {
    readonly workspaceId: string;
    readonly baseRevision: string;
    readonly schemaText: string;
  }
): void {
  if (report.workspaceId !== request.workspaceId)
    throw invalid('The reviewed report belongs to another Workspace.');
  if (report.notebookRevision !== request.baseRevision)
    throw invalid('The reviewed report belongs to another revision than baseRevision.');
  if (report.candidateSchemaDigest !== digestOf(request.schemaText))
    throw invalid('The reviewed report belongs to another schema text.');
  if (!report.inventoryComplete)
    throw invalid(
      'The reviewed report is incomplete. Somebody who sees every page has to apply it.'
    );
  if (!provesItsInventory(report))
    throw invalid(
      'The reviewed report does not prove its inventory. Send it exactly as the preview gave it.'
    );
  if (!allowsApplication(report))
    throw invalid(
      'The reviewed report has problems, or records that are not valid under this schema.'
    );
}

/** The operations that inspect the notebook as a whole and change its Scope Schema. */
export function createKnowledgeUpkeepOperations({
  dataRoot,
  serverId,
}: {
  readonly dataRoot: string;
  readonly serverId: string;
}): Pick<
  OperationImplementations,
  | 'knowledge.indexes'
  | 'knowledge.repair.suggest'
  | 'knowledge.health.check'
  | 'knowledge.schema.preview'
  | 'knowledge.schema.apply'
> {
  const askerOf = (workspaceId: string, context: AdmittedOperationContext) =>
    knowledgeAsker(dataRoot, serverId, workspaceId, context);

  return {
    'knowledge.indexes': async ({ workspaceId }, context) => {
      const asker = askerOf(workspaceId, context);
      const { records, references, edges } = await inspectNotebook(asker, (notebook) =>
        projectWorkspaceKnowledgeIndexes(visiblePart(notebook, asker.toModel).projected)
      ).catch(mapKnowledgeError);
      const index = {
        schemaVersion: 1 as const,
        workspaceId,
        rebuiltAt: new Date().toISOString(),
      };
      return {
        linkGraph: { ...index, edges },
        validation: {
          ...index,
          records: records.map(({ contentDigest: _digest, ...record }) => record),
        },
        sourceReferences: { ...index, references },
      };
    },

    'knowledge.repair.suggest': async ({ workspaceId, limit }, context) => {
      const asker = askerOf(workspaceId, context);
      const found = await inspectNotebook(asker, async (notebook) =>
        duplicateTitles(visiblePart(notebook, asker.toModel).pages)
      ).catch(mapKnowledgeError);
      return {
        operationId: randomUUID(),
        operation: 'suggest-repair',
        workspaceId,
        caller: asker.caller,
        outcome: found.length > 0 ? 'suggested' : 'healthy',
        suggestions: found.slice(0, limit),
      };
    },

    'knowledge.health.check': async ({ workspaceId, limit }, context) => {
      const asker = askerOf(workspaceId, context);
      const { pageCount, broken, repairs } = await inspectNotebook(asker, async (notebook) => {
        const { pages, projected } = visiblePart(notebook, asker.toModel);
        const { records } = await projectWorkspaceKnowledgeIndexes(projected);
        return {
          pageCount: pages.length,
          // A draft may be unfinished. An active page, or one that nobody can read, may not.
          broken: records.filter(
            ({ active, conformance, errors }) =>
              errors.length > 0 && (active || conformance === 'invalid')
          ).length,
          repairs: duplicateTitles(pages),
        };
      }).catch(mapKnowledgeError);
      const problems = [
        ...(broken > 0
          ? [counted(broken, 'page that fails its checks', 'pages that fail their checks')]
          : []),
        ...(repairs.length > 0 ? [counted(repairs.length, 'repair suggestion')] : []),
      ];
      return {
        operationId: randomUUID(),
        operation: 'health-check',
        workspaceId,
        caller: asker.caller,
        outcome: problems.length > 0 ? 'needs-attention' : 'healthy',
        summary:
          problems.length > 0
            ? `The notebook has ${problems.join(' and ')}.`
            : pageCount > 0
              ? 'The notebook has no known problems.'
              : 'The notebook has no pages yet.',
        checks: [
          {
            code: 'knowledge-present',
            status: pageCount > 0 && broken === 0 ? 'pass' : 'warn',
            detail:
              broken > 0
                ? `${broken} of ${counted(pageCount, 'page')} cannot be used as Knowledge. knowledge.indexes names the errors of each.`
                : pageCount > 0
                  ? `The notebook has ${counted(pageCount, 'page')}.`
                  : 'The notebook has no pages.',
          },
          {
            code: 'repair-suggestions',
            status: repairs.length > 0 ? 'warn' : 'pass',
            detail:
              repairs.length > limit
                ? `${counted(repairs.length, 'repair suggestion')}, of which the first ${limit} are listed.`
                : `${counted(repairs.length, 'repair suggestion')}.`,
          },
        ],
        repairSuggestions: repairs.slice(0, limit),
      };
    },

    'knowledge.schema.preview': async ({ workspaceId, baseRevision, schemaText }, context) => {
      const asker = askerOf(workspaceId, context);
      return inspectNotebook(asker, (notebook) => {
        if (notebook.revision !== baseRevision)
          throw new NotebookError('conflict', notebook.revision);
        return reportOnSchema(asker, notebook, schemaText);
      }).catch(mapKnowledgeError);
    },

    'knowledge.schema.apply': async (request, context) => {
      const { workspaceId, requestId, baseRevision, schemaText, reviewedReport } = request;
      const { actorRef: actor, caller, signal } = context;
      const asker = askerOf(workspaceId, context);
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
      const contentRoot = join(workspaceRoot, 'knowledge', 'content');
      const storage = getCoreStorageClient(dataRoot);
      const { publish } = workspaceNotebookStorageOperations.ops;
      const authority = {
        kind: 'direct' as const,
        instructionReference: `knowledge.schema.apply:${requestId}`,
      };
      const command = {
        workspaceId,
        caller,
        requestId,
        actor,
        commandName: 'knowledge.schema.apply' as const,
        responseKind: 'knowledge_schema_report' as const,
        authority,
        semanticInput: {
          workspaceId,
          baseRevision,
          candidateSchemaDigest: digestOf(schemaText),
          reviewedReportDigest: `sha256:${sha256CanonicalJson(reviewedReport)}`,
        },
      };

      /** Answers from what storage holds, for the first request and for every repeat. */
      async function answer({
        reportDigest,
      }: Awaited<ReturnType<typeof commit>>): Promise<ApplyKnowledgeSchemaResponse> {
        const digest = reportDigest!;
        const stored = await fileWorkerReadVerifiedText(
          {
            root: contentRoot,
            relativePath: `sha256/${digest.slice('sha256:'.length)}`,
            expectedDigest: digest,
          },
          signal
        );
        const { actualReport } = readRetainedV1(JSON.parse(stored), (value) =>
          appliedReportSchema.parse(value)
        );
        const { notebookRevision, baseSchemaDigest, candidateSchemaDigest } = actualReport;
        return {
          workspaceId,
          notebookRevision,
          baseSchemaDigest,
          candidateSchemaDigest,
          reportDigest: digest,
        };
      }

      async function commit(target: Awaited<ReturnType<typeof workspaceTarget>>) {
        assertReviewed(reviewedReport, request);
        const { head } = await readHeadOffMain(dataRoot, workspaceId, caller, { target, signal });
        // Without a notebook nobody can have read a report about it.
        if (!head) throw new NotebookError('conflict');
        const notebook = await readNotebookPages(asker.scope, null);
        const currentSchemaDigest = digestOf(notebook.scopeSchemaText);
        if (currentSchemaDigest !== reviewedReport.baseSchemaDigest)
          throw new OperationError(
            'conflict',
            'The schema changed after this report. Preview the change again.',
            409,
            {
              details: {
                baseSchemaDigest: reviewedReport.baseSchemaDigest,
                currentSchemaDigest,
              },
            }
          );
        const actualReport = await reportOnSchema(asker, notebook, schemaText);
        await asker.assertCurrent();
        if (!allowsApplication(actualReport))
          throw new OperationError(
            'conflict',
            'The notebook changed after this report, and some of it is not valid under this schema. Review the current report.',
            409,
            { details: { reviewedReport, actualReport } }
          );
        const store = (text: string, mediaType: string) =>
          writeImmutableContentFileAsync(
            workspaceRoot,
            head.knowledgeBaseId,
            workspaceId,
            Buffer.from(text),
            mediaType,
            signal
          );
        const ownerScope = { kind: 'workspace' as const, workspaceId };
        const inputDigest = `sha256:${sha256CanonicalJson(command.semanticInput)}`;
        const candidateRevision = await notebook.notebook.prepareSchemaUpdateAsync({
          baseRevision: head.notebookCommit,
          scopeSchemaText: schemaText,
          metadata: {
            summary: 'Apply reviewed Scope Schema',
            changeRequest: { requestId, inputDigest },
            producer: actor,
            authority,
            sourceReferences: [],
            externallyInfluenced: false,
          },
        });
        await notebook.notebook.verifyCandidateForPublishAsync({
          baseRevision: head.notebookCommit,
          candidateRevision,
        });
        await fileWorkerSyncTree(notebook.notebook.path, signal);
        const committedReport = { ...actualReport, notebookRevision: candidateRevision };
        // The earlier report stays where it is: content is never removed or replaced.
        const report = await store(
          canonicalJsonText(
            writeRetainedV1({
              requiredFeatures: [],
              reviewedReport,
              actualReport: committedReport,
            })
          ),
          'application/json'
        );
        const reportDigest = report.reference.contentDigest;
        const admission: KnowledgeNotebookAdmission = {
          ownerScope,
          requestId,
          inputDigest,
          baseRevision: head.notebookCommit,
          candidateRevision,
          producer: actor,
          authority,
          sourceReferences: [],
        };
        const { value, replayed } = await storage.write(
          target,
          publish,
          {
            ...command,
            responseId: reportDigest,
            reportDigest,
            committedRevision: candidateRevision,
            expectedHead: head,
            nextHead: { ...head, notebookCommit: candidateRevision },
            audits: [
              prepareAuditEvent({
                workspaceId,
                requestId,
                actor,
                ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
                category: 'knowledge',
                action: 'knowledge.notebook.admit',
                outcome: 'succeeded',
                resource: `knowledge-notebook:${candidateRevision}`,
                notebookAdmission: admission,
                summary: 'Admitted Knowledge notebook revision.',
              }),
              prepareAuditEvent({
                workspaceId,
                requestId,
                actor,
                ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
                category: 'knowledge',
                action: 'knowledge.schema.apply',
                outcome: 'succeeded',
                resource: `${SCHEMA_REPORT_RESOURCE}${reportDigest}`,
                summary: 'Applied a reviewed Scope Schema.',
              }),
            ],
          },
          { signal }
        );
        if (!replayed) {
          await notebook.notebook.syncPublishedRefAsync(value.head.notebookCommit).catch(() => {});
        }
        return value;
      }

      return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
        const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
        const earlier = await storage.findReplay(target, publish, command, { signal });
        return answer(earlier ? earlier.value : await commit(target));
      }).catch(mapKnowledgeError);
    },
  };
}
