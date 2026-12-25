import { posix } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  extractOkfSourceReferences,
  type KnowledgeConformance,
  type KnowledgeValidationError,
  knowledgeReferenceErrors,
  OKF_PROFILE_KEYS,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
  validateKnowledgePageCandidate,
} from './okf.js';

/*
 * What the pages of one notebook revision say about themselves and each other: whether each page
 * passes its checks, what it cites, and where it links to. The computation reads and stores nothing.
 */

/** Directed Markdown link edge between knowledge concepts. */
export interface WorkspaceKnowledgeLinkEdge {
  /** Source concept id. */
  fromId: string;
  /** Raw Markdown link target. */
  target: string;
  /** Normalized target concept id. */
  toId: string;
  /** Whether the target concept exists in the same workspace bundle. */
  resolved: boolean;
}

/** Validation report for one file-backed knowledge page. */
export interface WorkspaceKnowledgeValidationRecord {
  /** Bundle-relative concept id. */
  conceptId: string;
  /** Knowledge page path relative to the workspace root. */
  path: string;
  /** SHA-256 digest of the exact authoritative page bytes. */
  contentDigest: string;
  /** Human-readable title when parseable. */
  title?: string;
  /** Highest conformance level reached by the page. */
  conformance: KnowledgeConformance;
  /** Whether the page declares itself active. */
  active: boolean;
  /** Whether the page entered active derived search indexes. */
  indexed: boolean;
  /** Validation and local-reference errors. */
  errors: KnowledgeValidationError[];
}

/** Source-reference classification in the derived Knowledge Store index. */
export type WorkspaceKnowledgeSourceReferenceKind =
  | 'registered-source'
  | 'workspace-knowledge'
  | 'external-reference';

/** Source reference declared by one file-backed knowledge page. */
export interface WorkspaceKnowledgeSourceReference {
  /** Bundle-relative concept id declaring the reference. */
  conceptId: string;
  /** Knowledge page path relative to the workspace root. */
  path: string;
  /** Raw source reference from the page frontmatter. */
  reference: string;
  /** Derived local or external reference class. */
  kind: WorkspaceKnowledgeSourceReferenceKind;
  /** Local target id when the reference uses a known local prefix. */
  targetId: string | null;
  /** Whether the local target resolves inside this workspace. */
  resolved: boolean;
}

/** The exact content to project. The caller decides which revision, and which pages a reader may see. */
export interface NotebookIndexProjectionInput {
  /** The text of each page by its id. */
  readonly pages: ReadonlyMap<string, string>;
  /** Navigation pages that a link can lead to. They are not checked as Knowledge. */
  readonly navigationIds?: Iterable<string> | undefined;
  readonly pageScopeId: string;
  readonly scopeSchemaText?: string | undefined;
  readonly registeredSources: ReadonlyMap<string, string | null>;
  /** Cited records of work that their owner has found. */
  readonly resolvedWork?: ReadonlySet<string> | undefined;
}

export interface WorkspaceKnowledgeIndexes {
  readonly records: WorkspaceKnowledgeValidationRecord[];
  readonly references: WorkspaceKnowledgeSourceReference[];
  readonly edges: WorkspaceKnowledgeLinkEdge[];
}

/** How many pages one step computes before other work gets its turn. */
const PAGES_PER_STEP = 8;

