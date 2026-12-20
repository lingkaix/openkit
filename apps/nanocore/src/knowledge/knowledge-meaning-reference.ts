import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  type KnowledgeOwnerScope,
  parseReferenceScope,
  parseReferenceUri,
} from '@openkit/protocol';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  admitKnowledgeRetrieval,
  admitServerKnowledgeRetrieval,
  type KnowledgeRetrievalAccess,
  knowledgePageDelegated,
  knowledgeSourceLineageReadable,
  readAuthorizedServerNotebookPages,
  readAuthorizedWorkspaceNotebookPagesAsync,
} from '../retrieval-knowledge-adapter.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { KnowledgeNotebook, validateNotebookFiles } from './notebook.js';
import { readWorkspaceNotebookSelection } from './notebook-workspace-selection.js';
import {
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  stringFrontmatterField,
  validateScopeKnowledgeSchema,
} from './okf.js';
import { readSourcePointers, type SourcePointer } from './source-pointers.js';
import { readManagedSourceText } from './source-reading.js';

/** One request-local exact meaning read; it grants neither publication nor execution authority. */
export type KnowledgeMeaningResolution =
  | {
      readonly status: 'available';
      readonly reference: string;
      readonly notebookRevision: string;
      readonly contentDigest: string;
      readonly content: string;
    }
  | { readonly status: 'unavailable'; readonly reference: string };

/**
 * Resolves a pinned page or raw URI through its current owner and bounded published ancestry.
 *
 * The Native caller supplies existing access, never a request-selected owner or filesystem path. Exact inspection can retain archived/superseded context, but grants no active-fact, publication or execution authority. Raw content uses its exact current SourceSummary and verified Storage original, never a page digest or legacy registry.
 */
