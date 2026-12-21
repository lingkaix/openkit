import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { KnowledgeMaintenanceResponseSchema } from '@openkit/app-api-schemas';
import {
  type ActorRef,
  allocateEntityId,
  compareCodeUnits,
  type Item,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { createAssistantHistory } from '../internal-agents/assistant-history.js';
import type { AgentTool } from '../internal-agents/internal-agent-loop.js';
import { createInternalContextEvidenceSession } from '../internal-agents/internal-context-evidence.js';
import type { KnowledgeManagerAgentRun } from '../internal-agents/knowledge-manager-agent.js';
import { verifyKnowledgeProposalWorkHistoryAsync } from '../knowledge-source-authority.js';
import type { FsStore, KnowledgeSourceRecord } from '../lib/store.js';
import {
  admitKnowledgeRetrieval,
  knowledgeSourceLineageReadable,
  readAuthorizedWorkspaceNotebookPages,
  readAuthorizedWorkspaceNotebookPagesAsync,
  readAuthorizedWorkspaceNotebookPagesWithReader,
  threadReadable,
} from '../retrieval-knowledge-adapter.js';
import {
  commandInputHash,
  type IdempotentCommandReceipt,
  type InflightIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import {
  type ControlKnowledgeAdmissionInput,
  ControlKnowledgeAdmissionInputSchema,
  type ControlKnowledgeAdmissionResult,
} from '../storage/control-store-admission-codecs.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { enterWorkspaceMutationGate } from '../storage/server-owner-bindings.js';
import { serverWorkUnavailable } from '../storage/server-work-command.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { DEFAULT_NOTEBOOK_INDEX, NotebookError } from './notebook.js';
import {
  createNotebookAgentEditing,
  NOTEBOOK_EDITING_LIMITS,
  notebookEditingDeadline,
  notebookTextExcerpt,
} from './notebook-agent-editing.js';
import { notebookAuthoringGuidance } from './notebook-authoring-guidance.js';
import { boundedNotebookDiff } from './notebook-history.js';
import {
  prepareWorkspaceNotebookRead,
  type WorkspaceNotebookRead,
} from './notebook-index-source.js';
import {
  type NotebookPublicationDependencies,
  type NotebookUpdate,
  publishWorkspaceNotebook,
} from './notebook-publication.js';
import { prepareNotebookCandidateValidation } from './notebook-validation.js';
import { createWorkspaceNotebookPublicationRevalidator } from './notebook-workspace-owner.js';
import {
  prepareWorkspaceNotebookReads,
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from './notebook-workspace-selection.js';
import {
  attributedNotebookPageBytes,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringListFrontmatterField,
} from './okf.js';
import { readSourcePointers } from './source-pointers.js';
import { publishCapturedSource } from './source-publication.js';
import { readManagedSourceText } from './source-reading.js';

type Turn = ReturnType<FsStore['getTurnById']>;

/** Opens the exact physical product owner and awaits its complete native admission; no binding is upgraded. */
export async function admitControlMaintenance(
  dataRoot: string,
  workspaceId: string | undefined,
  input: ControlKnowledgeAdmissionInput
): Promise<ControlKnowledgeAdmissionResult> {
  if (workspaceId === undefined) throw serverWorkUnavailable();
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const path = scope.path;
  const database = `workspace:${path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  return client.transition(database, { kind: 'knowledge-work', input });
}

/** Trusted request admission supplies identity and the native authority closure, never model arguments. */
export interface KnowledgeMaintenanceInput {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly requestActor?: Actor;
  readonly actor: ActorRef;
  readonly startedAt?: string;
  readonly trigger: 'request' | 'schedule';
  readonly instructions: string;
  readonly sources: readonly string[];
  readonly pageIds?: readonly string[];
  readonly tellContent?: string;
  readonly askingThreadId?: string;
  readonly askingTurnId?: string;
  readonly signal: AbortSignal;
  /** Original command facts, supplied only by the existing command owner before native admission. */
  readonly receipt?: IdempotentCommandReceipt;
  /** Required for native Worker/scheduler calls without a public request actor. */
  readonly currentAdmission?:
    | ((
        request: NotebookUpdate,
        preparedSelection?: WorkspaceNotebookSelection
      ) => ReturnType<NotebookPublicationDependencies['revalidate']>)
    | undefined;
  /** Optional async off-Main admission paired with `currentAdmission` for fresh Native handoffs. */
  readonly currentAdmissionAsync?:
    | ((
        request: NotebookUpdate,
        preparedSelection?: WorkspaceNotebookSelection
      ) => Promise<ReturnType<NotebookPublicationDependencies['revalidate']>>)
    | undefined;
  readonly clearPreparedAdmission?: (() => void) | undefined;
}

/** Existing owners and one role runner; this adapter adds no model, scheduling or record owner. */
export interface KnowledgeMaintenanceDependencies {
  readonly store: FsStore;
  readonly coreDb: CoreDb;
  readonly runtimeConfigManager: RuntimeConfigManager;
  readonly openWorkspace: (workspaceId: string) => WorkspaceDb;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly pin: (input: Pick<KnowledgeManagerAgentRun, 'turn' | 'inputs'>) => void | Promise<void>;
  readonly run: (
    input: KnowledgeManagerAgentRun
  ) => Promise<{ readonly turnId: string; readonly text: string }>;
}

/** Awaits one complete native Workspace admission; only actual Tool outcomes can report publication. */
export async function prepareKnowledgeMaintenance(
  dependencies: KnowledgeMaintenanceDependencies,
  input: KnowledgeMaintenanceInput
) {
  assertAgentWorkNotPaused(
    dependencies.runtimeConfigManager.current().openKitConfig.security?.pauseAgentWork
  );
  const { store } = dependencies;
  const userId = responsibleUserIdForActor(input.actor);
  if (!userId || (!input.requestActor && !input.currentAdmission))
    throw new NotebookError('invalid_request');
  const actor = { kind: 'user', id: userId } as const;
  admitKnowledgeRetrieval({
    workspaceId: input.workspaceId,
    access: {
      store,
      coreDb: dependencies.coreDb,
      actor: input.actor,
      requestActor: input.requestActor,
    },
  });
  if (
    input.requestActor &&
    !isWorkspaceOperationAuthorized(dependencies.coreDb, input.requestActor, input.workspaceId, {
      mutating: true,
      policyOperation: 'knowledge.write',
    })
  )
    throw new NotebookError('invalid_request');
  const workspaceDb = dependencies.openWorkspace(input.workspaceId);
  const selectNotebook = () =>
    prepareWorkspaceNotebookReads({
      workspaceDb,
      readPaths: [],
      sources: true,
      workspaceRoot: join(dependencies.coreDb.dataRoot, 'workspaces', input.workspaceId),
      knowledgeBaseId: readDefaultKnowledgeBaseId({
        dataRoot: dependencies.coreDb.dataRoot,
        scope: { kind: 'workspace', workspaceId: input.workspaceId },
      }),
    });
  let workspaceSelection = await selectNotebook();
  let notebook = workspaceSelection.notebook;
  let baseRevision = notebook.publishedRevision();
  const initialAdmissionRequest = {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    baseRevision,
    changes: [],
    summary: input.instructions,
  };
  if (input.currentAdmissionAsync) {
    try {
      await input.currentAdmissionAsync(initialAdmissionRequest, workspaceSelection);
    } finally {
      input.clearPreparedAdmission?.();
    }
  } else {
    input.currentAdmission?.(initialAdmissionRequest, workspaceSelection);
  }
  input.signal.throwIfAborted();
  const admitted = await admitControlMaintenance(dependencies.coreDb.dataRoot, input.workspaceId, {
    purpose: 'maintenance',
    ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
    actor: input.actor,
    requestId: input.requestId,
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    startedAt: input.startedAt ?? new Date().toISOString(),
    trigger: input.trigger,
    instructions: input.instructions,
    captureCoverage: store.getLiveCaptureCoverage(input.workspaceId),
    ...(input.receipt
      ? {
          receipt: ControlKnowledgeAdmissionInputSchema.shape.receipt.unwrap().parse(input.receipt),
        }
      : {}),
  });
  if (admitted.replayed) throw new NotebookError('recovery_required');
  const thread = store.getThread(input.workspaceId, admitted.threadId);
  const turn = store.getTurnById(admitted.turnId);
  const all = store
    .listThreads(input.workspaceId)
    .flatMap((thread) => store.listThreadTurns(input.workspaceId, thread.id))
    .filter((prior) => prior.id !== turn.id);
  const maintenance = all.filter((turn) => {
    const knowledge = turn.internalExecution?.knowledge;
    return (
      (knowledge?.purpose === 'maintenance' &&
        knowledge.ownerScope.kind === 'workspace' &&
        knowledge.ownerScope.workspaceId === input.workspaceId) ||
      (turn.agentId === 'knowledge-manager' &&
        ((turn.triggerSource?.kind === 'automation' &&
          turn.triggerSource.summary === 'Knowledge Manager scheduled maintenance.') ||
          (turn.triggerSource?.kind === 'system-input' &&
            turn.triggerSource.summary === 'Knowledge maintenance.')))
    );
  });
  const access = {
    store,
    coreDb: dependencies.coreDb,
    actor: input.actor,
    requestActor: input.requestActor,
    outputThreadId: thread.id,
  };
  const target = {
    dataRoot: dependencies.coreDb.dataRoot,
    workspaceId: input.workspaceId,
    access,
    notebookRevision: baseRevision,
  };
  admitKnowledgeRetrieval(target);
  const statusItem = (
    summary: string,
    failed = false,
    result?: ReturnType<typeof response>
  ): Item => {
    const timestamp = new Date().toISOString();
    return {
      id: allocateEntityId('it'),
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
      threadId: thread.id,
      turnId: turn.id,
      type: 'status',
      ...(result ? { knowledgeMaintenanceResult: result } : {}),
      level: failed ? 'error' : 'info',
      title: 'Knowledge maintenance',
      summary,
      status: failed ? 'failed' : 'completed',
      createdAt: timestamp,
      completedAt: timestamp,
    };
  };
  const status = async (...args: Parameters<typeof statusItem>) => {
    await store.createItem(statusItem(...args));
  };
  const response = (
    outcome: 'published' | 'review-required' | 'no-change' | 'skipped' | 'failed',
    summary: string,
    extra: { notebookRevision?: string; candidateRevision?: string; proposalId?: string } = {}
  ) =>
    KnowledgeMaintenanceResponseSchema.parse({
      threadId: thread.id,
      turnId: turn.id,
      outcome,
      notebookRevision: baseRevision,
      summary,
      ...extra,
    });
  let activeAdmissionRequest: NotebookUpdate | undefined;
  let activeAdmissionSelection: WorkspaceNotebookSelection | undefined;
  let activeAdmissionPreparedSources = true;
  const defaultRevalidator = createWorkspaceNotebookPublicationRevalidator(() => ({
    ...dependencies,
    workspaceDb,
    requestActor: input.requestActor!,
    actor,
    notebook: activeAdmissionSelection!.notebook,
    preparedSelection: activeAdmissionPreparedSources ? activeAdmissionSelection : undefined,
    scopeSchemaText: activeAdmissionSelection!.scopeSchemaText,
    request: activeAdmissionRequest!,
  }));
  const admission = (
    request: NotebookUpdate,
    preparedSelection = workspaceSelection,
    preparedSources = true
  ) => {
    workspaceSelection = preparedSelection;
    if (input.currentAdmission) {
      return input.currentAdmission(request, preparedSources ? preparedSelection : undefined);
    }
    activeAdmissionRequest = request;
    activeAdmissionSelection = preparedSelection;
    activeAdmissionPreparedSources = preparedSources;
    return defaultRevalidator.revalidate();
  };
  const admissionAsync = async (
    request: NotebookUpdate,
    preparedSelection = workspaceSelection,
    preparedSources = true
  ) => {
    workspaceSelection = preparedSelection;
    if (input.currentAdmissionAsync) {
      return input.currentAdmissionAsync(request, preparedSources ? preparedSelection : undefined);
    }
    if (input.currentAdmission) {
      return input.currentAdmission(request, preparedSources ? preparedSelection : undefined);
    }
    activeAdmissionRequest = request;
    activeAdmissionSelection = preparedSelection;
    activeAdmissionPreparedSources = preparedSources;
    return defaultRevalidator.revalidateAsync();
  };
  const clearPreparedAdmission = () => {
    input.clearPreparedAdmission?.();
    defaultRevalidator.clearPreparedRevalidate();
  };
  const admissionStandalone = async (
    request: NotebookUpdate,
    preparedSelection = workspaceSelection,
    preparedSources = true
  ) => {
    try {
      return await admissionAsync(request, preparedSelection, preparedSources);
    } finally {
      clearPreparedAdmission();
    }
  };
  const empty = {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    baseRevision,
    changes: [],
    summary: input.instructions,
  };
  let outcome: ReturnType<typeof response> | undefined;
  let outcomeStatusRecorded = false;
  const recordOutcome = async () => {
    if (outcome && !outcomeStatusRecorded) {
      await status(outcome.summary, false, outcome);
      outcomeStatusRecorded = true;
    }
  };
  let closed = false;
  const close = () => {
    if (!closed) {
      workspaceDb.sqlite.close();
      closed = true;
    }
  };
  const fail = async () => {
    try {
      const current = store.getTurnById(turn.id);
      const retained = current.items.findLast(
        (item) => item.type === 'status' && item.knowledgeMaintenanceResult
      );
      const result =
        outcome ??
        (retained?.type === 'status'
          ? KnowledgeMaintenanceResponseSchema.parse(retained.knowledgeMaintenanceResult)
          : response(
              'failed',
              current.error?.message ?? 'Knowledge maintenance failed. Inspect its retained Turn.'
            ));
      if (!isSealedTurnTerminal(current.status)) {
        if (!outcomeStatusRecorded) await status(result.summary, true, result);
        await store.updateTurn(turn.id, {
          status: input.signal.aborted ? 'cancelled' : 'failed',
          completedAt: new Date().toISOString(),
          error: { code: 'knowledge_maintenance_failed', message: result.summary },
        });
      }
      return result;
    } finally {
      close();
    }
  };
  const settled = (result: ReturnType<typeof response>) => {
    close();
    return { turnId: turn.id, execute: async () => result, fail };
  };
  try {
    await admissionStandalone(empty);
    if (admitted.busy) {
      const skipped = response('skipped', 'Another notebook maintenance Turn is still active.');
      if (turn.status !== 'completed' || !turn.completedAt)
        throw new NotebookError('recovery_required');
      // Busy admission has no completion envelope yet; publish its actual Status with the first terminal tuple.
      await store.completeTurn(
        turn.id,
        { status: 'completed', completedAt: turn.completedAt },
        { items: [statusItem(skipped.summary, false, skipped)] }
      );
      return settled(skipped);
    }
  } catch {
    return settled(await fail());
  }
  let started = false;
  return {
    turnId: turn.id,
    fail,
    execute: async () => {
      if (started || closed) throw new NotebookError('invalid_request');
      started = true;
      try {
        const files: Record<string, string> = {};
        const sourceFiles: Record<string, string> = {};
        const admittedReferences = new Set<string>();
        let bytes = 0;
        const admitBytes = (text: string) => {
          bytes += Buffer.byteLength(text);
          if (
            Buffer.byteLength(text) > NOTEBOOK_EDITING_LIMITS.fileBytes ||
            bytes > NOTEBOOK_EDITING_LIMITS.workspaceBytes
          )
            throw new NotebookError('invalid_request');
        };
        const sources = new Map<string, KnowledgeSourceRecord>();
        const sourceOwner = {
          dataRoot: dependencies.coreDb.dataRoot,
          ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
        };
        const currentPointers = () => {
          const selection = readWorkspaceNotebookSelection({
            workspaceDb,
            workspaceRoot: workspaceSelection.workspaceRoot,
            knowledgeBaseId: readDefaultKnowledgeBaseId({
              dataRoot: sourceOwner.dataRoot,
              scope: sourceOwner.ownerScope,
            }),
            preparedSelection: workspaceSelection,
          });
          return readSourcePointers(sourceOwner, undefined, selection);
        };
        // Captured Source lineage is immutable; current audience and canonical digest are still checked on every use.
        const readSource = async (source: KnowledgeSourceRecord) => {
          if (!knowledgeSourceLineageReadable(target, source))
            throw new NotebookError('invalid_request');
          const pointer = readSourcePointers(sourceOwner, undefined, workspaceSelection).get(
            source.id
          );
          if (!pointer || pointer.source.contentDigest !== source.contentDigest)
            throw new NotebookError('recovery_required');
          const delivered = await readManagedSourceText({ owner: sourceOwner, pointer, access });
          if (
            delivered.status !== 'ok' ||
            !knowledgeSourceLineageReadable(target, source) ||
            currentPointers().get(source.id)?.source.contentDigest !== source.contentDigest
          )
            throw new NotebookError('recovery_required');
          return delivered.value;
        };
        const capture = async (
          content: string,
          threadId: string,
          turnId: string,
          title: string
        ) => {
          if (Buffer.byteLength(content) > NOTEBOOK_EDITING_LIMITS.fileBytes)
            throw new NotebookError('invalid_request');
          const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
          // A prior capture can advance the SQL head; prepare that live pointer tree before reading it.
          const pointers = readSourcePointers(sourceOwner, undefined, await selectNotebook());
          const prior = [...pointers.values()].find(
            ({ source }) =>
              source.originatingTurnId === turnId &&
              source.originatingThreadId === threadId &&
              source.contentDigest === digest
          );
          let source = prior && { ...prior.source, workspaceId: input.workspaceId };
          if (!source) {
            const producer:
              | (ActorRef & { readonly kind: 'user' | 'agent' | 'integration' })
              | null =
              input.actor.kind === 'user'
                ? input.actor
                : input.actor.kind === 'agent'
                  ? { ...input.actor, kind: 'agent' }
                  : input.actor.kind === 'integration' &&
                      input.requestActor?.kind === 'token' &&
                      input.requestActor.tokenScope === 'user' &&
                      responsibleUserIdForActor(input.actor) === input.requestActor.userId
                    ? { ...input.actor, kind: 'integration' }
                    : null;
            if (!producer) throw new NotebookError('invalid_request');
            const now = new Date().toISOString();
            const metadata = {
              id: allocateEntityId('ks'),
              kind: 'document' as const,
              title,
              uri: null,
              contentDigest: digest,
              originatingThreadId: threadId,
              originatingTurnId: turnId,
              originatingFileId: null,
              capturedAt: now,
              createdAt: now,
              updatedAt: now,
            };
            const captured = await publishCapturedSource(
              {
                owner: sourceOwner,
                database: { kind: 'workspace', workspaceDb },
                access,
                producer,
                requestId: randomUUID(),
                commandInput: { maintenanceRequestId: input.requestId, source: metadata },
                captureChannel: 'knowledge.source.register',
                sourceTurnId: input.actor.kind === 'integration' ? null : turn.id,
                revalidatePublication: () => {
                  // Capture advances its own SQL head before this post-ACK check. Its Source owner
                  // retains current admission; the editor snapshot is pinned afresh after capture.
                  admission(
                    { ...empty, baseRevision: notebook.publishedRevision() },
                    workspaceSelection,
                    false
                  );
                },
              },
              metadata,
              Buffer.from(content)
            );
            source = { ...captured.source, workspaceId: input.workspaceId };
          }
          sources.set(source.id, source);
          return source;
        };
        const processed = new Set(
          maintenance
            .filter((prior) => prior.status === 'completed')
            .flatMap(
              (prior) =>
                prior.internalExecution?.knowledge?.sourceRange.map((range) => range.turnId) ?? []
            )
        );
        const ranges: NonNullable<
          NonNullable<Turn['internalExecution']>['knowledge']
        >['sourceRange'] = [];
        const eligible = all
          .filter(
            (prior) =>
              prior.status === 'completed' &&
              prior.internalExecution?.roleId !== 'knowledge-manager' &&
              prior.agentId !== 'knowledge-manager' &&
              !processed.has(prior.id) &&
              store.getThread(input.workspaceId, prior.threadId).entryPath !==
                'knowledge-manager' &&
              threadReadable(target, prior.threadId)
          )
          .sort((left, right) => compareCodeUnits(left.completedAt ?? '', right.completedAt ?? ''));
        for (const prior of eligible.slice(-8)) {
          // Human expressions are evidence; unreviewed generated replies are never recast as factual Sources.
          const items = prior.items.filter(
            (item) =>
              item.type === 'user-message' &&
              item.actor.kind === 'user' &&
              item.status === 'completed'
          );
          if (!items.length) continue;
          await capture(
            JSON.stringify(items),
            prior.threadId,
            prior.id,
            'Selected conversation expressions'
          );
          ranges.push({
            threadId: prior.threadId,
            turnId: prior.id,
            firstItemId: items[0]!.id,
            lastItemId: items.at(-1)!.id,
          });
        }
        const suppliedSource = input.tellContent
          ? await capture(
              input.tellContent,
              input.askingThreadId ?? thread.id,
              input.askingTurnId ?? turn.id,
              'Supplied knowledge information'
            )
          : undefined;
        const instructions = suppliedSource
          ? `${input.instructions} This knowledge.tell request supplies information in source:${suppliedSource.id}@${suppliedSource.contentDigest}. Integrate that Source, preserving evidence, conflicts and unknowns. The overview and prior human notebook edits are separate context; equality between them does not mean the supplied information is already integrated. If the information is already represented, a native no-change outcome is valid. Otherwise edit the admitted notebook snapshot, keep its overview current, then submit those edits under the existing publication and Review rules. For complete Pages intended for ordinary retrieval, stage openkit_status: active and portable status: stable before submission. Use draft lifecycle and portable draft status for deliberately unfinished Pages. Review considers the exact submitted lifecycle. Source capture alone is not notebook page integration.`
          : input.instructions;
        // Native Source capture advances the selected SQL head. Pin the editor and model only after capture.
        workspaceSelection = await selectNotebook();
        notebook = workspaceSelection.notebook;
        baseRevision = notebook.publishedRevision();
        target.notebookRevision = baseRevision;
        empty.baseRevision = baseRevision;
        const authoringGuidance = notebookAuthoringGuidance(
          (await admissionStandalone(empty)).scopeSchemaText,
          {
            kind: 'workspace',
            workspaceId: input.workspaceId,
          }
        );
        const selectedPages = input.pageIds ? new Set([...input.pageIds, 'index']) : undefined;
        const selectedPaths = Object.keys(notebook.inspectRevision(baseRevision).entries)
          .sort()
          .filter((path) => !selectedPages || selectedPages.has(path.slice(0, -3)));
        await notebook.preloadRevisionAsync(baseRevision, { paths: selectedPaths, sources: false });
        const selectedFiles = notebook.readRevision(baseRevision, selectedPaths).files;
        for (const path of selectedPaths) {
          const content = selectedFiles[path]!;
          const parsed = parseOkfDocument({ path, content });
          if (!parsed.ok) throw new NotebookError('recovery_required');
          if (
            !selectedPages &&
            path !== 'index.md' &&
            (parsed.document.reserved || parsed.document.frontmatter.openkit_status !== 'active')
          )
            continue;
          admitBytes(content);
          files[path] = content;
          for (const ref of stringListFrontmatterField(parsed.document, 'source_refs') ?? [])
            admittedReferences.add(ref);
        }
        const pageReads = new Map<string, WorkspaceNotebookRead>();
        const preparedPageHandoffs = new Map<
          string,
          Parameters<typeof readAuthorizedWorkspaceNotebookPages>[0]['readNativeBackendHandoff']
        >();
        const readPages = (revision: string, pageIds: readonly string[]) =>
          readAuthorizedWorkspaceNotebookPages({
            ...target,
            notebookRevision: revision,
            pageIds,
            notebookRead: pageReads.get(revision),
            readNativeBackendHandoff: preparedPageHandoffs.get(revision),
          });
        const readPagesAsync = async (revision: string, pageIds: readonly string[]) =>
          readAuthorizedWorkspaceNotebookPagesAsync({
            ...target,
            notebookRevision: revision,
            pageIds,
            notebookRead: pageReads.get(revision),
          });
        const readPagesWithReader = async (revision: string, pageIds: readonly string[]) => {
          const result = await readAuthorizedWorkspaceNotebookPagesWithReader({
            ...target,
            notebookRevision: revision,
            pageIds,
            notebookRead: pageReads.get(revision),
          });
          preparedPageHandoffs.set(revision, result.readNativeBackendHandoff);
          return result.value;
        };
        const preparePages = async (revision: string, pageIds: readonly string[]) => {
          const previous = pageReads.get(revision);
          const requested = [
            ...new Set([
              ...pageIds,
              ...Object.keys(previous?.selected.files ?? {}).map((path) => path.slice(0, -3)),
            ]),
          ];
          await workspaceSelection.notebook.preloadRevisionAsync(revision, {
            paths: requested.map((id) => `${id}.md`),
            sources: false,
          });
          const view = await prepareWorkspaceNotebookRead({
            ...target,
            selection: workspaceSelection,
            notebookRevision: revision,
            pageIds: requested,
          });
          pageReads.set(revision, {
            ...view,
            sources: readSourcePointers(sourceOwner, undefined, workspaceSelection),
          });
        };
        const initialPageIds = Object.keys(files).map((path) => path.slice(0, -3));
        await preparePages(baseRevision, initialPageIds);
        await readPagesWithReader(baseRevision, initialPageIds);
        // Omitted base files stay immutable; an explicit selection may include non-active pages.
        for (const id of input.pageIds ?? []) {
          if (!Object.hasOwn(files, `${id}.md`)) throw new NotebookError('invalid_request');
        }
        const registered = new Map(
          [...currentPointers()].map(([id, { source }]) => [id, source.contentDigest])
        );
        const editableSources = new Set(suppliedSource ? [suppliedSource.id] : []);
        for (const supplied of input.sources) {
          const resolution = resolveRegisteredKnowledgeSourceReference(
            supplied.startsWith('source:') ? supplied : `source:${supplied}`,
            registered
          );
          if (!resolution.resolved || !resolution.targetId)
            throw new NotebookError('invalid_request');
          editableSources.add(resolution.targetId);
          const pointer = currentPointers().get(resolution.targetId);
          if (!pointer) throw new NotebookError('invalid_request');
          sources.set(resolution.targetId, { ...pointer.source, workspaceId: input.workspaceId });
        }
        for (const source of sources.values()) {
          const text = await readSource(source);
          admitBytes(text);
          sourceFiles[source.id] = text;
          admittedReferences.add(`source:${source.id}@${source.contentDigest}`);
        }
        await notebook.preloadRevisionAsync(baseRevision, {
          paths: [...editableSources].map((id) => `@sources/${id}.md`),
          sources: false,
        });
        for (const id of editableSources) {
          const path = `@sources/${id}.md`;
          const content = notebook.readContent(baseRevision, [path])[path]!;
          admitBytes(content);
          files[path] = content;
          const parsed = parseOkfDocument({ path, content });
          if (!parsed.ok) throw new NotebookError('recovery_required');
          for (const ref of stringListFrontmatterField(parsed.document, 'source_refs') ?? [])
            admittedReferences.add(ref);
        }
        const historyReads: Array<{ notebookRevision: string; path: string; content: string }> = [];
        const assertCurrent = () => {
          input.signal.throwIfAborted();
          admitKnowledgeRetrieval(target);
          admission(empty);
          let pointers: ReturnType<typeof currentPointers> | undefined;
          for (const source of sources.values()) {
            if (!knowledgeSourceLineageReadable(target, source))
              throw new NotebookError('recovery_required');
            pointers ??= currentPointers();
            if (pointers.get(source.id)?.source.contentDigest !== source.contentDigest)
              throw new NotebookError('recovery_required');
          }
          readPages(
            baseRevision,
            Object.keys(files)
              .filter((path) => !path.startsWith('@sources/'))
              .map((path) => path.slice(0, -3))
          );
          // Group one immutable revision per read; each group still rechecks current source and audience authority.
          const historyByRevision = new Map<string, typeof historyReads>();
          for (const selection of historyReads) {
            const selections = historyByRevision.get(selection.notebookRevision) ?? [];
            selections.push(selection);
            historyByRevision.set(selection.notebookRevision, selections);
          }
          for (const [notebookRevision, selections] of historyByRevision) {
            const pages = new Map(
              readPages(notebookRevision, [
                ...new Set(selections.map(({ path }) => path.slice(0, -3))),
              ]).pages.map((page) => [page.path, page.content])
            );
            for (const selection of selections)
              if (pages.get(selection.path) !== selection.content)
                throw new NotebookError('recovery_required');
          }
        };
        const assertCurrentAsync = async () => {
          input.signal.throwIfAborted();
          admitKnowledgeRetrieval(target);
          await admissionAsync(empty);
          let pointers: ReturnType<typeof currentPointers> | undefined;
          for (const source of sources.values()) {
            if (!knowledgeSourceLineageReadable(target, source))
              throw new NotebookError('recovery_required');
            pointers ??= currentPointers();
            if (pointers.get(source.id)?.source.contentDigest !== source.contentDigest)
              throw new NotebookError('recovery_required');
          }
          const basePageIds = Object.keys(files)
            .filter((path) => !path.startsWith('@sources/'))
            .map((path) => path.slice(0, -3));
          const historyByRevision = new Map<string, typeof historyReads>();
          for (const selection of historyReads) {
            const selections = historyByRevision.get(selection.notebookRevision) ?? [];
            selections.push(selection);
            historyByRevision.set(selection.notebookRevision, selections);
          }
          // Prepare one union per revision so a same-revision human edit never overwrites the base reader.
          const pageIdsByRevision = new Map<string, Set<string>>();
          pageIdsByRevision.set(baseRevision, new Set(basePageIds));
          for (const [notebookRevision, selections] of historyByRevision) {
            const ids = pageIdsByRevision.get(notebookRevision) ?? new Set<string>();
            for (const { path } of selections) ids.add(path.slice(0, -3));
            pageIdsByRevision.set(notebookRevision, ids);
          }
          for (const [notebookRevision, ids] of pageIdsByRevision) {
            const pages = new Map(
              (await readPagesWithReader(notebookRevision, [...ids])).pages.map((page) => [
                page.path,
                page.content,
              ])
            );
            for (const selection of historyByRevision.get(notebookRevision) ?? [])
              if (pages.get(selection.path) !== selection.content)
                throw new NotebookError('recovery_required');
          }
        };
        const assertCurrentStandalone = async () => {
          try {
            await assertCurrentAsync();
          } finally {
            clearPreparedAdmission();
          }
        };
        const settings = () =>
          findWorkspaceConfig(dependencies.runtimeConfigManager.current(), input.workspaceId)
            ?.config.workspace.knowledgeMaintenance ?? {
            enabled: false,
            reviewRequiredPageIds: [],
          };
        const controller = new AbortController();
        const editor = createNotebookAgentEditing({
          notebook,
          baseRevision,
          requestId: input.requestId,
          files,
          sources: sourceFiles,
          signal: AbortSignal.any([input.signal, controller.signal]),
          /** The editor exists before pinning; Tool access reads the actual admitted budget. */
          get deadlineMs() {
            return notebookEditingDeadline(store.getTurnById(turn.id));
          },
          revalidate: assertCurrent,
          submit: async (edit) => {
            if (edit.changes.length > NOTEBOOK_EDITING_LIMITS.changedFiles)
              throw new NotebookError('invalid_request', undefined, [
                'notebook.maintenance_change_limit',
              ]);
            const request = { ...edit, workspaceId: input.workspaceId };
            const refs = [
              ...new Set(
                edit.changes.flatMap(({ path, content }) => {
                  if (content === null) return [];
                  const parsed = parseOkfDocument({ path, content });
                  if (!parsed.ok) throw new NotebookError('invalid_request');
                  const refs = stringListFrontmatterField(parsed.document, 'source_refs') ?? [];
                  if (path.startsWith('@sources/')) {
                    const id = path.slice('@sources/'.length, -3);
                    const source = sources.get(id);
                    if (!editableSources.has(id) || !source)
                      throw new NotebookError('invalid_request');
                    refs.push(`source:${id}@${source.contentDigest}`);
                  }
                  return refs;
                })
              ),
            ].sort();
            if (refs.some((ref) => !admittedReferences.has(ref)))
              throw new NotebookError('invalid_request');
            // A narrow editor selection may omit unchanged base objects needed by the full candidate proof.
            await notebook.preloadRevisionAsync(baseRevision);
            await assertCurrentStandalone();
            const release = enterWorkspaceMutationGate(
              getControlStoreWorkerClient(),
              dependencies.coreDb.dataRoot,
              input.workspaceId
            );
            if (!release) throw new NotebookError('invalid_request');
            try {
              // Explain structural refusals before either native publisher or Proposal creation.
              // Both still perform their own current-authority and exact-candidate verification.
              const baseFiles = notebook.readContent(baseRevision);
              const candidateFiles = { ...baseFiles };
              for (const { path, content } of edit.changes) {
                if (content === null) delete candidateFiles[path];
                else
                  candidateFiles[path] = attributedNotebookPageBytes(
                    path,
                    content,
                    { kind: 'workspace', workspaceId: input.workspaceId },
                    'delegated'
                  );
              }
              const validatePrepared = await prepareNotebookCandidateValidation({
                ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
                base: { files: baseFiles },
                candidate: { files: candidateFiles },
                ...(await admissionStandalone(request)),
              });
              await assertCurrentStandalone();
              const facts = await admissionStandalone(request);
              const validation = validatePrepared(facts);
              if (validation.errors.length)
                throw new NotebookError(
                  'invalid_request',
                  undefined,
                  validation.errors.map(({ code }) => code),
                  validation.errors.flatMap(({ code, pageId, target }) =>
                    code === 'notebook.unresolved_page_link' &&
                    target !== undefined &&
                    edit.changes.some(({ path }) => path === `${pageId}.md`)
                      ? [{ code, pageId, target }]
                      : []
                  )
                );
              const setting = settings();
              if (
                setting.enabled &&
                !edit.changes.some(
                  ({ path, content }) =>
                    facts.reviewRequiredPageIds.includes(path.slice(0, -3)) ||
                    (content === null &&
                      Object.hasOwn(notebook.inspectRevision(baseRevision).entries, path))
                )
              ) {
                try {
                  const published = await publishWorkspaceNotebook(
                    {
                      store,
                      workspaceDb,
                      notebook,
                      actor,
                      sourceTurnId: turn.id,
                      producer: {
                        kind: 'agent',
                        id: 'knowledge-manager',
                        responsibleUserId: userId,
                      },
                      inflightCommands: dependencies.inflightCommands,
                      publicationAuthority: {
                        kind: 'delegated',
                        settingReference: `workspace:${input.workspaceId}:knowledgeMaintenance:${JSON.stringify(setting)}`,
                        settingDigest: commandInputHash(setting),
                      },
                      prepareWorkspaceProjection: async (selection) => {
                        workspaceSelection = selection;
                        for (const revision of pageReads.keys()) await preparePages(revision, []);
                      },
                      revalidate: (preparedSelection) => {
                        if (preparedSelection) workspaceSelection = preparedSelection;
                        assertCurrent();
                        if (commandInputHash(settings()) !== commandInputHash(setting))
                          throw new NotebookError('review_required');
                        return admission(request, preparedSelection);
                      },
                      revalidateAsync: async (preparedSelection) => {
                        if (preparedSelection) workspaceSelection = preparedSelection;
                        await assertCurrentAsync();
                        if (commandInputHash(settings()) !== commandInputHash(setting))
                          throw new NotebookError('review_required');
                        return admissionAsync(request, preparedSelection);
                      },
                      clearPreparedRevalidate: () => {
                        clearPreparedAdmission();
                      },
                    },
                    request
                  );
                  outcome = response('published', edit.summary, {
                    notebookRevision: published.notebookRevision,
                  });
                  return published;
                } catch (error) {
                  if (!(error instanceof NotebookError) || error.code !== 'review_required')
                    throw error;
                }
              }
              const external = (
                await verifyKnowledgeProposalWorkHistoryAsync({
                  coreDb: dependencies.coreDb,
                  workspaceDb,
                  store,
                  workspaceId: input.workspaceId,
                  sourceReferences: refs,
                })
              ).verifiedExternalReferences;
              const proposal = await store.createKnowledgeProposal({
                ...edit,
                workspaceId: input.workspaceId,
                sourceReferences: refs,
                verifiedExternalReferences: external,
                sourceTurnId: turn.id,
                producer: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: userId },
                createdAt: new Date().toISOString(),
              });
              outcome = response('review-required', edit.summary, {
                candidateRevision: proposal.candidateRevision,
                proposalId: proposal.id,
              });
              return {
                outcome: 'review_required',
                proposalId: proposal.id,
                baseRevision,
                candidateRevision: proposal.candidateRevision,
              };
            } finally {
              release();
            }
          },
        });
        const tool = (
          name: string,
          key: string,
          description: string,
          execute: (value: Record<string, string>) => Promise<unknown>
        ): AgentTool => ({
          name,
          description: `${description} Use only the admitted notebook snapshot and Sources. Notebook limits: 32 MiB total, 2 MiB per file, ${NOTEBOOK_EDITING_LIMITS.changedFiles} changed files, 64 KiB script/output. Publication needs current authority.`,
          inputSchema: {
            type: 'object',
            properties: { [key]: { type: 'string' } },
            required: [key],
            additionalProperties: false,
          },
          execute: async (value, context) => {
            const abort = () => controller.abort();
            if (context.signal.aborted) abort();
            context.signal.addEventListener('abort', abort, { once: true });
            try {
              if (
                typeof value !== 'object' ||
                value === null ||
                Array.isArray(value) ||
                Object.keys(value).length !== 1 ||
                typeof (value as Record<string, unknown>)[key] !== 'string'
              )
                throw new NotebookError('invalid_request');
              await assertCurrentAsync();
              const result = await execute(value as Record<string, string>);
              return { content: [{ type: 'text', text: JSON.stringify(result) }] };
            } catch (error) {
              if (context.signal.aborted || input.signal.aborted) throw error;
              const errorCode =
                error instanceof NotebookError ? error.code : 'notebook_tool_failed';
              const diagnostics =
                error instanceof NotebookError
                  ? [...new Set(error.diagnostics ?? [])].slice(0, 8)
                  : [];
              if (
                name === 'knowledge.notebook-workspace.update' &&
                errorCode === 'invalid_request' &&
                !diagnostics.length
              )
                diagnostics.push('notebook.script_failed');
              else if (
                name === 'knowledge.notebook.update' &&
                errorCode === 'invalid_request' &&
                !diagnostics.length
              )
                diagnostics.push('notebook.submission_refused');
              // Class labels are native constants; exception text and constructor names are untrusted.
              const exceptionClass =
                error instanceof NotebookError
                  ? 'NotebookError'
                  : error instanceof TypeError
                    ? 'TypeError'
                    : error instanceof RangeError
                      ? 'RangeError'
                      : error instanceof SyntaxError
                        ? 'SyntaxError'
                        : 'Error';
              try {
                console.warn(
                  JSON.stringify({
                    code: 'knowledge_notebook_tool_failed',
                    message: 'Workspace Knowledge notebook Tool failed.',
                    operation: name,
                    exceptionClass,
                    errorCode,
                    workspaceId: input.workspaceId,
                    threadId: thread.id,
                    turnId: turn.id,
                  })
                );
              } catch {
                // Optional process diagnostics cannot replace the native failure feedback.
              }
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      code: errorCode,
                      ...(diagnostics.length ? { diagnostics } : {}),
                      ...(error instanceof NotebookError && error.linkDiagnostics?.length
                        ? { linkDiagnostics: error.linkDiagnostics }
                        : {}),
                      message: diagnostics.includes('notebook.maintenance_change_limit')
                        ? `Maintenance permits at most ${NOTEBOOK_EDITING_LIMITS.changedFiles} changed files, including index.md. Reduce the temporary edits before resubmitting; call knowledge.result only after a successful notebook submission.`
                        : diagnostics.includes('notebook.invalid_source_edit')
                          ? 'Selected SourceSummary edits may change title, description, tags and summary text. Restore other frontmatter from the admitted summary, including source_refs and created_at; put citations on synthesized Pages. Resubmit with knowledge.notebook.update, then call knowledge.result after a successful submission.'
                          : diagnostics.includes('scope_schema.invalid_applies_to')
                            ? "Rule, Effect and Objective require applies_to as a nonempty YAML list of nonblank tool or work-step identifiers, for example applies_to: [step:report-review]. Use the supplied work's identifiers. Correct these pages, resubmit with knowledge.notebook.update, then call knowledge.result after a successful submission."
                            : diagnostics.includes('scope_schema.invalid_confidence')
                              ? 'Claim requires confidence: a finite number from zero through one. Correct the temporary Claim frontmatter before resubmitting; call knowledge.result only after a successful notebook submission.'
                              : diagnostics.includes('notebook.unresolved_page_link')
                                ? 'Repair the reported local links in the temporary notebook, then resubmit. Page links resolve relative to the containing page against the complete resulting tree, not relative to the editor filesystem root. Call knowledge.result only after a successful notebook submission.'
                                : diagnostics.includes('notebook.script_path_refused')
                                  ? 'Writable Page files use bundle-relative lowercase .md paths under the Notebook root. Original Sources and omitted base members are read-only. There are no script, scratch or non-Markdown files. mkdir, remove, copy and move use the same path rule. Correct the path, then submit the accepted pages with knowledge.notebook.update once the synthesis is ready.'
                                  : errorCode === 'notebook_tool_failed'
                                    ? 'Notebook Tool failed unexpectedly. Publication is not confirmed; inspect the notebook before starting a new request.'
                                    : 'Notebook Tool refused the request. Check the admitted notebook constraints and native diagnostic codes; publication is not confirmed.',
                    }),
                  },
                ],
              };
            } finally {
              context.signal.removeEventListener('abort', abort);
            }
          },
        });
        const nativeAuthority = {
          actorRef: input.actor,
          assertCurrent,
          requestActor: input.requestActor,
        };
        const history = createAssistantHistory({
          store,
          coreDb: dependencies.coreDb,
          workspaceId: input.workspaceId,
          threadId: thread.id,
          turnId: turn.id,
          nativeAuthority,
        });
        let submissionUnresolved = false;
        const tools: AgentTool[] = [
          history.tool,
          tool(
            'knowledge.notebook-workspace.update',
            'script',
            'Run an edit script against the admitted virtual Knowledge snapshot. This edits pages and selected Source summaries; submit the prior edits with knowledge.notebook.update.',
            (value) => editor.workspaceUpdate({ script: value.script! })
          ),
          tool(
            'knowledge.notebook.update',
            'summary',
            'Submit prior knowledge.notebook-workspace.update edits for Knowledge publication or required Review. The summary describes the edits and is not page content. Literal Source capture is not Knowledge page integration. A native no_change outcome means the editor has no page changes.',
            async (value) => {
              const previousUnresolved = submissionUnresolved;
              submissionUnresolved = true;
              try {
                const result = await editor.notebookUpdate({ summary: value.summary! });
                if (result.outcome === 'no_change') outcome = response('no-change', value.summary!);
                await recordOutcome();
                return result;
              } catch (error) {
                // A native refusal leaves the earlier result intact. An unknown effect needs inspection.
                if (error instanceof NotebookError && error.code !== 'recovery_required')
                  submissionUnresolved = previousUnresolved;
                throw error;
              }
            }
          ),
        ];
        const previous = maintenance.filter((prior) => prior.status === 'completed').at(-1)
          ?.internalExecution?.knowledge?.baseRevision;
        const humanChanges: Array<{ path: string; before: string | null; after: string | null }> =
          [];
        let cursor: string | null = baseRevision;
        let scanned = 0;
        while (cursor && cursor !== previous && scanned++ < 256) {
          await notebook.preloadRevisionAsync(cursor, { paths: [], sources: false });
          const revision = notebook.inspectRevision(cursor);
          if (revision.parentRevision)
            await notebook.preloadRevisionAsync(revision.parentRevision, {
              paths: [],
              sources: false,
            });
          const parent = revision.parentRevision
            ? notebook.inspectRevision(revision.parentRevision)
            : undefined;
          if (revision.metadata.producer.kind === 'user') {
            const changedPaths = [
              ...new Set([...Object.keys(revision.entries), ...Object.keys(parent?.entries ?? {})]),
            ].filter(
              (path) =>
                (!selectedPages || selectedPages.has(path.slice(0, -3))) &&
                revision.entries[path] !== parent?.entries[path]
            );
            const read = async (
              notebookRevision: string | undefined,
              paths: readonly string[]
            ): Promise<ReadonlyMap<string, string>> => {
              if (!notebookRevision || !paths.length) return new Map();
              const pageIds = paths.map((path) => path.slice(0, -3));
              await preparePages(notebookRevision, pageIds);
              return new Map(
                (await readPagesAsync(notebookRevision, pageIds)).pages.map((page) => [
                  page.path,
                  page.content,
                ])
              );
            };
            const beforePages = await read(
              parent?.revision,
              changedPaths.filter((path) => Boolean(parent?.entries[path]))
            );
            const afterPages = await read(
              revision.revision,
              changedPaths.filter((path) => Boolean(revision.entries[path]))
            );
            for (const path of changedPaths) {
              const before = beforePages.get(path) ?? null;
              const after = afterPages.get(path) ?? null;
              for (const [notebookRevision, content] of [
                [parent?.revision, before],
                [revision.revision, after],
              ] as const) {
                if (content === null || notebookRevision === undefined) continue;
                admitBytes(content);
                historyReads.push({ notebookRevision, path, content });
              }
              // Creation records its human caller even when navigation is the unchanged native seed.
              if (
                !parent &&
                Object.keys(revision.entries).length === 1 &&
                path === 'index.md' &&
                after === DEFAULT_NOTEBOOK_INDEX
              )
                continue;
              humanChanges.push({ path, before, after });
              if (humanChanges.length > 256) throw new NotebookError('invalid_request');
            }
          }
          cursor = revision.parentRevision;
        }
        if (cursor && cursor !== previous) throw new NotebookError('invalid_request');
        await assertCurrentAsync();
        const humanEdits = boundedNotebookDiff(humanChanges, false);
        let remaining = 64 * 1024;
        const selectedSources = [...sources.values()].map((source) => {
          const delivered = notebookTextExcerpt(sourceFiles[source.id]!, remaining);
          remaining -= Buffer.byteLength(delivered.content);
          return {
            reference: `source:${source.id}@${source.contentDigest}`,
            file: `/sources/${source.id}`,
            ...delivered,
          };
        });
        const evidenceSession = createInternalContextEvidenceSession((items) => ({
          memoryUser: null,
          store,
          coreDb: dependencies.coreDb,
          workspaceId: input.workspaceId,
          threadId: thread.id,
          nativeAuthority,
          items,
          strategy: 'compaction',
        }));
        const runInput: KnowledgeManagerAgentRun = {
          turn,
          workspaceDb,
          signal: input.signal,
          terminalItems: ({ error }) => {
            if (
              error?.code !== 'knowledge_manager_timeout' ||
              outcome ||
              submissionUnresolved ||
              !suppliedSource ||
              input.signal.aborted
            )
              return [];
            try {
              const retained = currentPointers().get(suppliedSource.id)?.source;
              if (
                retained?.contentDigest !== suppliedSource.contentDigest ||
                !knowledgeSourceLineageReadable(target, suppliedSource)
              )
                return [];
            } catch {
              return [];
            }
            const { id, contentDigest } = suppliedSource;
            const result = response(
              'failed',
              `${error.message} Source retained as source:${id}@${contentDigest}. Continue with knowledge.maintain using sourceIds ["${id}"] and a new requestId.`
            );
            return [statusItem(result.summary, true, result)];
          },
          inputs: {
            purpose: 'maintenance',
            ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
            baseRevision,
            trigger: input.trigger,
            instructions,
            sourceRange: ranges,
            ...(input.askingThreadId ? { askingThreadId: input.askingThreadId } : {}),
            ...(input.askingTurnId ? { askingTurnId: input.askingTurnId } : {}),
          },
          tools,
          assertCurrent,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    instructions,
                    notebookRevision: baseRevision,
                    authoringGuidance,
                    files: Object.keys(files),
                    selectedPageIds: input.pageIds ?? [],
                    humanEdits,
                    overview: notebookTextExcerpt(files['index.md'] ?? '', 16 * 1024),
                    sources: selectedSources,
                    sourceHistory:
                      'Supplied Source content is the authorized retained human input. Source material digests and Turn IDs are not history Item range coordinates. thread.history.read accepts only exact current-run compaction ranges.',
                    omittedEligibleTurns: Math.max(0, eligible.length - 8),
                  }),
                },
              ],
            },
          ],
          prepareEvidence: async (items, signal) => {
            await evidenceSession.prepareEvidence(items, signal);
            await assertCurrentAsync();
          },
          readEvidence: evidenceSession.readEvidence,
          resultSchema: {
            type: 'object',
            properties: { summary: { type: 'string', minLength: 1 } },
            required: ['summary'],
            additionalProperties: false,
          },
          validateResult: () => {
            if (!outcome) {
              assertCurrent();
              return 'Call knowledge.notebook.update({summary: ...}) first, including when no changes are needed. Then call knowledge.result.';
            }
            // History admission invokes this run's native assertCurrent before checking its selected ranges.
            history.assertCurrent();
          },
        };
        await dependencies.pin(runInput);
        await dependencies.run(runInput);
        await recordOutcome();
        if (!outcome) throw new NotebookError('invalid_request');
        return outcome;
      } catch {
        return await fail();
      } finally {
        clearPreparedAdmission();
        close();
      }
    },
  };
}

/** Explicit requests await the same native admission and detached execution boundary as schedules. */
export async function maintainKnowledgeAgent(
  dependencies: KnowledgeMaintenanceDependencies,
  input: KnowledgeMaintenanceInput
) {
  return (await prepareKnowledgeMaintenance(dependencies, input)).execute();
}
