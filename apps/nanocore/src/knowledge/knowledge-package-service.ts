import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  KnowledgePackageImportResponseSchema,
  OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { type KnowledgeMount, KnowledgeMountsSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  formatReferenceUri,
  KnowledgeBaseIdSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeOwnerScopeSchema,
  parseReferenceUri,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { createPrivateMetadataDirectory } from '@openkit/storage';
import { applyEdits, type Node as JsoncNode, modify, parseTree } from 'jsonc-parser';
import { asOperationError } from '../api-errors.js';
import { prepareAuditEvent } from '../audit-events.js';
import type { CoreModule, CoreServices } from '../composition/core-module.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { creationManagedKnowledgeMount } from '../config/knowledge-base.js';
import { registerAppApiRoute } from '../openapi.js';
import { prepareOperation } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from '../storage/artifacts/file-admission.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerAssertCanonicalDirs,
  fileWorkerDirIsEmpty,
  fileWorkerInstallPackageFiles,
  fileWorkerMeasureFiles,
  fileWorkerReadText,
  fileWorkerReadWorkspaceKnowledgeMounts,
  fileWorkerRemovePackageFiles,
  fileWorkerSyncTree,
  fileWorkerVerifyKnowledgePackageFormat,
  fileWorkerWriteAtomic,
  fileWorkerWriteKnowledgePackageFormat,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  createKnowledgePackageStaging,
  KNOWLEDGE_PACKAGE_LIMITS,
  KNOWLEDGE_PACKAGE_MEDIA_TYPE,
  KnowledgePackageClientError,
  knowledgePackageArchive,
  stageKnowledgePackage,
} from '../storage/knowledge-package/archive.js';
import type {
  KnowledgePackageFile,
  KnowledgePackageManifest,
} from '../storage/knowledge-package/format.js';
import { remintKnowledgeMarkdown } from '../storage/knowledge-package/markdown.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { knowledgeStorageOperations } from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import type { ControlKnowledgeHead } from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  type KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
} from './notebook.js';
import { extractPageSourceRefs } from './notebook-edit.js';
import {
  importedWorkspaceNotebookReferences,
  pageDigest,
  pinnedNotebookPage,
  validateNotebookCandidate,
} from './notebook-validation.js';
import {
  createDefaultScopeKnowledgeSchemaText,
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  stringListFrontmatterField,
  updateOkfFrontmatter,
} from './okf.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';
import {
  checkSourcesLineageVisibility,
  decodeWorkspaceSourcePointers,
  ensureWorkspaceKnowledgeInitialized,
  isSourceLineageReadable,
  loadNotebookForHead,
  mapKnowledgeError,
  readHeadOffMain,
  verifyPublishedGitRevisionAsync,
  withWorkspaceKnowledgeWrite,
  writeImmutableContentFileAsync,
} from './workspace-knowledge-service.js';

function assertManagedRawPath(path: string): void {
  if (
    !path.startsWith('sources/') ||
    path.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))
  ) {
    throw new NotebookError('invalid_request');
  }
}

const FILE_ADMISSION_STATUS = {
  file_too_large: 413,
  invalid_file_size: 400,
  storage_capacity_unavailable: 507,
} as const;

function mapKnowledgePackageError(error: unknown): never {
  if (error instanceof FileAdmissionError) {
    throw new OperationError(error.code, error.message, FILE_ADMISSION_STATUS[error.code], {
      cause: error,
    });
  }
  if (error instanceof KnowledgePackageClientError) {
    throw new OperationError('invalid_request', error.message, 400, { cause: error });
  }
  if (error instanceof NotebookError && error.code === 'review_required') {
    const page = error.diagnostics?.[0];
    throw new OperationError(
      'review_required',
      page
        ? `Knowledge package page ${page} was held back because it contains a credential.`
        : 'Knowledge package import requires human review.',
      409,
      page ? { cause: error, details: { diagnostics: error.diagnostics } } : { cause: error }
    );
  }
  mapKnowledgeError(error);
}

async function readRequiredTextOffMain(path: string, signal?: AbortSignal): Promise<string> {
  const result = await fileWorkerReadText(path, { optional: false, signal });
  if (!result.exists || result.text === null) {
    throw new NotebookError('recovery_required');
  }
  return result.text;
}

function jsoncObjectPropertyValues(node: JsoncNode, key: string): JsoncNode[] {
  if (node.type !== 'object' || !node.children) return [];
  return node.children.flatMap((property) => {
    const children = property.children;
    if (property.type !== 'property' || children?.length !== 2) return [];
    const [keyNode, valueNode] = children;
    if (!keyNode || !valueNode) return [];
    return keyNode.value === key ? [valueNode] : [];
  });
}

function requireUnambiguousPathValue(node: JsoncNode, key: string): JsoncNode | undefined {
  const matches = jsoncObjectPropertyValues(node, key);
  if (matches.length > 1) {
    throw new OperationError(
      'conflict',
      'Knowledge package import requires an unambiguous config/workspace.jsonc workspace.knowledgeMounts declaration.',
      409
    );
  }
  return matches[0];
}

