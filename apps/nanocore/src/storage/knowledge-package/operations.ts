import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { formatReferenceUri, parseReferenceUri } from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  createPrivateMetadataDirectory,
  installKnowledgePackageFilesSync,
  readCanonicalTextFile,
  removeKnowledgePackageFilesSync,
  writePrivateMetadataText,
} from '@openkit/storage';
import { applyEdits, type Node as JsoncNode, modify, parseTree } from 'jsonc-parser';
import { parseJsoncObject } from '../../config/jsonc.js';
import {
  creationManagedKnowledgeMount,
  readDefaultKnowledgeBaseId,
  readKnowledgeMounts,
} from '../../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../../config/runtime-config.js';
import { findWorkspaceConfig } from '../../config/workspace-config-lookup.js';
import { DEFAULT_NOTEBOOK_INDEX, NotebookError } from '../../knowledge/notebook.js';
import { publishWorkspaceNotebook } from '../../knowledge/notebook-publication.js';
import {
  importedWorkspaceNotebookReferences,
  validateNotebookCandidate,
} from '../../knowledge/notebook-validation.js';
import {
  assertPortableWorkspaceNotebookDisclosure,
  assertPortableWorkspaceNotebookDisclosureWithReader,
  remintPortableWorkspaceNotebookPages,
} from '../../knowledge/notebook-workspace-portability.js';
import {
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from '../../knowledge/notebook-workspace-selection.js';
import {
  createDefaultScopeKnowledgeSchemaText,
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  updateOkfFrontmatter,
} from '../../knowledge/okf.js';
import { readSourcePointers } from '../../knowledge/source-pointers.js';
import { importWorkspaceSources } from '../../knowledge/source-workspace-portability.js';
import type { FsStore } from '../../lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../../operation-error.js';
import {
  type KnowledgeRetrievalAccess,
  knowledgeSourceAudienceReadable,
  knowledgeSourceLineageReadable,
} from '../../retrieval-knowledge-adapter.js';
import type { InflightIdempotentCommand } from '../../runtime/idempotent-command.js';
import type { FileStorageAdmission } from '../artifacts/file-admission.js';
import { withCanonicalFileWriteAdmission, writeFileAtomic } from '../canonical-write-capacity.js';
import type { WorkspaceDb } from '../db.js';

import { KNOWLEDGE_PACKAGE_LIMITS } from './archive.js';
import {
  type KnowledgePackageFile,
  type KnowledgePackageManifest,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from './format.js';
import { remintKnowledgeMarkdown } from './markdown.js';

/** SHA-256 names original UTF-8 bytes, not Git objects or current page labels. */
function digest(bytes: string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Captures exact current pages, schema, Source pointers and available managed originals under native admission. */
export async function exportKnowledgePackage(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly access: KnowledgeRetrievalAccess;
  readonly workspaceDb: WorkspaceDb;
  readonly directory: string;
  readonly revalidate: () => void;
  readonly fileAdmission: FileStorageAdmission;
}): Promise<{
  manifest: KnowledgePackageManifest;
  revalidateDisclosure: () => void;
}> {
  input.revalidate();
  if (
    input.workspaceDb.workspaceId !== input.workspaceId ||
    resolve(input.workspaceDb.dataRoot) !== resolve(input.dataRoot)
  )
    throw new NotebookError('recovery_required');
  const ownerScope = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const owner = { dataRoot: input.dataRoot, ownerScope };
  const scope = { dataRoot: input.dataRoot, scope: ownerScope };
  const workspaceRoot = join(input.dataRoot, 'workspaces', input.workspaceId);
  const root = join(workspaceRoot, 'knowledge');
  assertCanonicalDirectory(root);
  const knowledgeBaseId = readDefaultKnowledgeBaseId(scope);
  const mounts = readKnowledgeMounts(scope);
  const selection = readWorkspaceNotebookSelection({
    workspaceDb: input.workspaceDb,
    workspaceRoot,
    knowledgeBaseId,
  });
  const revision = selection.head.notebookCommit;
  const pages = selection.notebook.readRevision(revision).files;
  const schema = selection.scopeSchemaText;
  const pointers = readSourcePointers(owner, revision, selection);
  const checkAdmission = () => {
    input.revalidate();
    const current = readWorkspaceNotebookSelection({
      workspaceDb: input.workspaceDb,
      workspaceRoot,
      knowledgeBaseId,
    });
    if (
      !isDeepStrictEqual(current.head, selection.head) ||
      current.scopeSchemaText !== schema ||
      !isDeepStrictEqual(readKnowledgeMounts(scope), mounts)
    )
      throw new NotebookError('conflict');
  };
  let exportDisclosureHandoff:
    | Awaited<ReturnType<typeof assertPortableWorkspaceNotebookDisclosureWithReader>>
    | undefined;
  const check = () => {
    checkAdmission();
    assertPortableWorkspaceNotebookDisclosure({
      dataRoot: input.dataRoot,
      workspaceId: input.workspaceId,
      notebookRevision: revision,
      pages: new Map(
        Object.entries(pages).map(([path, content]) => [`knowledge/pages/${path}`, content])
      ),
      access: input.access,
      readNativeBackendHandoff: exportDisclosureHandoff,
    });
    for (const [id] of pointers)
      if (
        !knowledgeSourceAudienceReadable(
          { workspaceId: input.workspaceId, access: input.access },
          id
        )
      )
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Knowledge package access denied.',
          WORKSPACE_ACCESS_DENIED.status
        );
  };
  const checkAsync = async () => {
    checkAdmission();
    exportDisclosureHandoff = await assertPortableWorkspaceNotebookDisclosureWithReader({
      dataRoot: input.dataRoot,
      workspaceId: input.workspaceId,
      notebookRevision: revision,
      pages: new Map(
        Object.entries(pages).map(([path, content]) => [`knowledge/pages/${path}`, content])
      ),
      access: input.access,
    });
    for (const [id] of pointers)
      if (
        !knowledgeSourceAudienceReadable(
          { workspaceId: input.workspaceId, access: input.access },
          id
        )
      )
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Knowledge package access denied.',
          WORKSPACE_ACCESS_DENIED.status
        );
  };
  await checkAsync();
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
  const reservation = input.fileAdmission.reserve({
    stagingBytes: BigInt(metadataBytes * 2 + rawBytes) + 1_048_576n,
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 65_536n,
  });
  try {
    const metadataDirectory = `${input.directory}-metadata`;
    await createPrivateMetadataDirectory(metadataDirectory);
    const files: KnowledgePackageFile[] = [];
    const capture = async (path: string, content: string) => {
      const sourcePath = join(metadataDirectory, path);
      await writePrivateMetadataText(sourcePath, content);
      files.push({
        path,
        sourcePath,
        contentDigest: digest(content),
        byteLength: Buffer.byteLength(content),
      });
    };
    for (const [path, content] of Object.entries(pages)) await capture(`pages/${path}`, content);
    await capture('schema/scope-schema.yaml', schema);
    for (const [id, pointer] of pointers) {
      await capture(`sources/${id}.md`, pointer.content);
      const ref = pointer.fields.contentRef;
      const mount = mounts.find((candidate) => candidate.name === ref.locator.mount);
      if (!mount) throw new NotebookError('recovery_required');
      if (!mount.default || ref.availability !== 'available') continue;
      if (
        mount.backend !== 'local' ||
        mount.root !== 'raw' ||
        !ref.locator.path.startsWith('sources/')
      )
        throw new NotebookError('recovery_required');
      let parent = join(root, 'raw');
      assertCanonicalDirectory(parent);
      for (const segment of ref.locator.path.split('/').slice(0, -1)) {
        parent = join(parent, segment);
        assertCanonicalDirectory(parent);
      }
      files.push({
        path: `raw/${ref.locator.path}`,
        sourcePath: join(root, 'raw', ref.locator.path),
        contentDigest: ref.contentDigest,
        byteLength: pointer.fields.byteLength,
      });
    }
    const manifest = await writeKnowledgePackageFormat({
      directory: input.directory,
      limits: KNOWLEDGE_PACKAGE_LIMITS,
      files,
      metadata: {
        ownerScope,
        knowledgeBaseId,
        notebookRevision: revision,
        requiredFeatures: ['openkit.knowledge-git-notebook.v1', 'openkit.knowledge-owner-scope.v1'],
        mounts: mounts.map(({ knowledgeBaseId: _base, ...mount }) => ({
          ...mount,
          root: mount.default ? 'raw/' : mount.root,
        })),
      },
    });
    reservation.recordWritten(metadataBytes * 2 + rawBytes);
    await checkAsync();
    return {
      manifest,
      revalidateDisclosure: () => {
        checkAdmission();
        for (const pointer of pointers.values())
          if (
            !knowledgeSourceLineageReadable(
              { workspaceId: input.workspaceId, access: input.access },
              pointer.source
            )
          )
            throw new OperationError(
              'workspace_access_denied',
              'Knowledge package access denied.',
              403
            );
        check();
      },
    };
  } finally {
    reservation.release();
  }
}

