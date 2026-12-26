import {
  type KnowledgeAgentCitationSchema,
  type KnowledgeAskResponseSchema,
  operationToolName,
} from '@openkit/app-api-schemas';
import { allocateEntityId, formatReferenceUri } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { answerWithModel, refused, selectRoleModel } from '../internal-agents/assistant-answer.js';
import type { AssistantRun, AssistantTurns } from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getRetrievalService } from '../retrieval-service.js';
import { KNOWLEDGE_MANAGER_AGENT_ID } from '../runtime/core-run-turns.js';
import { knowledgeWorkOperations } from '../runtime/knowledge-work-operations.js';
import { getTurnMetadata, type WorkspaceHistoryScope } from '../runtime/work-history.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { contextIsExternallyInfluenced } from '../security/context-influence.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { assertAnswerLength } from './knowledge-answer.js';
import { givenPagesOf, recordGivenPages } from './knowledge-given.js';
import {
  agentTool,
  guidance,
  inTime,
  KNOWLEDGE_MANAGER,
  KNOWLEDGE_MANAGER_LIMITS,
  openReading,
  type PageRead,
  shown,
} from './knowledge-reading.js';
import {
  knowledgeAsker,
  pageLanguage,
  pageTitle,
  receiveNotebookInfluence,
  type WorkspaceKnowledgeAsker,
} from './knowledge-retrieval.js';
import { admitMemoryUse, readMemoryPages } from './memory-pages.js';
import { mayReadServerKnowledgeForThread } from './notebook-audience.js';
import { type NotebookPage, type NotebookPages, readNotebookPages } from './notebook-pages.js';
import { resolveRegisteredKnowledgeSourceReference } from './okf.js';
import { findServerNotebookPages } from './server-knowledge-service.js';

/*
 * Questions that the Knowledge Manager answers with a model.
 *
 * Each question has a Turn of its own. The model sees only pages and Sources that are open for whoever
 * receives the answer, and it can cite only what it has read. Everything that it read is compared
 * with the current notebook before the answer leaves.
 */

const EXCERPT = 240;

type Answer = z.infer<typeof KnowledgeAskResponseSchema>;
type Citation = z.infer<typeof KnowledgeAgentCitationSchema>;

const handIn = z.strictObject({
  answer: z.string().min(1),
  citationIds: z.array(z.string().min(1)),
  uncertainty: z.string().min(1).nullable(),
});

/** Whether a page speaks about a question: two of its terms, or its only term in the title. */
async function answersQuestion(
  dataRoot: string,
  ownerRoot: string,
  question: string,
  page: NotebookPage
): Promise<boolean> {
  const service = await getRetrievalService(dataRoot, ownerRoot);
  const { query_terms, title_terms, body_terms } = await service.analyze(
    question,
    pageTitle(page),
    page.document?.body ?? '',
    pageLanguage(page)
  );
  const asked = new Set(query_terms);
  const body = new Set(body_terms);
  return (
    [...asked].filter((term) => body.has(term)).length >= 2 ||
    (asked.size === 1 && title_terms.some((term) => asked.has(term)))
  );
}

/** Lets a model read for one question and hand in its answer across one or more notebooks. */
function openQuestion(
  asker: WorkspaceKnowledgeAsker,
  notebooks: readonly NotebookPages[],
  question: string,
  maxPages: number
) {
  const reading = openReading(asker, notebooks, maxPages);
  let result: z.output<typeof handIn> | null = null;
  const finish = agentTool(
    'knowledge.result',
    'Finish by handing in the answer. Use this Tool instead of a text answer.',
    handIn,
    async (given) => {
      if (result) return guidance('The answer is handed in already.');
      const { citationIds, uncertainty } = given;
      if (citationIds.length === 0 && !reading.hasSearched())
        return guidance(
          `The overview does not list everything. Complete ${operationToolName('knowledge.retrieval')} for the question and read the relevant pages before you report that evidence is missing.`
        );
      if (citationIds.length === 0 && !uncertainty)
        return guidance('An answer without a citation must state its uncertainty.');
      for (const id of citationIds) {
        const read = reading.pageRead(id);
        if (!read) return guidance('Cite only pages that you have read, by their exact pageId.');
        if (
          !(await answersQuestion(
            asker.scope.dataRoot,
            read.notebook.ownerRoot,
            question,
            read.page
          ))
        )
          return guidance(
            'A cited page must contain two different terms of the question, or its only term in the title. Read better evidence, or hand in an answer without citations that states its uncertainty.'
          );
      }
      result = given;
      return shown('The answer is accepted.');
    }
  );
  return {
    ...reading,
    tools: [...reading.tools, finish],
    result: () => result,
    cited: (ids: readonly string[]): readonly PageRead[] =>
      [...new Set(ids)].flatMap((id) => {
        const read = reading.pageRead(id);
        return read ? [read] : [];
      }),
    cite: ({ page: { id, contentDigest, sourceReferences }, notebook }: PageRead): Citation => ({
      reference: formatReferenceUri({ scopeId: notebook.pageScopeId, objectId: id }, contentDigest),
      revision: notebook.revision,
      contentDigest,
      sourceReferences: sourceReferences.map((reference) => {
        const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
        const source = targetId ? notebook.sources.get(targetId)?.source : undefined;
        return source ? `source:${source.id}@${source.contentDigest}` : reference;
      }),
    }),
  };
}