function jsoncValue(node: JsoncNode): unknown {
  if (node.type === 'array') return (node.children ?? []).map(jsoncValue);
  if (node.type === 'object') {
    const value: Record<string, unknown> = {};
    for (const property of node.children ?? []) {
      const children = property.children;
      if (property.type !== 'property' || children?.length !== 2) {
        throw new NotebookError('recovery_required');
      }
      const [keyNode, valueNode] = children;
      if (!keyNode || !valueNode) throw new NotebookError('recovery_required');
      value[keyNode.value] = jsoncValue(valueNode);
    }
    return value;
  }
  return node.value;
}

function requireUnambiguousKnowledgeMounts(source: string): JsoncNode | undefined {
  parseJsoncObject(source, 'config/workspace.jsonc');
  const tree = parseTree(source, [], { allowTrailingComma: true, disallowComments: false });
  if (!tree) throw new NotebookError('recovery_required');
  const workspace = requireUnambiguousPathValue(tree, 'workspace');
  if (!workspace) return undefined;
  return requireUnambiguousPathValue(workspace, 'knowledgeMounts');
}

function matchesExactPrimitiveObject(node: JsoncNode, expected: Record<string, unknown>): boolean {
  if (node.type !== 'object' || !node.children) return false;
  const expectedEntries = new Map(Object.entries(expected));
  if (node.children.length !== expectedEntries.size) return false;
  const seen = new Set<string>();
  for (const property of node.children) {
    const children = property.children;
    if (property.type !== 'property' || children?.length !== 2) return false;
    const [keyNode, valueNode] = children;
    if (!keyNode || !valueNode) return false;
    if (
      typeof keyNode.value !== 'string' ||
      seen.has(keyNode.value) ||
      !expectedEntries.has(keyNode.value) ||
      !['string', 'number', 'boolean', 'null'].includes(valueNode.type) ||
      valueNode.value !== expectedEntries.get(keyNode.value)
    ) {
      return false;
    }
    seen.add(keyNode.value);
  }
  return seen.size === expectedEntries.size;
}

function requireCreationManagedMount(source: string, knowledgeBaseId: string): JsoncNode {
  const mountsNode = requireUnambiguousKnowledgeMounts(source);
  const creationMount = creationManagedKnowledgeMount(knowledgeBaseId);
  const firstMount = mountsNode?.children?.[0];
  const matches =
    mountsNode?.type === 'array' &&
    mountsNode.children?.length === 1 &&
    firstMount !== undefined &&
    matchesExactPrimitiveObject(firstMount, creationMount);
  if (!matches) {
    throw new OperationError(
      'conflict',
      'Knowledge package import requires the target Knowledge Base to retain its creation-owned default managed mount.',
      409
    );
  }
  return mountsNode;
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
  const sourceReferences = stringListFrontmatterField(parsed.document, 'source_refs');
  if (sourceReferences === null) throw new NotebookError('invalid_request');
  const scope = KnowledgeOwnerScopeSchema.safeParse(parsed.document.frontmatter.scope);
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
      ? stringListFrontmatterField(parsed.document, 'subject_refs')
      : null;
  const rewrittenSubjects = subjects === null ? null : input.rewriteReferences(subjects);
  const scopeChanged = input.sourceWorkspaceId !== input.targetWorkspaceId;
  const sourcesChanged = rewritten.some((ref, index) => ref !== sourceReferences[index]);
  const subjectsChanged = subjects?.some((ref, index) => ref !== rewrittenSubjects?.[index]);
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
      parsed.document.reserved || parsed.document.frontmatter.review_state === 'user-authored'
        ? replaced
        : updateOkfFrontmatter({
            path,
            content: replaced,
            updates: { review_state: 'user-authored' },
          });
    reminted.set(path, finalContent);
    active.delete(path);
    return finalContent;
  };
  for (const path of Object.keys(input.pages)) remint(path);
  return Object.fromEntries(reminted);
}

