import { setImmediate } from 'node:timers/promises';
import { type ActorRef, type KnowledgeOwnerScope, parseReferenceUri } from '@openkit/protocol';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  fileWorkerAttributeNotebookPages,
  fileWorkerValidateNotebookCandidate,
} from '../storage/file-worker-client.js';
import { NotebookError, type NotebookErrorCode } from './notebook-error.js';
import { readNotebookPage } from './notebook-page-read.js';
import { pinnedNotebookPage } from './notebook-validation.js';
import { attributeNotebookPage, extractOkfSourceReferences, parseOkfDocument } from './okf.js';
import { assertSourcePointerEdit, type SourcePointer } from './source-pointers.js';

/*
 * The check of an edit before it is stored, for the notebook of any owner: what its pages say about
 * themselves, what they refer to, and what they hold.
 */

/** Tells which of these Turns and Items the person who is responsible for an edit may read. */
export type ReadableWork = (
  turnIds: readonly string[],
  itemIds: readonly string[]
) => Promise<{ readonly turnIds: readonly string[]; readonly itemIds: readonly string[] }>;

/** The scope that references name for the pages of one notebook. */
export function pageScopeOf(owner: KnowledgeOwnerScope, knowledgeBaseId: string): string {
  const key =
    owner.kind === 'workspace'
      ? `workspace/${owner.workspaceId}`
      : owner.kind === 'user'
        ? `user/${owner.userId}`
        : 'server';
  return `page/${key}/${knowledgeBaseId}`;
}

/** What a page says that it was made from. */
export function extractPageSourceRefs(path: string, content: string): readonly string[] {
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok) return [];
  return extractOkfSourceReferences(parsed.document) ?? [];
}

/** Only the changed pages and their previous bytes are needed for attribution. */
export interface NotebookPageEdits {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly reviewState: 'user-authored' | 'delegated';
  readonly editActor?: ActorRef;
  readonly pages: readonly {
    readonly path: string;
    readonly content: string;
    readonly previousContent: string | null;
  }[];
}

type PageAttribution =
  | { readonly content: string; readonly references: readonly string[] }
  | { readonly refused: NotebookErrorCode; readonly diagnostics?: readonly string[] | undefined };

/** Keep the first refusal at its path so that an earlier Source refusal still takes precedence. */
export async function attributeNotebookPages({
  pages,
  ownerScope,
  reviewState,
  editActor,
}: NotebookPageEdits): Promise<ReadonlyMap<string, PageAttribution>> {
  const result = new Map<string, PageAttribution>();
  for (const { path, content, previousContent } of pages) {
    try {
      const page = attributeNotebookPage(
        path,
        content,
        ownerScope,
        reviewState,
        editActor ? { actor: editActor, previousContent } : undefined
      );
      // A restore can rewrite the review state without parsing the new bytes.
      result.set(path, {
        content: page.content,
        references: page.document
          ? (extractOkfSourceReferences(page.document) ?? [])
          : extractPageSourceRefs(path, page.content),
      });
    } catch (error) {
      if (!(error instanceof NotebookError)) throw error;
      result.set(path, { refused: error.code, diagnostics: error.diagnostics });
      break;
    }
    if (result.size % 16 === 0) await setImmediate();
  }
  return result;
}

const digestsOf = (sources: ReadonlyMap<string, SourcePointer>): ReadonlyMap<string, string> =>
  new Map([...sources].map(([id, { source }]) => [id, source.contentDigest]));

