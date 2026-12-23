import { KnowledgeNotebookPathSchema } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  type AssistantRefusal,
  answerWithModel,
  refused,
  selectRoleModel,
} from '../internal-agents/assistant-answer.js';
import type {
  AssistantOutcome,
  AssistantRun,
  AssistantTurns,
  MaintenanceOutcome,
} from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import type { AgentTool, AgentToolResult } from '../internal-agents/internal-agent-loop.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { conversationAnswerId, KNOWLEDGE_MANAGER_AGENT_ID } from '../runtime/core-run-turns.js';
import {
  KNOWLEDGE_MAINTENANCE,
  knowledgeWorkOperations,
  maintenanceEffectRequestId,
} from '../runtime/knowledge-work-operations.js';
import {
  getTurn,
  listThreadTurnMetadata,
  type WorkspaceHistoryScope,
} from '../runtime/work-history.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { knowledgeStorageOperations } from '../storage-operations/knowledge.js';
import {
  agentTool,
  guidance,
  inTime,
  KNOWLEDGE_MANAGER,
  KNOWLEDGE_MANAGER_LIMITS,
  openReading,
  shown,
} from './knowledge-reading.js';
import {
  type KnowledgeAsker,
  knowledgeAsker,
  pageTitle,
  receiveNotebookInfluence,
} from './knowledge-retrieval.js';
import { NotebookError } from './notebook.js';
import { notebookAuthoringGuidance } from './notebook-authoring-guidance.js';
import {
  isOpenByItself,
  type NotebookPage,
  type NotebookPages,
  readNotebookPages,
} from './notebook-pages.js';
import { resolveRegisteredKnowledgeSourceReference } from './okf.js';
import {
  ensureWorkspaceKnowledgeInitialized,
  mapKnowledgeError,
  type NotebookDelegation,
  proposeMaintainedNotebook,
  publishMaintainedNotebook,
  readHeadOffMain,
} from './workspace-knowledge-service.js';

/*
 * Maintenance of the notebook of a Workspace by the Knowledge Manager.
 *
 * A request names information or a task. One bounded run reads what is open for the whole Workspace,
 * edits a copy of the notebook, and hands the copy in once. Core publishes it when the Workspace gave
 * that authority in advance; otherwise a person decides the exact change. What the run says about
 * itself never counts: the result tells what is stored.
 */

/** How many pages the model gets by name. It finds the others with a search. */
const LISTED_PAGES = 512;
const MAX_CHANGED_PAGES = 256;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

type Tell = Parameters<OperationImplementations['knowledge.tell']>[0];
type Maintain = Parameters<OperationImplementations['knowledge.maintain']>[0];

/** What one request asks for. */
type MaintenanceRequest =
  | { readonly command: 'knowledge.tell'; readonly input: Tell }
  | { readonly command: 'knowledge.maintain'; readonly input: Maintain };

const edit = z.strictObject({
  changes: z
    .array(
      z.strictObject({
        path: KnowledgeNotebookPathSchema,
        content: z.string().optional(),
        replace: z
          .array(z.strictObject({ find: z.string().min(1), with: z.string() }))
          .min(1)
          .optional(),
        remove: z.literal(true).optional(),
      })
    )
    .min(1)
    .max(MAX_CHANGED_PAGES),
});
const submit = z.strictObject({ summary: z.string().trim().min(1).max(4_096) });

const EDIT =
  'Edit pages of your copy of the notebook; nothing is published yet. Each change names a path such as topics/ferry.md and one of: content (the complete page), replace (exact text that occurs once, and what stands there instead), or remove. Read an existing page before you change it, and the whole page before you give new content for it.';
const SUBMIT =
  'Hand in your copy of the notebook with a short summary for the people of the Workspace. This ends the run. Without an edit it reports that nothing had to change.';

/** One page of the copy: its text, or null when it is removed. */
type Copy = Map<string, string | null>;

/** What a person reads when a run failed after it had kept what it was told. */
const withKeptSource = (why: string, sourceId: string | null | undefined): string =>
  sourceId && !why.includes(sourceId)
    ? `${why} The information is kept as source:${sourceId}. Name this Source in knowledge.maintain to go on with it.`
    : why;

