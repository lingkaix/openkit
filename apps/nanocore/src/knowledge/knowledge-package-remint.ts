import { posix } from 'node:path';
import { type KnowledgeMount, KnowledgeMountsSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  formatReferenceUri,
  KnowledgeBaseIdSchema,
  KnowledgeOwnerScopeSchema,
  parseReferenceUri,
} from '@openkit/protocol';
import { remintKnowledgeMarkdown } from '../storage/knowledge-package/markdown.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import { NotebookError } from './notebook-error.js';
import {
  importedWorkspaceNotebookReferences,
  type NotebookValidationResult,
  pageDigest,
  pinnedNotebookPage,
  validateNotebookCandidate,
} from './notebook-validation.js';
import {
  extractOkfSourceReferences,
  OKF_PROFILE_KEYS,
  parseOkfDocument,
  rewriteOkfSources,
  stringListFrontmatterField,
  updateOkfFrontmatter,
} from './okf.js';
import { decodeSourcePointer } from './source-pointers.js';

/*
 * Makes the content of a Knowledge package the content of another Workspace: new ids, new scopes and
 * new references. It parses every page several times, so only the file worker calls it.
 */

/** The verified text of a package, and where it goes. */
export interface KnowledgePackageContent {
  readonly from: { readonly workspaceId: string; readonly knowledgeBaseId: string };
  readonly to: { readonly workspaceId: string; readonly knowledgeBaseId: string };
  readonly scopeSchemaText: string;
  readonly mounts: readonly KnowledgeMount[];
  /** Text of each Source record, by its id in the package. */
  readonly sourceFiles: ReadonlyMap<string, string>;
  /** Staged file of each original, by its path in the package. */
  readonly rawPayloadFiles: ReadonlyMap<string, string>;
  readonly pageFiles: Readonly<Record<string, string>>;
  /** The pages that the Workspace has now. */
  readonly baseFiles: Readonly<Record<string, string>>;
}

/** An original that the import installs, with the bytes that its Source record promises. */
export interface PackageOriginal {
  readonly relativePath: string;
  readonly sourcePath: string;
  readonly expectedByteLength: number;
  readonly expectedDigest: string;
}

/** The content for the target Workspace. The import has not decided yet whether it may publish it. */
export interface RemintedKnowledgePackage {
  readonly installItems: readonly PackageOriginal[];
  readonly pointers: Readonly<Record<string, string>>;
  readonly files: Readonly<Record<string, string>>;
  readonly validation: NotebookValidationResult;
  /** The first page that holds something like a credential. */
  readonly credentialPath: string | null;
}

function assertManagedRawPath(path: string): void {
  if (
    !path.startsWith('sources/') ||
    path.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))
  ) {
    throw new NotebookError('invalid_request');
  }
}

function remintSingleNotebookPage(input: {
  readonly path: string;
  readonly content: string;
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly rewriteReferences: (references: readonly string[]) => readonly string[];
}): string {
  const parsed = parseOkfDocument({ path: input.path, content: input.content });
  if (!parsed.ok) throw new NotebookError('invalid_request');
  if (parsed.document.reserved) return input.content;
  const sourceReferences = extractOkfSourceReferences(parsed.document);
  if (sourceReferences === null) throw new NotebookError('invalid_request');
  const scope = KnowledgeOwnerScopeSchema.safeParse(
    parsed.document.frontmatter[OKF_PROFILE_KEYS.scope]
  );
  if (
    !scope.success ||
    scope.data.kind !== 'workspace' ||
    scope.data.workspaceId !== input.sourceWorkspaceId
  ) {
    throw new NotebookError('invalid_request');
  }
  const rewritten = input.rewriteReferences(sourceReferences);
  const subjects =
    parsed.document.frontmatter.type === 'Observation'
      ? stringListFrontmatterField(parsed.document, OKF_PROFILE_KEYS.subjectRefs)
      : null;
  const rewrittenSubjects = subjects === null ? null : input.rewriteReferences(subjects);
  const scopeChanged = input.sourceWorkspaceId !== input.targetWorkspaceId;
  const sourcesChanged = rewritten.some((ref, index) => ref !== sourceReferences[index]);
  const subjectsChanged = subjects?.some((ref, index) => ref !== rewrittenSubjects?.[index]);
  if (!scopeChanged && !sourcesChanged && !subjectsChanged) return input.content;
  let sourceIndex = 0;
  return updateOkfFrontmatter({
    path: input.path,
    content: input.content,
    updates: {
      ...(scopeChanged
        ? { [OKF_PROFILE_KEYS.scope]: { kind: 'workspace', workspaceId: input.targetWorkspaceId } }
        : {}),
      ...(sourcesChanged
        ? {
            sources: rewriteOkfSources(
              parsed.document.frontmatter.sources,
              () => rewritten[sourceIndex++]!
            ),
          }
        : {}),
      ...(subjectsChanged ? { [OKF_PROFILE_KEYS.subjectRefs]: rewrittenSubjects } : {}),
    },
  });
}

