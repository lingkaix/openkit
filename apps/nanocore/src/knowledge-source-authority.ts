import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { workspaceIdForOwner } from '@openkit/protocol';
import { readDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import {
  createWorkerContextPackageAuthorityReader,
  createWorkerContextPackageAuthorityStepReader,
  type WorkerContextPackageAuthorityReaderInput,
} from './context/worker-context-authorities.js';
import {
  readPortableWorkerContextPackageTrace,
  readPortableWorkerContextPackageTraceSteps,
} from './context/worker-context-package.js';
import { NotebookError } from './knowledge/notebook-error.js';
import {
  currentWorkspaceNotebookRead,
  type WorkspaceNotebookRead,
} from './knowledge/notebook-index-source.js';
import { readWorkspaceNotebookSelection } from './knowledge/notebook-workspace-selection.js';
import {
  type KnowledgePageReferenceProof,
  KnowledgePageValidationError,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringListFrontmatterField,
} from './knowledge/okf.js';
import type { NativeProductReads } from './lib/native-product-reads.js';
import type { FsStore } from './lib/store.js';
import {
  type RecordedWorkerContextHandoffRead,
  withWorkerContextHandoffs,
  withWorkerContextHandoffsAndReader,
} from './storage/context-handoff-snapshots.js';
import type { CoreDb, WorkspaceDb } from './storage/db.js';
import { resolveDataRootPath } from './storage/fs-layout.js';

/** Exact completed-work evidence accepted from one Knowledge source request. */
export interface KnowledgeProposalWorkHistoryVerification {
  /** Exact non-Knowledge references already verified by their owning domains. */
  readonly verifiedExternalReferences: readonly string[];
}

/** Only private schema application supplies its already admitted Native handoff reader. */
type CompletedWorkNativeRead = Pick<
  WorkerContextPackageAuthorityReaderInput,
  'readNativeBackendHandoff'
>;

/**
 * Verifies the sole completed-work reference shape against current Turn, Item, and S39 owners.
 *
 * @param input Knowledge source references and existing owner handles.
 * @returns Exact references safe to pass through the Knowledge Store boundary.
 * @throws KnowledgePageValidationError when any claimed completed-work owner is absent or changed.
 */
/** Narrow borrowed-read input for cooperative completed-work verification. */
export interface VerifyKnowledgeProposalWorkHistoryStepsInput extends CompletedWorkNativeRead {
  /** Allows imported-history proof only while reading an already accepted imported Page. */
  readonly allowImportedHistory?: boolean | undefined;
  /** Core scheduler and worker-session authority when available. */
  readonly coreDb: CoreDb | undefined;
  /** Closed normalized references carried by the Knowledge record. */
  readonly sourceReferences: readonly string[];
  /** Product Turn and Item read capability. */
  readonly store: NativeProductReads;
  /** Workspace S39 authority when available. */
  readonly workspaceDb: WorkspaceDb | undefined;
  /** Workspace that must own every completed-work record. */
  readonly workspaceId: string;
}

export function verifyKnowledgeProposalWorkHistory(
  input: Omit<VerifyKnowledgeProposalWorkHistoryStepsInput, 'store'> & {
    /** Product Turn and Item owner. */
    readonly store: FsStore;
  }
): KnowledgeProposalWorkHistoryVerification {
  const steps = verifyKnowledgeProposalWorkHistoryWithOwners(input, {
    // biome-ignore lint/correctness/useYield: Synchronous host leaf reads return without yielding.
    *readTurnById(turnId) {
      return input.store.getTurnById(turnId);
    },
    // biome-ignore lint/correctness/useYield: Synchronous host leaf reads return without yielding.
    *readThreadTurns(workspaceId, threadId) {
      return input.store.listThreadTurns(workspaceId, threadId);
    },
    // biome-ignore lint/correctness/useYield: Synchronous host leaf reads return without yielding.
    *readTrace(traceInput, coreDb, workspaceDb) {
      return readPortableWorkerContextPackageTrace({
        ...traceInput,
        authorities: createWorkerContextPackageAuthorityReader({
          coreDb,
          store: input.store,
          workspaceDb,
          readNativeBackendHandoff: input.readNativeBackendHandoff,
        }),
      });
    },
  });
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Verifies completed-work references on Main using fresh off-Main Native handoff snapshots. */
export async function verifyKnowledgeProposalWorkHistoryAsync(
  input: Omit<
    VerifyKnowledgeProposalWorkHistoryStepsInput,
    'store' | 'readNativeBackendHandoff'
  > & {
    /** Product Turn and Item owner. */
    readonly store: FsStore;
  }
): Promise<KnowledgeProposalWorkHistoryVerification> {
  if (!input.coreDb) return verifyKnowledgeProposalWorkHistory(input);
  return withWorkerContextHandoffs(input.coreDb.dataRoot, (readNativeBackendHandoff) =>
    verifyKnowledgeProposalWorkHistorySteps({ ...input, readNativeBackendHandoff })
  );
}

/**
 * Verifies completed-work references via off-Main Native handoff snapshots and returns a
 * single-use reader of those exact reads for an immediately-following synchronous admission step.
 */
export async function verifyKnowledgeProposalWorkHistoryWithReader(
  input: Omit<
    VerifyKnowledgeProposalWorkHistoryStepsInput,
    'store' | 'readNativeBackendHandoff'
  > & {
    /** Product Turn and Item owner. */
    readonly store: FsStore;
  }
): Promise<{
  readonly value: KnowledgeProposalWorkHistoryVerification;
  readonly readNativeBackendHandoff: RecordedWorkerContextHandoffRead | undefined;
}> {
  if (!input.coreDb) {
    return {
      value: verifyKnowledgeProposalWorkHistory(input),
      readNativeBackendHandoff: undefined,
    };
  }
  return withWorkerContextHandoffsAndReader(input.coreDb.dataRoot, (readNativeBackendHandoff) =>
    verifyKnowledgeProposalWorkHistorySteps({ ...input, readNativeBackendHandoff })
  );
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* verifyKnowledgeProposalWorkHistorySteps(
  input: VerifyKnowledgeProposalWorkHistoryStepsInput
): Generator<void, KnowledgeProposalWorkHistoryVerification, void> {
  return yield* verifyKnowledgeProposalWorkHistoryWithOwners(input, {
    readTurnById: (turnId) => input.store.getTurnByIdSteps(turnId),
    readThreadTurns: (workspaceId, threadId) =>
      input.store.listThreadTurnsSteps(workspaceId, threadId),
    readTrace: (traceInput, coreDb, workspaceDb) =>
      readPortableWorkerContextPackageTraceSteps({
        ...traceInput,
        authorities: createWorkerContextPackageAuthorityStepReader({
          coreDb,
          store: input.store,
          workspaceDb,
          readNativeBackendHandoff: input.readNativeBackendHandoff,
        }),
      }),
  });
}

/** Preserve ordinary owner selections without enclosing filesystem or S39 verification in SQL. */
function* verifyKnowledgeProposalWorkHistoryWithOwners(
  input: VerifyKnowledgeProposalWorkHistoryStepsInput,
  leaves: {
    readonly readTurnById: (
      turnId: string
    ) => Generator<void, ReturnType<FsStore['getTurnById']>, void>;
    readonly readThreadTurns: (
      workspaceId: string,
      threadId: string
    ) => Generator<void, ReturnType<FsStore['listThreadTurns']>, void>;
    readonly readTrace: (
      traceInput: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly workspaceRoot: string;
      },
      coreDb: CoreDb,
      workspaceDb: WorkspaceDb
    ) => Generator<void, ReturnType<typeof readPortableWorkerContextPackageTrace>, void>;
  }
): Generator<void, KnowledgeProposalWorkHistoryVerification, void> {
  const workReferences = input.sourceReferences.filter((reference) =>
    /^(?:turn|item|context-package):/.test(reference)
  );
  if (workReferences.length === 0) {
    return {
      verifiedExternalReferences: [],
    };
  }

  const turnReferences = workReferences.filter((reference) => reference.startsWith('turn:'));
  const itemReferences = workReferences.filter((reference) => reference.startsWith('item:'));
  const contextReferences = workReferences.filter((reference) =>
    reference.startsWith('context-package:')
  );
  if (
    workReferences.length !== 3 ||
    turnReferences.length !== 1 ||
    itemReferences.length !== 1 ||
    contextReferences.length !== 1 ||
    !input.coreDb ||
    !input.workspaceDb
  ) {
    throw new KnowledgePageValidationError();
  }

  const turnId = turnReferences[0]!.slice('turn:'.length);
  const itemId = itemReferences[0]!.slice('item:'.length);
  const contextMatch = /^context-package:([^@]+)@(ctxpkg_sha256_[a-f0-9]{64})$/.exec(
    contextReferences[0]!
  );
  try {
    if (!contextMatch || contextMatch[1] !== turnId) {
      throw new Error('Completed-work reference lineage does not match.');
    }
    const turn = yield* leaves.readTurnById(turnId);
    if (workspaceIdForOwner(turn.owner) !== input.workspaceId || turn.status !== 'completed') {
      throw new Error('Completed-work Turn is not eligible.');
    }

    const threadTurns = yield* leaves.readThreadTurns(input.workspaceId, turn.threadId);
    const finalAssistantItem = threadTurns
      .flatMap((turn) => turn.items)
      .filter(
        (item) =>
          item.turnId === turn.id &&
          item.type === 'assistant-message' &&
          item.status === 'completed'
      )
      .at(-1);
    if (!finalAssistantItem || finalAssistantItem.id !== itemId) {
      throw new Error('Completed-work Item is not the final assistant result.');
    }

    const traceInput = {
      workspaceId: input.workspaceId,
      threadId: turn.threadId,
      turnId,
      workspaceRoot: resolveDataRootPath(
        input.workspaceDb.dataRoot,
        'workspaces',
        input.workspaceId
      ),
    };
    const { trace, verification } = yield* leaves.readTrace(
      traceInput,
      input.coreDb,
      input.workspaceDb
    );
    if (
      (verification !== 'strict' && !input.allowImportedHistory) ||
      trace.goalId !== null ||
      trace.taskId !== null ||
      trace.knowledgeSelectionInput === null ||
      trace.contextPackageDigest !== contextMatch[2]
    ) {
      throw new Error('Completed-work Context Package is not an exact direct-Task trace.');
    }
  } catch {
    throw new KnowledgePageValidationError();
  }

  return {
    verifiedExternalReferences: workReferences,
  };
}

/**
 * Resolves source-only proof from exact published Git bytes and the existing source/work owners.
 *
 * @param input Exact notebook selection and current Source, Turn, Item, and S39 authorities.
 * @returns Exact Page and digest keyed source proofs; these never grant a human Review.
 */
/** Narrow borrowed-read input for cooperative Workspace Knowledge reference proof resolution. */
export interface ResolveWorkspaceKnowledgeReferenceProofsStepsInput
  extends CompletedWorkNativeRead {
  /** Core scheduler and worker-session authority when available. */
  readonly coreDb: CoreDb | undefined;
  /** Product Page, Source, Turn, and Item read capability. */
  readonly store: NativeProductReads;
  /** Workspace S39 authority when available. */
  readonly workspaceDb: WorkspaceDb | undefined;
  /** Workspace that must own every referenced record. */
  readonly workspaceId: string;
  /** Exact published commit selected by this request, or current published at initial admission. */
  readonly notebookRevision?: string | undefined;
  /** Exact selected page identities; omission requests the full current notebook inventory. */
  readonly pageIds?: readonly string[] | undefined;
  /** Exact content from this already loaded synchronous boundary, with no authority grant. */
  readonly notebookRead?: WorkspaceNotebookRead | undefined;
  readonly requirePreparedMatch?: boolean | undefined;
  /** Workspace metadata already verified on the Storage Read Worker in this admitted turn (MT-05). */
  readonly verifiedWorkspaceMetadata?:
    | { readonly id: string; readonly importedFrom?: unknown }
    | undefined;
}

export function resolveWorkspaceKnowledgeReferenceProofs(
  input: Omit<ResolveWorkspaceKnowledgeReferenceProofsStepsInput, 'store'> & {
    /** Product Page, Source, Turn, and Item owner. */
    readonly store: FsStore;
  }
): ReadonlyMap<string, KnowledgePageReferenceProof> {
  const steps = resolveWorkspaceKnowledgeReferenceProofsWithOwners(
    input,
    // biome-ignore lint/correctness/useYield: Synchronous host leaf reads return without yielding.
    function* (sourceReferences, allowImportedHistory) {
      return verifyKnowledgeProposalWorkHistory({
        ...input,
        sourceReferences,
        allowImportedHistory,
      });
    }
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* resolveWorkspaceKnowledgeReferenceProofsSteps(
  input: ResolveWorkspaceKnowledgeReferenceProofsStepsInput
): Generator<void, ReadonlyMap<string, KnowledgePageReferenceProof>, void> {
  return yield* resolveWorkspaceKnowledgeReferenceProofsWithOwners(
    input,
    (sourceReferences, allowImportedHistory) =>
      verifyKnowledgeProposalWorkHistorySteps({
        ...input,
        sourceReferences,
        allowImportedHistory,
      })
  );
}

/** Carries the ordinary-versus-released boundary through nested work-history proof. */
function* resolveWorkspaceKnowledgeReferenceProofsWithOwners(
  input: ResolveWorkspaceKnowledgeReferenceProofsStepsInput,
  verifyWorkHistory: (
    sourceReferences: readonly string[],
    allowImportedHistory: boolean
  ) => Generator<void, KnowledgeProposalWorkHistoryVerification, void>
): Generator<void, ReadonlyMap<string, KnowledgePageReferenceProof>, void> {
  const referenceProofs = new Map<string, KnowledgePageReferenceProof>();
  const dataRoot = input.store.getDataRoot();
  if (!dataRoot) return referenceProofs;
  const workspaceRoot = join(dataRoot, 'workspaces', input.workspaceId);
  const verifiedSelection =
    input.notebookRead?.selection.verifiedAsync &&
    input.notebookRead.selection.workspaceRoot === workspaceRoot
      ? input.notebookRead.selection
      : undefined;
  const knowledgeBaseId = verifiedSelection
    ? verifiedSelection.head.knowledgeBaseId
    : readDefaultKnowledgeBaseId({
        dataRoot,
        scope: { kind: 'workspace', workspaceId: input.workspaceId },
      });
  const pageScopeId = `page/workspace/${input.workspaceId}/${knowledgeBaseId}`;
  if (!verifiedSelection && !input.workspaceDb) throw new NotebookError('recovery_required');
  const selection =
    verifiedSelection ??
    readWorkspaceNotebookSelection({
      workspaceDb: input.workspaceDb,
      workspaceRoot,
      knowledgeBaseId,
      preparedSelection: input.notebookRead?.selection,
      ...(input.requirePreparedMatch ? { requirePreparedMatch: true } : {}),
    });
  const notebook = selection.notebook;
  const prepared = currentWorkspaceNotebookRead(input.notebookRead, workspaceRoot, selection);
  const revision =
    input.notebookRevision ?? prepared?.current.revision ?? notebook.publishedRevision();
  if (!prepared && input.notebookRevision !== undefined) notebook.history({ revision, limit: 1 });
  const record =
    prepared && (revision === prepared.current.revision ? prepared.current : prepared.selected);
  if (record && record.revision !== revision) throw new NotebookError('recovery_required');
  const entries = record ? record.entries : notebook.inspectRevision(revision).entries;
  const ids = input.pageIds ?? Object.keys(entries).map((path) => path.slice(0, -3));
  // Source-free pages need no Source byte or metadata backend. Resolve only the references actually read.
  let sources: Map<string, string | null> | undefined;
  const files = record
    ? record.files
    : notebook.readRevision(
        revision,
        ids.filter((id) => Object.hasOwn(entries, `${id}.md`)).map((id) => `${id}.md`)
      ).files;
  for (const id of ids) {
    yield;
    const path = `${id}.md`;
    if (!Object.hasOwn(entries, path)) continue;
    // Read-integrity failures are not source ineligibility and must remain explicit.
    const content = files[path]!;
    const parsed = parseOkfDocument({ path: `knowledge/pages/${path}`, content });
    if (!parsed.ok || parsed.document.reserved) continue;
    const references = stringListFrontmatterField(parsed.document, 'source_refs');
    if (!references) continue;
    const sourceReferences = [...new Set(references)].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right))
    );
    try {
      const work = yield* verifyWorkHistory(
        sourceReferences,
        // Import evidence remains read-only history, never a decision for another publication.
        Boolean(
          input.verifiedWorkspaceMetadata?.id === input.workspaceId
            ? input.verifiedWorkspaceMetadata.importedFrom
            : input.store.getWorkspace(input.workspaceId).importedFrom
        )
      );
      const verified = new Set(work.verifiedExternalReferences);
      for (const reference of sourceReferences) {
        if (reference.startsWith('source:')) {
          sources ??= new Map(
            (prepared?.sources
              ? [...prepared.sources.values()].map(({ source }) => source)
              : input.store.listKnowledgeSources(input.workspaceId)
            ).map((source) => [source.id, source.contentDigest])
          );
          const resolution = resolveRegisteredKnowledgeSourceReference(reference, sources);
          if (!resolution.resolved || !resolution.targetId)
            throw new KnowledgePageValidationError();
          verified.add(reference);
        } else if (reference.startsWith('openkit:')) {
          const parsedReference = parseKnowledgePageSourceReference(reference, pageScopeId);
          if (!parsedReference) throw new KnowledgePageValidationError();
          const sourcePath = `${parsedReference.reference.objectId}.md`;
          if (!Object.hasOwn(entries, sourcePath)) throw new KnowledgePageValidationError();
          const source =
            record?.files[sourcePath] ??
            notebook.readRevision(revision, [sourcePath]).files[sourcePath]!;
          if (
            parsedReference.contentDigest !== undefined &&
            sha256(source) !== parsedReference.contentDigest
          )
            throw new KnowledgePageValidationError();
          verified.add(reference);
        } else if (!verified.has(reference)) throw new KnowledgePageValidationError();
      }
      referenceProofs.set(id, {
        contentDigest: sha256(content),
        knowledgePageId: id,
        sourceReferences,
        resolvedReferences: verified,
      });
    } catch (error) {
      if (error instanceof NotebookError) throw error;
      // Missing or contradictory current evidence supplies no source proof for these exact bytes.
    }
  }
  return referenceProofs;
}

/** Exact canonical UTF-8 content identity shared by source and page proof comparisons. */
function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}
