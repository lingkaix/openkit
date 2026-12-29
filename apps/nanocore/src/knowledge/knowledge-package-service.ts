import { join } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  KnowledgePackageImportResponseSchema,
  OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  type KnowledgeMount,
  KnowledgeMountsSchema,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import type { KnowledgeNotebookAdmission } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { createPrivateMetadataDirectory } from '@openkit/storage';
import { asOperationError } from '../api-errors.js';
import { prepareAuditEvent } from '../audit-events.js';
import type { CoreModule, CoreServices } from '../composition/core-module.js';
import { creationManagedKnowledgeMount } from '../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { FileAdmissionError, type FileStorageAdmission } from '../files/file-admission.js';
import type { WorkSources } from '../history/source-lineage-read.js';
import { workspaceHistory } from '../history/work-history.js';
import { registerAppApiRoute } from '../openapi.js';
import { prepareOperation } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { isCurrentDeploymentAdministrator, permitsEntry } from '../policy/operation-authorizer.js';
import { type StoragePolicyActor, toStoragePolicyActor } from '../policy/policy-storage.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerAssertCanonicalDirs,
  fileWorkerAssertKnowledgeMountNamespaces,
  fileWorkerDirIsEmpty,
  fileWorkerInstallPackageFiles,
  fileWorkerMeasureFiles,
  fileWorkerReadText,
  fileWorkerRemintKnowledgePackage,
  fileWorkerRemovePackageFiles,
  fileWorkerSyncTree,
  fileWorkerVerifyKnowledgePackageFormat,
  fileWorkerWriteKnowledgePackageFormat,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { workspaceNotebookStorageOperations } from '../storage-operations/knowledge.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import {
  createKnowledgePackageStaging,
  KNOWLEDGE_PACKAGE_LIMITS,
  KNOWLEDGE_PACKAGE_MEDIA_TYPE,
  KnowledgePackageClientError,
  knowledgePackageArchive,
  stageKnowledgePackage,
} from './knowledge-package/archive.js';
import type { KnowledgePackageFile, KnowledgePackageManifest } from './knowledge-package/format.js';
import type { PackageOriginal } from './knowledge-package-remint.js';
import type { NotebookHeadRecord } from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  type KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
} from './notebook.js';
import { mayRead, originsAtRevision } from './notebook-audience.js';
import { indexActiveSuppressions, suppressedPageConflictError } from './notebook-suppressions.js';
import { isDefaultScopeKnowledgeSchema, parseScopeKnowledgeSchema } from './okf.js';
import {
  assertNoReviewRequired,
  decodeWorkspaceSourcePointers,
  ensureWorkspaceKnowledgeInitialized,
  loadNotebookForHead,
  mapKnowledgeError,
  readHeadOffMain,
  reviewRequiredPagesIn,
  verifyPublishedGitRevisionAsync,
  viewOf,
  withWorkspaceKnowledgeWrite,
} from './workspace-knowledge-service.js';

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