/** Requires a genuinely fresh seed, including retained history and Proposal state, before target preparation. */
function requireBootstrapOnly(input: {
  readonly selection: WorkspaceNotebookSelection;
  readonly root: string;
  readonly store: FsStore;
  readonly workspaceId: string;
}) {
  const graph = input.selection.notebook.validateRetainedGraph();
  const seed = input.selection.notebook.readRevision(graph.publishedRevision);
  const schemaText = input.selection.scopeSchemaText;
  const parsedSchema = parseScopeKnowledgeSchema(schemaText);
  const defaultSchema =
    schemaText === DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT ||
    (parsedSchema.ok &&
      parsedSchema.schema.createdAt !== undefined &&
      schemaText === createDefaultScopeKnowledgeSchemaText(parsedSchema.schema.createdAt));
  const emptySeedProducer =
    seed.metadata.producer.kind === 'user' ||
    (seed.metadata.producer.kind === 'system' &&
      seed.metadata.producer.id === 'notebook-initializer');
  const failures: string[] = [];
  if (graph.revisions.length !== 1 || seed.parentRevision !== null)
    failures.push('the Notebook must contain only its initial revision');
  if (!emptySeedProducer)
    failures.push(
      'the initial revision must be attributed to the creating User or the system notebook initializer'
    );
  if (Object.keys(seed.files).length !== 1 || seed.files['index.md'] !== DEFAULT_NOTEBOOK_INDEX)
    failures.push('the initial revision must contain only the default empty index page');
  if (Object.keys(input.selection.notebook.readSourcePointers(seed.revision)).length)
    failures.push('the initial revision must not have Source pointers');
  if (input.store.listKnowledgeProposals(input.workspaceId).length)
    failures.push('the Workspace must not have Knowledge proposals');
  if (!defaultSchema) failures.push('the Workspace must retain its default Knowledge schema');
  if (existsSync(join(input.root, 'raw')) && readdirSync(join(input.root, 'raw')).length)
    failures.push('the Knowledge Base must not contain raw originals');
  if (failures.length)
    throw new OperationError(
      'conflict',
      `Knowledge package import requires an unchanged empty Notebook seed: ${failures.join('; ')}.`,
      409
    );
  return seed;
}