async function remintPackageSourcesAsync(input: {
  readonly sourceFiles: ReadonlyMap<string, string>;
  readonly rawPayloadFiles: ReadonlyMap<string, string>;
  readonly scopeSchemaText: string;
  readonly mounts: readonly {
    readonly name: string;
    readonly backend: string;
    readonly root: string;
    readonly default: boolean;
    readonly knowledgeBaseId: string;
  }[];
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly sourceKnowledgeBaseId: string;
  readonly targetKnowledgeBaseId: string;
  readonly signal?: AbortSignal | undefined;
}) {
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
    const targetContent = updateOkfFrontmatter({
      path: `sources/${id}.md`,
      content,
      updates: {
        scope: targetScope,
        contentRef: targetRef,
        originatingThreadId: null,
        originatingTurnId: null,
        uri: pointer.source.uri,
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
  // Verify all staged original files off the Main thread before touching any Workspace files.
  if (installItems.length > 0) {
    const measured = await fileWorkerMeasureFiles(
      installItems.map((item) => item.sourcePath),
      input.signal
    );
    for (let i = 0; i < installItems.length; i += 1) {
      const item = installItems[i]!;
      const actual = measured[i];
      if (
        !actual ||
        actual.byteLength !== item.expectedByteLength ||
        actual.contentDigest !== item.expectedDigest
      ) {
        throw new NotebookError('invalid_request');
      }
    }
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

async function verifyExportDisclosureOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly expectedHead: ControlKnowledgeHead;
  readonly expectedMounts: readonly KnowledgeMount[];
  readonly pages: Readonly<Record<string, string>>;
  readonly pointers: ReadonlyMap<string, SourcePointer>;
  readonly recheckAdmission?: (() => Promise<void> | void) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  await input.recheckAdmission?.();
  const turnIds = new Set<string>();
  const itemIds = new Set<string>();
  for (const [path, content] of Object.entries(input.pages)) {
    for (const ref of extractPageSourceRefs(path, content)) {
      if (ref.startsWith('turn:')) turnIds.add(ref.slice('turn:'.length));
      else if (ref.startsWith('item:')) itemIds.add(ref.slice('item:'.length));
    }
  }
  const [current, currentMounts] = await Promise.all([
    readHeadOffMain(input.dataRoot, input.workspaceId, input.caller, {
      checkTurnIds: [...turnIds],
      checkItemIds: [...itemIds],
      signal: input.signal,
    }),
    fileWorkerReadWorkspaceKnowledgeMounts(
      { dataRoot: input.dataRoot, workspaceId: input.workspaceId },
      input.signal
    ),
  ]);
  if (
    !current.head ||
    !isDeepStrictEqual(current.head, input.expectedHead) ||
    !isDeepStrictEqual(currentMounts, input.expectedMounts)
  ) {
    throw new NotebookError('conflict');
  }
  for (const turnId of turnIds) {
    const turn = current.turns[turnId];
    if (!turn?.exists || !turn.readable) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Knowledge package access denied.',
        WORKSPACE_ACCESS_DENIED.status
      );
    }
  }
  for (const itemId of itemIds) {
    const item = current.items[itemId];
    if (!item?.exists || !item.readable) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Knowledge package access denied.',
        WORKSPACE_ACCESS_DENIED.status
      );
    }
  }
  if (input.pointers.size > 0) {
    const vis = await checkSourcesLineageVisibility(
      input.dataRoot,
      input.workspaceId,
      input.caller,
      input.pointers.values(),
      input.signal
    );
    for (const pointer of input.pointers.values()) {
      if (!isSourceLineageReadable(pointer, vis.threads, vis.turns)) {
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Knowledge package access denied.',
          WORKSPACE_ACCESS_DENIED.status
        );
      }
    }
  }
}

/**
 * Exports one Workspace's currently authorized Knowledge Base into a verified package directory
 * off the Main thread.
 */