function remintPackagePages(input: {
  readonly pages: Readonly<Record<string, string>>;
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly sourceKnowledgeBaseId: string;
  readonly targetKnowledgeBaseId: string;
  readonly rewriteReference: (ref: string) => string;
  readonly rawPaths: ReadonlyMap<string, string>;
}): Readonly<Record<string, string>> {
  const sourceScope = `page/workspace/${input.sourceWorkspaceId}/${KnowledgeBaseIdSchema.parse(input.sourceKnowledgeBaseId)}`;
  const targetScope = `page/workspace/${input.targetWorkspaceId}/${KnowledgeBaseIdSchema.parse(input.targetKnowledgeBaseId)}`;
  const reminted = new Map<string, string>();
  const active = new Set<string>();
  const remint = (path: string): string => {
    const existing = reminted.get(path);
    if (existing !== undefined) return existing;
    if (active.has(path)) throw new NotebookError('invalid_request');
    active.add(path);
    const rewriteRef = (reference: string): string => {
      const pageId = pinnedNotebookPage(reference, input.pages, sourceScope);
      return pageId === null
        ? input.rewriteReference(reference)
        : formatReferenceUri(
            { scopeId: targetScope, objectId: pageId },
            pageDigest(remint(`${pageId}.md`))
          );
    };
    const frontmatterRewritten = remintSingleNotebookPage({
      path,
      content: input.pages[path]!,
      sourceWorkspaceId: input.sourceWorkspaceId,
      targetWorkspaceId: input.targetWorkspaceId,
      rewriteReferences: (refs) => refs.map(rewriteRef),
    });
    const parsed = parseOkfDocument({ path, content: frontmatterRewritten });
    if (!parsed.ok) throw new NotebookError('invalid_request');
    const body = remintKnowledgeMarkdown(parsed.document.body, (href) => {
      let target = rewriteRef(href);
      if (target === href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('/')) {
        const resolved = posix.normalize(posix.join('pages', posix.dirname(path), decodeURI(href)));
        const replacement = resolved.startsWith('raw/')
          ? input.rawPaths.get(resolved.slice(4))
          : undefined;
        if (replacement) {
          target = encodeURI(
            posix.relative(posix.join('pages', posix.dirname(path)), `raw/${replacement}`)
          );
        }
      }
      return target;
    });
    const replaced =
      frontmatterRewritten.slice(0, frontmatterRewritten.length - parsed.document.body.length) +
      body;
    const finalContent =
      parsed.document.reserved ||
      parsed.document.frontmatter[OKF_PROFILE_KEYS.reviewState] === 'user-authored'
        ? replaced
        : updateOkfFrontmatter({
            path,
            content: replaced,
            updates: { [OKF_PROFILE_KEYS.reviewState]: 'user-authored' },
          });
    reminted.set(path, finalContent);
    active.delete(path);
    return finalContent;
  };
  for (const path of Object.keys(input.pages)) remint(path);
  return Object.fromEntries(reminted);
}

