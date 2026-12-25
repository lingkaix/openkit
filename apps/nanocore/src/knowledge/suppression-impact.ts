import { posix } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { NotebookSuppressionRecord } from './knowledge-records.js';
import {
  extractOkfSourceReferences,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
} from './okf.js';

/*
 * Pure off-Main suppression index, impact, and navigation link helpers. Kept free of
 * app-api-schemas and Main-thread client imports so the shared file worker bundle stays minimal.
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
  hidesPage(
    pageId: string,
    content?: string,
    sourceReferences?: readonly string[],
    contentDigest?: string
  ): boolean;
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
    sourceReferences?: readonly string[],
    contentDigest?: string
  ): boolean => {
    if (active.length === 0) return false;
    if (suppressedPageIds.has(pageId)) return true;
    if (scopeKind === 'user') {
      const digest =
        contentDigest ?? (content !== undefined ? contentDigestOf(content) : undefined);
      if (digest !== undefined && suppressedPageDigests.has(digest)) {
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
    if (isNavigationFile(path) && navigationLinksSuppressedPage(path, content, suppressedPageIds)) {
      return true;
    }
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