/** Changes one page of the copy. Returns why it cannot, or null. */
function changePage(
  copy: Copy,
  { content, path, remove, replace }: z.output<typeof edit>['changes'][number],
  notebook: NotebookPages,
  isRead: (page: NotebookPage, whole: boolean) => boolean
): string | null {
  if ([content, replace, remove].filter((given) => given !== undefined).length !== 1)
    return `${path}: give exactly one of content, replace and remove.`;
  const id = path.slice(0, -'.md'.length);
  const page = id === notebook.overview?.id ? notebook.overview : notebook.pages.get(id);
  const exists = page !== undefined || notebook.navigationIds.includes(id);
  if (exists && !(page && isRead(page, content !== undefined)))
    return `${path} is not available, or you have not read ${content === undefined ? 'it' : 'all of it'}. Read it first, or use another path.`;
  const before = copy.has(path) ? copy.get(path) : page?.content;
  if (remove) {
    if (!exists && !copy.has(path)) return `${path} does not exist.`;
    if (exists) copy.set(path, null);
    else copy.delete(path);
    return null;
  }
  let text = content ?? before;
  if (text === undefined || text === null) return `${path} does not exist. Give its content.`;
  for (const { find, with: replacement } of replace ?? []) {
    const at = text.indexOf(find);
    if (at < 0 || text.indexOf(find, at + 1) >= 0)
      return `${path}: "${find.slice(0, 80)}" must occur exactly once. Give more of the text around it.`;
    text = text.slice(0, at) + replacement + text.slice(at + find.length);
  }
  if (Buffer.byteLength(text) > MAX_PAGE_BYTES) return `${path} is too large.`;
  if (text === page?.content) copy.delete(path);
  else copy.set(path, text);
  return null;
}

