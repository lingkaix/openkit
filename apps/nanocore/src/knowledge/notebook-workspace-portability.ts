import {
  formatReferenceUri,
  KnowledgeBaseIdSchema,
  KnowledgeOwnerScopeSchema,
} from '@openkit/protocol';
import {
  type KnowledgeRetrievalAccess,
  readAuthorizedWorkspaceNotebookPages,
  readAuthorizedWorkspaceNotebookPagesWithReader,
} from '../retrieval-knowledge-adapter.js';
import { NotebookError } from './notebook.js';
import { pageDigest, pinnedNotebookPage } from './notebook-validation.js';
import type { WorkspaceNotebookSelection } from './notebook-workspace-selection.js';
import { parseOkfDocument, stringListFrontmatterField, updateOkfFrontmatter } from './okf.js';

/** Reads all exact pages from one published commit, including reserved navigation. */
export function readPortableWorkspaceNotebookPages(
  workspaceRoot: string,
  selection: WorkspaceNotebookSelection
): {
  readonly notebookRevision: string;
  readonly nativeKnowledgePages: ReadonlyMap<string, string>;
} {
  if (!selection || selection.workspaceRoot !== workspaceRoot)
    throw new NotebookError('recovery_required');
  const notebook = selection.notebook;
  const revision = notebook.publishedRevision();
  const snapshot = notebook.readRevision(revision);
  return {
    notebookRevision: revision,
    nativeKnowledgePages: new Map(
      Object.entries(snapshot.files).map(([path, content]) => [`knowledge/pages/${path}`, content])
    ),
  };
}

/** Remints owned scope, evidence and assessment subjects; authored Markdown remains intact. */
export function remintPortableWorkspaceNotebookPage(input: {
  readonly path: string;
  readonly content: string;
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly rewriteReferences: (references: readonly string[]) => readonly string[];
}): string {
  const parsed = parseOkfDocument({ path: input.path, content: input.content });
  if (!parsed.ok) throw new NotebookError('invalid_request');
  if (parsed.document.reserved) return input.content;
  const sourceReferences = stringListFrontmatterField(parsed.document, 'source_refs');
  if (sourceReferences === null) throw new NotebookError('invalid_request');
  const scope = KnowledgeOwnerScopeSchema.safeParse(parsed.document.frontmatter.scope);
  if (
    !scope.success ||
    scope.data.kind !== 'workspace' ||
    scope.data.workspaceId !== input.sourceWorkspaceId
  )
    throw new NotebookError('invalid_request');
  const rewritten = input.rewriteReferences(sourceReferences);
  const subjects =
    parsed.document.frontmatter.type === 'Observation'
      ? stringListFrontmatterField(parsed.document, 'subject_refs')
      : null;
  const rewrittenSubjects = subjects === null ? null : input.rewriteReferences(subjects);
  const scopeChanged = input.sourceWorkspaceId !== input.targetWorkspaceId;
  const sourcesChanged = rewritten.some(
    (reference, index) => reference !== sourceReferences[index]
  );
  const subjectsChanged = subjects?.some(
    (reference, index) => reference !== rewrittenSubjects?.[index]
  );
  if (!scopeChanged && !sourcesChanged && !subjectsChanged) return input.content;
  return updateOkfFrontmatter({
    path: input.path,
    content: input.content,
    updates: {
      ...(scopeChanged
        ? { scope: { kind: 'workspace', workspaceId: input.targetWorkspaceId } }
        : {}),
      ...(sourcesChanged ? { source_refs: [...rewritten] } : {}),
      ...(subjectsChanged ? { subject_refs: rewrittenSubjects } : {}),
    },
  });
}