export async function exportKnowledgePackageOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly directory: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly recheckAdmission?: (() => Promise<void> | void) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly manifest: KnowledgePackageManifest;
  readonly revalidateDisclosure: () => Promise<void>;
}> {
  const { dataRoot, workspaceId, caller, directory, fileAdmission, recheckAdmission, signal } =
    input;
  await recheckAdmission?.();
  const readRes = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  let head = readRes.head;
  if (!head) {
    head = await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async (admission) => {
      const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
        access: 'write',
        signal,
      });
      const recheck = await readHeadOffMain(dataRoot, workspaceId, caller, {
        target: writeTarget,
        signal,
      });
      return (
        recheck.head ??
        ensureWorkspaceKnowledgeInitialized(
          dataRoot,
          workspaceId,
          caller,
          recheck.workspaceName,
          signal,
          admission,
          writeTarget
        )
      );
    });
  }
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const knowledgeRoot = join(workspaceRoot, 'knowledge');
  await fileWorkerAssertCanonicalDirs([knowledgeRoot], signal);
  const loaded = await loadNotebookForHead(workspaceRoot, head, signal);
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const mounts = await fileWorkerReadWorkspaceKnowledgeMounts({ dataRoot, workspaceId }, signal);
  const revision = loaded.head.notebookCommit;
  const snapshot = await loaded.notebook.readRevisionAsync(revision);
  const rawPointers = await loaded.notebook.readSourcePointersAsync(revision);
  const pages = snapshot.files;
  const schema = loaded.scopeSchemaText;
  const pointers = await decodeWorkspaceSourcePointers(
    workspaceId,
    loaded.head,
    schema,
    rawPointers
  );

  const revalidateDisclosure = () =>
    verifyExportDisclosureOffMain({
      dataRoot,
      workspaceId,
      caller,
      expectedHead: loaded.head,
      expectedMounts: mounts,
      pages,
      pointers,
      recheckAdmission,
      signal,
    });
  await revalidateDisclosure();

  const metadataBytes =
    Buffer.byteLength(schema) +
    Object.values(pages).reduce((sum, content) => sum + Buffer.byteLength(content), 0) +
    [...pointers.values()].reduce((sum, pointer) => sum + Buffer.byteLength(pointer.content), 0);
  const rawBytes = [...pointers.values()]
    .filter(
      (pointer) =>
        pointer.fields.contentRef.availability === 'available' &&
        mounts.some(
          (mount) => mount.default && mount.name === pointer.fields.contentRef.locator.mount
        )
    )
    .reduce((sum, pointer) => sum + pointer.fields.byteLength, 0);

  const reservation = await fileAdmission.reserveAsync({
    stagingBytes: BigInt(metadataBytes * 2 + rawBytes) + 1_048_576n,
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 65_536n,
  });
  try {
    const inlineFiles: Array<{ readonly path: string; readonly content: string }> = [
      ...Object.entries(pages).map(([path, content]) => ({ path: `pages/${path}`, content })),
      { path: 'schema/scope-schema.yaml', content: schema },
    ];
    const rawFiles: KnowledgePackageFile[] = [];
    const canonicalRawDirs = new Set<string>();
    for (const [id, pointer] of pointers) {
      inlineFiles.push({ path: `sources/${id}.md`, content: pointer.content });
      const ref = pointer.fields.contentRef;
      const mount = mounts.find((candidate) => candidate.name === ref.locator.mount);
      if (!mount) throw new NotebookError('recovery_required');
      if (!mount.default || ref.availability !== 'available') continue;
      if (
        mount.backend !== 'local' ||
        mount.root !== 'raw' ||
        !ref.locator.path.startsWith('sources/')
      ) {
        throw new NotebookError('recovery_required');
      }
      let parent = join(knowledgeRoot, 'raw');
      canonicalRawDirs.add(parent);
      for (const segment of ref.locator.path.split('/').slice(0, -1)) {
        parent = join(parent, segment);
        canonicalRawDirs.add(parent);
      }
      rawFiles.push({
        path: `raw/${ref.locator.path}`,
        sourcePath: join(knowledgeRoot, 'raw', ref.locator.path),
        contentDigest: ref.contentDigest,
        byteLength: pointer.fields.byteLength,
      });
    }
    const manifest = await fileWorkerWriteKnowledgePackageFormat(
      {
        directory,
        limits: KNOWLEDGE_PACKAGE_LIMITS,
        metadata: {
          ownerScope,
          knowledgeBaseId: loaded.head.knowledgeBaseId,
          notebookRevision: revision,
          requiredFeatures: [
            'openkit.knowledge-git-notebook.v1',
            'openkit.knowledge-owner-scope.v1',
          ],
          mounts: mounts.map(({ knowledgeBaseId: _base, ...mount }) => ({
            ...mount,
            root: mount.default ? 'raw/' : mount.root,
          })),
        },
        inlineFiles,
        rawFiles,
        canonicalDirs: [...canonicalRawDirs],
      },
      signal
    );
    reservation.recordWritten(metadataBytes * 2 + rawBytes);
    await revalidateDisclosure();
    return { manifest, revalidateDisclosure };
  } finally {
    reservation.release();
  }
}

async function requireBootstrapSeedOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly head: ControlKnowledgeHead;
  readonly scopeSchemaText: string;
  readonly notebook: KnowledgeNotebook;
  readonly knowledgeRoot: string;
  readonly signal?: AbortSignal | undefined;
}) {
  const history = await input.notebook.historyAsync({
    revision: input.head.notebookCommit,
    limit: 2,
  });
  const seed = await input.notebook.readRevisionAsync(input.head.notebookCommit);
  const rawPointers = await input.notebook.readSourcePointersAsync(input.head.notebookCommit);
  const proposalRows = await getCoreStorageClient(input.dataRoot).read(
    await workspaceTarget(input.dataRoot, input.workspaceId, {
      access: 'read',
      signal: input.signal,
    }),
    knowledgeStorageOperations.ops.proposalListRows,
    { workspaceId: input.workspaceId, caller: input.caller },
    { signal: input.signal }
  );
  const parsedSchema = parseScopeKnowledgeSchema(input.scopeSchemaText);
  const defaultSchema =
    input.scopeSchemaText === DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT ||
    (parsedSchema.ok &&
      parsedSchema.schema.createdAt !== undefined &&
      input.scopeSchemaText ===
        createDefaultScopeKnowledgeSchemaText(parsedSchema.schema.createdAt));
  const emptySeedProducer =
    seed.metadata.producer.kind === 'user' ||
    (seed.metadata.producer.kind === 'system' &&
      seed.metadata.producer.id === 'notebook-initializer');
  const failures: string[] = [];
  if (history.revisions.length !== 1 || seed.parentRevision !== null) {
    failures.push('the Notebook must contain only its initial revision');
  }
  if (!emptySeedProducer) {
    failures.push(
      'the initial revision must be attributed to the creating User or the system notebook initializer'
    );
  }
  if (Object.keys(seed.files).length !== 1 || seed.files['index.md'] !== DEFAULT_NOTEBOOK_INDEX) {
    failures.push('the initial revision must contain only the default empty index page');
  }
  if (Object.keys(rawPointers).length > 0) {
    failures.push('the initial revision must not have Source pointers');
  }
  if (proposalRows.proposals.length > 0) {
    failures.push('the Workspace must not have Knowledge proposals');
  }
  if (!defaultSchema) {
    failures.push('the Workspace must retain its default Knowledge schema');
  }
  const rawDir = join(input.knowledgeRoot, 'raw');
  if (!(await fileWorkerDirIsEmpty(rawDir, input.signal))) {
    failures.push('the Knowledge Base must not contain raw originals');
  }
  if (failures.length > 0) {
    throw new OperationError(
      'conflict',
      `Knowledge package import requires an unchanged empty Notebook seed: ${failures.join('; ')}.`,
      409
    );
  }
  return seed;
}

