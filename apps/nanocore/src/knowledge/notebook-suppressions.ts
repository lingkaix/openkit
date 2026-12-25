import { posix } from 'node:path';
import type { NotebookMaskRecord } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { fileWorkerExists } from '../storage/file-worker-client.js';
import { userDbPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import { serverKnowledgeTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  serverNotebookStorageOperations,
  userNotebookStorageOperations,
  workspaceNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import type { NotebookSuppressionRecord } from './knowledge-records.js';
import { NotebookError } from './notebook.js';
import {
  extractOkfSourceReferences,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
} from './okf.js';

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

export type SuppressionScopeKind = 'workspace' | 'user' | 'server-knowledge';

/** Single constant pre-confirmation notice (`A-KNW-30`). */
export const SUPPRESSION_QUOTED_TEXT_NOTICE =
  'Conversations that quoted this page keep the quoted text.';

/** Reason stored when Workspace restore masks backup pages because live masks were unreadable. */
export const RESTORE_UNREADABLE_MASK_REASON =
  'Masked at Workspace restore because the live mask records could not be read.';

/** Active suppression index consulted by every Knowledge read and write path. */
export interface ActiveNotebookSuppressions {
  readonly scopeKind: SuppressionScopeKind;
  readonly records: readonly NotebookSuppressionRecord[];
  readonly byPageId: ReadonlyMap<string, NotebookSuppressionRecord>;
  readonly suppressedPageIds: ReadonlySet<string>;
  readonly suppressedPaths: ReadonlySet<string>;
  readonly suppressedPageDigests: ReadonlySet<string>;
  readonly suppressedSourceReferences: ReadonlySet<string>;
  /** True when the page must be hidden from reads, listings, retrieval, history, and exports. */
  hidesPage(pageId: string, content?: string, sourceReferences?: readonly string[]): boolean;
  /** True when writing, importing, restoring, reversing, or accepting this page is refused. */
  blocksWrite(path: string, content: string | null, sourceReferences?: readonly string[]): boolean;
  /** True for Workspace/Server masks when a new agent page cites a masked page's source. */
  requiresPersonForSourceRefs(sourceReferences: readonly string[]): boolean;
  /** Filters hidden pages out of a file map and strips links to them from navigation files. */
  filterVisibleFiles(files: Readonly<Record<string, string>>): Record<string, string>;
}

const contentDigestOf = (text: string): string => `sha256:${sha256Hex(text)}`;

/** Builds the indexed view over active suppression rows (`liftedAt === null`). */
export function indexActiveSuppressions(
  scopeKind: SuppressionScopeKind,
  rows: readonly NotebookSuppressionRecord[]
): ActiveNotebookSuppressions {
  const active = rows.filter((row) => row.liftedAt === null);
  const byPageId = new Map<string, NotebookSuppressionRecord>();
  const suppressedPageIds = new Set<string>();
  const suppressedPaths = new Set<string>();
  const suppressedPageDigests = new Set<string>();
  const suppressedSourceReferences = new Set<string>();
  for (const row of active) {
    byPageId.set(row.pageId, row);
    suppressedPageIds.add(row.pageId);
    suppressedPaths.add(`${row.pageId}.md`);
    suppressedPageDigests.add(row.pageDigest);
    for (const ref of row.sourceReferences) {
      suppressedSourceReferences.add(ref);
    }
  }

  const hidesPage = (
    pageId: string,
    content?: string,
    sourceReferences?: readonly string[]
  ): boolean => {
    if (active.length === 0) return false;
    if (suppressedPageIds.has(pageId)) return true;
    if (scopeKind === 'user') {
      if (content !== undefined && suppressedPageDigests.has(contentDigestOf(content))) {
        return true;
      }
      const refs =
        sourceReferences ??
        (content !== undefined ? extractSourceRefsSafely(`${pageId}.md`, content) : undefined);
      if (refs?.some((ref) => suppressedSourceReferences.has(ref))) return true;
    }
    return false;
  };

  const blocksWrite = (
    path: string,
    content: string | null,
    sourceReferences?: readonly string[]
  ): boolean => {
    if (active.length === 0) return false;
    if (suppressedPaths.has(path)) return true;
    if (content === null) return false;
    if (suppressedPageDigests.has(contentDigestOf(content))) return true;
    if (scopeKind === 'user') {
      const refs = sourceReferences ?? extractSourceRefsSafely(path, content);
      if (refs.some((ref) => suppressedSourceReferences.has(ref))) return true;
    }
    return false;
  };

  const requiresPersonForSourceRefs = (sourceReferences: readonly string[]): boolean => {
    if (scopeKind === 'user' || suppressedSourceReferences.size === 0) return false;
    return sourceReferences.some((ref) => suppressedSourceReferences.has(ref));
  };

  const filterVisibleFiles = (files: Readonly<Record<string, string>>): Record<string, string> => {
    if (active.length === 0) return { ...files };
    const visible: Record<string, string> = Object.create(null);
    const hiddenPageIds = new Set(suppressedPageIds);
    for (const [path, content] of Object.entries(files)) {
      if (path.endsWith('.md') && !isNavigationFile(path)) {
        const pageId = path.slice(0, -3);
        if (hidesPage(pageId, content)) {
          hiddenPageIds.add(pageId);
          continue;
        }
      }
      visible[path] = content;
    }
    const { changed } = stripSuppressedNavigationLinks(visible, hiddenPageIds);
    for (const [path, updated] of Object.entries(changed)) {
      visible[path] = updated;
    }
    return visible;
  };

  return {
    scopeKind,
    records: active,
    byPageId,
    suppressedPageIds,
    suppressedPaths,
    suppressedPageDigests,
    suppressedSourceReferences,
    hidesPage,
    blocksWrite,
    requiresPersonForSourceRefs,
    filterVisibleFiles,
  };
}

/** Empty suppression set for an unused notebook. */
export function emptySuppressions(scopeKind: SuppressionScopeKind): ActiveNotebookSuppressions {
  return indexActiveSuppressions(scopeKind, []);
}

/** Single Workspace suppression read through `workspace.sqlite`. */
export async function readWorkspaceSuppressionsAsync(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal,
  target?: StorageDbTarget<'workspace'>
): Promise<ActiveNotebookSuppressions> {
  const resolvedTarget =
    target ?? (await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }));
  const res = await getCoreStorageClient(dataRoot).read(
    resolvedTarget,
    workspaceNotebookStorageOperations.ops.read,
    { workspaceId, caller },
    { signal }
  );
  return indexActiveSuppressions('workspace', res.suppressions);
}