function remintPackageSources(
  input: Pick<
    KnowledgePackageContent,
    'mounts' | 'rawPayloadFiles' | 'scopeSchemaText' | 'sourceFiles'
  > & {
    readonly sourceWorkspaceId: string;
    readonly targetWorkspaceId: string;
    readonly sourceKnowledgeBaseId: string;
    readonly targetKnowledgeBaseId: string;
  }
) {
  const sourceScope = { kind: 'workspace' as const, workspaceId: input.sourceWorkspaceId };
  const targetScope = { kind: 'workspace' as const, workspaceId: input.targetWorkspaceId };
  const mounts = KnowledgeMountsSchema.parse(input.mounts);
  if (mounts.some((mount) => mount.knowledgeBaseId !== input.sourceKnowledgeBaseId)) {
    throw new NotebookError('invalid_request');
  }
  const sourcePins = new Map<string, string>();
  const rawPaths = new Map<string, string>();
  const references = new Map<string, string>();
  const pointers: Record<string, string> = Object.create(null);
  const registeredSources = new Map<string, string>();
  const installItems: Array<{
    readonly relativePath: string;
    readonly sourcePath: string;
    readonly expectedByteLength: number;
    readonly expectedDigest: string;
  }> = [];
  const consumed = new Set<string>();

  for (const [id, content] of input.sourceFiles) {
    const pointer = decodeSourcePointer({
      ownerScope: sourceScope,
      knowledgeBaseId: input.sourceKnowledgeBaseId,
      scopeSchemaText: input.scopeSchemaText,
      id,
      content,
    });
    if (pointer.source.originatingThreadId !== null || pointer.source.originatingTurnId !== null) {
      throw new NotebookError('invalid_request');
    }
    const targetId = allocateEntityId('ks');
    sourcePins.set(`source:${id}`, `source:${targetId}`);
    sourcePins.set(
      `source:${id}@${pointer.source.contentDigest}`,
      `source:${targetId}@${pointer.source.contentDigest}`
    );

    const ref = pointer.fields.contentRef;
    const mount = mounts.find((entry) => entry.name === ref.locator.mount);
    if (!mount) throw new NotebookError('invalid_request');
    const originalPath = ref.locator.path;
    const targetPath = mount.default
      ? originalPath
          .split('/')
          .map((segment) => (segment === id ? targetId : segment))
          .join('/')
      : originalPath;
    if (mount.default) {
      assertManagedRawPath(originalPath);
      if (
        mounts.some(
          (candidate) => !candidate.default && originalPath.startsWith(`${candidate.name}/`)
        )
      ) {
        throw new NotebookError('invalid_request');
      }
    }
    if (mount.default && ref.availability === 'available') {
      if (mount.backend !== 'local' || mount.root !== 'raw') {
        throw new NotebookError('invalid_request');
      }
      const originalFile = input.rawPayloadFiles.get(originalPath);
      if (!originalFile || consumed.has(originalPath)) {
        throw new NotebookError('invalid_request');
      }
      consumed.add(originalPath);
      installItems.push({
        relativePath: `knowledge/raw/${targetPath}`,
        sourcePath: originalFile,
        expectedByteLength: pointer.fields.byteLength,
        expectedDigest: pointer.fields.contentRef.contentDigest,
      });
    }

    const targetRef = {
      ...ref,
      knowledgeBaseId: input.targetKnowledgeBaseId,
      locator: { ...ref.locator, ownerScope: targetScope, path: targetPath },
    };
    const parsedPointer = parseOkfDocument({ path: `sources/${id}.md`, content });
    const existingSourceMeta =
      parsedPointer.ok &&
      parsedPointer.document.frontmatter[OKF_PROFILE_KEYS.source] &&
      typeof parsedPointer.document.frontmatter[OKF_PROFILE_KEYS.source] === 'object' &&
      !Array.isArray(parsedPointer.document.frontmatter[OKF_PROFILE_KEYS.source])
        ? (parsedPointer.document.frontmatter[OKF_PROFILE_KEYS.source] as Record<string, unknown>)
        : {};
    const targetContent = updateOkfFrontmatter({
      path: `sources/${id}.md`,
      content,
      updates: {
        [OKF_PROFILE_KEYS.scope]: targetScope,
        [OKF_PROFILE_KEYS.source]: {
          ...existingSourceMeta,
          contentRef: targetRef,
          originatingThreadId: null,
          originatingTurnId: null,
          uri: pointer.source.uri,
        },
      },
    });
    const decodedTarget = decodeSourcePointer({
      ownerScope: targetScope,
      knowledgeBaseId: input.targetKnowledgeBaseId,
      scopeSchemaText: input.scopeSchemaText,
      id: targetId,
      content: targetContent,
    });
    pointers[targetId] = targetContent;
    registeredSources.set(targetId, decodedTarget.source.contentDigest);
    rawPaths.set(originalPath, targetPath);
    references.set(
      formatReferenceUri(
        {
          scopeId: `raw/workspace/${input.sourceWorkspaceId}/${input.sourceKnowledgeBaseId}`,
          objectId: originalPath,
        },
        pointer.source.contentDigest
      ),
      formatReferenceUri(
        {
          scopeId: `raw/workspace/${input.targetWorkspaceId}/${input.targetKnowledgeBaseId}`,
          objectId: targetPath,
        },
        decodedTarget.source.contentDigest
      )
    );
  }
  if (consumed.size !== input.rawPayloadFiles.size) {
    throw new NotebookError('invalid_request');
  }
  return {
    pointers,
    registeredSources,
    installItems,
    sourcePins,
    rawPaths,
    references,
  };
}

