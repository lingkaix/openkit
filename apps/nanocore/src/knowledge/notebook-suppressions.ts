import {
  type KnowledgeConflictDetails,
  KnowledgeConflictDetailsSchema,
  type NotebookMaskRecord,
  type SuppressionConfirmationDetails,
  SuppressionConfirmationDetailsSchema,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { decodeContinuation, encodeContinuation } from '../evidence-paging.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  fileWorkerComputeSuppressionImpact,
  fileWorkerSyncTree,
} from '../storage/file-worker-client.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import type {
  NotebookSuppressionPageInput,
  NotebookSuppressPagesOutput,
} from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import type { NotebookHeadRecord, NotebookSuppressionRecord } from './knowledge-records.js';
import { type KnowledgeNotebook, NotebookError } from './notebook.js';
import {
  extractOkfSourceReferences,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
} from './okf.js';
import {
  type ActiveNotebookSuppressions,
  computeSuppressionImpact,
  emptySuppressions,
  indexActiveSuppressions,
  isNavigationFile,
  navigationLinksSuppressedPage,
  RESTORE_UNREADABLE_MASK_REASON,
  SUPPRESSION_QUOTED_TEXT_NOTICE,
  type SuppressionImpact,
  type SuppressionScopeKind,
  stripSuppressedNavigationLinks,
} from './suppression-impact.js';

export {
  type ActiveNotebookSuppressions,
  computeSuppressionImpact,
  emptySuppressions,
  indexActiveSuppressions,
  isNavigationFile,
  navigationLinksSuppressedPage,
  RESTORE_UNREADABLE_MASK_REASON,
  SUPPRESSION_QUOTED_TEXT_NOTICE,
  type SuppressionImpact,
  type SuppressionScopeKind,
  stripSuppressedNavigationLinks,
};

/*
 * Single suppression gateway for forgotten (User Memory) and masked (Workspace & Server Knowledge)
 * pages across every read, search, index, diff, history, export, import, Proposal, and edit path.
 *
 * - User Memory (`kind = 'forget'`): hides the page, identical page bytes, and anything citing any
 *   of the page's recorded `sourceReferences` (exact match as written). Permanent.
 * - Workspace & Server Knowledge (`kind = 'mask'`): hides ONLY the masked page itself (never hides
 *   other pages), blocks re-creation/restore/import of the masked page ID or identical page bytes,
 *   and forces human Proposal review whenever a new agent page cites a masked page's recorded source.
 */

const contentDigestOf = (text: string): string => `sha256:${sha256Hex(text)}`;

function extractSourceRefsSafely(path: string, content: string): readonly string[] {
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok) return [];
  return extractOkfSourceReferences(parsed.document) ?? [];
}

/**
 * Normalizes page `sources` references for suppression recording and matching: unpinned registered
 * `source:<id>` citations resolve to `source:<id>@<contentDigest>` while pinned and non-source
 * references stay exact as written.
 */
export function expandSuppressionSourceRefs(
  sourceReferences: readonly string[],
  pointers: ReadonlyMap<
    string,
    { readonly source: { readonly id: string; readonly contentDigest: string } }
  >
): readonly string[] {
  if (sourceReferences.length === 0) return [];
  const digests = new Map<string, string | null>(
    [...pointers.values()].map(({ source }) => [source.id, source.contentDigest])
  );
  const expanded = new Set<string>();
  for (const reference of sourceReferences) {
    const resolved = resolveRegisteredKnowledgeSourceReference(reference, digests);
    if (resolved.targetId && resolved.resolved) {
      const digest = digests.get(resolved.targetId);
      if (digest) {
        expanded.add(`source:${resolved.targetId}@${digest}`);
        continue;
      }
    }
    expanded.add(reference);
  }
  return [...expanded].sort(compareCodeUnits);
}

/** Extracts all page IDs cited in `sourceReferences` for a given `pageScopeId`. */
export function parseCitedPageIds(
  sourceReferences: readonly string[],
  pageScopeId: string
): readonly string[] {
  const cited = new Set<string>();
  for (const ref of sourceReferences) {
    const parsed = parseKnowledgePageSourceReference(ref, pageScopeId);
    if (parsed) cited.add(parsed.reference.objectId);
  }
  return [...cited].sort(compareCodeUnits);
}

/**
 * Checks whether a Proposal touches, reproduces, or cites any actively suppressed page, or links
 * to one from a navigation file. Returns the blocking page IDs when blocked, or an empty array.
 */