/** Validates all pages of a candidate in the file worker, because it parses each of them. */
export function validateNotebookOffMain(
  input: {
    readonly ownerScope: KnowledgeOwnerScope;
    readonly pageScopeId: string;
    readonly checkCredentials?: true;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly candidateFiles: Readonly<Record<string, string>>;
    readonly scopeSchemaText: string;
    readonly registeredSources: ReadonlyMap<string, string>;
    readonly resolvedReferences: ReadonlyMap<string, ReadonlySet<string>>;
    readonly suppressedPageIds?: readonly string[] | undefined;
  },
  signal?: AbortSignal
) {
  const { suppressedPageIds, ...rest } = input;
  return fileWorkerValidateNotebookCandidate(
    {
      ...rest,
      registeredSources: Object.fromEntries(input.registeredSources),
      resolvedReferences: Object.fromEntries(
        [...input.resolvedReferences].map(([pageId, references]) => [pageId, [...references]])
      ),
      ...(suppressedPageIds?.length ? { suppressedPageIds: [...suppressedPageIds] } : {}),
    },
    signal
  );
}

/**
 * Resolves everything that these pages refer to.
 *
 * @throws OperationError 403 when they cite a page that its marking keeps out of other work.
 */
export async function resolveReferenceChecks(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly pageScopeId: string;
  /** The pages that a pinned reference can name. */
  readonly filesForPins: Readonly<Record<string, string>>;
  /** The Sources that may be cited, with the digest of each. */
  readonly readableSources: ReadonlyMap<string, string>;
  readonly referencesByPage: ReadonlyMap<string, readonly string[]>;
  /** Null for a notebook whose pages cite no work. */
  readonly readableWork: ReadableWork | null;
}): Promise<{
  readonly resolvedReferences: Map<string, ReadonlySet<string>>;
  readonly hasWorkHistoryRefs: boolean;
  readonly invalidReferences: string[];
}> {
  const { filesForPins, ownerScope, pageScopeId, readableSources, readableWork } = input;
  const { referencesByPage } = input;
  const named = (prefix: string) => [
    ...new Set(
      [...referencesByPage.values()]
        .flat()
        .flatMap((ref) => (ref.startsWith(prefix) ? [ref.slice(prefix.length)] : []))
    ),
  ];
  const turnIds = named('turn:');
  const itemIds = named('item:');
  const readable =
    readableWork && turnIds.length + itemIds.length > 0
      ? await readableWork(turnIds, itemIds)
      : { turnIds: [], itemIds: [] };
  const work = new Set([
    ...readable.turnIds.map((id) => `turn:${id}`),
    ...readable.itemIds.map((id) => `item:${id}`),
  ]);

  const pinnedPage = (ref: string): string | null => {
    try {
      return pinnedNotebookPage(ref, filesForPins, pageScopeId);
    } catch {
      return null;
    }
  };
  const resolvedReferences = new Map<string, ReadonlySet<string>>();
  const invalidReferences: string[] = [];
  let hasWorkHistoryRefs = false;
  for (const [pageId, refs] of referencesByPage) {
    const resolved = new Set<string>();
    for (const ref of refs) {
      if (ref.startsWith('source:')) {
        const [, id, digest] = /^source:([^@]+)@(sha256:[a-f0-9]{64})$/.exec(ref) ?? [];
        if (!id || readableSources.get(id) !== digest) invalidReferences.push(ref);
      } else if (/^(turn|item|context-package):/.test(ref)) {
        const isReadable = ref.startsWith('context-package:')
          ? readableWork !== null
          : work.has(ref);
        if (isReadable) {
          resolved.add(ref);
          hasWorkHistoryRefs = true;
        } else invalidReferences.push(ref);
      } else if (parseReferenceUri(ref)) {
        const id = pinnedPage(ref);
        if (id === null) invalidReferences.push(ref);
        else if (
          readNotebookPage(id, filesForPins[`${id}.md`] as string, ownerScope.kind).isSensitive
        )
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            `The page ${id} is marked as restricted or confidential, so no other page can cite it.`,
            WORKSPACE_ACCESS_DENIED.status
          );
        else resolved.add(ref);
      }
    }
    resolvedReferences.set(pageId, resolved);
  }
  return { resolvedReferences, hasWorkHistoryRefs, invalidReferences };
}