/** The operations that give the Knowledge Manager work on the notebook of a Workspace. */
export function createKnowledgeMaintenanceOperations(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  registerSource: OperationImplementations['knowledge.source.register']
): Pick<OperationImplementations, 'knowledge.tell' | 'knowledge.maintain'> {
  const { dataRoot, deploymentId, runtimeConfig } = services;

  /** The authority that this Workspace gives in advance now, or null when it gives none. */
  function delegationOf(workspaceId: string) {
    const setting = findWorkspaceConfig(runtimeConfig.current(), workspaceId)?.config.workspace
      .knowledgeMaintenance;
    if (!setting?.enabled) return null;
    const settingDigest = `sha256:${sha256CanonicalJson(setting)}`;
    return {
      reviewRequiredPageIds: setting.reviewRequiredPageIds,
      authority: {
        kind: 'delegated' as const,
        settingReference: `workspace:${workspaceId}:knowledgeMaintenance:${JSON.stringify(setting)}`,
        settingDigest,
      },
    };
  }

  /** Stores the copy: published on the authority given in advance, or for a person to decide. */
  async function store(
    run: AssistantRun,
    context: AdmittedOperationContext,
    baseRevision: string,
    summary: string,
    copy: Copy
  ): Promise<Omit<MaintenanceOutcome, 'threadId' | 'turnId'>> {
    const { workspaceId } = run.history.owner;
    if (copy.size === 0) return { outcome: 'no-change', notebookRevision: baseRevision, summary };
    const maintained = {
      workspaceId,
      requestId: maintenanceEffectRequestId(run.turn.id),
      baseRevision,
      summary,
      changes: Object.fromEntries(copy),
      context,
    };
    const given = delegationOf(workspaceId);
    const needsPerson = [...copy].some(
      ([path, content]) =>
        content === null || given?.reviewRequiredPageIds.includes(path.slice(0, -'.md'.length))
    );
    if (given && !needsPerson) {
      const delegation: NotebookDelegation = {
        authority: given.authority,
        assertCurrent: () => {
          if (delegationOf(workspaceId)?.authority.settingDigest !== given.authority.settingDigest)
            throw new OperationError(
              'review_required',
              'The Workspace changed its settings for Knowledge maintenance during this run.',
              409
            );
        },
      };
      const { notebookRevision } = await publishMaintainedNotebook(
        dataRoot,
        maintained,
        delegation
      );
      return { outcome: 'published', notebookRevision, summary };
    }
    const proposal = await proposeMaintainedNotebook(dataRoot, maintained);
    return { outcome: 'review-required', notebookRevision: baseRevision, summary, ...proposal };
  }

  /** The Tools with which the model edits its copy and hands it in. */
  function openCopy(
    run: AssistantRun,
    context: AdmittedOperationContext,
    notebook: NotebookPages,
    reading: ReturnType<typeof openReading>
  ) {
    const copy: Copy = new Map();
    let outcome: MaintenanceOutcome | null = null;
    let failure: AssistantRefusal | null = null;
    let storing: Promise<void> = Promise.resolve();
    const isRead = (page: NotebookPage, whole: boolean) => {
      const read = reading.pageRead(reading.idOf(page));
      return read !== null && (read.isWhole || !whole);
    };
    const isDone = () => outcome !== null || failure !== null;
    /** Stores the copy, or tells the model or the person why nothing was stored. */
    async function handIn(summary: string): Promise<AgentToolResult> {
      try {
        // What the run has read must still be open for the Workspace when it becomes a page.
        await reading.assertUnchanged();
        const result = await store(run, context, notebook.revision, summary, copy);
        outcome = { threadId: run.turn.threadId, turnId: run.turn.id, ...result };
        return shown({ outcome: outcome.outcome });
      } catch (error) {
        if (error instanceof NotebookError && error.code === 'invalid_request')
          return guidance(
            `Nothing was stored. The edited pages do not follow the contract: ${JSON.stringify(error.diagnostics ?? ['invalid_page'])}. Correct them, then hand them in again.`
          );
        if (error instanceof NotebookError && error.code === 'review_required')
          return guidance(
            'Nothing was stored. An edited page seems to hold a credential. Leave the value out, then hand the pages in again.'
          );
        if (error instanceof NotebookError && error.code === 'conflict')
          failure = refused(
            'conflict',
            'The notebook changed during this run, so its edits were not used.'
          );
        else failure = refusalOf(error);
        return guidance('Nothing more can be done in this run.');
      }
    }
    const tools: AgentTool[] = [
      agentTool('knowledge.notebook.edit', EDIT, edit, async ({ changes }) => {
        if (isDone()) return guidance('The notebook is handed in already.');
        // A list of edits counts as a whole or not at all, so the model knows what its copy holds.
        const next: Copy = new Map(copy);
        for (const change of changes) {
          const reason = changePage(next, change, notebook, isRead);
          if (reason) return guidance(`Nothing was edited. ${reason}`);
        }
        if (next.size > MAX_CHANGED_PAGES)
          return guidance(
            `Nothing was edited. One run changes at most ${MAX_CHANGED_PAGES} pages.`
          );
        copy.clear();
        for (const [path, content] of next) copy.set(path, content);
        return shown({ changedPaths: [...copy.keys()] });
      }),
      agentTool('knowledge.notebook.update', SUBMIT, submit, async (given) => {
        if (isDone()) return guidance('The notebook is handed in already.');
        const result = handIn(redactInternalAgentText(given.summary));
        storing = result.then(
          () => undefined,
          () => undefined
        );
        return result;
      }),
    ];
    return {
      tools,
      isDone,
      outcome: () => outcome,
      failure: () => failure,
      /** Waits for a hand-in that has begun. The time of the run can be over before it ends. */
      settled: () => storing,
    };
  }

  /** What people changed in the notebook since the last run that ended with a result. */
  async function changesSinceLastRun(
    history: WorkspaceHistoryScope,
    { id, threadId }: AssistantRun['turn'],
    { notebook, pages, overview, revision }: NotebookPages
  ) {
    const earlier = (await listThreadTurnMetadata(history, threadId)).filter(
      (turn) => turn.id !== id && turn.status === 'completed'
    );
    const last = earlier.at(-1);
    const result = last && resultIn(await getTurn(history, last.id));
    if (!result || result.notebookRevision === revision) return { changed: [], deleted: [] };
    const entriesOf = async (at: string): Promise<Readonly<Record<string, unknown>>> =>
      (await notebook.inspectRevisionAsync(at)).entries;
    const before = await entriesOf(result.notebookRevision);
    const now = await entriesOf(revision);
    const isShown = (path: string) => {
      const pageId = path.slice(0, -'.md'.length);
      const page = pageId === overview?.id ? overview : pages.get(pageId);
      return page?.isOpen === true && !page.isSensitive;
    };
    const gone = Object.keys(before)
      .filter((path) => !Object.hasOwn(now, path))
      .slice(0, LISTED_PAGES);
    const { files } = await notebook.readRevisionAsync(result.notebookRevision, gone);
    return {
      changed: Object.keys(now)
        .filter((path) => isShown(path) && !sameEntry(before[path], now[path]))
        .slice(0, LISTED_PAGES),
      // Nobody can tell any more who could read what a page that is gone was made from.
      deleted: gone.filter((path) =>
        isOpenByItself(path.slice(0, -'.md'.length), files[path] as string, 'workspace')
      ),
    };
  }

  /** One run, from the capture of what was told to what is stored of its edits. */
  async function maintain(
    run: AssistantRun,
    { command, input }: MaintenanceRequest,
    given: AdmittedOperationContext
  ): Promise<AssistantOutcome> {
    const { workspaceId } = input;
    const { turn, signal } = run;
    // The run goes on without the caller who asked for it.
    const context: AdmittedOperationContext = { ...given, signal };
    const direct = knowledgeAsker(dataRoot, deploymentId, workspaceId, context);
    const asker: KnowledgeAsker = {
      ...direct,
      work: { threadId: turn.threadId, turnId: turn.id },
      toModel: true,
    };
    if (context.caller.kind !== 'user') throw new Error('Maintenance belongs to a person.');
    const person = context.caller.userId;
    let told: { readonly id: string; readonly contentDigest: string } | null = null;
    // The Turn itself tells where the information is, so everybody who reads it can go on.
    const failedWith = (failure: AssistantRefusal): AssistantRefusal => ({
      ...failure,
      explanation: withKeptSource(failure.explanation, told?.id),
    });
    try {
      let information: object | null = null;
      if (command === 'knowledge.tell') {
        const origin = direct.work ?? { threadId: turn.threadId, turnId: turn.id };
        const { source } = await registerSource(
          {
            workspaceId,
            requestId: maintenanceEffectRequestId(turn.id),
            kind: 'document',
            title: input.content.trim().split('\n', 1)[0]?.slice(0, 120) || 'Information',
            content: input.content,
            originatingThreadId: origin.threadId,
            ...(origin.turnId ? { originatingTurnId: origin.turnId } : {}),
          },
          context
        );
        told = source;
        information = {
          reference: `source:${source.id}@${source.contentDigest}`,
          content: input.content,
          references: input.sources,
        };
      }
      // Everybody in the Workspace can read this Thread, so nothing private comes into the run.
      const notebook = await readNotebookPages(asker.scope, turn.threadId);
      await receiveNotebookInfluence(asker.scope, turn.id, notebook);
      const reading = openReading(asker, notebook, KNOWLEDGE_MANAGER_LIMITS.maxToolCalls);

      if (told) reading.gaveSource(told.id, told.contentDigest);

      const open = [...notebook.pages.values()]
        .filter((page) => page.isOpen && !page.isSensitive)
        .sort((left, right) => compareCodeUnits(left.id, right.id));
      const wanted = new Set(command === 'knowledge.maintain' ? input.pageIds : []);
      const listed = [
        ...open.filter(({ id }) => wanted.has(id)),
        ...open.filter(({ id }) => !wanted.has(id)),
      ].slice(0, LISTED_PAGES);
      const digests = new Map(
        [...notebook.sources].map(([id, { source }]) => [id, source.contentDigest])
      );
      const namedSources =
        command === 'knowledge.maintain'
          ? (input.sourceIds ?? []).map((id) => `source:${id}`)
          : input.sources;
      const sources = [...(told ? [`source:${told.id}`] : []), ...namedSources].map((reference) => {
        const { resolved, targetId } = resolveRegisteredKnowledgeSourceReference(
          reference,
          digests
        );
        if (!resolved || !targetId) return { reference, isAvailable: false };
        reading.offerSource(targetId);
        return {
          sourceId: targetId,
          reference: `source:${targetId}@${digests.get(targetId)}`,
          isAvailable: true,
        };
      });
      const copy = openCopy(
        run,
        {
          ...context,
          actorRef: {
            kind: 'agent',
            id: KNOWLEDGE_MANAGER_AGENT_ID,
            responsibleUserId: person,
          },
        },
        notebook,
        reading
      );
      const instructions = instructionsOf({ command, input } as MaintenanceRequest);
      const outcome = await answerWithModel(services, gateway, run, {
        name: KNOWLEDGE_MANAGER,
        actorRef: context.actorRef,
        authentication: context.authentication ?? null,
        selection: selectRoleModel(services, gateway, {
          roleId: KNOWLEDGE_MANAGER_AGENT_ID,
          userId: person,
          workspaceId,
        }),
        systemPrompt: assembleBuiltInSystemPrompt('knowledge-manager'),
        text: JSON.stringify({
          task: 'maintenance',
          now: new Date().toISOString(),
          instructions,
          ...(information ? { information } : {}),
          sources,
          pages: listed.map((page) => ({
            path: `${page.id}.md`,
            pageId: reading.offerPage(page),
            title: pageTitle(page),
            ...(wanted.has(page.id) ? { isRequested: true } : {}),
          })),
          morePages: open.length > listed.length,
          unavailablePageIds: [...wanted].filter((id) => !listed.some((page) => page.id === id)),
          changedByPeopleSinceLastRun: await changesSinceLastRun(run.history, turn, notebook),
          overviews: reading.overview,
          authoring: notebookAuthoringGuidance(notebook.scopeSchemaText, {
            kind: 'workspace',
            workspaceId,
          }),
        }),
        tools: [...reading.tools, ...copy.tools],
        limits: KNOWLEDGE_MANAGER_LIMITS,
        // Asked before every model call. The run's own result changes pages, and no call follows it.
        assertCurrent: () => (copy.isDone() ? asker.assertCurrent() : reading.assertUnchanged()),
        handedIn: {
          isDone: copy.isDone,
          reminder:
            'Nothing was handed in. Finish your edits, then call knowledge.notebook.update with a summary. Plain text is no result.',
        },
        readAnswer: () => copy.outcome()?.summary ?? copy.failure()?.explanation ?? '',
        refusalOf: (error) => (error instanceof OperationError ? refusalOf(error) : null),
        knowledge: {
          purpose: 'maintenance',
          ownerScope: { kind: 'workspace', workspaceId },
          baseRevision: notebook.revision,
          trigger: 'request',
          instructions,
          sourceRange: [],
          ...(direct.work ? { askingThreadId: direct.work.threadId } : {}),
          ...(direct.work?.turnId ? { askingTurnId: direct.work.turnId } : {}),
        },
        usage: {
          agentId: KNOWLEDGE_MANAGER_AGENT_ID,
          operation: 'knowledge_manager',
          summary: 'Knowledge Manager Turn.',
          endpoint: 'responses',
        },
      }).finally(copy.settled);
      // What is stored is the result, also when the run could not end as it should.
      const maintenance = copy.outcome();
      if (maintenance) return { kind: 'answered', text: maintenance.summary, maintenance };
      const failure = copy.failure();
      if (failure) return failedWith(failure);
      return outcome.kind === 'refused' ? failedWith(inTime(outcome)) : outcome;
    } catch (error) {
      if (signal.aborted) throw error;
      return failedWith(refusalOf(error));
    }
  }

  /** What became of one request, by what is stored now. */
  async function resultOf(
    history: WorkspaceHistoryScope,
    turnId: string
  ): Promise<MaintenanceOutcome> {
    const turn = await getTurn(history, turnId);
    if (turn.status === 'pending' || turn.status === 'running')
      throw new OperationError(
        'recovery_required',
        'The Turn of this request did not end. Inspect it before a new request.',
        409
      );
    const result = resultIn(turn);
    if (result) return result;
    const { workspaceId } = history.owner;
    const effect = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      knowledgeStorageOperations.ops.maintenanceEffect,
      { workspaceId, caller: history.caller, requestId: maintenanceEffectRequestId(turnId) }
    );
    const why = turn.error?.message ?? 'The run ended without a result.';
    const ids = { threadId: turn.threadId, turnId };
    if (effect.notebookRevision)
      return {
        ...ids,
        outcome: 'published',
        notebookRevision: effect.notebookRevision,
        summary: `The notebook was changed before the run stopped. ${why}`,
      };
    // The notebook that is current now says nothing about this run.
    const { baseRevision: notebookRevision } = effect;
    if (!notebookRevision)
      throw new OperationError(
        'recovery_required',
        'It is not known which notebook this request met. Inspect its Turn before a new request.',
        409
      );
    if (effect.proposalId)
      return {
        ...ids,
        outcome: 'review-required',
        notebookRevision,
        proposalId: effect.proposalId,
        summary: `A Proposal was kept before the run stopped. ${why}`,
      };
    return {
      ...ids,
      outcome: 'failed',
      notebookRevision,
      summary: withKeptSource(why, effect.sourceId),
    };
  }

  async function request(
    asked: MaintenanceRequest,
    context: AdmittedOperationContext
  ): Promise<MaintenanceOutcome> {
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    const { workspaceId, requestId, ...conditions } = asked.input;
    const { caller, actorRef, signal } = context;
    const { scope, work } = knowledgeAsker(dataRoot, deploymentId, workspaceId, context);
    const owner = { kind: 'workspace' as const, workspaceId };
    const { head, workspaceName } = await readHeadOffMain(dataRoot, workspaceId, caller, {
      signal,
    });
    const { notebookCommit: notebookRevision } =
      head ??
      (await ensureWorkspaceKnowledgeInitialized(
        dataRoot,
        workspaceId,
        caller,
        workspaceName,
        signal
      ));
    const { value: turn, replayed } = await getCoreStorageClient(dataRoot).write(
      await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
      knowledgeWorkOperations.ops.maintain,
      {
        owner,
        caller,
        command: asked.command,
        requestId,
        conditions,
        notebookRevision,
        contentRoot: contentMount(dataRoot, owner).root,
        actor: actorRef,
        name: KNOWLEDGE_MAINTENANCE,
        request: instructionsOf(asked),
        asking: work,
        captureCoverage: captureCoverageOf(runtimeConfig.current(), workspaceId),
      },
      { signal }
    );
    // The run and its result outlive the caller's connection.
    const { signal: _connection, ...history } = scope;
    // Nothing may be awaited before this: a repeat gets its reply later and must find the run.
    if (!replayed)
      void turns.start(turn, history, {
        name: KNOWLEDGE_MANAGER,
        answer: (run) => maintain(run, asked, context),
      });
    await turns.ended(turn.id);
    return resultOf(history, turn.id);
  }

  return {
    'knowledge.tell': (input, context) => request({ command: 'knowledge.tell', input }, context),
    'knowledge.maintain': (input, context) =>
      request({ command: 'knowledge.maintain', input }, context),
  };
}

/** What the run is asked to do, in words. */
function instructionsOf({ command, input }: MaintenanceRequest): string {
  return command === 'knowledge.maintain'
    ? input.instruction
    : 'Work the given information into the notebook, where it helps the people of the Workspace later. Cite its Source.';
}

/** The result that a run stored at its end. */
function resultIn({ id, items }: Awaited<ReturnType<typeof getTurn>>): MaintenanceOutcome | null {
  const item = items.find((found) => found.id === conversationAnswerId(id));
  return (item?.type === 'status' && item.knowledgeMaintenanceResult) || null;
}

const sameEntry = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Tells a person why a run ended without a result. An unknown failure is thrown. */
function refusalOf(error: unknown): AssistantRefusal {
  try {
    return mapKnowledgeError(error);
  } catch (mapped) {
    if (mapped instanceof OperationError) return refused(mapped.code, mapped.message);
    throw mapped;
  }
}