/** Remints dependent exact page pins from leaf bytes before hashing their referring pages. */
export function remintPortableWorkspaceNotebookPages(input: {
  readonly pages: ReadonlyMap<string, string>;
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly sourceKnowledgeBaseId: string;
  readonly targetKnowledgeBaseId: string;
  readonly rewriteReferences: (references: readonly string[]) => readonly string[];
  /** Standalone package embeds must be rewritten before their referring page receives its new digest. */
  readonly rewritePage?: (
    path: string,
    content: string,
    rewriteReference: (reference: string) => string
  ) => string;
}): {
  readonly pages: ReadonlyMap<string, string>;
  readonly referenceReplacements: ReadonlyMap<string, string>;
} {
  const sourceScope = `page/workspace/${input.sourceWorkspaceId}/${KnowledgeBaseIdSchema.parse(input.sourceKnowledgeBaseId)}`;
  const targetScope = `page/workspace/${input.targetWorkspaceId}/${KnowledgeBaseIdSchema.parse(input.targetKnowledgeBaseId)}`;
  const files = importedWorkspaceNotebookFiles(input.pages);
  const reminted = new Map<string, string>();
  const active = new Set<string>();
  const remint = (path: string): string => {
    const retained = reminted.get(path);
    if (retained !== undefined) return retained;
    if (active.has(path)) throw new Error('Portable Knowledge Page pins contain a cycle.');
    active.add(path);
    const rewriteReference = (reference: string): string => {
      const pageId = pinnedNotebookPage(reference, files, sourceScope);
      return pageId === null
        ? input.rewriteReferences([reference])[0]!
        : formatReferenceUri(
            { scopeId: targetScope, objectId: pageId },
            pageDigest(remint(`${pageId}.md`))
          );
    };
    let content = remintPortableWorkspaceNotebookPage({
      ...input,
      path,
      content: files[path]!,
      rewriteReferences: (references) => references.map(rewriteReference),
    });
    if (input.rewritePage) content = input.rewritePage(path, content, rewriteReference);
    reminted.set(path, content);
    active.delete(path);
    return content;
  };
  for (const path of Object.keys(files)) remint(path);
  return {
    pages: new Map([...reminted].map(([path, content]) => [`knowledge/pages/${path}`, content])),
    referenceReplacements: new Map(
      [...reminted].map(([path, content]) => [
        formatReferenceUri(
          { scopeId: sourceScope, objectId: path.slice(0, -3) },
          pageDigest(files[path]!)
        ),
        formatReferenceUri(
          { scopeId: targetScope, objectId: path.slice(0, -3) },
          pageDigest(content)
        ),
      ])
    ),
  };
}

/** Converts the existing archive page map into the new target Notebook's initial tree. */
export function importedWorkspaceNotebookFiles(
  pages: ReadonlyMap<string, string>
): Readonly<Record<string, string>> {
  const files: Record<string, string> = Object.create(null);
  for (const [path, content] of pages) {
    if (!path.startsWith('knowledge/pages/')) throw new NotebookError('invalid_request');
    files[path.slice('knowledge/pages/'.length)] = content;
  }
  return files;
}

/** Checks the complete selected archive tree under current Source and output authority before export. */
export function assertPortableWorkspaceNotebookDisclosure(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly notebookRevision: string;
  readonly pages: ReadonlyMap<string, string>;
  readonly access: KnowledgeRetrievalAccess;
  readonly readNativeBackendHandoff?: Parameters<
    typeof readAuthorizedWorkspaceNotebookPages
  >[0]['readNativeBackendHandoff'];
}): void {
  const pageIds = [...input.pages.keys()]
    .map((path) => path.slice('knowledge/pages/'.length, -3))
    .filter((id) => !['index', 'log'].includes(id.split('/').at(-1)!));
  const admitted = readAuthorizedWorkspaceNotebookPages({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    notebookRevision: input.notebookRevision,
    pageIds,
    access: input.access,
    readNativeBackendHandoff: input.readNativeBackendHandoff,
  });
  for (const page of admitted.pages) {
    if (input.pages.get(`knowledge/pages/${page.path}`) !== page.content)
      throw new NotebookError('recovery_required');
  }
}

/** Checks the selected archive tree with fresh off-Main Native handoff snapshots and returns a single-use reader. */
export async function assertPortableWorkspaceNotebookDisclosureWithReader(
  input: Omit<
    Parameters<typeof assertPortableWorkspaceNotebookDisclosure>[0],
    'readNativeBackendHandoff'
  >
) {
  const pageIds = [...input.pages.keys()]
    .map((path) => path.slice('knowledge/pages/'.length, -3))
    .filter((id) => !['index', 'log'].includes(id.split('/').at(-1)!));
  const result = await readAuthorizedWorkspaceNotebookPagesWithReader({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    notebookRevision: input.notebookRevision,
    pageIds,
    access: input.access,
  });
  for (const page of result.value.pages) {
    if (input.pages.get(`knowledge/pages/${page.path}`) !== page.content)
      throw new NotebookError('recovery_required');
  }
  return result.readNativeBackendHandoff;
}
