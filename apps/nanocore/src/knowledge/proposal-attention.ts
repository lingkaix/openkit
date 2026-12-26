import type { HumanAttentionRow } from '@openkit/app-api-schemas';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { KnowledgeProposalPageIdSchema } from '@openkit/protocol/retained';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type {
  NotebookProposalState,
  NotebookProposalVersionRecord,
  NotebookSuppressionRecord,
} from './knowledge-records.js';
import { type KnowledgeNotebook, NotebookError } from './notebook.js';
import { comparisonOfProposal } from './notebook-audience.js';
import { pageScopeOf } from './notebook-edit.js';
import {
  findProposalSuppressedPageIds,
  indexActiveSuppressions,
  type SuppressionScopeKind,
} from './notebook-suppressions.js';

/** Inspected Proposal version read directly from its immutable Git commit. */
export interface InspectedAttentionProposal {
  readonly version: NotebookProposalVersionRecord;
  readonly metadata: Awaited<ReturnType<KnowledgeNotebook['inspectRevisionAsync']>>['metadata'];
  readonly changedPaths: readonly string[];
  readonly target: { readonly knowledgePageId: string } | { readonly changedPageIds: string[] };
  readonly comparison: ReturnType<typeof comparisonOfProposal>;
}

/** Whether an error reflects damage on a single Proposal rather than an infrastructure failure. */
export function isProposalDamageError(error: unknown): boolean {
  return (
    (error instanceof NotebookError && error.code === 'recovery_required') ||
    (error instanceof StorageOperationRefusalError && error.code === 'recovery_required')
  );
}

/**
 * Whether an error means an external notebook store (User Memory or Server Knowledge) is closed or
 * damaged rather than transiently unavailable. Used to keep Workspace `attention.list` isolated.
 */
export function isExternalNotebookStoreDamaged(error: unknown): boolean {
  if (error instanceof OperationError && error.code === 'recovery_required') return true;
  if (error instanceof StorageOperationRefusalError && error.code === 'recovery_required') {
    return true;
  }
  if (error instanceof NotebookError && error.code === 'recovery_required') return true;
  return (
    error instanceof ControlStoreWorkerError &&
    (error.code === 'integrity' ||
      error.code === 'owner-missing' ||
      error.code === 'owner-unsupported' ||
      error.code === 'owner-recovery-required' ||
      error.code === 'migration_failed' ||
      error.code === 'migration_missing' ||
      error.code === 'migration_unsupported_user')
  );
}

/** Reads a Proposal version's diff, metadata, and target directly from its immutable Git commit. */
export async function inspectAttentionProposalInGit(
  notebook: KnowledgeNotebook,
  version: NotebookProposalVersionRecord
): Promise<InspectedAttentionProposal> {
  const inspected = await notebook.inspectRevisionAsync(version.proposedRevision);
  if (
    inspected.parentRevision !== version.baseRevision ||
    inspected.metadata.authority.kind !== 'proposal' ||
    inspected.metadata.authority.proposalId !== version.proposalId
  ) {
    throw new NotebookError('recovery_required');
  }
  const changedPaths = await notebook.changedPagePathsAsync(
    version.baseRevision,
    version.proposedRevision
  );
  if (changedPaths.length === 0) {
    throw new NotebookError('recovery_required');
  }
  const singlePageId = changedPaths.length === 1 ? changedPaths[0]!.slice(0, -'.md'.length) : null;
  const target: { readonly knowledgePageId: string } | { readonly changedPageIds: string[] } =
    singlePageId !== null && KnowledgeProposalPageIdSchema.safeParse(singlePageId).success
      ? { knowledgePageId: singlePageId }
      : { changedPageIds: changedPaths.map((path) => path.slice(0, -'.md'.length)) };
  const comparison = comparisonOfProposal(
    {
      baseRevision: version.baseRevision,
      proposedRevision: version.proposedRevision,
      changedPaths,
    },
    { sourceReferences: inspected.metadata.sourceReferences }
  );
  return {
    version,
    metadata: inspected.metadata,
    changedPaths,
    target,
    comparison,
  };
}

/** Reads only the subset of requested paths that exist in a Git notebook revision. */
async function readExistingContentAsync(
  notebook: KnowledgeNotebook,
  revision: string,
  paths: readonly string[]
): Promise<Readonly<Record<string, string>>> {
  if (paths.length === 0) return {};
  const entries = (await notebook.inspectRevisionAsync(revision)).entries;
  const existing = paths.filter((path) => Object.hasOwn(entries, path));
  return existing.length > 0 ? notebook.readContentAsync(revision, existing) : {};
}