/** An edit that may be stored. */
export interface CheckedNotebookEdit {
  /** The changed files, each with its true attribution. */
  readonly changes: Readonly<Record<string, string | null>>;
  readonly sourceReferences: readonly string[];
}

/**
 * Checks an edit of one notebook.
 *
 * @throws NotebookError `invalid_request` with the reasons, or `review_required` when an edited page seems to hold a credential.
 */
export async function checkNotebookEdit(input: {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  readonly baseFiles: Readonly<Record<string, string>>;
  /** The new text of each changed file, or null for one that is removed. */
  readonly changes: Readonly<Record<string, string | null>>;
  /** The Sources that the person who is responsible for the edit may use. */
  readonly sources: ReadonlyMap<string, SourcePointer>;
  readonly reviewState: 'user-authored' | 'delegated';
  /** Actor whose edit changed pages; omit for non-edit restores so original `generated` stays intact. */
  readonly editActor?: ActorRef;
  readonly readableWork: ReadableWork | null;
  readonly suppressedPageIds?: readonly string[] | undefined;
}): Promise<CheckedNotebookEdit> {
  const { baseFiles, editActor, ownerScope, reviewState, scopeSchemaText, sources } = input;
  const pageScopeId = pageScopeOf(ownerScope, input.knowledgeBaseId);
  const changes: Record<string, string | null> = Object.create(null);
  const candidateFiles: Record<string, string> = { ...baseFiles };
  const referencesByPage = new Map<string, readonly string[]>();
  const entries = Object.entries(input.changes);
  const attributed = await fileWorkerAttributeNotebookPages({
    ownerScope,
    reviewState,
    ...(editActor ? { editActor } : {}),
    pages: entries.flatMap(([path, content]) =>
      content === null || path.startsWith('@sources/')
        ? []
        : [{ path, content, previousContent: baseFiles[path] ?? null }]
    ),
  });
  for (const [path, content] of entries) {
    if (content === null) {
      changes[path] = null;
      delete candidateFiles[path];
      continue;
    }
    if (path.startsWith('@sources/')) {
      const before = baseFiles[path];
      if (!sources.has(path.slice('@sources/'.length, -'.md'.length)) || before === undefined)
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Knowledge Source is unavailable.',
          WORKSPACE_ACCESS_DENIED.status
        );
      assertSourcePointerEdit(before, content);
      changes[path] = content;
      candidateFiles[path] = content;
      continue;
    }
    const page = attributed.get(path);
    if (!page) throw new NotebookError('recovery_required');
    if ('refused' in page) throw new NotebookError(page.refused, undefined, page.diagnostics);
    changes[path] = page.content;
    candidateFiles[path] = page.content;
    referencesByPage.set(path.slice(0, -'.md'.length), page.references);
  }

  const registeredSources = digestsOf(sources);
  const { invalidReferences, resolvedReferences } = await resolveReferenceChecks({
    ownerScope,
    pageScopeId,
    filesForPins: candidateFiles,
    readableSources: registeredSources,
    referencesByPage,
    readableWork: input.readableWork,
  });
  if (invalidReferences.length > 0)
    throw new NotebookError('invalid_request', undefined, ['unresolved_reference']);
  const validation = await validateNotebookOffMain({
    checkCredentials: true,
    ownerScope,
    pageScopeId,
    baseFiles,
    candidateFiles,
    scopeSchemaText,
    registeredSources,
    resolvedReferences,
    ...(input.suppressedPageIds?.length ? { suppressedPageIds: input.suppressedPageIds } : {}),
  });
  if (validation.errors.length > 0)
    throw new NotebookError(
      'invalid_request',
      undefined,
      validation.errors.map(({ code }) => code)
    );
  if (validation.reviewRequired === undefined) throw new NotebookError('recovery_required');
  if (validation.reviewRequired) throw new NotebookError('review_required');
  return { changes, sourceReferences: [...validation.sourceReferences] };
}