/** @throws NotebookError when the package contradicts itself. */
export function remintKnowledgePackage(content: KnowledgePackageContent): RemintedKnowledgePackage {
  const { from, to, scopeSchemaText } = content;
  const ids = {
    sourceWorkspaceId: from.workspaceId,
    targetWorkspaceId: to.workspaceId,
    sourceKnowledgeBaseId: from.knowledgeBaseId,
    targetKnowledgeBaseId: to.knowledgeBaseId,
  };
  const transfer = remintPackageSources({ ...content, ...ids });
  const replacements = new Map([...transfer.sourcePins, ...transfer.references]);
  const sourcePageScope = `page/workspace/${from.workspaceId}/${from.knowledgeBaseId}`;
  const targetPageScope = `page/workspace/${to.workspaceId}/${to.knowledgeBaseId}`;
  const sourceRawScope = `raw/workspace/${from.workspaceId}/${from.knowledgeBaseId}`;
  const targetRawScope = `raw/workspace/${to.workspaceId}/${to.knowledgeBaseId}`;

  const rewriteReference = (reference: string): string => {
    const exact = replacements.get(reference);
    if (exact) return exact;
    const parsed = parseReferenceUri(reference);
    if (parsed?.reference.scopeId === sourcePageScope) {
      return formatReferenceUri(
        { scopeId: targetPageScope, objectId: parsed.reference.objectId },
        parsed.contentDigest
      );
    }
    if (parsed?.reference.scopeId === sourceRawScope) {
      const mapped = transfer.rawPaths.get(parsed.reference.objectId);
      if (mapped) {
        return formatReferenceUri(
          { scopeId: targetRawScope, objectId: mapped },
          parsed.contentDigest
        );
      }
    }
    return reference;
  };

  const files = remintPackagePages({
    pages: content.pageFiles,
    ...ids,
    rewriteReference,
    rawPaths: transfer.rawPaths,
  });
  const validation = validateNotebookCandidate({
    ownerScope: { kind: 'workspace', workspaceId: to.workspaceId },
    pageScopeId: targetPageScope,
    scopeSchemaText,
    registeredSources: transfer.registeredSources,
    resolvedReferences: importedWorkspaceNotebookReferences(files, targetPageScope),
    base: { files: content.baseFiles },
    candidate: { files },
  });
  const credentialPath =
    Object.keys(files).find((path) => pageBytesContainCredentialPattern(files[path]!)) ?? null;
  return {
    installItems: transfer.installItems,
    pointers: transfer.pointers,
    files,
    validation,
    credentialPath,
  };
}