/** Projects open and damaged Proposals of one notebook into unified Human Attention rows. */
export async function buildProposalAttentionRows(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly workspaceId: string;
  readonly idPrefix: 'knowledge-proposal' | 'memory-proposal' | 'server-knowledge-proposal';
  readonly label: 'Knowledge' | 'Memory' | 'Server Knowledge';
  readonly suppressionKind: SuppressionScopeKind;
  readonly notebook: KnowledgeNotebook;
  readonly knowledgeBaseId: string;
  readonly proposals: readonly NotebookProposalState[];
  readonly damagedProposalIds: readonly string[];
  readonly suppressions: readonly NotebookSuppressionRecord[];
  readonly filterVisible?: (
    healthy: readonly {
      readonly entry: NotebookProposalState;
      readonly inspected: InspectedAttentionProposal;
    }[]
  ) => Promise<readonly boolean[]>;
  readonly maySeeDamaged: () => Promise<boolean>;
}): Promise<HumanAttentionRow[]> {
  const {
    ownerScope,
    workspaceId,
    idPrefix,
    label,
    suppressionKind,
    notebook,
    knowledgeBaseId,
    proposals,
    damagedProposalIds,
    suppressions: rawSuppressions,
    filterVisible,
    maySeeDamaged,
  } = input;
  const open = proposals.filter(({ status }) => status === 'pending' || status === 'deferred');
  if (open.length === 0 && damagedProposalIds.length === 0) return [];

  const rows: HumanAttentionRow[] = [];
  const healthy: Array<{
    readonly entry: NotebookProposalState;
    readonly inspected: InspectedAttentionProposal;
  }> = [];
  const damagedOpen: Array<{ readonly proposalId: string; readonly createdAt: string }> = [];

  for (const entry of open) {
    try {
      const inspected = await inspectAttentionProposalInGit(notebook, entry.latestVersion);
      healthy.push({ entry, inspected });
    } catch (error) {
      if (!isProposalDamageError(error)) throw error;
      damagedOpen.push({
        proposalId: entry.proposalId,
        createdAt: entry.latestVersion.createdAt,
      });
    }
  }

  if (healthy.length > 0) {
    const suppressions = indexActiveSuppressions(suppressionKind, rawSuppressions);
    const pageScopeId = pageScopeOf(ownerScope, knowledgeBaseId);
    const visible = filterVisible ? await filterVisible(healthy) : healthy.map(() => true);
    const suppressedWord = suppressionKind === 'user' ? 'forgotten' : 'masked';
    for (const [index, { entry, inspected }] of healthy.entries()) {
      if (!visible[index]) continue;
      let touchesSuppressed = false;
      if (suppressions.records.length > 0) {
        const candidatePaths = inspected.changedPaths.filter(
          (path) => !path.startsWith('@sources/')
        );
        const presentPaths = candidatePaths.filter(
          (path) => !suppressions.suppressedPaths.has(path)
        );
        const afterFiles =
          presentPaths.length > 0
            ? await readExistingContentAsync(
                notebook,
                entry.latestVersion.proposedRevision,
                presentPaths
              )
            : {};
        touchesSuppressed =
          findProposalSuppressedPageIds({
            suppressions,
            pageScopeId,
            changedPaths: inspected.changedPaths,
            afterFiles,
            sourceReferences: inspected.metadata.sourceReferences,
          }).length > 0;
      }
      if (touchesSuppressed) {
        rows.push({
          id: `${idPrefix}:${entry.proposalId}`,
          kind: 'knowledge_review',
          workspaceId,
          title: `${label} review: unavailable page`,
          summary: `This ${label} Proposal references a ${suppressedWord} page and can only be rejected.`,
          severity: 'needs_input',
          createdAt: entry.latestVersion.createdAt,
          source: {
            type: 'knowledge',
            ownerScope,
            knowledgeProposalId: entry.proposalId,
            versionNumber: entry.latestVersion.versionNumber,
            baseRevision: entry.latestVersion.baseRevision,
            candidateRevision: entry.latestVersion.proposedRevision,
            workspaceId,
            status: entry.status === 'deferred' ? 'deferred' : 'pending',
          },
          actions: [{ kind: 'reject_knowledge', label: 'Reject', method: 'POST' }],
        });
        continue;
      }
      const targetLabel =
        'knowledgePageId' in inspected.target
          ? inspected.target.knowledgePageId
          : inspected.target.changedPageIds.length === 1
            ? inspected.target.changedPageIds[0]!
            : `${inspected.target.changedPageIds.length} pages`;
      rows.push({
        id: `${idPrefix}:${entry.proposalId}`,
        kind: 'knowledge_review',
        workspaceId,
        title: `${label} review: ${targetLabel}`,
        summary: inspected.metadata.summary,
        severity: 'needs_input',
        createdAt: entry.latestVersion.createdAt,
        source: {
          type: 'knowledge',
          ownerScope,
          knowledgeProposalId: entry.proposalId,
          versionNumber: entry.latestVersion.versionNumber,
          baseRevision: entry.latestVersion.baseRevision,
          candidateRevision: entry.latestVersion.proposedRevision,
          workspaceId,
          status: entry.status === 'deferred' ? 'deferred' : 'pending',
        },
        actions: [
          { kind: 'accept_knowledge', label: 'Accept', method: 'POST' },
          { kind: 'reject_knowledge', label: 'Reject', method: 'POST' },
          { kind: 'defer', label: 'Defer', method: 'POST' },
        ],
      });
    }
  }

  if ((damagedOpen.length > 0 || damagedProposalIds.length > 0) && (await maySeeDamaged())) {
    for (const entry of damagedOpen) {
      rows.push({
        id: `${idPrefix}:${entry.proposalId}`,
        kind: 'knowledge_review',
        workspaceId,
        title: `${label} proposal needs recovery`,
        summary: `This ${label} Proposal cannot be read from storage and requires recovery.`,
        severity: 'blocked',
        createdAt: entry.createdAt,
        source: {
          type: 'knowledge',
          ownerScope,
          knowledgeProposalId: entry.proposalId,
          workspaceId,
          status: 'recovery_required',
        },
        actions: [],
      });
    }
    for (const proposalId of damagedProposalIds) {
      rows.push({
        id: `${idPrefix}:${proposalId}`,
        kind: 'knowledge_review',
        workspaceId,
        title: `${label} proposal needs recovery`,
        summary: `This ${label} Proposal record is damaged and requires recovery.`,
        severity: 'blocked',
        source: {
          type: 'knowledge',
          ownerScope,
          knowledgeProposalId: proposalId,
          workspaceId,
          status: 'recovery_required',
        },
        actions: [],
      });
    }
  }

  return rows;
}