/**
 * Imports one integrity-verified Knowledge package into a bootstrap-only Workspace Knowledge Base
 * off the Main thread with mandatory idempotency receipt and CAS SQLite head commit.
 */
export async function importKnowledgePackageOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly caller: StorageCaller;
  readonly actor: AdmittedOperationContext['actorRef'];
  readonly directory: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly recheckAdmission?: (() => Promise<void> | void) | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  const {
    dataRoot,
    workspaceId,
    requestId,
    caller,
    actor,
    directory,
    fileAdmission,
    recheckAdmission,
    signal,
  } = input;

  let manifest: KnowledgePackageManifest;
  try {
    manifest = await fileWorkerVerifyKnowledgePackageFormat(
      {
        directory,
        limits: KNOWLEDGE_PACKAGE_LIMITS,
      },
      signal
    );
  } catch (error) {
    if (error instanceof FileWorkerError && error.code === 'invalid_request') {
      // The person gets one fixed sentence for a package that cannot be read; the decoder's own
      // text stays in the operator's log through the cause projection, without package content.
      throw new KnowledgePackageClientError(
        'The package cannot be read. Export it again, or choose another file.',
        { cause: error }
      );
    }
    throw error;
  }
  if (manifest.ownerScope.kind !== 'workspace') {
    throw new NotebookError('invalid_request');
  }
  const sourceWorkspaceId = manifest.ownerScope.workspaceId;
  await recheckAdmission?.();

  const semanticInput: Readonly<Record<string, unknown>> = {
    workspaceId,
    manifestDigest: `sha256:${sha256CanonicalJson(manifest)}`,
  };
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async (admission) => {
    const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
      access: 'write',
      signal,
    });
    const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      writeTarget,
      knowledgeStorageOperations.ops.packageImportCommit,
      {
        workspaceId,
        caller,
        requestId,
        actor,
        semanticInput,
      },
      { signal }
    );
    if (replay) {
      const loadedReplay = await loadNotebookForHead(workspaceRoot, replay.value.head, signal);
      await loadedReplay.notebook
        .syncPublishedRefAsync(replay.value.head.notebookCommit)
        .catch(() => undefined);
      await verifyPublishedGitRevisionAsync(loadedReplay.notebook, replay.value.notebookRevision, {
        requestId,
        inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
        producer: actor,
        authority: {
          kind: 'direct',
          instructionReference: `knowledge.package.import:${requestId}`,
        },
        baseRevision: replay.value.baseRevision,
        sourceReferences: replay.value.sourceReferences,
      });
      return KnowledgePackageImportResponseSchema.parse({
        workspaceId,
        knowledgeBaseId: replay.value.head.knowledgeBaseId,
        notebookRevision: replay.value.notebookRevision,
      });
    }

    const readRes = await readHeadOffMain(dataRoot, workspaceId, caller, {
      target: writeTarget,
      signal,
    });
    const head =
      readRes.head ??
      (await ensureWorkspaceKnowledgeInitialized(
        dataRoot,
        workspaceId,
        caller,
        readRes.workspaceName,
        signal,
        admission,
        writeTarget
      ));
    const knowledgeRoot = join(workspaceRoot, 'knowledge');
    const loaded = await loadNotebookForHead(workspaceRoot, head, signal);
    const knowledgeBaseId = loaded.head.knowledgeBaseId;

    const seed = await requireBootstrapSeedOffMain({
      dataRoot,
      workspaceId,
      caller,
      head: loaded.head,
      scopeSchemaText: loaded.scopeSchemaText,
      notebook: loaded.notebook,
      knowledgeRoot,
      signal,
    });

    const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
    const currentConfig = await readRequiredTextOffMain(configPath, signal);
    const checkedMountNode = requireCreationManagedMount(currentConfig, knowledgeBaseId);

    const textEntries = manifest.contentInventory.filter((entry) => !entry.path.startsWith('raw/'));
    if (
      textEntries.some((entry) => entry.byteLength > 2 * 1024 * 1024) ||
      textEntries.reduce((sum, entry) => sum + entry.byteLength, 0) > 32 * 1024 * 1024
    ) {
      throw new NotebookError('invalid_request');
    }

    const schema = await readRequiredTextOffMain(
      join(directory, 'schema', 'scope-schema.yaml'),
      signal
    );
    if (!parseScopeKnowledgeSchema(schema).ok) throw new NotebookError('invalid_request');

    const pageFiles: Record<string, string> = Object.create(null);
    const sourceFiles = new Map<string, string>();
    const rawPayloadFiles = new Map<string, string>();
    for (const entry of manifest.contentInventory) {
      const fullPath = join(directory, entry.path);
      if (entry.path.startsWith('raw/')) {
        rawPayloadFiles.set(entry.path.slice('raw/'.length), fullPath);
      } else if (entry.path.startsWith('pages/')) {
        if (entry.byteLength > 2 * 1024 * 1024) throw new NotebookError('invalid_request');
        pageFiles[entry.path.slice('pages/'.length)] = await readRequiredTextOffMain(
          fullPath,
          signal
        );
      } else if (entry.path.startsWith('sources/')) {
        if (entry.byteLength > 2 * 1024 * 1024) throw new NotebookError('invalid_request');
        const id = entry.path.slice('sources/'.length, -3);
        if (entry.path !== `sources/${id}.md`) throw new NotebookError('invalid_request');
        sourceFiles.set(id, await readRequiredTextOffMain(fullPath, signal));
      } else if (entry.path !== 'schema/scope-schema.yaml') {
        throw new NotebookError('invalid_request');
      }
    }

    const transfer = await remintPackageSourcesAsync({
      sourceFiles,
      rawPayloadFiles,
      scopeSchemaText: schema,
      mounts: manifest.mounts.map((mount) => ({
        ...mount,
        root: mount.default ? 'raw' : mount.root,
        knowledgeBaseId: manifest.knowledgeBaseId,
      })),
      sourceWorkspaceId,
      targetWorkspaceId: workspaceId,
      sourceKnowledgeBaseId: manifest.knowledgeBaseId,
      targetKnowledgeBaseId: knowledgeBaseId,
      signal,
    });

    const replacements = new Map([...transfer.sourcePins, ...transfer.references]);
    const sourcePageScope = `page/workspace/${sourceWorkspaceId}/${manifest.knowledgeBaseId}`;
    const targetPageScope = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
    const sourceRawScope = `raw/workspace/${sourceWorkspaceId}/${manifest.knowledgeBaseId}`;
    const targetRawScope = `raw/workspace/${workspaceId}/${knowledgeBaseId}`;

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

    const finalFiles = remintPackagePages({
      pages: pageFiles,
      sourceWorkspaceId,
      targetWorkspaceId: workspaceId,
      sourceKnowledgeBaseId: manifest.knowledgeBaseId,
      targetKnowledgeBaseId: knowledgeBaseId,
      rewriteReference,
      rawPaths: transfer.rawPaths,
    });

    const validation = validateNotebookCandidate({
      ownerScope: { kind: 'workspace', workspaceId },
      pageScopeId: targetPageScope,
      scopeSchemaText: schema,
      registeredSources: transfer.registeredSources,
      resolvedReferences: importedWorkspaceNotebookReferences(finalFiles, targetPageScope),
      base: seed,
      candidate: { files: finalFiles },
    });
    if (validation.errors.length > 0) {
      throw new NotebookError(
        'invalid_request',
        undefined,
        validation.errors.map(({ code }) => code)
      );
    }
    for (const [path, text] of Object.entries(finalFiles)) {
      if (pageBytesContainCredentialPattern(text))
        throw new NotebookError('review_required', undefined, [path]);
    }

    const replacementMounts = manifest.mounts.map((mount) => ({
      ...mount,
      root: mount.default ? 'raw' : mount.root,
      knowledgeBaseId,
    }));
    const mountEdits = modify(currentConfig, ['workspace', 'knowledgeMounts'], replacementMounts, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    });
    const mountEdit = mountEdits[0];
    if (
      mountEdits.length !== 1 ||
      !mountEdit ||
      mountEdit.offset !== checkedMountNode.offset ||
      mountEdit.length !== checkedMountNode.length
    ) {
      throw new NotebookError('recovery_required');
    }
    const nextConfig = applyEdits(currentConfig, mountEdits);
    const rewrittenMountsNode = requireUnambiguousKnowledgeMounts(nextConfig);
    if (
      !rewrittenMountsNode ||
      !isDeepStrictEqual(jsoncValue(rewrittenMountsNode), replacementMounts)
    ) {
      throw new NotebookError('recovery_required');
    }
    parseJsoncObject(nextConfig);

    const schemaProjectionPath = join(knowledgeRoot, 'schema', 'scope-schema.yaml');
    const existingSchemaProjection = await fileWorkerReadText(schemaProjectionPath, {
      optional: true,
      signal,
    });
    const oldSchemaProjection = existingSchemaProjection.exists
      ? (existingSchemaProjection.text ?? loaded.scopeSchemaText)
      : loaded.scopeSchemaText;
    const copied: string[] = [];
    const createdDirectories: string[] = [];
    let schemaProjectionWritten = false;
    let configWritten = false;
    let commitSubmitted = false;

    const publicationBytes = manifest.contentInventory.reduce(
      (sum, entry) => sum + entry.byteLength,
      0
    );
    const reservation = await fileAdmission.reserveAsync({
      stagingBytes: 0n,
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: BigInt(publicationBytes) + 1_048_576n,
    });
    try {
      await recheckAdmission?.();
      signal?.throwIfAborted();
      if (transfer.installItems.length > 0) {
        const installed = await fileWorkerInstallPackageFiles({
          workspaceRoot,
          files: transfer.installItems,
        });
        copied.push(...installed.copied);
        createdDirectories.push(...installed.createdDirectories);
        if (installed.totalBytesWritten > 0) {
          reservation.recordWritten(installed.totalBytesWritten);
        }
        if (!installed.ok) {
          throw new NotebookError(
            installed.code === 'invalid_request' ? 'invalid_request' : 'recovery_required'
          );
        }
        signal?.throwIfAborted();
      }
      const nextSchemaContent = await writeImmutableContentFileAsync(
        workspaceRoot,
        knowledgeBaseId,
        workspaceId,
        Buffer.from(schema, 'utf8'),
        'text/yaml',
        signal
      );
      schemaProjectionWritten = true;
      await fileWorkerWriteAtomic(schemaProjectionPath, schema, { signal });
      configWritten = true;
      await fileWorkerWriteAtomic(configPath, nextConfig, { signal });

      const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
      const authority: NotebookCommitMetadata['authority'] = {
        kind: 'direct',
        instructionReference: `knowledge.package.import:${requestId}`,
      };
      // Imported packages carry no trusted source context proving clear ancestry (docs/core/knowledge.md:181).
      const metadata: NotebookCommitMetadata = {
        summary: 'Import Knowledge package',
        changeRequest: { requestId, inputDigest },
        producer: actor,
        authority,
        sourceReferences: [...validation.sourceReferences],
        externallyInfluenced: true,
      };
      const changes: Record<string, string | null> = Object.create(null);
      for (const path of Object.keys(seed.files)) {
        if (!(path in finalFiles)) changes[path] = null;
      }
      for (const [path, content] of Object.entries(finalFiles)) {
        changes[path] = content;
      }

      const candidateRevision = await loaded.notebook.prepareAsync({
        baseRevision: seed.revision,
        changes,
        metadata,
        sourcePointers: transfer.pointers,
      });
      await loaded.notebook.verifyCandidateForPublishAsync({
        baseRevision: seed.revision,
        candidateRevision,
      });
      await fileWorkerSyncTree(join(knowledgeRoot, 'notebook.git'), signal);

      const nextHead: ControlKnowledgeHead = {
        workspaceId,
        knowledgeBaseId,
        notebookCommit: candidateRevision,
        schemaContent: nextSchemaContent,
      };
      const evidence: KnowledgeNotebookAdmission = {
        ownerScope: { kind: 'workspace', workspaceId },
        requestId,
        inputDigest,
        baseRevision: seed.revision,
        candidateRevision,
        producer: actor,
        authority,
        sourceReferences: [...validation.sourceReferences],
      };
      const audits = ['knowledge.notebook.admit', 'knowledge.package.import'].map((action) =>
        prepareAuditEvent({
          workspaceId,
          requestId,
          actor,
          category: 'knowledge',
          action,
          outcome: 'succeeded',
          resource: `knowledge-notebook:${candidateRevision}`,
          notebookAdmission: evidence,
          summary: 'Knowledge package import publication evidence retained.',
        })
      );

      await recheckAdmission?.();
      await reservation.assertAvailableAsync();
      signal?.throwIfAborted();
      commitSubmitted = true;
      const committed = await getCoreStorageClient(dataRoot).write(
        writeTarget,
        knowledgeStorageOperations.ops.packageImportCommit,
        {
          workspaceId,
          caller,
          requestId,
          actor,
          committedRevision: candidateRevision,
          expectedHead: loaded.head,
          nextHead,
          semanticInput,
          audits,
        },
        { signal }
      );
      await loaded.notebook
        .syncPublishedRefAsync(committed.value.head.notebookCommit)
        .catch(() => undefined);

      return KnowledgePackageImportResponseSchema.parse({
        workspaceId,
        knowledgeBaseId,
        notebookRevision: committed.value.notebookRevision,
      });
    } catch (error) {
      // Distinguish known pre-submission failures from post-submission commits; never pass the
      // caller's cancelled signal to inspection or compensation cleanup.
      if (commitSubmitted) {
        let headUnchanged = false;
        try {
          const after = await readHeadOffMain(dataRoot, workspaceId, caller, {
            target: writeTarget,
            signal: AbortSignal.timeout(5_000),
          });
          headUnchanged = after.head !== null && isDeepStrictEqual(after.head, loaded.head);
        } catch {
          headUnchanged = false;
        }
        if (!headUnchanged) {
          throw new NotebookError('recovery_required', undefined, undefined, undefined, {
            cause: error,
          });
        }
      }
      const cleanupSignal = AbortSignal.timeout(5_000);
      try {
        if (configWritten) {
          await fileWorkerWriteAtomic(configPath, currentConfig, { signal: cleanupSignal });
        }
        if (schemaProjectionWritten) {
          await fileWorkerWriteAtomic(schemaProjectionPath, oldSchemaProjection, {
            signal: cleanupSignal,
          });
        }
        if (copied.length > 0 || createdDirectories.length > 0) {
          await fileWorkerRemovePackageFiles({ copied, createdDirectories }, cleanupSignal);
        }
      } catch (cleanupError) {
        throw new NotebookError('recovery_required', undefined, undefined, undefined, {
          cause: cleanupError,
        });
      }
      throw error;
    } finally {
      reservation.release();
    }
  });
}