/** Reads committed SQLite `workspace.settings/default` mounts off-Main and checks namespaces. */
async function readWorkspaceKnowledgeMountsOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly knowledgeBaseId: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly revisionId: string;
  readonly targetGeneration: string;
  readonly storedMounts: readonly KnowledgeMount[] | undefined;
  readonly effectiveMounts: readonly KnowledgeMount[];
}> {
  const wsTarget = await workspaceTarget(input.dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const read = await getCoreStorageClient(input.dataRoot).read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
    {
      key: {
        scopeKind: 'workspace',
        ownerId: input.workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
    },
    { signal: input.signal }
  );
  if (!read.selected || read.selected.removed || read.selected.document === null) {
    throw new NotebookError('recovery_required');
  }
  const settings = read.selected.document as WorkspaceSettingsConfigV2;
  const storedMounts = settings.knowledgeMounts;
  let effectiveMounts: readonly KnowledgeMount[];
  try {
    effectiveMounts =
      storedMounts === undefined
        ? [creationManagedKnowledgeMount(input.knowledgeBaseId)]
        : KnowledgeMountsSchema.parse(storedMounts);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  if (effectiveMounts.some((mount) => mount.knowledgeBaseId !== input.knowledgeBaseId)) {
    throw new NotebookError('recovery_required');
  }
  const notebookRoot = join(
    resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId),
    'knowledge'
  );
  await fileWorkerAssertKnowledgeMountNamespaces(
    { notebookRoot, mounts: effectiveMounts },
    input.signal
  );
  return {
    revisionId: read.selected.revisionId,
    targetGeneration: read.targetGeneration,
    storedMounts,
    effectiveMounts,
  };
}

function requireCreationManagedMountsInSettings(
  storedMounts: readonly KnowledgeMount[] | undefined,
  knowledgeBaseId: string
): void {
  const creationMount = creationManagedKnowledgeMount(knowledgeBaseId);
  if (storedMounts !== undefined && !isDeepStrictEqual(storedMounts, [creationMount])) {
    throw new OperationError(
      'conflict',
      'Knowledge package import requires the target Knowledge Base to retain its creation-owned default managed mount.',
      409
    );
  }
}

/** Refuses a package whose staged originals are not the bytes that its Source records promise. */
async function assertPackageOriginals(
  installItems: readonly PackageOriginal[],
  signal?: AbortSignal
): Promise<void> {
  if (installItems.length === 0) return;
  const measured = await fileWorkerMeasureFiles(
    installItems.map((item) => item.sourcePath),
    signal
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

async function verifyExportDisclosureOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly expectedHead: NotebookHeadRecord;
  readonly expectedMounts: readonly KnowledgeMount[];
  /** The work that the pages and Sources of the package came from. */
  readonly origins: readonly (WorkSources | null)[];
  readonly recheckAdmission?: (() => Promise<void> | void) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  await input.recheckAdmission?.();
  const [current, currentMountsState] = await Promise.all([
    readHeadOffMain(input.dataRoot, input.workspaceId, input.caller, { signal: input.signal }),
    readWorkspaceKnowledgeMountsOffMain({
      dataRoot: input.dataRoot,
      workspaceId: input.workspaceId,
      knowledgeBaseId: input.expectedHead.knowledgeBaseId,
      signal: input.signal,
    }),
  ]);
  const currentMounts = currentMountsState.effectiveMounts;
  if (
    !current.head ||
    !isDeepStrictEqual(current.head, input.expectedHead) ||
    !isDeepStrictEqual(currentMounts, input.expectedMounts)
  ) {
    throw new NotebookError('conflict');
  }
  const scope = {
    ...workspaceHistory(input.dataRoot, input.workspaceId, input.caller),
    signal: input.signal,
  };
  if (!(await mayRead(scope, input.origins)).every(Boolean))
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      'Knowledge package access denied.',
      WORKSPACE_ACCESS_DENIED.status
    );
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
  const loaded = await loadNotebookForHead(workspaceId, workspaceRoot, head, signal);
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const { effectiveMounts: mounts } = await readWorkspaceKnowledgeMountsOffMain({
    dataRoot,
    workspaceId,
    knowledgeBaseId: loaded.head.knowledgeBaseId,
    signal,
  });
  const revision = loaded.head.notebookCommit;
  const snapshot = await loaded.notebook.readRevisionAsync(revision);
  const rawPointers = await loaded.notebook.readSourcePointersAsync(revision);
  const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
  const pages = suppressions.filterVisibleFiles(snapshot.files);
  const schema = loaded.scopeSchemaText;
  const pointers = await decodeWorkspaceSourcePointers(
    workspaceId,
    loaded.head,
    schema,
    rawPointers
  );

  const origins = await originsAtRevision(viewOf(dataRoot, loaded, { caller, signal }), revision);
  const revalidateDisclosure = () =>
    verifyExportDisclosureOffMain({
      dataRoot,
      workspaceId,
      caller,
      expectedHead: loaded.head,
      expectedMounts: mounts,
      origins,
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
  readonly head: NotebookHeadRecord;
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
    workspaceNotebookStorageOperations.ops.read,
    { workspaceId: input.workspaceId, caller: input.caller, includeProposals: true },
    { signal: input.signal }
  );
  const parsedSchema = parseScopeKnowledgeSchema(input.scopeSchemaText);
  const defaultSchema = parsedSchema.ok && isDefaultScopeKnowledgeSchema(parsedSchema.schema);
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
  if (proposalRows.proposals.length > 0 || proposalRows.damagedProposalIds.length > 0) {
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
  readonly policyActor?: StoragePolicyActor | undefined;
  readonly actor: AdmittedOperationContext['actorRef'];
  readonly delegatedBy?: AdmittedOperationContext['delegatedBy'];
  /** Whether the caller passes the person-only decision class for schema changes. */
  readonly mayChangeSchema?: boolean;
  /** The pages of this Workspace that a package may not change, as its settings are now. */
  readonly reviewRequiredPageIds: () => readonly string[];
  readonly runtimeConfig?: RuntimeConfigManager | undefined;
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
    policyActor,
    actor,
    delegatedBy,
    mayChangeSchema = false,
    reviewRequiredPageIds,
    runtimeConfig,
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
    const authority = {
      kind: 'direct' as const,
      instructionReference: `knowledge.package.import:${requestId}`,
    };
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      writeTarget,
      workspaceNotebookStorageOperations.ops.publish,
      {
        workspaceId,
        caller,
        requestId,
        actor,
        commandName: 'knowledge.package.import',
        responseKind: 'knowledge_notebook_revision',
        authority,
        semanticInput,
      },
      { signal }
    );
    if (replay) {
      const loadedReplay = await loadNotebookForHead(
        workspaceId,
        workspaceRoot,
        replay.value.head,
        signal
      );
      await verifyPublishedGitRevisionAsync(loadedReplay.notebook, replay.value.notebookRevision, {
        requestId,
        inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
        producer: actor,
        authority,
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
        signal,
        admission,
        writeTarget
      ));
    const knowledgeRoot = join(workspaceRoot, 'knowledge');
    const loaded = await loadNotebookForHead(workspaceId, workspaceRoot, head, signal);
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

    const currentSettingsMounts = await readWorkspaceKnowledgeMountsOffMain({
      dataRoot,
      workspaceId,
      knowledgeBaseId,
      signal,
    });
    requireCreationManagedMountsInSettings(currentSettingsMounts.storedMounts, knowledgeBaseId);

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
    const parsedImportSchema = parseScopeKnowledgeSchema(schema);
    if (!parsedImportSchema.ok) throw new NotebookError('invalid_request');
    if (!mayChangeSchema && !isDefaultScopeKnowledgeSchema(parsedImportSchema.schema)) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Only a signed-in person may import a Knowledge package with a custom schema.',
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    // Callers who may not change the schema keep the notebook's own schema text rather than
    // adopting comments or formatting from an imported package.
    const effectiveSchema = mayChangeSchema ? schema : loaded.scopeSchemaText;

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

    const reminted = await fileWorkerRemintKnowledgePackage(
      {
        from: { workspaceId: sourceWorkspaceId, knowledgeBaseId: manifest.knowledgeBaseId },
        to: { workspaceId, knowledgeBaseId },
        scopeSchemaText: effectiveSchema,
        mounts: manifest.mounts.map((mount) => ({
          ...mount,
          root: mount.default ? 'raw' : mount.root,
          knowledgeBaseId: manifest.knowledgeBaseId,
        })),
        sourceFiles,
        rawPayloadFiles,
        pageFiles,
        baseFiles: seed.files,
      },
      signal
    );
    if ('refused' in reminted) throw new NotebookError(reminted.refused);
    const { installItems, files: finalFiles, validation } = reminted;
    const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
    const blockedImportPages: string[] = [];
    for (const [path, content] of Object.entries(finalFiles)) {
      if (suppressions.blocksWrite(path, content)) {
        blockedImportPages.push(path.slice(0, -'.md'.length));
      }
    }
    if (blockedImportPages.length > 0) {
      throw suppressedPageConflictError(blockedImportPages);
    }
    await assertPackageOriginals(installItems, signal);
    if (validation.errors.length > 0) {
      throw new NotebookError(
        'invalid_request',
        undefined,
        validation.errors.map(({ code }) => code)
      );
    }
    assertNoReviewRequired(reviewRequiredPageIds(), validation.changedPaths);
    if (reminted.credentialPath !== null)
      throw new NotebookError('review_required', undefined, [reminted.credentialPath]);

    const replacementMounts = manifest.mounts.map((mount) => ({
      ...mount,
      root: mount.default ? 'raw' : mount.root,
      knowledgeBaseId,
    }));

    const copied: string[] = [];
    const createdDirectories: string[] = [];
    let mountWriteSubmitted = false;
    let publishedMountsRevisionId: string | null = null;
    let commitSubmitted = false;
    const settingsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const importRequestKeyPrefix = `knowledge.package.import:${workspaceId}:${requestId}:import:`;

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
      if (installItems.length > 0) {
        const installed = await fileWorkerInstallPackageFiles({
          workspaceRoot,
          files: installItems,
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
      if (!isDeepStrictEqual(currentSettingsMounts.storedMounts, replacementMounts)) {
        mountWriteSubmitted = true;
        const publishedMounts = await getCoreStorageClient(dataRoot).write(
          writeTarget,
          workspaceStorageOperations.ops.publishKnowledgeMounts,
          {
            caller,
            ...(policyActor !== undefined ? { policyActor } : {}),
            actor,
            workspaceId,
            knowledgeBaseId,
            expectedRevisionId: currentSettingsMounts.revisionId,
            expectedTargetGeneration: currentSettingsMounts.targetGeneration,
            requestId,
            mode: 'import',
            mounts: replacementMounts,
            dataRoot,
          },
          { signal }
        );
        publishedMountsRevisionId = publishedMounts.value.revisionId;
        runtimeConfig?.publishCommittedConfigRevision(
          settingsKey,
          publishedMounts.value.document,
          false,
          {
            revisionId: publishedMounts.value.revisionId,
            documentDigest: publishedMounts.value.documentDigest,
          }
        );
      }

      const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
      // Imported packages carry no trusted source context proving clear ancestry (A-KNW-23).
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
        sourcePointers: reminted.pointers,
        scopeSchemaText: effectiveSchema,
      });
      await loaded.notebook.verifyCandidateForPublishAsync({
        baseRevision: seed.revision,
        candidateRevision,
      });
      await fileWorkerSyncTree(join(knowledgeRoot, 'notebook.git'), signal);

      const nextHead: NotebookHeadRecord = {
        knowledgeBaseId,
        notebookCommit: candidateRevision,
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
          ...(delegatedBy === undefined ? {} : { delegatedBy }),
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
      assertNoReviewRequired(reviewRequiredPageIds(), validation.changedPaths);
      commitSubmitted = true;
      const committed = await getCoreStorageClient(dataRoot).write(
        writeTarget,
        workspaceNotebookStorageOperations.ops.publish,
        {
          workspaceId,
          caller,
          requestId,
          actor,
          commandName: 'knowledge.package.import',
          responseKind: 'knowledge_notebook_revision',
          responseId: candidateRevision,
          committedRevision: candidateRevision,
          authority,
          expectedHead: loaded.head,
          nextHead,
          semanticInput,
          audits,
        },
        { signal }
      );
      if (!committed.replayed) {
        await loaded.notebook
          .syncPublishedRefAsync(committed.value.head.notebookCommit)
          .catch(() => undefined);
      }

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
        // Distinguish an unknown/lost mount-write reply from a proved non-commit before touching
        // copied files or rolling back. Never roll back an intervening owner's revision.
        if (mountWriteSubmitted && publishedMountsRevisionId === null) {
          const inspected = await getCoreStorageClient(dataRoot).read(
            writeTarget,
            configStorageOperations.ops.readHeadOrRevision,
            { key: settingsKey },
            { signal: cleanupSignal }
          );
          if (!inspected.selected || inspected.selected.removed || !inspected.selected.document) {
            throw new NotebookError('recovery_required', undefined, undefined, undefined, {
              cause: error,
            });
          }
          if (inspected.currentRevisionId !== currentSettingsMounts.revisionId) {
            const isOurCommittedImport =
              inspected.selected.predecessorId === currentSettingsMounts.revisionId &&
              typeof inspected.selected.requestKey === 'string' &&
              inspected.selected.requestKey.startsWith(importRequestKeyPrefix);
            if (!isOurCommittedImport || !inspected.currentRevisionId) {
              // Either an intervening owner advanced workspace.settings or provenance is unproved;
              // preserve copied files and committed mount evidence and require explicit recovery.
              throw new NotebookError('recovery_required', undefined, undefined, undefined, {
                cause: error,
              });
            }
            publishedMountsRevisionId = inspected.currentRevisionId;
            runtimeConfig?.publishCommittedConfigRevision(
              settingsKey,
              inspected.selected.document,
              false,
              {
                revisionId: inspected.selected.revisionId,
                documentDigest: inspected.selected.documentDigest,
              }
            );
          }
        }
        if (publishedMountsRevisionId !== null) {
          const rolledBack = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            workspaceStorageOperations.ops.publishKnowledgeMounts,
            {
              caller,
              ...(policyActor !== undefined ? { policyActor } : {}),
              actor,
              workspaceId,
              knowledgeBaseId,
              expectedRevisionId: publishedMountsRevisionId,
              expectedTargetGeneration: currentSettingsMounts.targetGeneration,
              requestId,
              mode: 'rollback',
              mounts: currentSettingsMounts.storedMounts
                ? [...currentSettingsMounts.storedMounts]
                : null,
              dataRoot,
            },
            { signal: cleanupSignal }
          );
          runtimeConfig?.publishCommittedConfigRevision(
            settingsKey,
            rolledBack.value.document,
            false,
            {
              revisionId: rolledBack.value.revisionId,
              documentDigest: rolledBack.value.documentDigest,
            }
          );
        }
        if (copied.length > 0 || createdDirectories.length > 0) {
          await fileWorkerRemovePackageFiles({ copied, createdDirectories }, cleanupSignal);
        }
      } catch (cleanupError) {
        if (cleanupError instanceof NotebookError && cleanupError.code === 'recovery_required') {
          throw cleanupError;
        }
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
  services: Pick<CoreServices, 'admission' | 'dataRoot' | 'fileAdmission'> &
    Partial<Pick<CoreServices, 'runtimeConfig'>>
): void {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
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
            const mayChangeSchema = permitsEntry({
              operationId: 'knowledge.schema.apply',
              policyOperation: OPERATION_DEFINITIONS['knowledge.schema.apply'].policyOperation,
              input: {},
              actor: context.actor,
              modelRole: context.modelRole,
              principal: `${context.actorRef.kind}:${context.actorRef.id}`,
              administrator: isCurrentDeploymentAdministrator(admission, context.actor),
              delegated: false,
            });
            const result = await importKnowledgePackageOffMain({
              dataRoot,
              workspaceId: parsed.workspaceId,
              requestId: parsed.requestId,
              caller: context.caller,
              policyActor: toStoragePolicyActor(context.actor),
              actor: context.actorRef,
              ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
              mayChangeSchema,
              reviewRequiredPageIds: () =>
                reviewRequiredPagesIn(admission.runtimeConfig)(parsed.workspaceId),
              ...(runtimeConfig !== undefined ? { runtimeConfig } : {}),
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