/** Single User Memory suppression read through `user.sqlite` (creates nothing when absent). */
export async function readUserSuppressionsAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<ActiveNotebookSuppressions> {
  if (!(await fileWorkerExists(userDbPath(dataRoot, userId), signal))) {
    return emptySuppressions('user');
  }
  const res = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, userId),
    userNotebookStorageOperations.ops.read,
    { userId, caller },
    { signal }
  );
  return indexActiveSuppressions('user', res.suppressions);
}

/** Single Server Knowledge suppression read through `server/knowledge/knowledge.sqlite` (creates nothing). */
export async function readServerSuppressionsAsync(
  dataRoot: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<ActiveNotebookSuppressions> {
  try {
    const res = await getCoreStorageClient(dataRoot).read(
      serverKnowledgeTarget(dataRoot),
      serverNotebookStorageOperations.ops.read,
      { caller },
      { signal }
    );
    return indexActiveSuppressions('server-knowledge', res.suppressions);
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
      return emptySuppressions('server-knowledge');
    }
    throw error;
  }
}

/** Whether a bundle path is a navigation page (`index.md` or `log.md`, root or nested). */
export function isNavigationFile(path: string): boolean {
  const base = posix.basename(path);
  return base === 'index.md' || base === 'log.md';
}

function extractSourceRefsSafely(path: string, content: string): readonly string[] {
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok) return [];
  return extractOkfSourceReferences(parsed.document) ?? [];
}

