import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  MEMORY_OPERATION_DEFINITIONS,
  MemoryPublicationSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { UserConfigSchema } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { readCanonicalTextFile } from '@openkit/storage';
import { z } from 'zod';
import { authorizeWorkspace } from './auth/operation-authorizer.js';
import { finishCapabilityCall, startCapabilityCall } from './capability/usage-ledger.js';
import { parseJsoncObject } from './config/jsonc.js';
import { initializeDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import { findAssistantTimeline } from './internal-agents/assistant-timeline.js';
import { pageBytesContainCredentialPattern } from './knowledge/credential-review.js';
import { applyMemoryForget, prepareMemoryForgetCommand } from './knowledge/memory-forget.js';
import {
  diffMemoryHistory,
  readMemoryHistory,
  restoreMemoryHistory,
} from './knowledge/memory-history.js';
import {
  admitMemoryContext,
  editMemoryPage,
  listMemoryPages,
  type MemoryWriter,
  memoryPageFacts,
  memoryPathExists,
  readMemoryPage,
  readMemoryUser,
  saveMemoryPage,
} from './knowledge/memory-lifecycle.js';
import {
  assertMemoryPagesNotSuppressed,
  MemoryPageUnavailableError,
  readMemorySnapshot,
} from './knowledge/memory-maintenance.js';
import { KnowledgeNotebook, NotebookError } from './knowledge/notebook.js';
import { initializeNotebookNative } from './knowledge/notebook-initialization.js';
import { DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT } from './knowledge/okf.js';
import {
  admitUserMemorySources,
  listUserKnowledgeSources,
  readUserKnowledgeSource,
  registerUserKnowledgeSource,
} from './knowledge/scoped-knowledge-sources.js';
import {
  initializeScopedNotebookNative,
  pinScopedNotebook,
  readScopedNotebookPublicationFacts,
  resolveScopedNotebookOwner,
  ScopedNotebookAccessError,
} from './knowledge/scoped-notebook-owner.js';
import {
  decideUserMemoryProposal,
  readUserMemoryProposal,
  readUserMemoryProposalPreview,
} from './knowledge/user-memory-proposals.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { admitUserMemoryCaller, admitUserMemoryRetrieval } from './retrieval-knowledge-adapter.js';
import { IdempotencyKeyConflictError, runIdempotentCommand } from './runtime/idempotent-command.js';
import { PendingRequestCommandError } from './runtime/pending-request-error.js';
import {
  notebookOperationWritingContext,
  notebookWritingContextInfluence,
  receiveNotebookOperationDisclosure,
} from './security/notebook-influence.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { ensureUserLayout, userDbPath } from './storage/fs-layout.js';
import { retrieveUserMemory } from './storage/index-rebuild.js';

/** Never infer fresh Memory from a missing notebook when a prior initialization was recorded. */
async function assertFreshMemory(dataRoot: string, userId: string): Promise<void> {
  if (await readMemorySnapshot(dataRoot, userId, 'user.memory-initialized', []))
    throw new NotebookError('recovery_required');
}

/** First explicit save retains its default KB before Notebook publication; existing or lost notebooks are never initialized again. */
function createFreshMemory(writer: MemoryWriter, input: OperationInput<'memory.create'>) {
  const owner = admitMemoryContext(writer, 'knowledge.write');
  const path = `${input.pageId}.md`;
  if (!memoryPageFacts(path, input.content)) throw new NotebookError('invalid_request');
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(owner.notebookRoot, 'notebook.git'),
  });
  const ownerScope = { kind: 'user' as const, userId: writer.userDb.userId };
  const project = (revision: string) => {
    admitMemoryContext(writer);
    assertMemoryPagesNotSuppressed(owner.notebookRoot, writer.userDb.userId, [path]);
    notebook.history({ revision, limit: 1 });
    const selected = notebook.readRevision(revision);
    admitUserMemorySources(writer, selected.files);
    if (
      selected.files[path] !== input.content ||
      selected.metadata.changeRequest.requestId !== input.requestId
    )
      throw new NotebookError('recovery_required');
    return {
      outcome: 'published' as const,
      ownerScope,
      baseRevision: null,
      notebookRevision: revision,
      changedPageIds: [input.pageId],
      receiptRef: {
        operation: 'knowledge.notebook.create' as const,
        requestId: input.requestId,
        ownerScope,
      },
    };
  };
  return runIdempotentCommand<ReturnType<typeof project>>({
    store: writer.store,
    receiptDb: writer.userDb,
    inflightCommands: writer.inflightCommands,
    command: 'knowledge.notebook.create',
    requestId: input.requestId,
    scope: { userId: writer.userDb.userId, actorId: writer.actor!.userId },
    input,
    responseKind: 'knowledge_notebook_revision',
    responseId: (result) => result.notebookRevision,
    replay: (receipt) => project(receipt.response.id),
    execute: async (receipt) => {
      if (await memoryPathExists(owner.notebookRoot)) throw new NotebookError('conflict');
      await assertFreshMemory(writer.coreDb.dataRoot, writer.userDb.userId);
      admitMemoryContext(writer, 'knowledge.write');
      if (lstatSync(owner.notebookRoot, { throwIfNoEntry: false }))
        throw new NotebookError('conflict');
      // Hold the whole page before a knowledge base or Git repository exists.
      if (pageBytesContainCredentialPattern(input.content))
        throw new NotebookError('review_required');
      // The explicit first save binds its base before Notebook publication.
      const knowledgeBaseId = initializeDefaultKnowledgeBaseId({
        dataRoot: writer.coreDb.dataRoot,
        scope: ownerScope,
      });
      const provenance = {
        ...writer,
        producer: { kind: 'user' as const, id: writer.userDb.userId },
      };
      const externallyInfluenced = await notebookWritingContextInfluence(provenance);
      const revalidateInfluence = async () => {
        if (!externallyInfluenced && (await notebookWritingContextInfluence(provenance)))
          throw new NotebookError('conflict');
      };
      const revalidate = () => {
        admitMemoryContext(writer, 'knowledge.write');
        const maintenance = writer.runtimeConfigManager
          .current()
          .userConfigs.find(({ userId }) => userId === writer.userDb.userId)
          ?.config.knowledgeMaintenance;
        if (maintenance?.reviewRequiredPageIds.includes(input.pageId))
          throw new NotebookError('review_required');
        return {
          pageScopeId: `page/user/${writer.userDb.userId}/${knowledgeBaseId}`,
          scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
          reviewRequiredPageIds: maintenance?.reviewRequiredPageIds ?? [],
          registeredSources: admitUserMemorySources(writer, { [path]: input.content })
            .registeredSources,
          resolvedReferences: new Map<string, ReadonlySet<string>>(),
        };
      };
      const revision = await initializeNotebookNative(
        {
          notebookRoot: owner.notebookRoot,
          owner: { kind: 'user', userDb: writer.userDb },
          files: { [path]: input.content },
          receipt,
          revalidateInfluence,
          revalidate,
          initialization: {
            requestId: input.requestId,
            producer: { kind: 'user', id: writer.userDb.userId },
            externallyInfluenced,
            instructionReference: `memory.create:${input.requestId}`,
          },
        },
        writer.store
      );
      return project(revision);
    },
  });
}