/** The notebooks that a question goes to, plus any authorized source that could not be read. */
interface QuestionNotebook {
  /** How the Turn of the question is named. */
  readonly name: string;
  readonly read: (
    scope: WorkspaceHistoryScope,
    outputThreadId: string | null
  ) => Promise<{
    readonly notebooks: readonly NotebookPages[];
    readonly unavailableSources: readonly string[];
  }>;
}

/** An answer with the pages and owning notebooks behind it. */
interface Answered {
  readonly response: Answer;
  readonly cited: readonly PageRead[];
}

/** The whole answer as text, for a person who reads the Thread of the question. */
const spoken = ({ answer, citations, uncertainty }: Answer): string =>
  [
    answer,
    uncertainty && `Not certain: ${uncertainty}`,
    citations.length > 0 && `Sources: ${citations.map(({ reference }) => reference).join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n\n');

/** The operations that ask the Knowledge Manager. */
export function createKnowledgeQuestionOperations(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns
): Pick<OperationImplementations, 'knowledge.ask' | 'knowledge.answer' | 'memory.ask'> {
  const { dataRoot, deploymentId, runtimeConfig } = services;

  const workspaceNotebook: QuestionNotebook = {
    name: 'Knowledge question',
    read: async (scope, outputThreadId) => {
      const workspace = await readNotebookPages(scope, outputThreadId);
      const notebooks: NotebookPages[] = [workspace];
      const unavailableSources: string[] = [];
      if (await mayReadServerKnowledgeForThread(scope, outputThreadId)) {
        try {
          const server = await findServerNotebookPages({
            dataRoot: scope.dataRoot,
            caller: scope.caller,
            signal: scope.signal,
          });
          if (server) notebooks.push(server);
        } catch (error) {
          scope.signal?.throwIfAborted();
          logRedactedErrorCause('server_knowledge_unavailable_for_question', error);
          unavailableSources.push('server');
        }
      }
      return { notebooks, unavailableSources };
    },
  };

  async function ask(
    asked: QuestionNotebook,
    workspaceId: string,
    question: string,
    maxPages: number,
    context: AdmittedOperationContext
  ): Promise<Answered> {
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    const { caller, actorRef, signal } = context;
    if (caller.kind !== 'user') throw new Error('A question belongs to a person.');
    const person = caller.userId;
    resolveDelegatedBy({
      kind: 'handover',
      actor: { kind: 'agent', id: KNOWLEDGE_MANAGER_AGENT_ID, responsibleUserId: person },
      previousActor: actorRef,
      previousDelegatedBy: context.delegatedBy,
    });
    const direct = knowledgeAsker(dataRoot, deploymentId, workspaceId, context);
    const owner = { kind: 'workspace' as const, workspaceId };
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const { value: turn } = await getCoreStorageClient(dataRoot).write(
      await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
      knowledgeWorkOperations.ops.start,
      {
        owner,
        caller,
        threadId,
        turnId,
        contentRoot: contentMount(dataRoot, owner).root,
        actor: actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        name: asked.name,
        request: question,
        asking: direct.work,
        givesFiles: context.queryContext?.givesFiles === true,
        ingress: context.ingress,
        captureCoverage: captureCoverageOf(runtimeConfig.current(), workspaceId),
      },
      { signal }
    );

    let answered: Answered | undefined;
    let isUnavailable = false;
    async function answer(run: AssistantRun) {
      // The question of running work also belongs to that work: its readers and its record count.
      const asker: WorkspaceKnowledgeAsker = {
        ...direct,
        scope: { ...direct.scope, signal: run.signal },
        work: direct.work ?? { threadId, turnId },
        toModel: true,
      };
      const { notebooks, unavailableSources } = await asked.read(
        asker.scope,
        direct.work?.threadId ?? null
      );
      const influenced = notebooks.some((entry) => contextIsExternallyInfluenced(entry.metadata));
      await receiveNotebookInfluence(asker.scope, turnId, {
        metadata: { externallyInfluenced: influenced },
      });
      const reading = openQuestion(asker, notebooks, question, maxPages);
      const shownOverviewIds = new Set(reading.overview.map((entry) => entry.pageId));
      const givenOverviews = notebooks.flatMap((entry) =>
        entry.overview && shownOverviewIds.has(reading.idOfPage(entry, entry.overview))
          ? givenPagesOf(entry, [entry.overview])
          : []
      );
      if (givenOverviews.length > 0) await recordGivenPages(asker, question, givenOverviews);
      const outcome = await answerWithModel(services, gateway, run, {
        name: KNOWLEDGE_MANAGER,
        actorRef,
        authentication: context.authentication ?? null,
        selection: selectRoleModel(services, gateway, {
          roleId: KNOWLEDGE_MANAGER_AGENT_ID,
          userId: person,
          workspaceId,
        }),
        systemPrompt: assembleBuiltInSystemPrompt('knowledge-manager'),
        text: JSON.stringify({
          question,
          overviews: reading.overview,
          unavailableSources,
          instruction:
            'Use the exact pageId values for reads and citationIds. Report an unavailable source in uncertainty.',
        }),
        tools: reading.tools,
        limits: KNOWLEDGE_MANAGER_LIMITS,
        // Asked before every model call, so what was forgotten meanwhile goes into none of them.
        assertCurrent: reading.assertUnchanged,
        handedIn: {
          isDone: () => reading.result() !== null,
          reminder: `No answer was handed in. Read what is missing, then call ${operationToolName('knowledge.result')} with its required fields. Plain text is no answer.`,
        },
        readAnswer: () => reading.result()?.answer ?? '',
        refusalOf: (error) =>
          error instanceof OperationError ? refused(error.code, error.message) : null,
        usage: {
          agentId: KNOWLEDGE_MANAGER_AGENT_ID,
          operation: 'knowledge_manager',
          summary: 'Knowledge Manager Turn.',
          endpoint: 'responses',
        },
      });
      const result = reading.result();
      if (outcome.kind === 'refused') {
        isUnavailable = outcome.isUnavailable === true;
        return inTime(outcome);
      }
      if (!result) return outcome;
      try {
        await reading.assertUnchanged();
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        return refused(error.code, error.message);
      }
      await receiveNotebookInfluence(asker.scope, direct.work?.turnId, {
        metadata: { externallyInfluenced: influenced },
      });
      const cited = reading.cited(result.citationIds);
      const response = {
        threadId,
        turnId,
        answer: redactInternalAgentText(result.answer),
        citations: cited.map(reading.cite),
        uncertainty: result.uncertainty && redactInternalAgentText(result.uncertainty),
      };
      try {
        assertAnswerLength(response);
      } catch (error) {
        return refused('knowledge_query_failed', (error as Error).message);
      }
      answered = { response, cited };
      return { ...outcome, text: spoken(response) };
    }

    const ended = turns.start(turn, direct.scope, { name: KNOWLEDGE_MANAGER, answer });
    // Nobody else can get this answer, so the work stops with the caller.
    const stop = () => void turns.cancel(turnId);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    await ended.finally(() => signal?.removeEventListener('abort', stop));
    signal?.throwIfAborted();
    const { status, error } = await getTurnMetadata(direct.scope, turnId);
    if (status === 'completed' && answered) return answered;
    const details = { threadId, turnId };
    const reason =
      error?.message ?? 'The question has no answer. Inspect its Turn before you ask again.';
    if (isUnavailable) throw new OperationError('knowledge_unavailable', reason, 503, { details });
    throw new OperationError('knowledge_query_failed', reason, 422, { details });
  }

  return {
    'knowledge.ask': async ({ workspaceId, question }, context) =>
      (await ask(workspaceNotebook, workspaceId, question, 10, context)).response,
    'memory.ask': async ({ workspaceId, question }, context) => {
      const memory = await admitMemoryUse(dataRoot, workspaceId, context);
      // Memory that cannot be read is told as that, before a Turn exists.
      await readMemoryPages(memory);
      const { response } = await ask(
        {
          name: 'Memory question',
          read: async ({ signal }) => ({
            notebooks: [await readMemoryPages({ ...memory, signal })],
            unavailableSources: [],
          }),
        },
        workspaceId,
        question,
        10,
        context
      );
      return response;
    },
    'knowledge.answer': async ({ workspaceId, query, limit }, context) => {
      const { response, cited } = await ask(
        workspaceNotebook,
        workspaceId,
        query,
        limit ?? 10,
        context
      );
      const observedAt = new Date().toISOString();
      return {
        operationId: response.turnId,
        operation: 'answer',
        workspaceId,
        caller: knowledgeAsker(dataRoot, deploymentId, workspaceId, context).caller,
        query,
        outcome: cited.length > 0 ? 'answered' : 'insufficient-evidence',
        answer: response.answer,
        citations: cited.map(({ page, notebook }) => {
          const title = pageTitle(page);
          const excerpt = (page.document?.body ?? '').trim().slice(0, EXCERPT) || title;
          return {
            reference: { scopeId: notebook.pageScopeId, objectId: page.id },
            revision: notebook.revision,
            contentDigest: page.contentDigest,
            observedAt,
            title,
            excerpt,
            sourceCitations: page.sourceReferences.flatMap((reference) => {
              const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
              const source = targetId ? notebook.sources.get(targetId)?.source : undefined;
              return source
                ? [
                    {
                      ownerScope: notebook.ownerScope,
                      sourceId: source.id,
                      contentDigest: source.contentDigest,
                    },
                  ]
                : [];
            }),
          };
        }),
        uncertainty: response.uncertainty,
      };
    },
  };
}