export function findProposalSuppressedPageIds(input: {
  readonly suppressions: ActiveNotebookSuppressions;
  readonly pageScopeId: string;
  readonly changedPaths: readonly string[];
  readonly afterFiles?: Readonly<Record<string, string>> | undefined;
  readonly sourceReferences: readonly string[];
}): readonly string[] {
  const { suppressions, pageScopeId, changedPaths, afterFiles, sourceReferences } = input;
  if (suppressions.records.length === 0) return [];
  const blocked = new Set<string>();
  for (const path of changedPaths) {
    if (path.startsWith('@sources/')) continue;
    const content = afterFiles?.[path] ?? null;
    if (suppressions.blocksWrite(path, content)) {
      blocked.add(path.slice(0, -'.md'.length));
    } else if (
      content !== null &&
      isNavigationFile(path) &&
      navigationLinksSuppressedPage(path, content, suppressions.suppressedPageIds)
    ) {
      blocked.add(path.slice(0, -'.md'.length));
    }
  }
  for (const citedId of parseCitedPageIds(sourceReferences, pageScopeId)) {
    if (suppressions.suppressedPageIds.has(citedId)) {
      blocked.add(citedId);
    }
  }
  if (afterFiles) {
    for (const path of changedPaths) {
      const content = afterFiles[path];
      if (!content || path.startsWith('@sources/') || isNavigationFile(path)) continue;
      const refs = extractSourceRefsSafely(path, content);
      for (const citedId of parseCitedPageIds(refs, pageScopeId)) {
        if (suppressions.suppressedPageIds.has(citedId)) {
          blocked.add(citedId);
        }
      }
      if (suppressions.scopeKind === 'user') {
        if (refs.some((ref) => suppressions.suppressedSourceReferences.has(ref))) {
          blocked.add(path.slice(0, -'.md'.length));
        }
      }
    }
  }
  return [...blocked].sort(compareCodeUnits);
}

/** Builds the `409 cascade_confirmation_required` refusal for forget and mask (`A-KNW-30`). */
export function suppressionConfirmationRequiredError(impact: SuppressionImpact): OperationError {
  const details: SuppressionConfirmationDetails = SuppressionConfirmationDetailsSchema.parse({
    action: impact.action,
    affected: impact.affected,
    notice: impact.notice,
    confirmationDigest: impact.confirmationDigest,
  });
  return new OperationError(
    'cascade_confirmation_required',
    APPROVED_STORAGE_REFUSALS.cascade_confirmation_required.message,
    409,
    { details }
  );
}

/** Builds the closed `409 conflict` refusal when a write/import/restore hits a suppressed page. */
export function suppressedPageConflictError(pageIds?: readonly string[]): OperationError {
  const details: KnowledgeConflictDetails = KnowledgeConflictDetailsSchema.parse({
    reason: 'suppressed_page_conflict',
    ...(pageIds && pageIds.length > 0 ? { pageIds: [...pageIds] } : {}),
  });
  return new OperationError(
    'conflict',
    'A forgotten or masked page cannot be restored, imported, or overwritten.',
    409,
    { details }
  );
}

/** Validates a mask reason (required 1..2048 chars and credential-scanned). */
export function assertValidMaskReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0 || reason.length > 2048) {
    throw new OperationError(
      'invalid_request',
      'A mask reason is required and must be at most 2048 characters.',
      400
    );
  }
  if (pageBytesContainCredentialPattern(reason)) {
    throw new OperationError(
      'review_required',
      'The mask reason appears to contain a credential or secret value.',
      409
    );
  }
  return reason;
}

/**
 * Resolves the signed-in human actor for an operation gated by Core's `decision` entry class in
 * `policy/default-policy.ts`. Never falls back to `context.caller` (which may identify a person
 * behind an agent's Token): non-human actors are always refused.
 */