/** Resolves a Markdown link href relative to `containingPath` to a bundle-relative `.md` path. */
function resolveLocalMarkdownLink(containingPath: string, href: string): string | null {
  const trimmed = href.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  ) {
    return null;
  }
  let target: string;
  try {
    target = decodeURIComponent(trimmed.split(/[?#]/, 1)[0]!);
  } catch {
    return null;
  }
  if (!target.endsWith('.md')) return null;
  const resolved = target.startsWith('/')
    ? posix.normalize(target.slice(1))
    : posix.normalize(posix.join(posix.dirname(containingPath), target));
  if (resolved.startsWith('../') || resolved === '..') return null;
  return resolved;
}

const MARKDOWN_LINK_PATTERN = /(?<!!)\[[^\]]*\]\(([^)\s]+(?:\s+"[^"]*")?)\)/gu;
const LIST_LINE_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+/u;

/** Splits optional leading YAML frontmatter from Markdown body without altering frontmatter bytes. */
function splitFrontmatterPrefix(content: string): {
  readonly prefix: string;
  readonly body: string;
} {
  const match = /^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/u.exec(content);
  if (!match) return { prefix: '', body: content };
  return { prefix: match[1]!, body: content.slice(match[1]!.length) };
}

/**
 * Strips links and list entries pointing to suppressed pages from every `index.md` and `log.md`
 * file while preserving root `index.md` frontmatter and all unrelated entries byte-for-byte.
 */
export function stripSuppressedNavigationLinks(
  files: Readonly<Record<string, string>>,
  suppressedPageIds: ReadonlySet<string>
): {
  readonly changed: Record<string, string>;
  readonly overviewEntriesRemoved: number;
  readonly logEntriesRemoved: number;
} {
  const changed: Record<string, string> = Object.create(null);
  let overviewEntriesRemoved = 0;
  let logEntriesRemoved = 0;
  if (suppressedPageIds.size === 0) {
    return { changed, overviewEntriesRemoved, logEntriesRemoved };
  }
  const suppressedPaths = new Set([...suppressedPageIds].map((id) => `${id}.md`));

  for (const [path, content] of Object.entries(files)) {
    if (!isNavigationFile(path)) continue;
    const isLog = posix.basename(path) === 'log.md';
    const { prefix, body } = splitFrontmatterPrefix(content);
    const hasTrailingNewline = body.endsWith('\n');
    const rawLines = (hasTrailingNewline ? body.slice(0, -1) : body).split('\n');
    const keptLines: string[] = [];
    let removedHere = 0;

    for (const line of rawLines) {
      let lineMatchesSuppressed = false;
      const rewritten = line.replace(MARKDOWN_LINK_PATTERN, (full, rawTarget: string) => {
        const href = rawTarget.split(/\s+/, 1)[0] ?? '';
        const resolved = resolveLocalMarkdownLink(path, href);
        if (resolved && suppressedPaths.has(resolved)) {
          lineMatchesSuppressed = true;
          return '';
        }
        return full;
      });
      if (!lineMatchesSuppressed) {
        keptLines.push(line);
        continue;
      }
      removedHere += 1;
      // Drop list items or lines whose only meaningful text was the suppressed link.
      if (LIST_LINE_PATTERN.test(line) || rewritten.trim().length === 0) {
        continue;
      }
      keptLines.push(rewritten.replace(/[ \t]{2,}/g, ' ').trimEnd());
    }

    if (removedHere === 0) continue;
    if (isLog) logEntriesRemoved += removedHere;
    else overviewEntriesRemoved += removedHere;

    const isEmptyRootOverview =
      path === 'index.md' &&
      keptLines.every((line) => line.trim() === '' || /^#+\s*notebook\s*$/i.test(line.trim()));
    const nextBody = isEmptyRootOverview
      ? '# Notebook\n'
      : keptLines.join('\n') + (hasTrailingNewline ? '\n' : '');
    const nextContent = `${prefix}${nextBody}`;
    if (nextContent !== content) {
      changed[path] = nextContent;
    }
  }

  return { changed, overviewEntriesRemoved, logEntriesRemoved };
}

/** True when a navigation page (`index.md` or `log.md`) links to any suppressed page. */
export function navigationLinksSuppressedPage(
  path: string,
  content: string,
  suppressedPageIds: ReadonlySet<string>
): boolean {
  if (suppressedPageIds.size === 0 || !isNavigationFile(path)) return false;
  const { overviewEntriesRemoved, logEntriesRemoved } = stripSuppressedNavigationLinks(
    { [path]: content },
    suppressedPageIds
  );
  return overviewEntriesRemoved + logEntriesRemoved > 0;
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

/** Pre-confirmation impact details for forget and mask (`cascade_confirmation_required`). */
export interface SuppressionImpact {
  readonly action: 'memory.forget' | 'knowledge.notebook.mask' | 'knowledge.server.mask';
  readonly affected: {
    readonly citingPageIds: readonly string[];
    readonly overviewEntriesRemoved: number;
    readonly logEntriesRemoved: number;
  };
  readonly notice: string;
  readonly confirmationDigest: string;
  readonly navigationChanges: Readonly<Record<string, string>>;
}

/** Computes affected citing pages, navigation removals, and the exact confirmation digest. */
export function computeSuppressionImpact(input: {
  readonly action: SuppressionImpact['action'];
  readonly pageId: string;
  readonly lastRevision: string;
  readonly pageDigest: string;
  readonly files: Readonly<Record<string, string>>;
  readonly pageScopeId: string;
}): SuppressionImpact {
  const { action, pageId, lastRevision, pageDigest, files, pageScopeId } = input;
  const targetPath = `${pageId}.md`;
  const citing = new Set<string>();

  for (const [path, content] of Object.entries(files)) {
    if (path === targetPath || !path.endsWith('.md') || isNavigationFile(path)) continue;
    const otherId = path.slice(0, -3);
    const refs = extractSourceRefsSafely(path, content);
    if (
      refs.some(
        (ref) => parseKnowledgePageSourceReference(ref, pageScopeId)?.reference.objectId === pageId
      )
    ) {
      citing.add(otherId);
      continue;
    }
    const { body } = splitFrontmatterPrefix(content);
    for (const match of body.matchAll(MARKDOWN_LINK_PATTERN)) {
      const href = (match[1] ?? '').split(/\s+/, 1)[0] ?? '';
      if (resolveLocalMarkdownLink(path, href) === targetPath) {
        citing.add(otherId);
        break;
      }
    }
  }

  const nav = stripSuppressedNavigationLinks(files, new Set([pageId]));
  const citingPageIds = [...citing].sort(compareCodeUnits);
  const affected = {
    citingPageIds,
    overviewEntriesRemoved: nav.overviewEntriesRemoved,
    logEntriesRemoved: nav.logEntriesRemoved,
  };
  const confirmationDigest = `sha256:${sha256CanonicalJson({
    action,
    pageId,
    lastRevision,
    pageDigest,
    affected,
  })}`;

  return {
    action,
    affected,
    notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
    confirmationDigest,
    navigationChanges: nav.changed,
  };
}

/** Builds the `409 cascade_confirmation_required` refusal for forget and mask (`A-KNW-30`). */
export function suppressionConfirmationRequiredError(impact: SuppressionImpact): OperationError {
  return new OperationError(
    'cascade_confirmation_required',
    APPROVED_STORAGE_REFUSALS.cascade_confirmation_required.message,
    409,
    {
      details: {
        action: impact.action,
        affected: impact.affected,
        notice: impact.notice,
        confirmationDigest: impact.confirmationDigest,
      },
    }
  );
}

/** Builds the closed `409 conflict` refusal when a write/import/restore hits a suppressed page. */
export function suppressedPageConflictError(pageIds?: readonly string[]): OperationError {
  return new OperationError(
    'conflict',
    'A forgotten or masked page cannot be restored, imported, or overwritten.',
    409,
    {
      details: {
        reason: 'suppressed_page_conflict',
        ...(pageIds && pageIds.length > 0 ? { pageIds: [...pageIds] } : {}),
      },
    }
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
 * Resolves the human actor for an operation already gated by Core's `decision` entry class in
 * `policy/default-policy.ts`, without duplicating a second local authorization check.
 */
export function decidingHumanActor(context: AdmittedOperationContext): {
  readonly kind: 'user';
  readonly id: string;
} {
  if (context.actorRef.kind === 'user') return context.actorRef;
  if (context.caller.kind === 'user') return { kind: 'user', id: context.caller.userId };
  throw new NotebookError('recovery_required');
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