/** Returns object values for one key without collapsing duplicate declarations. */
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

/** Requires one declaration at every segment of the workspace mount path. */
function requireUnambiguousPathValue(node: JsoncNode, key: string): JsoncNode | undefined {
  const matches = jsoncObjectPropertyValues(node, key);
  if (matches.length > 1)
    throw new OperationError(
      'conflict',
      'Knowledge package import requires an unambiguous config/workspace.jsonc workspace.knowledgeMounts declaration.',
      409
    );
  return matches[0];
}

/** Converts one JSONC node after its path has been proved unambiguous. */
function jsoncValue(node: JsoncNode): unknown {
  if (node.type === 'array') return (node.children ?? []).map(jsoncValue);
  if (node.type === 'object') {
    const value: Record<string, unknown> = {};
    for (const property of node.children ?? []) {
      const children = property.children;
      if (property.type !== 'property' || children?.length !== 2)
        throw new NotebookError('recovery_required');
      const [keyNode, valueNode] = children;
      if (!keyNode || !valueNode) throw new NotebookError('recovery_required');
      value[keyNode.value] = jsoncValue(valueNode);
    }
    return value;
  }
  return node.value;
}

/** Finds the sole workspace Knowledge mount declaration, or undefined when absent. */
function requireUnambiguousKnowledgeMounts(source: string): JsoncNode | undefined {
  parseJsoncObject(source, 'config/workspace.jsonc');
  const tree = parseTree(source, [], { allowTrailingComma: true, disallowComments: false });
  if (!tree) throw new NotebookError('recovery_required');
  const workspace = requireUnambiguousPathValue(tree, 'workspace');
  if (!workspace) return undefined;
  return requireUnambiguousPathValue(workspace, 'knowledgeMounts');
}