/** Fixed public errors preserve scope privacy and never expose Git, decoder or filesystem details. */
function memoryFailure(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof ScopedNotebookAccessError)
    throw new OperationError('memory_access_denied', 'Memory access denied.', 403);
  if (error instanceof MemoryPageUnavailableError)
    throw new OperationError('memory_unavailable', 'Memory page unavailable.', 404);
  if (error instanceof NotebookError)
    throw new OperationError(
      error.code,
      error.message,
      error.code === 'invalid_request' ? 400 : error.code === 'recovery_required' ? 503 : 409
    );
  if (error instanceof IdempotencyKeyConflictError || error instanceof PendingRequestCommandError)
    throw new OperationError(error.code, error.message, error.status);
  if (error instanceof z.ZodError)
    throw new OperationError('invalid_request', 'Invalid Memory request.', 400);
  throw error;
}

/** Joins explicit authenticated-self Memory operations to the existing User notebook and command owners. */
export function createMemoryOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  const self = async <T>(
    context: AdmittedOperationContext,
    run: (writer: MemoryWriter) => T | Promise<T>,
    initialize: boolean | 'query' = false
  ): Promise<T> => {
    const { coreDb, store, runtimeConfigManager, inflightCommands } = dependencies;
    if (!coreDb || !store || !runtimeConfigManager || !inflightCommands)
      throw new OperationError('recovery_required', 'Memory storage is unavailable.', 503);
    const actor = publicOperationActor(context);
    const target = { kind: 'user' } as const;
    try {
      resolveScopedNotebookOwner({ coreDb, actor, target });
      const { dataRoot } = coreDb;
      const { userId } = actor;
      const client = getControlStoreWorkerClient();
      const path = userDbPath(dataRoot, userId);
      const existed = await memoryPathExists(path);
      const ready = await client.readUserSnapshot(dataRoot, userId, 'user.readiness', []);
      if (ready.state === 'unavailable' && ready.reason === 'missing') {
        await context.recheckAdmission?.();
        const appeared = await memoryPathExists(path);
        const owner = resolveScopedNotebookOwner({ coreDb, actor, target });
        // A retained KB binding also proves established storage when both data families are lost.
        if (
          !initialize ||
          existed ||
          appeared ||
          lstatSync(owner.notebookRoot, { throwIfNoEntry: false }) ||
          lstatSync(join(dirname(owner.notebookRoot), 'sources'), { throwIfNoEntry: false })
        )
          throw new OperationError('recovery_required', 'Memory storage is unavailable.', 503);
        const configPath = join(dirname(owner.notebookRoot), 'config', 'user.jsonc');
        if (lstatSync(configPath, { throwIfNoEntry: false })) {
          try {
            const config = readRetainedV1(
              parseJsoncObject(readCanonicalTextFile(configPath)),
              (value) => UserConfigSchema.parse(value)
            );
            if (config.defaultKnowledgeBaseId) throw new NotebookError('recovery_required');
          } catch {
            throw new NotebookError('recovery_required');
          }
        }
        ensureUserLayout(dataRoot, userId);
        await client.open({ database: `user:${path}`, path, create: true, initialize: 'user' });
      } else if (ready.state !== 'ready' || !ready.value)
        throw new NotebookError('recovery_required');
      const userDb = await readMemoryUser(dataRoot, userId);
      await context.recheckAdmission?.();
      resolveScopedNotebookOwner({ coreDb, actor, target });
      const writer = {
        coreDb,
        userDb,
        actor,
        store,
        runtimeConfigManager,
        inflightCommands,
        ...notebookOperationWritingContext(context),
      };
      if (initialize === 'query') {
        const owner = admitMemoryContext(writer);
        const exists = await memoryPathExists(owner.notebookRoot);
        await context.recheckAdmission?.();
        admitMemoryContext(writer);
        if (!exists) {
          // The existing initialization Audit distinguishes first use from lost established pages.
          await assertFreshMemory(userDb.dataRoot, userDb.userId);
          await context.recheckAdmission?.();
          admitMemoryContext(writer);
          if (lstatSync(owner.notebookRoot, { throwIfNoEntry: false }))
            throw new NotebookError('conflict');
          await initializeScopedNotebookNative(
            {
              ...writer,
              target: { kind: 'user' },
              initialization: {
                requestId: randomUUID(),
                instructionReference: 'memory-query:first-use',
              },
            },
            store
          );
        }
        // Detect incomplete established storage before the KM query owner wraps its errors.
        const notebook = new KnowledgeNotebook({
          repositoryPath: join(owner.notebookRoot, 'notebook.git'),
        });
        const published = await notebook.preparePublishedRead({ paths: [], sources: false });
        await context.recheckAdmission?.();
        admitMemoryContext(writer);
        pinScopedNotebook({ coreDb, actor, target: { kind: 'user' } }, published).read([]);
      }
      const result = await run(writer);
      if (notebookOperationWritingContext(context).sourceTurnId) {
        const root = admitMemoryContext(writer).notebookRoot;
        if (await memoryPathExists(join(root, 'notebook.git')))
          await receiveNotebookOperationDisclosure(
            context,
            store,
            new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') }),
            result
          );
      }
      return result;
    } catch (error) {
      return memoryFailure(error);
    }
  };
  const forget = async <T>(
    context: AdmittedOperationContext,
    workspaceId: string,
    run: (
      writer: MemoryWriter & {
        workspaceDb: ReturnType<
          NonNullable<OperationInvocationDependencies['repositoryWorkspaceDb']>
        >;
      }
    ) => T | Promise<T>
  ) =>
    self(context, async (writer) => {
      if (!dependencies.repositoryWorkspaceDb)
        throw new OperationError('recovery_required', 'Confirmation storage is unavailable.', 503);
      if (
        !authorizeWorkspace(writer.coreDb, writer.actor!, workspaceId, {
          policyOperation: 'workspace.write',
          mutating: true,
        })
      )
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      const workspaceDb = dependencies.repositoryWorkspaceDb(workspaceId);
      try {
        return await run({ ...writer, workspaceDb });
      } finally {
        workspaceDb.sqlite.close();
      }
    });
  // Current audience admission must precede even a personal storage existence check.
  const queryAccess = (context: AdmittedOperationContext, workspaceId: string) => {
    const { coreDb, store } = dependencies;
    if (!coreDb || !store)
      throw new OperationError('recovery_required', 'Memory storage is unavailable.', 503);
    const actor = publicOperationActor(context);
    if (
      !authorizeWorkspace(coreDb, actor, workspaceId, {
        policyOperation: 'knowledge.read',
        mutating: false,
      })
    )
      throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
    const threadId =
      context.queryContext?.threadId ?? findAssistantTimeline(store, workspaceId, actor.userId)?.id;
    if (!threadId)
      throw new OperationError(
        'memory_access_denied',
        'Memory needs a private Assistant Timeline.',
        403
      );
    const access = {
      store,
      coreDb,
      actor: context.actorRef,
      requestActor: actor,
      outputThreadId: threadId,
      outputTurnId: context.queryContext?.turnId,
    };
    admitUserMemoryCaller({ dataRoot: coreDb.dataRoot, workspaceId, access });
    return access;
  };
  const proposalContext = (writer: MemoryWriter) => ({
    ...writer,
    actor: writer.actor!,
    revalidate: (files: Readonly<Record<string, string>>, changedPaths: readonly string[] = []) =>
      readScopedNotebookPublicationFacts('user', writer, files, changedPaths),
  });
  const maintain = (
    input: OperationInput<'memory.maintain'> | OperationInput<'memory.tell'>,
    context: AdmittedOperationContext
  ) =>
    self(
      context,
      async (writer) => {
        if (context.queryContext) {
          // An existing shared caller cannot substitute a private Timeline for User-scoped effects.
          queryAccess(context, input.workspaceId);
        } else if (
          !authorizeWorkspace(writer.coreDb, writer.actor!, input.workspaceId, {
            policyOperation: 'knowledge.read',
            mutating: false,
          })
        ) {
          throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
        }
        if (!dependencies.knowledgeAgent?.maintainMemory)
          throw new OperationError('memory_unavailable', 'Memory maintenance is unavailable.', 503);
        return dependencies.knowledgeAgent.maintainMemory(
          {
            requestId: input.requestId,
            requestActor: writer.actor!,
            ...notebookOperationWritingContext(context),
            trigger: 'request',
            instructions:
              'content' in input
                ? 'Integrate this explicit personal information and keep the Memory overview current.'
                : input.instruction,
            sources: 'content' in input ? input.sources : (input.sourceIds ?? []),
            ...('content' in input ? { tellContent: input.content } : {}),
            ...('pageIds' in input && input.pageIds ? { pageIds: input.pageIds } : {}),
            ...(context.queryContext ? { askingThreadId: context.queryContext.threadId } : {}),
            ...(context.queryContext?.turnId ? { askingTurnId: context.queryContext.turnId } : {}),
            signal: context.signal ?? new AbortController().signal,
          },
          writer.userDb
        );
      },
      true
    );
  return {
    'memory.ask': (input, context) => {
      const admittedAccess = queryAccess(context, input.workspaceId);
      return self(
        context,
        async (writer) => {
          if (!dependencies.knowledgeAgent)
            throw new OperationError('memory_unavailable', 'Memory query is unavailable.', 503);
          const access = { ...admittedAccess, userDb: writer.userDb };
          admitUserMemoryRetrieval({
            dataRoot: writer.coreDb.dataRoot,
            workspaceId: input.workspaceId,
            access,
          });
          if (!dependencies.repositoryWorkspaceDb)
            throw new OperationError('memory_unavailable', 'Memory delivery is unavailable.', 503);
          const db = dependencies.repositoryWorkspaceDb(input.workspaceId);
          const call = await startCapabilityCall({
            workspaceDb: db,
            workspaceId: input.workspaceId,
            authorityActor: context.actorRef,
            family: 'knowledge',
            operation: 'memory.ask',
            capabilityId: 'memory.ask',
            requestId: null,
            providerRef: null,
            serviceRef: 'knowledge-manager',
            redactionClass: 'metadata-only',
            summary: 'Memory question.',
            threadId: access.outputThreadId,
            turnId: access.outputTurnId ?? null,
          });
          try {
            const result = await dependencies.knowledgeAgent.ask({
              workspaceId: input.workspaceId,
              question: input.question,
              source: 'memory',
              caller: context.delivery === 'model' ? 'internal-agent' : 'app-api',
              access,
              signal: context.signal ?? new AbortController().signal,
              capabilityCallId: call.id,
            });
            await finishCapabilityCall({
              workspaceDb: db,
              callId: call.id,
              status: 'succeeded',
              deliveredKnowledgeAnswer: JSON.stringify(result),
            });
            return result;
          } catch (error) {
            await finishCapabilityCall({
              workspaceDb: db,
              callId: call.id,
              status: 'failed',
              errorCode: 'knowledge_query_failed',
            });
            throw error;
          } finally {
            db.sqlite.close();
          }
        },
        'query'
      );
    },
    'memory.tell': maintain,
    'memory.maintain': maintain,
    'memory.proposal.read': (input, context) =>
      self(context, (writer) =>
        readUserMemoryProposalPreview(proposalContext(writer), {
          proposalId: input.proposalId,
          offset: input.offset,
          ...(input.path ? { path: input.path } : {}),
        })
      ),
    'memory.proposal.decide': (input, context) =>
      self(context, async (writer) => {
        if (context.delivery === 'model')
          throw new OperationError(
            'human_review_required',
            'A human must decide this Memory candidate.',
            403
          );
        const owner = proposalContext(writer);
        const { proposal } = await readUserMemoryProposal(owner, input.proposalId);
        const result = await decideUserMemoryProposal(owner, input);
        return {
          proposalId: input.proposalId,
          status: input.decision,
          review: result.review,
          application: result.notebookRevision
            ? {
                changedPageIds: proposal.changes!.map(({ path }) => path.slice(0, -3)),
                contentDigest: proposal.contentDigest,
                present: proposal.changes!.some(({ content }) => content !== null),
                notebookRevision: result.notebookRevision,
              }
            : null,
        };
      }),
    'memory.search': (input, context) => {
      const admittedAccess = queryAccess(context, input.workspaceId);
      return self(
        context,
        async (writer) => {
          return MEMORY_OPERATION_DEFINITIONS['memory.search'].outputSchema.parse(
            await retrieveUserMemory({
              dataRoot: writer.coreDb.dataRoot,
              workspaceId: input.workspaceId,
              caller: 'app-api',
              modelDelivery: context.delivery === 'model',
              query: input.query,
              limit: input.limit,
              pinnedReferences: input.pinnedReferences,
              types: input.types,
              appliesTo: input.appliesTo,
              states: input.states,
              access: { ...admittedAccess, userDb: writer.userDb },
            })
          );
        },
        'query'
      );
    },
    'memory.source.register': (input, context) =>
      self(
        context,
        async (writer) =>
          MEMORY_OPERATION_DEFINITIONS['memory.source.register'].outputSchema.parse({
            source: await registerUserKnowledgeSource(writer, input),
          }),
        true
      ),
    'memory.source.list': (_input, context) =>
      self(context, (writer) =>
        MEMORY_OPERATION_DEFINITIONS['memory.source.list'].outputSchema.parse({
          items: listUserKnowledgeSources(writer, context.delivery),
        })
      ),
    'memory.source.read': (input, context) =>
      self(context, async (writer) => {
        const entry = await readUserKnowledgeSource(writer, input.sourceId, context.delivery);
        return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
          source: entry ? { ...entry.source, content: entry.content } : null,
        });
      }),
    'memory.list': (_input, context) =>
      self(
        context,
        (writer) =>
          MEMORY_OPERATION_DEFINITIONS['memory.list'].outputSchema.parse(listMemoryPages(writer)),
        'query'
      ),
    'memory.read': (input, context) =>
      self(context, (writer) =>
        MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({
          page: readMemoryPage(writer, input.pageId),
        })
      ),
    'memory.create': (input, context) =>
      self(
        context,
        async (writer) =>
          MemoryPublicationSchema.parse(
            await (input.baseRevision === null
              ? createFreshMemory(writer, input)
              : saveMemoryPage(writer, { ...input, baseRevision: input.baseRevision }))
          ),
        input.baseRevision === null
      ),
    'memory.update': (input, context) =>
      self(context, async (writer) =>
        MemoryPublicationSchema.parse(await editMemoryPage(writer, input))
      ),
    'memory.notebook.history': (input, context) =>
      self(context, (writer) => readMemoryHistory(writer, input)),
    'memory.notebook.diff': (input, context) =>
      self(context, (writer) => diffMemoryHistory(writer, input)),
    'memory.notebook.restore': (input, context) =>
      self(context, async (writer) =>
        MemoryPublicationSchema.parse(await restoreMemoryHistory(writer, input))
      ),
    'memory.forget.prepare': (input, context) =>
      forget(context, input.workspaceId, (writer) => prepareMemoryForgetCommand(writer, input)),
    'memory.forget': (input, context) =>
      forget(context, input.workspaceId, async (writer) =>
        MemoryPublicationSchema.parse(await applyMemoryForget(writer, input))
      ),
  } satisfies FamilyImplementations<typeof MEMORY_OPERATION_DEFINITIONS>;
}