export function decidingHumanActor(context: AdmittedOperationContext): {
  readonly kind: 'user';
  readonly id: string;
} {
  if (context.actorRef.kind === 'user') return context.actorRef;
  throw new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** Projects one stored mask suppression row into the administrator-visible API shape. */
export function projectNotebookMaskRecord(row: NotebookSuppressionRecord): NotebookMaskRecord {
  if (row.reason === null) {
    throw new NotebookError('recovery_required');
  }
  return {
    suppressionId: row.suppressionId,
    knowledgeBaseId: row.knowledgeBaseId,
    pageId: row.pageId,
    lastRevision: row.lastRevision,
    reason: row.reason,
    actorId: row.actorId,
    requestId: row.requestId,
    createdAt: row.createdAt,
    liftedAt: row.liftedAt,
    liftedBy: row.liftedBy,
    liftedRequestId: row.liftedRequestId,
  };
}

const DEFAULT_MASKS_PAGE_LIMIT = 100;
const MaskListContinuationSchema = z.tuple([
  z.literal('knowledge-masks'),
  z.string().min(1),
  z.boolean(),
  z.string().min(1),
  z.string().min(1),
]);

/** Slices stored mask records into one bounded cursor-paginated administrator page. */
export function paginateNotebookMasks(
  records: readonly NotebookSuppressionRecord[],
  options: {
    readonly scopeKey: string;
    readonly includeLifted: boolean;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  }
): { readonly masks: NotebookMaskRecord[]; readonly nextCursor: string | null } {
  const position = decodeContinuation(
    options.cursor,
    MaskListContinuationSchema,
    ([, scopeKey, includeLifted]) =>
      scopeKey === options.scopeKey && includeLifted === options.includeLifted
  );
  const limit = Math.min(options.limit ?? DEFAULT_MASKS_PAGE_LIMIT, 200);
  const sorted = [...records].sort(
    (left, right) =>
      compareCodeUnits(left.createdAt, right.createdAt) ||
      compareCodeUnits(left.suppressionId, right.suppressionId)
  );
  const after = position
    ? sorted.filter(
        (row) =>
          compareCodeUnits(row.createdAt, position[3]) > 0 ||
          (row.createdAt === position[3] && compareCodeUnits(row.suppressionId, position[4]) > 0)
      )
    : sorted;
  const page = after.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    after.length > limit && last
      ? encodeContinuation([
          'knowledge-masks',
          options.scopeKey,
          options.includeLifted,
          last.createdAt,
          last.suppressionId,
        ])
      : null;
  return { masks: page.map(projectNotebookMaskRecord), nextCursor };
}

/**
 * Single suppression workflow shared by Workspace Knowledge masking, Server Knowledge masking, and
 * direct User Memory forgetting: replay probe, ancestry & unchanged-page check (current head or
 * history-only), off-Main impact & confirmation digest, optional head-advance commit, atomic SQL
 * suppression + Admission/Completion Audit, and post-commit Git ref follow.
 */
export async function suppressNotebookPageAsync(input: {
  readonly scopeKind: SuppressionScopeKind;
  readonly action: SuppressionImpact['action'];
  readonly pageId: string;
  readonly baseRevision: string;
  readonly requestId: string;
  readonly actor: { readonly kind: 'user'; readonly id: string };
  readonly confirmationDigest?: string | undefined;
  readonly reason?: string | null | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly head: NotebookHeadRecord;
  readonly notebook: KnowledgeNotebook;
  readonly repoPath: string;
  readonly pageScopeId: string;
  readonly activeSuppressions: readonly NotebookSuppressionRecord[];
  readonly commitSummary: string;
  readonly notFoundMessage: string;
  readonly alreadySuppressedMessage: string;
  readonly signal?: AbortSignal | undefined;
  readonly findReplay: () => Promise<{ readonly value: NotebookSuppressPagesOutput } | null>;
  readonly extractSourceReferences?: (
    path: string,
    content: string,
    revision: string
  ) => Promise<readonly string[]>;
  readonly validateCandidate?: (candidate: {
    readonly headFiles: Readonly<Record<string, string>>;
    readonly candidateFiles: Readonly<Record<string, string>>;
  }) => Promise<void>;
  readonly commit: (payload: {
    readonly expectedHead: NotebookHeadRecord;
    readonly nextHead: NotebookHeadRecord;
    readonly responseId: string;
    readonly pages: readonly NotebookSuppressionPageInput[];
  }) => Promise<{ readonly replayed: boolean; readonly value: NotebookSuppressPagesOutput }>;
  readonly syncPublishedRef: (commit: string) => Promise<void>;
}): Promise<{
  readonly notebookRevision: string;
  readonly suppression: NotebookSuppressionRecord;
  readonly changedPageIds: readonly string[];
}> {
  const pagePath = `${input.pageId}.md`;
  const replay = await input.findReplay();
  if (replay) {
    const entry = replay.value.suppressions.find((row) => row.pageId === input.pageId);
    if (!entry) throw new NotebookError('recovery_required');
    return {
      notebookRevision: replay.value.notebookRevision,
      suppression: entry,
      changedPageIds: [input.pageId],
    };
  }

  const active = indexActiveSuppressions(input.scopeKind, input.activeSuppressions);
  if (active.suppressedPageIds.has(input.pageId)) {
    throw new OperationError('conflict', input.alreadySuppressedMessage, 409);
  }
  await input.notebook.assertPublishedAncestryAsync(input.baseRevision);
  const [seenAtBase, headFiles] = await Promise.all([
    input.notebook.readContentAsync(input.baseRevision),
    input.notebook.readContentAsync(input.head.notebookCommit),
  ]);
  const baseBytes = seenAtBase[pagePath];
  const headBytes = headFiles[pagePath];
  if (baseBytes !== headBytes) {
    throw new NotebookError('conflict', input.head.notebookCommit);
  }

  let lastRevision: string;
  let targetContent: string;
  let removeFromHead: boolean;
  if (headBytes !== undefined) {
    lastRevision = input.head.notebookCommit;
    targetContent = headBytes;
    removeFromHead = true;
  } else {
    const latest = await input.notebook.findLatestPageRevisionInHistoryAsync(
      input.head.notebookCommit,
      pagePath
    );
    if (!latest) {
      throw new OperationError('not_found', input.notFoundMessage, 404);
    }
    lastRevision = latest.revision;
    targetContent = latest.content;
    removeFromHead = false;
  }

  const targetDigest = contentDigestOf(targetContent);
  const impact = await fileWorkerComputeSuppressionImpact(
    {
      action: input.action,
      pageId: input.pageId,
      lastRevision,
      pageDigest: targetDigest,
      files: headFiles,
      pageScopeId: input.pageScopeId,
    },
    input.signal
  );
  if (input.confirmationDigest !== impact.confirmationDigest) {
    throw suppressionConfirmationRequiredError(impact);
  }

  const sourceReferences = input.extractSourceReferences
    ? [...(await input.extractSourceReferences(pagePath, targetContent, lastRevision))]
    : [...extractSourceRefsSafely(pagePath, targetContent)];
  const changes: Record<string, string | null> = { ...impact.navigationChanges };
  if (removeFromHead) changes[pagePath] = null;
  const changedPaths = Object.keys(changes).sort(compareCodeUnits);

  let nextCommit = input.head.notebookCommit;
  if (changedPaths.length > 0) {
    if (input.validateCandidate) {
      const candidateFiles: Record<string, string> = { ...headFiles };
      for (const [path, content] of Object.entries(changes)) {
        if (content === null) delete candidateFiles[path];
        else candidateFiles[path] = content;
      }
      await input.validateCandidate({ headFiles, candidateFiles });
    }
    const inputDigest = `sha256:${sha256CanonicalJson(input.semanticInput)}`;
    const auditAction = input.scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask';
    nextCommit = await input.notebook.prepareAsync({
      baseRevision: input.head.notebookCommit,
      changes,
      metadata: {
        summary: input.commitSummary,
        changeRequest: { requestId: input.requestId, inputDigest },
        producer: input.actor,
        authority: {
          kind: 'direct',
          instructionReference: `${auditAction}:${input.requestId}`,
        },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await input.notebook.verifyCandidateForPublishAsync({
      baseRevision: input.head.notebookCommit,
      candidateRevision: nextCommit,
    });
    await fileWorkerSyncTree(input.repoPath, input.signal);
  }

  const committed = await input.commit({
    expectedHead: input.head,
    nextHead: { knowledgeBaseId: input.head.knowledgeBaseId, notebookCommit: nextCommit },
    responseId: nextCommit,
    pages: [
      {
        pageId: input.pageId,
        lastRevision,
        pageDigest: targetDigest,
        sourceReferences,
      },
    ],
  });
  if (!committed.replayed && nextCommit !== input.head.notebookCommit) {
    await input.syncPublishedRef(nextCommit).catch(() => undefined);
  }
  const entry = committed.value.suppressions.find((row) => row.pageId === input.pageId);
  if (!entry) throw new NotebookError('recovery_required');
  return {
    notebookRevision: committed.value.notebookRevision,
    suppression: entry,
    changedPageIds: [input.pageId],
  };
}