/** Computes the validation report, the source references and the links of these pages. */
export async function projectWorkspaceKnowledgeIndexes({
  pages,
  navigationIds = [],
  pageScopeId,
  scopeSchemaText,
  registeredSources,
  resolvedWork = new Set(),
}: NotebookIndexProjectionInput): Promise<WorkspaceKnowledgeIndexes> {
  const read = [];
  const digests = new Map<string, string>();
  const knowledgeIds = new Set<string>();
  const conceptIds = new Set(navigationIds);
  for (const [id, content] of pages) {
    const path = `knowledge/pages/${id}.md`;
    const parsed = parseOkfDocument({ path, content });
    const contentDigest = `sha256:${sha256Hex(content)}`;
    digests.set(id, contentDigest);
    if (parsed.ok) {
      const { conceptId } = parsed.document;
      knowledgeIds.add(stringFrontmatterField(parsed.document, 'openkit_entry_id') ?? conceptId);
      conceptIds.add(conceptId);
    }
    read.push({ id, path, content, contentDigest, document: parsed.document });
    if (read.length % PAGES_PER_STEP === 0) await yieldToMain();
  }

  const scopeSchema = scopeSchemaText ? parseScopeKnowledgeSchema(scopeSchemaText) : undefined;
  const records: WorkspaceKnowledgeValidationRecord[] = [];
  const references: WorkspaceKnowledgeSourceReference[] = [];
  const edges: WorkspaceKnowledgeLinkEdge[] = [];
  for (const { id, path, content, contentDigest, document } of read) {
    const conceptId = document?.conceptId ?? id;
    const cited = (document && extractOkfSourceReferences(document)) ?? [];
    const resolvedReferences = new Set(
      cited.filter((reference) => {
        if (resolvedWork.has(reference)) return true;
        const target = parseKnowledgePageSourceReference(reference, pageScopeId);
        const current = target && digests.get(target.reference.objectId);
        return Boolean(current) && (!target?.contentDigest || target.contentDigest === current);
      })
    );
    const { conformance, errors } = validateKnowledgePageCandidate({
      pageScopeId,
      resolvedReferences,
      path,
      content,
      ...(document ? { document } : {}),
      ...(scopeSchema ? { scopeSchema } : {}),
      registeredSources,
      knowledgeIds,
    });
    const active = document?.frontmatter.status === 'stable';
    const title = document && stringFrontmatterField(document, 'title');
    // Whether an accepted page counts depends on its review, which retrieval checks for each answer.
    const indexed =
      active &&
      stringFrontmatterField(document, OKF_PROFILE_KEYS.reviewState) === 'user-authored' &&
      conformance === 'scope-schema-valid' &&
      errors.length === 0;
    records.push({
      conceptId,
      path,
      contentDigest,
      ...(title ? { title } : {}),
      conformance,
      active,
      indexed,
      errors,
    });
    for (const reference of cited)
      references.push({
        conceptId,
        path,
        reference,
        ...classifyReference(
          reference,
          { pageScopeId, registeredSources, knowledgeIds },
          resolvedReferences
        ),
      });
    if (indexed)
      for (const target of extractMarkdownLinkTargets(document.body)) {
        const toId = normalizeKnowledgeLinkTarget(conceptId, target);
        if (toId) edges.push({ fromId: conceptId, target, toId, resolved: conceptIds.has(toId) });
      }
    if (records.length % PAGES_PER_STEP === 0) await yieldToMain();
  }

  return {
    records: records.sort((left, right) => compareCodeUnits(left.conceptId, right.conceptId)),
    references: references.sort((left, right) =>
      compareCodeUnits(
        `${left.conceptId}\u0000${left.reference}`,
        `${right.conceptId}\u0000${right.reference}`
      )
    ),
    edges: edges.sort((left, right) =>
      compareCodeUnits(`${left.fromId}\u0000${left.target}`, `${right.fromId}\u0000${right.target}`)
    ),
  };
}

/** Says what kind of thing a page cites, and whether it is there. */
function classifyReference(
  reference: string,
  notebook: {
    readonly pageScopeId: string;
    readonly registeredSources: ReadonlyMap<string, string | null>;
    readonly knowledgeIds: ReadonlySet<string>;
  },
  resolvedReferences: ReadonlySet<string>
): Pick<WorkspaceKnowledgeSourceReference, 'kind' | 'targetId' | 'resolved'> {
  const { pageScopeId, registeredSources, knowledgeIds } = notebook;
  if (reference.startsWith('source:'))
    return {
      kind: 'registered-source',
      ...resolveRegisteredKnowledgeSourceReference(reference, registeredSources),
    };
  if (reference.startsWith('openkit:')) {
    const targetId =
      parseKnowledgePageSourceReference(reference, pageScopeId)?.reference.objectId ?? null;
    return {
      kind: 'workspace-knowledge',
      targetId,
      resolved:
        targetId !== null && knowledgeIds.has(targetId) && resolvedReferences.has(reference),
    };
  }
  const document = {
    path: '',
    conceptId: '',
    frontmatter: { sources: [{ resource: reference }] },
    body: '',
    reserved: false,
  };
  return {
    kind: 'external-reference',
    targetId: null,
    resolved:
      knowledgeReferenceErrors(
        document,
        registeredSources,
        knowledgeIds,
        resolvedReferences,
        pageScopeId
      ).length === 0,
  };
}

/**
 * Extracts non-image Markdown link targets.
 *
 * @param body Markdown body text.
 * @returns Raw Markdown link targets.
 */
function extractMarkdownLinkTargets(body: string): string[] {
  const targets: string[] = [];
  const linkPattern = /\[[^\]]*]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

  for (const match of body.matchAll(linkPattern)) {
    if (match.index > 0 && body[match.index - 1] === '!') {
      continue;
    }

    const target = match[1];

    if (target) {
      targets.push(target);
    }
  }

  return targets;
}

/**
 * Normalizes an OKF Markdown link target to a bundle-relative concept id.
 *
 * @param fromConceptId Source concept id.
 * @param target Raw Markdown link target.
 * @returns Target concept id, or null for external and non-concept links.
 */
function normalizeKnowledgeLinkTarget(fromConceptId: string, target: string): string | null {
  if (target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return null;
  }

  const withoutHash = target.split('#')[0] ?? '';
  const withoutFragment = withoutHash.split('?')[0] ?? '';

  if (!withoutFragment) {
    return null;
  }

  const normalized = withoutFragment.startsWith('/')
    ? posix.normalize(withoutFragment.slice(1))
    : posix.normalize(posix.join(posix.dirname(fromConceptId), withoutFragment));

  if (normalized === '..' || normalized.startsWith('../')) {
    return null;
  }

  return normalized.endsWith('.md') ? normalized.slice(0, -'.md'.length) : normalized;
}
