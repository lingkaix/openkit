import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ActorRef } from '@openkit/protocol';
import { responsibleUserIdForActor, workspaceIdForOwner } from '@openkit/protocol';
import { assertCanonicalDirectory } from '@openkit/storage';
import type { Actor } from '../auth/identity.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience } from '../auth/thread-visibility.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  verifyKnowledgeProposalWorkHistory,
  verifyKnowledgeProposalWorkHistorySteps,
} from '../knowledge-source-authority.js';
import type { NativeProductReads } from '../lib/native-product-reads.js';
import type { FsStore } from '../lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type RecordedWorkerContextHandoffRead,
  withWorkerContextHandoffsAndReader,
} from '../storage/context-handoff-snapshots.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { isWorkspaceMutationGateClosed } from '../storage/server-owner-bindings.js';
import { deriveManagedSourceAccess } from './managed-source-access.js';
import type { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';
import type { NotebookPublicationDependencies, NotebookUpdate } from './notebook-publication.js';
import {
  type NotebookReferenceClosure,
  type NotebookReferencePage,
  validateNotebookReferenceClosure,
} from './notebook-validation.js';
import {
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from './notebook-workspace-selection.js';
import {
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringListFrontmatterField,
} from './okf.js';
import { assertSourcePointerEdit, readSourcePointers } from './source-pointers.js';

/** Current native owners needed at the final direct-human Workspace publication boundary. */
interface WorkspacePublicationAuthority {
  readonly store: NativeProductReads;
  readonly coreDb: CoreDb;
  readonly workspaceDb: WorkspaceDb;
  readonly requestActor?: Actor;
  /** Trusted Worker/schedule entry rechecks its existing admission instead of inventing a human session. */
  readonly currentAuthority?: () => void;
  readonly actor: ActorRef & { readonly kind: 'user' | 'integration' };
  /** Exact Workspace Policy right checked on live revalidation; defaults to direct Notebook write. */
  readonly policyOperation?: 'knowledge.write' | 'knowledge.propose' | undefined;
  readonly notebook: KnowledgeNotebook;
  /** Immutable Source bodies prepared for this call; the complete live SQL head is checked before reuse. */
  readonly preparedSelection?: WorkspaceNotebookSelection | undefined;
  /** Exact SQL-selected schema bytes for activated Workspace readers. */
  readonly scopeSchemaText: string;
  readonly request: NotebookUpdate;
}

/** Rechecks the existing current requester mutation predicate without Notebook or Source traversal. */
export function assertWorkspaceNotebookWrite(
  input: Pick<
    WorkspacePublicationAuthority,
    'coreDb' | 'requestActor' | 'currentAuthority' | 'actor' | 'policyOperation'
  > & {
    readonly request: Pick<NotebookUpdate, 'workspaceId'>;
    readonly runtimeConfigManager?: Pick<RuntimeConfigManager, 'current'>;
  }
): void {
  const { workspaceId } = input.request;
  input.currentAuthority?.();
  const responsibleUserId = responsibleUserIdForActor(input.actor);
  if (
    !responsibleUserId ||
    ('runtimeConfigManager' in input &&
      isWorkspaceMutationGateClosed(
        getControlStoreWorkerClient(),
        input.coreDb.dataRoot,
        workspaceId
      )) ||
    (input.requestActor
      ? responsibleUserId !== input.requestActor.userId ||
        !isWorkspaceOperationAuthorized(input.coreDb, input.requestActor, workspaceId, {
          mutating: true,
          policyOperation: input.policyOperation ?? 'knowledge.write',
        })
      : !input.currentAuthority)
  )
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      'Notebook publication access denied.',
      403
    );
}

type WorkspaceNotebookPublicationFactsBaseInput = Omit<WorkspacePublicationAuthority, 'store'> & {
  readonly store: FsStore;
} & (
    | {
        readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
      }
    | { readonly reviewRequiredPageIds: readonly string[] }
  );

type WorkspaceNotebookPublicationFactsInput = WorkspaceNotebookPublicationFactsBaseInput & {
  readonly readNativeBackendHandoff?: Parameters<
    typeof verifyKnowledgeProposalWorkHistory
  >[0]['readNativeBackendHandoff'];
};

/** Rechecks the original authorization and disclosure owners; native callers carry Main's current non-retained Review facts. */
export function readWorkspaceNotebookPublicationFacts(
  input: WorkspaceNotebookPublicationFactsInput
): ReturnType<NotebookPublicationDependencies['revalidate']> {
  const steps = readWorkspaceNotebookPublicationWithOwners(
    input,
    // biome-ignore lint/correctness/useYield: Synchronous host publication path returns without yielding.
    function* (sourceReferences) {
      return verifyKnowledgeProposalWorkHistory({
        coreDb: input.coreDb,
        workspaceDb: input.workspaceDb,
        store: input.store,
        workspaceId: input.request.workspaceId,
        sourceReferences,
        readNativeBackendHandoff: input.readNativeBackendHandoff,
      });
    }
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Rechecks Workspace publication facts on Main with fresh off-Main Native handoff snapshots. */
export async function readWorkspaceNotebookPublicationFactsAsync(
  input: WorkspaceNotebookPublicationFactsBaseInput
): Promise<ReturnType<NotebookPublicationDependencies['revalidate']>> {
  return (await readWorkspaceNotebookPublicationFactsWithReader(input)).value;
}

/** Rechecks Workspace publication facts via off-Main handoffs and returns a single-use reader of those reads. */
export async function readWorkspaceNotebookPublicationFactsWithReader(
  input: WorkspaceNotebookPublicationFactsBaseInput
): Promise<{
  readonly value: ReturnType<NotebookPublicationDependencies['revalidate']>;
  readonly readNativeBackendHandoff: RecordedWorkerContextHandoffRead;
}> {
  return withWorkerContextHandoffsAndReader(input.coreDb.dataRoot, (readNativeBackendHandoff) =>
    readWorkspaceNotebookPublicationSteps({ ...input, readNativeBackendHandoff })
  );
}

/**
 * Pairs async off-Main Native handoff verification with the synchronous publication admission
 * callback so `commitWorkspaceKnowledge` rechecks fresh handoffs without holding a cache across turns.
 */
export function createWorkspaceNotebookPublicationRevalidator(
  build: (
    preparedSelection?: WorkspaceNotebookSelection
  ) => WorkspaceNotebookPublicationFactsBaseInput
): {
  readonly revalidate: NotebookPublicationDependencies['revalidate'];
  readonly revalidateAsync: NonNullable<NotebookPublicationDependencies['revalidateAsync']>;
  readonly clearPreparedRevalidate: () => void;
} {
  let preparedHandoff: RecordedWorkerContextHandoffRead | undefined;
  return {
    revalidate: (preparedSelection) =>
      readWorkspaceNotebookPublicationFacts({
        ...build(preparedSelection),
        readNativeBackendHandoff: preparedHandoff,
      }),
    revalidateAsync: async (preparedSelection) => {
      const input = build(preparedSelection);
      const result = await withWorkerContextHandoffsAndReader(
        input.coreDb.dataRoot,
        (readNativeBackendHandoff) =>
          readWorkspaceNotebookPublicationSteps({ ...input, readNativeBackendHandoff })
      );
      preparedHandoff = result.readNativeBackendHandoff;
      return result.value;
    },
    clearPreparedRevalidate: () => {
      preparedHandoff = undefined;
    },
  };
}

/** Ordinary publications retain nested work-history cuts; native preparation remains released. */
export function* readWorkspaceNotebookPublicationSteps(
  input: WorkspacePublicationAuthority &
    (
      | {
          readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
        }
      | { readonly reviewRequiredPageIds: readonly string[] }
    ) & {
      /** Private schema apply supplies its admitted Native observer for completed-work proof. */
      readonly readNativeBackendHandoff?: Parameters<
        typeof verifyKnowledgeProposalWorkHistorySteps
      >[0]['readNativeBackendHandoff'];
    }
): Generator<void, ReturnType<NotebookPublicationDependencies['revalidate']>, void> {
  return yield* readWorkspaceNotebookPublicationWithOwners(input, (sourceReferences) =>
    verifyKnowledgeProposalWorkHistorySteps({
      coreDb: input.coreDb,
      workspaceDb: input.workspaceDb,
      store: input.store,
      workspaceId: input.request.workspaceId,
      sourceReferences,
      readNativeBackendHandoff: input.readNativeBackendHandoff,
    })
  );
}

function* readWorkspaceNotebookPublicationWithOwners(
  input: WorkspacePublicationAuthority &
    (
      | {
          readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
        }
      | { readonly reviewRequiredPageIds: readonly string[] }
    ),
  verifyWorkHistory: (
    sourceReferences: readonly string[]
  ) => Generator<void, ReturnType<typeof verifyKnowledgeProposalWorkHistory>, void>
): Generator<void, ReturnType<NotebookPublicationDependencies['revalidate']>, void> {
  const { workspaceId } = input.request;
  assertWorkspaceNotebookWrite(input);
  const workspace = input.store.getWorkspace(workspaceId);
  const reviewRequiredPageIds =
    'reviewRequiredPageIds' in input
      ? [...input.reviewRequiredPageIds]
      : (findWorkspaceConfig(input.runtimeConfigManager.current(), workspaceId)?.config.workspace
          .knowledgeMaintenance?.reviewRequiredPageIds ?? []);

  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.coreDb.dataRoot,
    scope: { kind: 'workspace', workspaceId },
  });
  const pageScopeId = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
  const workspaceRoot = join(input.coreDb.dataRoot, 'workspaces', workspaceId);
  for (const path of [
    workspaceRoot,
    join(workspaceRoot, 'knowledge'),
    join(workspaceRoot, 'knowledge', 'schema'),
  ])
    assertCanonicalDirectory(path);
  const scopeSchemaText = input.scopeSchemaText;
  const selection = input.preparedSelection
    ? readWorkspaceNotebookSelection({
        workspaceDb: input.workspaceDb,
        workspaceRoot,
        knowledgeBaseId,
        preparedSelection: input.preparedSelection,
        requirePreparedMatch: true,
      })
    : undefined;
  // Reuse exactly the canonical pointer decoder used by Store, after the same live owner/head checks.
  // Reopening a fresh Notebook here would repeat blocking Git at every final admission.
  const sourceRecords = new Map(
    (selection
      ? [
          ...readSourcePointers(
            { dataRoot: input.coreDb.dataRoot, ownerScope: { kind: 'workspace', workspaceId } },
            undefined,
            selection
          ).values(),
        ].map(({ source }) => ({ ...source, workspaceId }))
      : input.store.listKnowledgeSources(workspaceId)
    ).map((source) => [source.id, source])
  );
  const registeredSources = new Map(
    [...sourceRecords].map(([id, source]) => [id, source.contentDigest])
  );
  const base = input.notebook.inspectRevision(input.request.baseRevision);
  const changes = new Map(input.request.changes.map(({ path, content }) => [path, content]));
  const checked: NotebookReferenceClosure = new Map();
  const active = new Set<string>();

  const permitThreadDisclosure = (threadId: string): void => {
    const thread = input.store.getThread(workspaceId, threadId);
    if (thread.visibility === 'workspace' && canDiscloseThreadToAudience(input.store, thread, null))
      return;
    // The personal Workspace has one fixed private audience under its existing owner-only membership contract.
    if (
      workspace.kind === 'personal' &&
      thread.privateOwnerUserId === responsibleUserIdForActor(input.actor)
    )
      return;
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      'Notebook source disclosure denied.',
      403
    );
  };
  const inspectPage = function* ({
    path,
    content,
    tree,
  }: NotebookReferencePage): Generator<
    void | NotebookReferencePage,
    ReadonlySet<string> | null,
    void
  > {
    // A removed page uses its original dependency graph; candidate edits use the resulting tree.
    const baseOnly = tree === 'base';
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) throw new NotebookError('invalid_request');
    const references = stringListFrontmatterField(parsed.document, 'source_refs');
    if (references === null && !parsed.document.reserved)
      throw new NotebookError('invalid_request');
    const refs = references ?? [];
    const work = yield* verifyWorkHistory(refs);
    const external = work.verifiedExternalReferences;
    const resolved = new Set(external);
    for (const reference of refs) {
      if (reference.startsWith('source:')) {
        const resolution = resolveRegisteredKnowledgeSourceReference(reference, registeredSources);
        const source = resolution.targetId ? sourceRecords.get(resolution.targetId) : undefined;
        if (!resolution.resolved || !source) throw new NotebookError('invalid_request');
        if (source.originatingThreadId) permitThreadDisclosure(source.originatingThreadId);
        resolved.add(reference);
      } else if (reference.startsWith('openkit:')) {
        const parsedReference = parseKnowledgePageSourceReference(reference, pageScopeId);
        if (!parsedReference) throw new NotebookError('invalid_request');
        const sourcePath = `${parsedReference.reference.objectId}.md`;
        const changed = changes.get(sourcePath);
        const sourceContent =
          !baseOnly && changes.has(sourcePath)
            ? changed
            : base.entries[sourcePath]
              ? input.notebook.readRevision(base.revision, [sourcePath]).files[sourcePath]
              : undefined;
        if (
          typeof sourceContent !== 'string' ||
          (parsedReference.contentDigest !== undefined &&
            parsedReference.contentDigest !==
              `sha256:${createHash('sha256').update(sourceContent).digest('hex')}`)
        )
          throw new NotebookError('invalid_request');
        const sourceDocument = parseOkfDocument({ path: sourcePath, content: sourceContent });
        if (
          !sourceDocument.ok ||
          ['restricted', 'confidential'].includes(
            String(sourceDocument.document.frontmatter.sensitivity)
          )
        )
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Notebook source disclosure denied.',
            403
          );
        yield { path: sourcePath, content: sourceContent, tree };
        resolved.add(reference);
      } else if (reference.startsWith('turn:')) {
        const turn = yield* input.store.getTurnByIdSteps(reference.slice('turn:'.length));
        if (workspaceIdForOwner(turn.owner) !== workspaceId || !resolved.has(reference))
          throw new NotebookError('invalid_request');
        permitThreadDisclosure(turn.threadId);
      } else if (!resolved.has(reference)) {
        throw new NotebookError('invalid_request');
      }
    }
    return resolved;
  };
  // A summary edit admits the Source itself, even when its supporting source_refs list is empty.
  for (const { path, content } of input.request.changes) {
    yield;
    if (!path.startsWith('@sources/')) continue;
    const id = path.slice('@sources/'.length, -3);
    const source = sourceRecords.get(id);
    const original = input.notebook.readSourcePointers(base.revision)[id];
    if (!source || original === undefined || content === null)
      throw new NotebookError('invalid_request');
    try {
      assertSourcePointerEdit(original, content);
    } catch (error) {
      if (!(error instanceof NotebookError) || error.code !== 'invalid_request') throw error;
      // Preserve the existing native category before ordinary candidate validation runs.
      throw new NotebookError('invalid_request', undefined, ['notebook.invalid_source_edit']);
    }
    if (source.originatingThreadId) permitThreadDisclosure(source.originatingThreadId);
  }
  // Deletion and its replay still require current access to the exact removed bytes and Sources.
  for (const { path, content } of input.request.changes) {
    yield;
    if (content !== null || !base.entries[path]) continue;
    const previous = input.notebook.readRevision(base.revision, [path]).files[path];
    if (previous !== undefined)
      yield* validateNotebookReferenceClosure(
        { path, content: previous, tree: 'base' },
        inspectPage,
        checked,
        active
      );
  }
  for (const { path, content } of input.request.changes)
    if (content !== null)
      yield* validateNotebookReferenceClosure(
        { path, content, tree: 'candidate' },
        inspectPage,
        checked,
        active
      );
  const resolvedReferences = new Map(
    [...checked.values()].map(({ page, references }) => [page.path.slice(0, -3), references])
  );
  return {
    pageScopeId,
    scopeSchemaText,
    registeredSources,
    resolvedReferences,
    reviewRequiredPageIds,
    admitEmbeddedCapture: (mount, knowledgeBaseId) =>
      deriveManagedSourceAccess({
        owner: { dataRoot: input.coreDb.dataRoot, ownerScope: { kind: 'workspace', workspaceId } },
        knowledgeBaseId,
        mount,
        consumer: 'native',
        mode: 'read-only',
        access: {
          store: input.store,
          coreDb: input.coreDb,
          actor: input.actor,
          ...(input.requestActor ? { requestActor: input.requestActor } : {}),
        },
      }),
    admitEmbeddedSource: (id, digest) => {
      const source = sourceRecords.get(id);
      if (!source || (digest !== undefined && source.contentDigest !== digest))
        throw new NotebookError('invalid_request');
      if (source.originatingThreadId) permitThreadDisclosure(source.originatingThreadId);
    },
  };
}