/** Compares a JSONC object with an expected closed primitive shape, including duplicate keys as differences. */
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
    )
      return false;
    seen.add(keyNode.value);
  }
  return seen.size === expectedEntries.size;
}

/** Requires the exact mount declaration written by fresh Workspace creation and returns its JSONC node. */
function requireCreationManagedMount(source: string, knowledgeBaseId: string): JsoncNode {
  const mountsNode = requireUnambiguousKnowledgeMounts(source);
  const creationMount = creationManagedKnowledgeMount(knowledgeBaseId);
  const firstMount = mountsNode?.children?.[0];
  const matches =
    mountsNode?.type === 'array' &&
    mountsNode.children?.length === 1 &&
    firstMount !== undefined &&
    matchesExactPrimitiveObject(firstMount, creationMount);
  if (!matches)
    throw new OperationError(
      'conflict',
      'Knowledge package import requires the target Knowledge Base to retain its creation-owned default managed mount.',
      409
    );
  return mountsNode;
}

/** Imports one integrity-verified package through the existing remint, validation, Git/Audit and command owners. */
export async function importKnowledgePackage(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly actorId: string;
  readonly access: KnowledgeRetrievalAccess;
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
  readonly directory: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly revalidate: () => void;
}) {
  const manifest = await verifyKnowledgePackageFormat({
    directory: input.directory,
    limits: KNOWLEDGE_PACKAGE_LIMITS,
  });
  if (manifest.ownerScope.kind !== 'workspace') throw new NotebookError('invalid_request');
  input.revalidate();
  if (
    input.workspaceDb.workspaceId !== input.workspaceId ||
    resolve(input.workspaceDb.dataRoot) !== resolve(input.dataRoot)
  )
    throw new NotebookError('recovery_required');
  const workspaceRoot = join(input.dataRoot, 'workspaces', input.workspaceId);
  const root = join(workspaceRoot, 'knowledge');
  const scope = {
    dataRoot: input.dataRoot,
    scope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
  };
  const knowledgeBaseId = readDefaultKnowledgeBaseId(scope);
  const selection = readWorkspaceNotebookSelection({
    workspaceDb: input.workspaceDb,
    workspaceRoot,
    knowledgeBaseId,
  });
  const notebook = selection.notebook;
  const commandInput = { workspaceId: input.workspaceId, requestId: input.requestId, manifest };
  const receipt = input.store.getCommandRequest(
    'knowledge.package.import',
    input.requestId,
    { workspaceId: input.workspaceId, actorId: input.actorId },
    input.workspaceDb
  );
  if (receipt) {
    const retained = notebook.readRevision(receipt.response.id);
    if (!retained.parentRevision) throw new NotebookError('recovery_required');
    const pageScopeId = `page/workspace/${input.workspaceId}/${knowledgeBaseId}`;
    let importDisclosureHandoff:
      | Awaited<ReturnType<typeof assertPortableWorkspaceNotebookDisclosureWithReader>>
      | undefined;
    const buildImportAdmission = (current: ReturnType<typeof readWorkspaceNotebookSelection>) => ({
      pageScopeId,
      scopeSchemaText: current.scopeSchemaText,
      reviewRequiredPageIds: [],
      registeredSources: new Map(
        input.store
          .listKnowledgeSources(input.workspaceId)
          .map((source) => [source.id, source.contentDigest])
      ),
      resolvedReferences: importedWorkspaceNotebookReferences(retained.files, pageScopeId),
    });
    const result = await publishWorkspaceNotebook(
      {
        store: input.store,
        workspaceDb: input.workspaceDb,
        notebook,
        producer: { kind: 'user', id: input.actorId },
        inflightCommands: input.inflightCommands,
        command: { name: 'knowledge.package.import', input: commandInput },
        sourcePointers: notebook.readSourcePointers(retained.revision),
        revalidate: () => {
          input.revalidate();
          const current = readWorkspaceNotebookSelection({
            workspaceDb: input.workspaceDb,
            workspaceRoot,
            knowledgeBaseId,
          });
          assertPortableWorkspaceNotebookDisclosure({
            dataRoot: input.dataRoot,
            workspaceId: input.workspaceId,
            notebookRevision: retained.revision,
            pages: new Map(
              Object.entries(retained.files).map(([path, content]) => [
                `knowledge/pages/${path}`,
                content,
              ])
            ),
            access: input.access,
            readNativeBackendHandoff: importDisclosureHandoff,
          });
          return buildImportAdmission(current);
        },
        revalidateAsync: async () => {
          input.revalidate();
          const current = readWorkspaceNotebookSelection({
            workspaceDb: input.workspaceDb,
            workspaceRoot,
            knowledgeBaseId,
          });
          importDisclosureHandoff = await assertPortableWorkspaceNotebookDisclosureWithReader({
            dataRoot: input.dataRoot,
            workspaceId: input.workspaceId,
            notebookRevision: retained.revision,
            pages: new Map(
              Object.entries(retained.files).map(([path, content]) => [
                `knowledge/pages/${path}`,
                content,
              ])
            ),
            access: input.access,
          });
          return buildImportAdmission(current);
        },
        clearPreparedRevalidate: () => {
          importDisclosureHandoff = undefined;
        },
      },
      {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        baseRevision: retained.parentRevision,
        summary: 'Import Knowledge package',
        changes: Object.entries(retained.files).map(([path, content]) => ({ path, content })),
      }
    );
    return {
      workspaceId: input.workspaceId,
      knowledgeBaseId,
      notebookRevision: result.notebookRevision,
    };
  }
  const seed = requireBootstrapOnly({ ...input, root, selection });
  const configPath = join(
    input.dataRoot,
    'workspaces',
    input.workspaceId,
    'config',
    'workspace.jsonc'
  );
  requireCreationManagedMount(readCanonicalTextFile(configPath), knowledgeBaseId);
  const textEntries = manifest.contentInventory.filter((entry) => !entry.path.startsWith('raw/'));
  if (
    textEntries.some((entry) => entry.byteLength > 2 * 1024 * 1024) ||
    textEntries.reduce((sum, entry) => sum + entry.byteLength, 0) > 32 * 1024 * 1024
  )
    throw new NotebookError('invalid_request');
  const schema = readCanonicalTextFile(join(input.directory, 'schema', 'scope-schema.yaml'));
  if (!parseScopeKnowledgeSchema(schema).ok) throw new NotebookError('invalid_request');
  const files = new Map<string, string>();
  const payloadFiles = new Map<string, string>();
  for (const entry of manifest.contentInventory) {
    const path = join(input.directory, entry.path);
    if (entry.path.startsWith('raw/'))
      payloadFiles.set(`workspace-files/knowledge/${entry.path}`, path);
    else if (entry.path.startsWith('pages/') || entry.path.startsWith('sources/')) {
      if (entry.byteLength > 2 * 1024 * 1024) throw new NotebookError('invalid_request');
      files.set(`workspace-files/knowledge/${entry.path}`, readCanonicalTextFile(path));
    } else if (entry.path !== 'schema/scope-schema.yaml')
      throw new NotebookError('invalid_request');
  }
  const transfer = importWorkspaceSources({
    files,
    payloadFiles,
    scopeSchemaText: schema,
    mounts: manifest.mounts.map((mount) => ({
      ...mount,
      root: mount.default ? 'raw' : mount.root,
      knowledgeBaseId: manifest.knowledgeBaseId,
    })),
    sourceWorkspaceId: manifest.ownerScope.workspaceId,
    targetWorkspaceId: input.workspaceId,
    sourceKnowledgeBaseId: manifest.knowledgeBaseId,
    targetKnowledgeBaseId: knowledgeBaseId,
    threadIds: new Map(),
    turnIds: new Map(),
    rewriteUri: (uri) => uri,
  });
  const sourcePins = new Map(
    transfer.originalSources.flatMap((source) => {
      const target = transfer.sourceIds.get(source.id)!;
      return [
        [`source:${source.id}`, `source:${target}`],
        [`source:${source.id}@${source.contentDigest}`, `source:${target}@${source.contentDigest}`],
      ];
    })
  );
  const rawPaths = new Map(
    [...transfer.references].map(([source, target]) => [
      parseReferenceUri(source)!.reference.objectId,
      parseReferenceUri(target)!.reference.objectId,
    ])
  );
  const replacements = new Map([...sourcePins, ...transfer.references]);
  const rewrite = (reference: string): string => {
    const exact = replacements.get(reference);
    if (exact) return exact;
    const parsed = parseReferenceUri(reference);
    if (
      parsed?.reference.scopeId ===
      `page/workspace/${manifest.ownerScope.kind === 'workspace' ? manifest.ownerScope.workspaceId : ''}/${manifest.knowledgeBaseId}`
    )
      return formatReferenceUri(
        {
          scopeId: `page/workspace/${input.workspaceId}/${knowledgeBaseId}`,
          objectId: parsed.reference.objectId,
        },
        parsed.contentDigest
      );
    if (
      parsed?.reference.scopeId ===
      `raw/workspace/${manifest.ownerScope.kind === 'workspace' ? manifest.ownerScope.workspaceId : ''}/${manifest.knowledgeBaseId}`
    ) {
      const path = rawPaths.get(parsed.reference.objectId);
      if (path)
        return formatReferenceUri(
          { scopeId: `raw/workspace/${input.workspaceId}/${knowledgeBaseId}`, objectId: path },
          parsed.contentDigest
        );
    }
    return reference;
  };
  const pages = new Map(
    [...files]
      .filter(([path]) => path.startsWith('workspace-files/knowledge/pages/'))
      .map(([path, content]) => [
        `knowledge/pages/${path.slice('workspace-files/knowledge/pages/'.length)}`,
        content,
      ])
  );
  const reminted = remintPortableWorkspaceNotebookPages({
    pages,
    sourceWorkspaceId: manifest.ownerScope.workspaceId,
    targetWorkspaceId: input.workspaceId,
    sourceKnowledgeBaseId: manifest.knowledgeBaseId,
    targetKnowledgeBaseId: knowledgeBaseId,
    rewriteReferences: (refs) => refs.map(rewrite),
    rewritePage: (path, content, rewriteReference) => {
      const parsed = parseOkfDocument({ path, content });
      if (!parsed.ok) throw new NotebookError('invalid_request');
      const body = remintKnowledgeMarkdown(parsed.document.body, (href) => {
        let target = rewriteReference(href);
        if (target === href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('/')) {
          const resolved = posix.normalize(
            posix.join('pages', posix.dirname(path), decodeURI(href))
          );
          const replacement = resolved.startsWith('raw/')
            ? rawPaths.get(resolved.slice(4))
            : undefined;
          if (replacement)
            target = encodeURI(
              posix.relative(posix.join('pages', posix.dirname(path)), `raw/${replacement}`)
            );
        }
        return target;
      });
      // Keep exact authored bytes when no remint or attribution normalization is needed.
      const replaced = content.slice(0, content.length - parsed.document.body.length) + body;
      return parsed.document.reserved ||
        parsed.document.frontmatter.review_state === 'user-authored'
        ? replaced
        : updateOkfFrontmatter({
            path,
            content: replaced,
            updates: { review_state: 'user-authored' },
          });
    },
  });
  const finalFiles = Object.fromEntries(
    [...reminted.pages].map(([path, content]) => [path.slice('knowledge/pages/'.length), content])
  );
  const registeredSources = new Map(
    transfer.sources.map((source) => [source.id, source.contentDigest])
  );
  const facts = () => ({
    pageScopeId: `page/workspace/${input.workspaceId}/${knowledgeBaseId}`,
    scopeSchemaText: schema,
    reviewRequiredPageIds:
      findWorkspaceConfig(input.runtimeConfigManager.current(), input.workspaceId)?.config.workspace
        .knowledgeMaintenance?.reviewRequiredPageIds ?? [],
    registeredSources,
    resolvedReferences: importedWorkspaceNotebookReferences(
      finalFiles,
      `page/workspace/${input.workspaceId}/${knowledgeBaseId}`
    ),
  });
  if (
    validateNotebookCandidate({
      ...facts(),
      ownerScope: scope.scope,
      base: seed,
      candidate: { files: finalFiles },
    }).errors.length
  )
    throw new NotebookError('invalid_request');
  const publicationBytes = manifest.contentInventory.reduce(
    (sum, entry) => sum + entry.byteLength,
    0
  );
  const reservation = input.fileAdmission.reserve({
    stagingBytes: 0n,
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: BigInt(publicationBytes) + 1_048_576n,
  });
  const copied: string[] = [];
  const createdDirectories = new Set<string>();
  const schemaPath = join(root, 'schema', 'scope-schema.yaml');
  const oldSchema = readCanonicalTextFile(schemaPath);
  let oldConfig: string | undefined;
  try {
    input.revalidate();
    const current = readWorkspaceNotebookSelection({
      workspaceDb: input.workspaceDb,
      workspaceRoot,
      knowledgeBaseId,
    });
    if (
      !isDeepStrictEqual(current.head, selection.head) ||
      current.scopeSchemaText !== selection.scopeSchemaText
    )
      throw new NotebookError('conflict');
    requireBootstrapOnly({ ...input, root, selection: current });
    const currentConfig = readCanonicalTextFile(configPath);
    const checkedMountNode = requireCreationManagedMount(currentConfig, knowledgeBaseId);
    oldConfig = currentConfig;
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
    )
      throw new NotebookError('recovery_required');
    const config = applyEdits(currentConfig, mountEdits);
    const rewrittenMountsNode = requireUnambiguousKnowledgeMounts(config);
    if (
      !rewrittenMountsNode ||
      !isDeepStrictEqual(jsoncValue(rewrittenMountsNode), replacementMounts)
    )
      throw new NotebookError('recovery_required');
    parseJsoncObject(config);
    installKnowledgePackageFilesSync(
      workspaceRoot,
      transfer.payloadFiles,
      copied,
      createdDirectories,
      reservation
    );
    transfer.verifyCopies(join(input.dataRoot, 'workspaces', input.workspaceId));
    writeFileAtomic(schemaPath, schema);
    writeFileAtomic(configPath, config);
    const result = await publishWorkspaceNotebook(
      {
        store: input.store,
        workspaceDb: input.workspaceDb,
        notebook,
        producer: { kind: 'user', id: input.actorId },
        inflightCommands: input.inflightCommands,
        command: {
          name: 'knowledge.package.import',
          input: commandInput,
        },
        sourcePointers: transfer.pointers,
        revalidate: () => {
          input.revalidate();
          reservation.assertAvailable();
          return facts();
        },
      },
      {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        baseRevision: seed.revision,
        summary: 'Import Knowledge package',
        changes: Object.entries(finalFiles).map(([path, content]) => ({ path, content })),
      }
    );
    return {
      workspaceId: input.workspaceId,
      knowledgeBaseId,
      notebookRevision: result.notebookRevision,
    };
  } catch (error) {
    // Preserve a published or unknown outcome. Only a proved unchanged seed permits local staging compensation.
    let current: WorkspaceNotebookSelection;
    try {
      current = readWorkspaceNotebookSelection({
        workspaceDb: input.workspaceDb,
        workspaceRoot,
        knowledgeBaseId,
      });
    } catch {
      throw new NotebookError('recovery_required');
    }
    if (
      !isDeepStrictEqual(current.head, selection.head) ||
      current.scopeSchemaText !== selection.scopeSchemaText
    )
      throw new NotebookError('recovery_required');
    if (oldConfig !== undefined) {
      const retainedConfig = oldConfig;
      withCanonicalFileWriteAdmission(input.fileAdmission, () => {
        writeFileAtomic(schemaPath, oldSchema);
        writeFileAtomic(configPath, retainedConfig);
      });
    }
    removeKnowledgePackageFilesSync(copied, createdDirectories);
    throw error;
  } finally {
    reservation.release();
  }
}