/**
 * Registers the streaming Knowledge package routes (`knowledge.package.export`, `knowledge.package.import`)
 * on the unified admission and off-Main storage path.
 */
export function registerKnowledgePackageRoutesOffMain(
  app: Parameters<NonNullable<CoreModule['routes']>>[0],
  services: Pick<CoreServices, 'admission' | 'dataRoot' | 'fileAdmission'>
): void {
  const { admission, dataRoot, fileAdmission } = services;
  for (const id of ['knowledge.package.export', 'knowledge.package.import'] as const) {
    registerAppApiRoute(app, id, async (c) => {
      c.header('Cache-Control', 'no-store');
      let staging: Awaited<ReturnType<typeof createKnowledgePackageStaging>> | undefined;
      try {
        const definition = OPERATION_DEFINITIONS[id];
        if (Buffer.byteLength(new URL(c.req.url).search) > 8192) {
          throw new OperationError(
            'invalid_request',
            'Knowledge package metadata is too large.',
            400
          );
        }
        const rawInput = {
          ...c.req.query(),
          ...(id === 'knowledge.package.import'
            ? { requestId: c.req.header('x-openkit-request-id') }
            : {}),
        };
        const call = await prepareOperation(admission, definition, rawInput, {
          kind: 'public',
          actor: c.get('actor'),
          signal: c.req.raw.signal,
        });
        return await call.run(async ({ input, context }) => {
          if (context.kind !== 'public') {
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          }
          publicOperationActor(context);
          staging = await createKnowledgePackageStaging(dataRoot);
          const directory = join(staging.root, 'package');

          if (id === 'knowledge.package.import') {
            const parsed =
              OPERATION_DEFINITIONS['knowledge.package.import'].inputSchema.parse(input);
            await createPrivateMetadataDirectory(directory);
            await stageKnowledgePackage(c.req.raw, directory, fileAdmission);
            const result = await importKnowledgePackageOffMain({
              dataRoot,
              workspaceId: parsed.workspaceId,
              requestId: parsed.requestId,
              caller: context.caller,
              actor: context.actorRef,
              directory,
              fileAdmission,
              recheckAdmission: context.recheckAdmission,
              signal: context.signal,
            });
            return c.json(KnowledgePackageImportResponseSchema.parse(result));
          }

          const parsed = OPERATION_DEFINITIONS['knowledge.package.export'].inputSchema.parse(input);
          const captured = await exportKnowledgePackageOffMain({
            dataRoot,
            workspaceId: parsed.workspaceId,
            caller: context.caller,
            directory,
            fileAdmission,
            recheckAdmission: context.recheckAdmission,
            signal: context.signal,
          });
          const archive = knowledgePackageArchive(directory, captured.manifest);
          const ownedStaging = staging;
          const body = Readable.from(
            (async function* () {
              try {
                for await (const chunk of archive) {
                  await captured.revalidateDisclosure();
                  yield chunk;
                }
              } finally {
                archive.destroy();
                await ownedStaging.remove();
              }
            })(),
            { objectMode: false, highWaterMark: 65_536 }
          );
          body.once('close', () => {
            archive.destroy();
            void ownedStaging.remove();
          });
          staging = undefined;
          return new Response(Readable.toWeb(body) as ReadableStream, {
            headers: {
              'content-type': KNOWLEDGE_PACKAGE_MEDIA_TYPE,
              'cache-control': 'no-store',
              'content-disposition': 'attachment; filename="knowledge.openkit.tar"',
            },
          });
        });
      } catch (error) {
        try {
          mapKnowledgePackageError(error);
        } catch (mapped) {
          return asOperationError(mapped, projectOperationError(mapped), c.get('actor'));
        }
      } finally {
        await staging?.remove();
      }
    });
  }
}