export async function resolveKnowledgeMeaningReference(input: {
  readonly workspaceId: string;
  readonly reference: string;
  readonly access: KnowledgeRetrievalAccess;
}): Promise<KnowledgeMeaningResolution> {
  const unavailable = { status: 'unavailable' as const, reference: input.reference };
  try {
    const parsed = parseReferenceUri(input.reference);
    const scope = parsed && parseReferenceScope(parsed.reference.scopeId);
    const dataRoot = input.access.store.getDataRoot();
    if (
      !parsed?.contentDigest ||
      !scope ||
      (scope.family !== 'page' && scope.family !== 'raw') ||
      scope.kind === 'user' ||
      !dataRoot ||
      !input.access.coreDb ||
      (scope.kind === 'workspace' && scope.workspaceId !== input.workspaceId)
    )
      return unavailable;
    const server = scope.kind === 'server';
    const target = { dataRoot, workspaceId: input.workspaceId, access: input.access };
    if (server) admitServerKnowledgeRetrieval(target);
    else admitKnowledgeRetrieval(target);
    const ownerScope: KnowledgeOwnerScope = server
      ? { kind: 'server' }
      : { kind: 'workspace', workspaceId: input.workspaceId };
    const binding = () => readDefaultKnowledgeBaseId({ dataRoot, scope: ownerScope });
    if (binding() !== scope.knowledgeBaseId) return unavailable;
    const selectWorkspace = () => {
      const workspaceDb = openAdmittedWorkspaceReadDb(dataRoot, input.workspaceId);
      try {
        return readWorkspaceNotebookSelection({
          workspaceDb,
          workspaceRoot: join(dataRoot, 'workspaces', input.workspaceId),
          knowledgeBaseId: scope.knowledgeBaseId,
        });
      } finally {
        workspaceDb.sqlite.close();
      }
    };
    if (scope.family === 'raw') {
      // This native meaning path cannot turn a Worker's KB read grant into an original-byte lease.
      if (input.access.resourcePolicyActor?.kind === 'agent') return unavailable;
      const owner = { dataRoot, ownerScope };
      const serverNotebook = server
        ? new KnowledgeNotebook({
            repositoryPath: join(dataRoot, 'server', 'knowledge', 'notebook.git'),
          })
        : undefined;
      const current = (): { pointer: SourcePointer; revision: string } | null => {
        if (server) admitServerKnowledgeRetrieval(target);
        else admitKnowledgeRetrieval(target);
        if (binding() !== scope.knowledgeBaseId) return null;
        const selection = server ? undefined : selectWorkspace();
        const notebook = serverNotebook ?? selection!.notebook;
        const revision = notebook.publishedRevision();
        const matches = [...readSourcePointers(owner, revision, selection).values()].filter(
          ({ fields }) =>
            fields.contentRef.locator.path === parsed.reference.objectId &&
            fields.contentRef.contentDigest === parsed.contentDigest &&
            fields.contentRef.availability === 'available'
        );
        if (matches.length !== 1) return null;
        const pointer = matches[0]!;
        const doc = parseOkfDocument({
          path: `sources/${pointer.source.id}.md`,
          content: pointer.content,
        });
        if (
          !doc.ok ||
          ['restricted', 'confidential'].includes(
            stringFrontmatterField(doc.document, 'sensitivity') ?? ''
          ) ||
          ['invalid', 'deleted'].includes(
            stringFrontmatterField(doc.document, 'openkit_status') ?? ''
          ) ||
          (!server && !knowledgeSourceLineageReadable(target, pointer.source))
        )
          return null;
        return { pointer, revision };
      };
      const selected = current();
      if (!selected) return unavailable;
      const bytes = await readManagedSourceText({
        owner,
        pointer: selected.pointer,
        access: input.access,
      });
      if (bytes.status !== 'ok' || !current()) return unavailable;
      return {
        status: 'available',
        reference: input.reference,
        notebookRevision: selected.revision,
        contentDigest: parsed.contentDigest,
        content: bytes.value,
      };
    }
    const id = parsed.reference.objectId;
    const path = `${id}.md`;
    // Reuse the Notebook's path and exact UTF-8 delivery bounds before any selected Git read.
    validateNotebookFiles({ [path]: '' }, true);
    const notebookRoot = server
      ? join(dataRoot, 'server', 'knowledge')
      : join(dataRoot, 'workspaces', input.workspaceId, 'knowledge');
    const read = async (notebookRevision?: string) =>
      server
        ? readAuthorizedServerNotebookPages({
            ...target,
            pageIds: [id],
            ...(notebookRevision === undefined ? {} : { notebookRevision }),
          })
        : readAuthorizedWorkspaceNotebookPagesAsync({
            ...target,
            pageIds: [id],
            ...(notebookRevision === undefined ? {} : { notebookRevision }),
          });
    const valid = (selected: Awaited<ReturnType<typeof read>>) => {
      const schema = parseScopeKnowledgeSchema(selected.scopeSchemaText);
      if (!schema.ok) return false;
      const page = selected.pages[0];
      if (!page || page.id !== id) return false;
      validateNotebookFiles({ [path]: page.content }, true);
      const doc = parseOkfDocument({ path, content: page.content });
      if (!doc.ok) return false;
      const report = validateScopeKnowledgeSchema(doc.document, schema.schema, ownerScope);
      const sensitivity = stringFrontmatterField(doc.document, 'sensitivity');
      const state = stringFrontmatterField(doc.document, 'openkit_status');
      const review = stringFrontmatterField(doc.document, 'review_state');
      return (
        report.conformance === 'scope-schema-valid' &&
        report.errors.length === 0 &&
        sensitivity !== 'restricted' &&
        sensitivity !== 'confidential' &&
        state !== 'invalid' &&
        state !== 'deleted' &&
        (review === 'user-authored' ||
          ((review === 'accepted' ||
            (review === 'delegated' &&
              knowledgePageDelegated(
                { ...target, notebookRevision: selected.notebookRevision },
                id,
                page.content,
                server ? 'server' : 'workspace'
              ))) &&
            selected.referenceProofs.has(id)))
      );
    };
    const current = await read();
    if (!valid(current)) return unavailable;
    const hash = (content: string) =>
      `sha256:${createHash('sha256').update(content).digest('hex')}`;
    let selected = current;
    if (hash(current.pages[0]!.content) !== parsed.contentDigest) {
      const notebook = server
        ? new KnowledgeNotebook({ repositoryPath: join(notebookRoot, 'notebook.git') })
        : selectWorkspace().notebook;
      let revision: string | null = current.notebookRevision;
      let previousBlob: string | undefined;
      let match: string | undefined;
      // The existing history boundary permits at most 100 published records per request.
      for (let count = 0; revision && count < 100; count++) {
        const record = notebook.inspectRevision(revision);
        const blob = record.entries[path];
        if (blob && blob !== previousBlob) {
          const content = notebook.readRevision(revision, [path]).files[path]!;
          if (hash(content) === parsed.contentDigest) {
            match = revision;
            break;
          }
        }
        previousBlob = blob;
        revision = record.parentRevision;
      }
      if (!match) return unavailable;
      selected = await read(match);
    }
    if (!valid(selected) || hash(selected.pages[0]!.content) !== parsed.contentDigest)
      return unavailable;
    // Historical bytes do not retain permission when the current page, Source or actor changes.
    if (binding() !== scope.knowledgeBaseId || !valid(await read())) return unavailable;
    return {
      status: 'available',
      reference: input.reference,
      notebookRevision: selected.notebookRevision,
      contentDigest: parsed.contentDigest,
      content: selected.pages[0]!.content,
    };
  } catch {
    // Scope existence, denied metadata and internal storage errors share the same bounded result.
    return unavailable;
  }
}
