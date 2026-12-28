import {
  KnowledgeNotebookPathSchema,
  OPERATION_DEFINITIONS,
  operationToolName,
} from '@openkit/app-api-schemas';
import type { KnowledgeMaintenance } from '@openkit/config-schema';
import {
  compareCodeUnits,
  type KnowledgeMaintenanceOutcome,
  type KnowledgeOwnerScope,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  readTellEvents,
  recordUserAuditEvent,
  recordWorkspaceAuditEvent,
} from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { contextIsExternallyInfluenced } from '../history/context-influence.js';
import {
  conversationAnswerId,
  GOAL_COORDINATOR_AGENT_ID,
  KNOWLEDGE_MANAGER_AGENT_ID,
} from '../history/core-run-turns.js';
import { historyDbKey } from '../history/history-operations.js';
import type { TurnMetadata } from '../history/history-records.js';
import type { StoredKnowledgeMaintenance } from '../history/retained-work-metadata-v1.js';
import { MAX_PENDING_TELL_SOURCES } from '../history/retained-work-metadata-v1.js';
import { readOpenSources, readSourcesOpenToEveryMember } from '../history/source-lineage-read.js';
import {
  getTurn,
  getTurnMetadata,
  type HistoryScope,
  historyTarget,
  workspaceHistory,
} from '../history/work-history.js';
import { recordTurn } from '../history/work-history-writes.js';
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
import { prepareOperation } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  callingWork,
  type OperationImplementations,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { type ContentOwner, contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  type MaintenanceEffect,
  userNotebookStorageOperations,
  workspaceNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import {
  type LearningBatchResult,
  type LearningTurnBatchItem,
  readConversationLearningBatch,
  readMaintenancePriorState,
  retryInputs,
} from './knowledge-learning-read.js';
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
  askerIn,
  type KnowledgeAsker,
  pageTitle,
  receiveNotebookInfluence,
} from './knowledge-retrieval.js';
import {
  KNOWLEDGE_MAINTENANCE,
  knowledgeWorkOperations,
  type MaintenanceCommand,
  maintenanceEffectRequestId,
} from './knowledge-work-operations.js';
import { NotebookError } from './notebook.js';
import { notebookAuthoringGuidance } from './notebook-authoring-guidance.js';
import { withNotebookGate } from './notebook-gate.js';
import { readNotebookPage } from './notebook-page-read.js';
import {
  isOpenByItself,
  type NotebookPage,
  type NotebookPages,
  readNotebookPages,
} from './notebook-pages.js';
import type { RevisingProposalContext } from './notebook-rebase.js';
import { resolveRegisteredKnowledgeSourceReference } from './okf.js';
import {
  assertFollowUpOpen,
  followTells,
  followUpFor,
  maintenanceThread,
  permissionDenied,
  readFollowUp,
  recordTellDecision,
  reportFollowUpError,
  type SourceRegistrationContext,
  tellCommand,
  type WithheldSources,
  waitingTells,
} from './pending-tells.js';
import { readServerMaintenanceEffect } from './server-knowledge-service.js';
import { readMemorySuppressionsAsync } from './user-memory-service.js';
import {
  ensureWorkspaceKnowledgeInitialized,
  type MaintainedNotebookEdit,
  mapKnowledgeError,
  type NotebookDelegation,
  proposeMaintainedNotebook,
  publishMaintainedNotebook,
  readHeadOffMain,
  readWorkspaceProposalForRevisionAsync,
  withWorkspaceKnowledgeWrite,
} from './workspace-knowledge-service.js';

/*
 * Maintenance of a notebook by the Knowledge Manager.
 *
 * A request names information or a task. One bounded run reads what is open for all readers of the
 * notebook, edits a copy of it, and hands the copy in once. Core publishes it when the owner of the
 * notebook gave that authority in advance; otherwise a person decides the exact change. What the run
 * says about itself never counts: the result tells what is stored.
 *
 * `MaintainedNotebook` is what differs between the notebook of a Workspace, the Memory of a person and
 * the notebook of the server.
 */

/** How many pages the model gets by name. It finds the others with a search. */
const LISTED_PAGES = 512;
const MAX_CHANGED_PAGES = 256;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

type Tell = Parameters<OperationImplementations['knowledge.tell']>[0];
type Maintain = Parameters<OperationImplementations['knowledge.maintain']>[0];

/** The input of a request. A request for the notebook of the server names no Workspace. */
type AskedIn<T extends { workspaceId: string }> = Omit<T, 'workspaceId'> & {
  readonly workspaceId?: string | undefined;
};

/** What one request asks for: to work information in, or to do a task. */
export type MaintenanceTask =
  | { readonly kind: 'tell'; readonly input: AskedIn<Tell> }
  | { readonly kind: 'maintain'; readonly input: AskedIn<Maintain> };

/** The Turn or Thread that asks for the maintenance. */
export interface MaintenanceAsking {
  readonly threadId: string;
  readonly turnId?: string | undefined;
  readonly externallyInfluenced?: boolean | undefined;
}

/** Autonomous Server administration handoff context; carries no Token or human credential (A-POL-64). */
export interface OperationsMaintenanceContext {
  readonly kind: 'operations-agent';
  readonly caller: typeof CORE_CALLER;
  readonly actorRef: {
    readonly kind: 'agent';
    readonly id: string;
    readonly responsibleUserId: string;
  };
  readonly delegatedBy?: AdmittedOperationContext['delegatedBy'];
  readonly authentication?: undefined;
  readonly delivery: 'model';
  readonly ingress?: undefined;
  readonly signal: AbortSignal;
  readonly recheckAdmission: () => Promise<void>;
}

/** Context accepted by notebook maintenance: an admitted caller or the autonomous operations handoff. */
export type MaintenanceContext = AdmittedOperationContext | OperationsMaintenanceContext;

/** One finished copy of a notebook, as it is stored. */
export type NotebookCopy<TContext extends MaintenanceContext = AdmittedOperationContext> = Omit<
  MaintainedNotebookEdit,
  'workspaceId' | 'context'
> & {
  readonly context: TContext;
};

/** A notebook that the Knowledge Manager maintains, for one request. */
export interface MaintainedNotebook<
  TContext extends MaintenanceContext = AdmittedOperationContext,
> {
  readonly ownerScope: KnowledgeOwnerScope;
  /** Whose History keeps the runs. */
  readonly runsIn: ContentOwner;
  /** The name of the Thread of its runs. */
  readonly threadName: string;
  readonly commands: Readonly<Record<MaintenanceTask['kind'], MaintenanceCommand>>;
  /** Whom it helps, in words for the model. */
  readonly readers: string;
  readonly currentRevision: () => Promise<string>;
  /** Reads what is open for whoever can read the Thread of the run. */
  readonly read: (
    threadId: string,
    signal: AbortSignal,
    withheldSources?: WithheldSources
  ) => Promise<NotebookPages>;
  /** The setting of its owner for maintenance, as it is now. */
  readonly setting: () => KnowledgeMaintenance | null | undefined;
  /** When true, every edit stays a Proposal for a person even when automatic publication is on. */
  readonly alwaysRequirePerson?: boolean | undefined;
  /** Optional custom live authority check (used by the autonomous Server administration handoff). */
  readonly recheckAdmission?: ((signal: AbortSignal) => Promise<void>) | undefined;
  /** Keeps information that a run was told as a Source. */
  readonly keepSource: (
    information: {
      readonly requestId: string;
      readonly title: string;
      readonly content: string;
      readonly origin: MaintenanceAsking;
    },
    context: TContext & Pick<SourceRegistrationContext, 'busyTell' | 'toldFromInfluencedTurn'>
  ) => Promise<{ readonly id: string; readonly contentDigest: string }>;
  /** Completes the pages of a run that was told something, before they are stored. */
  readonly completeTold?: (copy: Copy, notebook: NotebookPages) => Copy;
  readonly publish: (
    copy: NotebookCopy<TContext>,
    delegation: NotebookDelegation
  ) => Promise<{ readonly notebookRevision: string }>;
  readonly propose: (copy: NotebookCopy<TContext>) => Promise<{
    readonly proposalId: string;
    readonly versionNumber: number;
    readonly candidateRevision: string;
  }>;
  /** Reads an open Proposal that a maintenance run was asked to revise onto the current head. */
  readonly readProposal: (
    proposalId: string,
    outputThreadId: string | null,
    signal?: AbortSignal
  ) => Promise<RevisingProposalContext>;
  /** What the run with this request id has left in the notebook. */
  readonly effect: (requestId: string) => Promise<MaintenanceEffect>;
  readonly mapError: (error: unknown) => never;
}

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
  'Hand in your copy of the notebook with a short summary for its readers. This ends the run. Without an edit it reports that nothing had to change.';

/** One page of the copy: its text, or null when it is removed. */
export type Copy = Map<string, string | null>;

/** What a person reads when a run failed after it had kept what it was told. */
const withKeptSource = (why: string, sourceId: string | null | undefined): string =>
  sourceId && !why.includes(sourceId)
    ? `${why} The information is kept as source:${sourceId}. Name this Source in a request for maintenance to go on with it.`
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

const workspaceIdOf = (owner: ContentOwner): string | undefined =>
  owner.kind === 'workspace' ? owner.workspaceId : undefined;

/**
 * Request ids the daily pass is about to send.
 * Only that pass adds one, and only until the model has read it. A person cannot.
 */
const scheduledMaintenanceRequestIds = new Set<string>();

/** Model work for a Turn the daily pass has already retained. The pass takes each one once. */
const scheduledModelStarts = new Map<string, () => Promise<boolean>>();

/** Marks one maintenance request as started by the daily setting. */
export function noteScheduledMaintenance(requestId: string): void {
  scheduledMaintenanceRequestIds.add(requestId);
}

/** Drops that mark. The caller does this after the model has read it, including when that fails. */
export function releaseScheduledMaintenance(requestId: string): void {
  scheduledMaintenanceRequestIds.delete(requestId);
}

/** Whether this request id is the daily pass that is running now. */
export function isScheduledMaintenance(requestId: string): boolean {
  return scheduledMaintenanceRequestIds.has(requestId);
}

/** Takes the model work for one retained daily Turn. A second take finds nothing. */
export function takeScheduledModelStart(requestId: string): (() => Promise<boolean>) | undefined {
  const start = scheduledModelStarts.get(requestId);
  if (start) scheduledModelStarts.delete(requestId);
  return start;
}

/** Gives the Knowledge Manager work on a notebook, and answers what became of it. */
export type MaintainNotebook = <TContext extends MaintenanceContext = AdmittedOperationContext>(
  home: MaintainedNotebook<TContext>,
  task: MaintenanceTask,
  asking: MaintenanceAsking | null,
  context: TContext
) => Promise<KnowledgeMaintenanceOutcome>;

/** Creates the maintenance that every kind of notebook shares. */
export function createNotebookMaintenance(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns
): MaintainNotebook {
  const { dataRoot, deploymentId, runtimeConfig } = services;

  /** The authority that the owner of the notebook gives in advance now, or null when there is none. */
  function delegationOf<TContext extends MaintenanceContext>({
    ownerScope,
    setting: settingOf,
  }: MaintainedNotebook<TContext>) {
    const setting = settingOf();
    if (!setting?.enabled) return null;
    const settingDigest = `sha256:${sha256CanonicalJson(setting)}`;
    const owner =
      ownerScope.kind === 'workspace'
        ? `workspace:${ownerScope.workspaceId}`
        : ownerScope.kind === 'user'
          ? `user:${ownerScope.userId}`
          : 'server';
    return {
      reviewRequiredPageIds: setting.reviewRequiredPageIds,
      authority: {
        kind: 'delegated' as const,
        settingReference: `${owner}:knowledgeMaintenance:${JSON.stringify(setting)}`,
        settingDigest,
      },
    };
  }

  /** Stores the copy: published on the authority given in advance, or for a person to decide. */
  async function store<TContext extends MaintenanceContext>(
    home: MaintainedNotebook<TContext>,
    run: AssistantRun,
    context: TContext,
    notebook: NotebookPages,
    summary: string,
    copy: Copy,
    proposalId?: string
  ): Promise<Omit<MaintenanceOutcome, 'threadId' | 'turnId'>> {
    const baseRevision = notebook.revision;
    if (copy.size === 0) return { outcome: 'no-change', notebookRevision: baseRevision, summary };
    const maintained: NotebookCopy<TContext> = {
      requestId: maintenanceEffectRequestId(run.turn.id),
      ...(proposalId === undefined ? {} : { proposalId }),
      baseRevision,
      summary,
      changes: Object.fromEntries(copy),
      ...(notebook.withheldSources?.size && { withheldSources: notebook.withheldSources }),
      context,
    };
    const given = delegationOf(home);
    const needsPerson =
      home.alwaysRequirePerson === true ||
      proposalId !== undefined ||
      [...copy].some(([path, content]) => {
        if (content === null) return true;
        if (given?.reviewRequiredPageIds.includes(path.slice(0, -'.md'.length))) return true;
        // While a Workspace/Server mask is active, any new agent page citing its recorded sources
        // requires a person's decision via Proposal instead of auto-publishing.
        if (notebook.suppressions.suppressedSourceReferences.size > 0) {
          const parsed = readNotebookPage(
            path.slice(0, -'.md'.length),
            content,
            home.ownerScope.kind
          );
          if (notebook.suppressions.requiresPersonForSourceRefs(parsed.sourceReferences))
            return true;
        }
        return false;
      });
    if (given && !needsPerson) {
      const delegation: NotebookDelegation = {
        authority: given.authority,
        assertCurrent: () => {
          if (delegationOf(home)?.authority.settingDigest !== given.authority.settingDigest)
            throw new OperationError(
              'review_required',
              'The settings for the maintenance of this notebook changed during this run.',
              409
            );
        },
      };
      const { notebookRevision } = await home.publish(maintained, delegation);
      return { outcome: 'published', notebookRevision, summary };
    }
    const proposal = await home.propose(maintained);
    return { outcome: 'review-required', notebookRevision: baseRevision, summary, ...proposal };
  }

  /** The Tools with which the model edits its copy and hands it in. */
  function openCopy<TContext extends MaintenanceContext>(
    home: MaintainedNotebook<TContext>,
    task: MaintenanceTask,
    run: AssistantRun,
    context: TContext,
    notebook: NotebookPages,
    reading: ReturnType<typeof openReading>,
    beforeStore: () => Promise<void>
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
        // What the run has read must still be open for all readers when it becomes a page.
        await reading.assertUnchanged();
        await beforeStore();
        const complete =
          (task.kind === 'tell' || followUpFor(task.input.requestId)) && home.completeTold
            ? home.completeTold(copy, notebook)
            : copy;
        const revisingProposalId = task.kind === 'maintain' ? task.input.proposalId : undefined;
        const result = await store(
          home,
          run,
          context,
          notebook,
          summary,
          complete,
          revisingProposalId
        );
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
        if (
          (error instanceof NotebookError && error.code === 'conflict') ||
          (error instanceof OperationError && error.code === 'conflict')
        )
          failure = refused(
            'conflict',
            'The notebook changed during this run, so its edits were not used.'
          );
        else failure = refusalOf(home, error);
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
    history: HistoryScope,
    lastId: string | undefined,
    { notebook, ownerScope, pages, overview, revision }: NotebookPages
  ) {
    const result = lastId && resultIn(await getTurn(history, lastId));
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
    // A page that is gone from the Memory of a person can be one that they forgot, also by its name.
    const gone = Object.keys(ownerScope.kind === 'user' ? {} : before)
      .filter((path) => !Object.hasOwn(now, path))
      .slice(0, LISTED_PAGES);
    const { files } = await notebook.readRevisionAsync(result.notebookRevision, gone);
    return {
      changed: Object.keys(now)
        .filter((path) => isShown(path) && !sameEntry(before[path], now[path]))
        .slice(0, LISTED_PAGES),
      // Nobody can tell any more who could read what a page that is gone was made from.
      deleted: gone.filter((path) =>
        isOpenByItself(path.slice(0, -'.md'.length), files[path] as string, ownerScope.kind)
      ),
    };
  }

  /** One run, from the capture of what was told to what is stored of its edits. */
  async function maintain<TContext extends MaintenanceContext>(
    home: MaintainedNotebook<TContext>,
    run: AssistantRun,
    task: MaintenanceTask,
    asking: MaintenanceAsking | null,
    given: TContext,
    onLiveWaitingMessages: (count: number, more: boolean) => void
  ): Promise<AssistantOutcome> {
    const { ownerScope, runsIn } = home;
    const { turn } = run;
    const signal =
      given.kind === 'operations-agent' && given.signal
        ? AbortSignal.any([run.signal, given.signal])
        : run.signal;
    const effectiveRun: AssistantRun = signal === run.signal ? run : { ...run, signal };
    const follow = followUpFor(task.input.requestId);
    // The run goes on without the caller who asked for it.
    // Re-admission for a mutation checks the operation but leaves the original storage caller
    // in place. Maintenance also reads for the whole audience of its destination Thread.
    let currentCaller = given.caller;
    const context: TContext = {
      ...given,
      signal,
      recheckAdmission: async () => {
        try {
          if (home.recheckAdmission) {
            await home.recheckAdmission(signal);
            return;
          }
          if (given.kind === 'operations-agent') {
            throw new OperationError(
              'forbidden',
              'Autonomous operations handoff requires a live Policy check.',
              403
            );
          }
          const admission = await prepareOperation(
            services.admission,
            OPERATION_DEFINITIONS[home.commands[task.kind]],
            task.input,
            { ...given, signal }
          );
          await admission.run(({ context: now }) => {
            if (now.kind === 'bootstrap') throw new Error('Maintenance requires a person.');
            currentCaller = now.caller;
          });
          if (follow && ownerScope.kind === 'workspace') {
            await assertFollowUpOpen(
              { ...workspaceHistory(dataRoot, ownerScope.workspaceId, currentCaller), signal },
              follow
            );
          }
        } catch (error) {
          waiting = '';
          if (follow && permissionDenied(error)) follow.denied = true;
          throw error;
        }
      },
    };
    const asker: KnowledgeAsker =
      context.kind === 'operations-agent'
        ? {
            scope: { dataRoot, owner: runsIn, caller: context.caller, signal },
            actor: context.actorRef,
            serverId: deploymentId,
            caller: 'assistant',
            work: { threadId: turn.threadId, turnId: turn.id },
            toModel: true,
            assertCurrent: async () => {
              signal.throwIfAborted();
              await context.recheckAdmission();
            },
          }
        : {
            ...askerIn({ dataRoot, owner: runsIn, caller: context.caller }, deploymentId, context),
            work: { threadId: turn.threadId, turnId: turn.id },
            toModel: true,
          };
    const person =
      context.caller.kind === 'user'
        ? context.caller.userId
        : context.kind === 'operations-agent'
          ? context.actorRef.responsibleUserId
          : null;
    if (!person) throw new Error('Maintenance belongs to a person.');
    let waiting = '';
    let verifyWaiting: (() => Promise<void>) | undefined;
    let told: { readonly id: string; readonly contentDigest: string } | null = null;
    // The Turn itself tells where the information is, so everybody who reads it can go on.
    const failedWith = async (failure: AssistantRefusal): Promise<AssistantRefusal> => {
      // A notebook change can end hand-in before the conversation check runs.
      if (waiting && verifyWaiting) {
        try {
          await asker.assertCurrent();
          await verifyWaiting();
        } catch {
          waiting = '';
        }
      }
      return {
        ...failure,
        explanation: withKeptSource(failure.explanation, told?.id) + waiting,
      };
    };
    try {
      const priorState = await readMaintenancePriorState(run.history, turn.threadId, turn.id);
      const priorCompleted = priorState.lastCompleted?.knowledgeMaintenance ?? null;
      let information: object | null = null;
      if (task.kind === 'tell') {
        const { content, sources: references } = task.input;
        const source = await home.keepSource(
          {
            requestId: maintenanceEffectRequestId(turn.id),
            title: content.trim().split('\n', 1)[0]?.slice(0, 120) || 'Information',
            content,
            origin: asking ?? { threadId: turn.threadId, turnId: turn.id },
          },
          context
        );
        told = source;
        information = {
          reference: `source:${source.id}@${source.contentDigest}`,
          content,
          references,
        };
      }
      const revisingProposal =
        task.kind === 'maintain' && task.input.proposalId
          ? await home.readProposal(task.input.proposalId, turn.threadId, signal)
          : null;

      const unseen =
        !follow && ownerScope.kind === 'workspace'
          ? await waitingTells(run.history, ownerScope, turn.threadId)
          : null;
      const notebook = await home.read(
        turn.threadId,
        signal,
        follow?.withheldSources ?? unseen?.withheldSources
      );
      let waitingItemIds: readonly string[] = [];
      // Oldest-first conversation learning applies to Workspace Knowledge and User Memory
      // maintenance (not Proposal revisions, tells, or Server Knowledge).
      const shouldLearnConversations =
        task.kind === 'maintain' &&
        !follow &&
        !task.input.proposalId &&
        runsIn.kind === 'workspace' &&
        (ownerScope.kind === 'workspace' || ownerScope.kind === 'user');
      let admittedConversations: LearningTurnBatchItem[] = [];
      let skippedConversationTurns: LearningBatchResult['skippedTurns'] = [];
      const nextKnowledgeMaintenance = carryForwardMaintenanceState(priorCompleted);
      let remaining = '';
      const inputThreads = new Set<string>();
      let waitingMessagesCount = 0;
      let more = false;
      if (shouldLearnConversations && runsIn.kind === 'workspace') {
        const { alone, suspect } = retryInputs(priorState.recentFailures, 'sourceRangeTurnIds');
        const history = {
          ...workspaceHistory(dataRoot, runsIn.workspaceId, context.caller),
          signal,
        };
        const select = (skip?: string) =>
          readConversationLearningBatch(history, {
            mode: ownerScope.kind === 'workspace' ? 'workspace' : 'user-memory',
            ...(ownerScope.kind === 'user' && {
              userId: person,
              forgottenItemIds: [...notebook.suppressions.suppressedSourceReferences]
                .filter((ref) => ref.startsWith('item:'))
                .map((ref) => ref.slice(5)),
            }),
            afterAdmissionOrder: priorCompleted?.learnedThroughAdmissionOrder ?? 0,
            beforeAdmissionOrder: priorState.currentAdmissionOrder,
            deferredRunningTurnIds: priorCompleted?.deferredRunningTurnIds ?? [],
            poisonPillTurnIds: skip ? [skip] : [],
            singleRetryTurnIds: suspect && !skip ? [suspect] : [...alone],
          });
        let batch = await select(suspect);
        if (suspect && !batch.turns.length) batch = await select();
        skippedConversationTurns = batch.skippedTurns;
        waitingMessagesCount = batch.waitingMessages;
        waitingItemIds = batch.waitingItemIds;
        for (const id of batch.waitingThreadIds) inputThreads.add(id);
        for (const { threadId } of batch.skippedTurns) inputThreads.add(threadId);
        more = batch.more;
        admittedConversations = [...batch.turns];
        const count = (n: number) =>
          n
            ? ' ' +
              (more ? 'At least ' : '') +
              n +
              (n === 1 ? ' message waits.' : ' messages wait.')
            : more
              ? ' More history remains to check.'
              : '';
        waiting = count(
          waitingMessagesCount + admittedConversations.reduce((n, t) => n + t.messages.length, 0)
        );
        remaining = count(waitingMessagesCount);
        for (const skipped of skippedConversationTurns)
          remaining +=
            ' Passed over Turn ' +
            skipped.turnId +
            (skipped.oversized ? ' because it exceeds 64 KiB.' : ' after repeated failures.');
        nextKnowledgeMaintenance.learnedThroughAdmissionOrder =
          batch.nextLearnedThroughAdmissionOrder;
        nextKnowledgeMaintenance.deferredRunningTurnIds = [...batch.nextDeferredRunningTurnIds];
        if (batch.skippedTurns.length)
          nextKnowledgeMaintenance.skippedTurnIds = batch.skippedTurns.map((t) => t.turnId);
      }

      const admittedItemIds = admittedConversations.flatMap((entry) =>
        entry.messages.map((message) => message.itemId)
      );
      const assertConversationOpen = async (): Promise<void> => {
        if ((!admittedItemIds.length && !inputThreads.size) || runsIn.kind !== 'workspace') return;
        const wsHistory = {
          ...workspaceHistory(dataRoot, runsIn.workspaceId, currentCaller),
          signal,
        };
        const work = { threadIds: [...inputThreads], turnIds: [], itemIds: admittedItemIds };
        if (ownerScope.kind === 'user') {
          const items = new Set([...admittedItemIds, ...waitingItemIds].map((id) => `item:${id}`));
          const forgotten = await readMemorySuppressionsAsync(
            dataRoot,
            person,
            currentCaller,
            signal
          );
          if (forgotten.some((record) => record.sourceReferences.some((ref) => items.has(ref)))) {
            waiting = '';
            throw new OperationError(
              'access_changed',
              'A statement was forgotten during this run.',
              409
            );
          }
        }
        const open =
          ownerScope.kind === 'workspace'
            ? await readSourcesOpenToEveryMember(wsHistory, work)
            : await readOpenSources(wsHistory, turn.threadId, work);
        if (
          open.itemIds.length !== admittedItemIds.length ||
          open.threadIds.length !== inputThreads.size
        ) {
          waiting = '';
          throw new OperationError(
            'access_changed',
            'A conversation included in this maintenance run is no longer open to these readers.',
            409
          );
        }
      };

      verifyWaiting = assertConversationOpen;
      // A revising run receives the Proposal's text too, and conversation learning inherits any
      // included Turn's influence (A-KNW-23).
      let externallyInfluenced =
        contextIsExternallyInfluenced(notebook.metadata) ||
        (revisingProposal !== null && contextIsExternallyInfluenced(revisingProposal)) ||
        admittedConversations.some((entry) => entry.externallyInfluenced);
      if (follow && ownerScope.kind === 'workspace') {
        for (const { turnId } of follow.sources) {
          if (externallyInfluenced) break;
          if (turnId)
            externallyInfluenced = contextIsExternallyInfluenced(
              await getTurnMetadata(asker.scope, turnId)
            );
        }
      }
      await receiveNotebookInfluence(asker.scope, turn.id, {
        metadata: { externallyInfluenced },
      });
      const reading = openReading(asker, notebook, KNOWLEDGE_MANAGER_LIMITS.maxToolCalls);

      if (told) {
        reading.gaveSource(told.id, told.contentDigest);
        if (asking && ownerScope.kind === 'workspace') inputThreads.add(asking.threadId);
      }
      const received = follow ? await readFollowUp(notebook, follow, signal) : [];
      if (follow) {
        for (const { id, contentDigest } of received) {
          reading.gaveSource(id, contentDigest);
        }
        information =
          received.length === 1
            ? received[0]!.information
            : received.map((entry) => entry.information);
        nextKnowledgeMaintenance.toldSourceIds = received.map((entry) => entry.id);
        await recordTurn({ ...run.history, caller: CORE_CALLER }, turn.id, {
          knowledgeMaintenance: nextKnowledgeMaintenance,
        });
        nextKnowledgeMaintenance.settledThroughRevision = follow.revision;
        nextKnowledgeMaintenance.pendingTellSourceIds = follow.pending;
        if (follow.skip) {
          nextKnowledgeMaintenance.skippedSourceIds = [follow.skip.id];
          remaining += ` Passed over Source ${follow.skip.id} after repeated failures.`;
        }
      } else if (!priorCompleted?.settledThroughRevision) {
        // Establish the first baseline without consuming Sources this run was never given.
        const baseline = unseen ?? (await waitingTells(run.history, ownerScope, turn.threadId));
        nextKnowledgeMaintenance.settledThroughRevision = baseline.revision;
        nextKnowledgeMaintenance.pendingTellSourceIds = [
          ...baseline.waiting,
          ...baseline.damaged,
        ].map((source) => source.id);
      }

      const open = [...notebook.pages.values()]
        .filter((page) => page.isOpen && !page.isSensitive)
        .sort((left, right) => compareCodeUnits(left.id, right.id));
      const wanted = new Set([
        ...(task.kind === 'maintain' ? (task.input.pageIds ?? []) : []),
        ...(revisingProposal
          ? revisingProposal.changedPaths.map((path) => path.slice(0, -'.md'.length))
          : []),
      ]);
      const listed = [
        ...open.filter(({ id }) => wanted.has(id)),
        ...open.filter(({ id }) => !wanted.has(id)),
      ].slice(0, LISTED_PAGES);
      const digests = new Map(
        [...notebook.sources].map(([id, { source }]) => [id, source.contentDigest])
      );
      const namedSources =
        task.kind === 'maintain'
          ? [
              ...(task.input.sourceIds ?? []).map((id) => `source:${id}`),
              ...received.flatMap((entry) => entry.information.references),
            ]
          : task.input.sources;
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
      const kmActor = {
        kind: 'agent' as const,
        id: KNOWLEDGE_MANAGER_AGENT_ID,
        responsibleUserId: person,
      };
      const kmDelegatedBy =
        context.actorRef.kind === 'user'
          ? context.delegatedBy
          : resolveDelegatedBy({
              kind: 'handover',
              actor: kmActor,
              previousActor: context.actorRef,
              previousDelegatedBy: context.delegatedBy,
            });
      const copy = openCopy(
        home,
        task,
        run,
        {
          ...context,
          ...(kmDelegatedBy === undefined ? {} : { delegatedBy: kmDelegatedBy }),
          recheckAdmission: async () => {
            await asker.assertCurrent();
            await assertConversationOpen();
          },
          actorRef: kmActor,
        },
        notebook,
        reading,
        async () => {
          await assertConversationOpen();
          for (const skipped of skippedConversationTurns) {
            const event = {
              action: 'knowledge.maintenance.skip',
              actor: {
                kind: 'system' as const,
                id: KNOWLEDGE_MANAGER_AGENT_ID,
                responsibleUserId: person,
              },
              outcome: 'succeeded' as const,
              threadId: skipped.threadId,
              turnId: skipped.turnId,
              resource: `turn:${skipped.turnId}`,
              summary: skipped.oversized
                ? 'This Turn exceeds the 64 KiB learning limit.'
                : 'A neighbouring message succeeded after repeated failures of this Turn.',
            };
            if (ownerScope.kind === 'workspace')
              await recordWorkspaceAuditEvent(dataRoot, {
                workspaceId: ownerScope.workspaceId,
                ...event,
              });
            else if (ownerScope.kind === 'user')
              await recordUserAuditEvent(dataRoot, ownerScope.userId, event);
          }
          if (follow?.skip)
            await recordTellDecision(dataRoot, ownerScope, follow.skip, 'passed-over');
          // Stage the exact selection before the notebook write. Only completion makes it progress.
          if (Object.keys(nextKnowledgeMaintenance).length)
            await recordTurn({ ...run.history, caller: CORE_CALLER }, turn.id, {
              knowledgeMaintenance: nextKnowledgeMaintenance,
            });
        }
      );
      const instructions =
        instructionsOf(home, task) +
        (admittedConversations.length
          ? ' Also learn durable facts from recentConversations. Attribute each statement to its actor, cite its item reference, and keep later corrections over earlier statements.'
          : '');
      const sourceRange = admittedConversations.map((entry) => ({
        threadId: entry.threadId,
        turnId: entry.turnId,
        firstItemId: entry.messages[0]!.itemId,
        lastItemId: entry.messages.at(-1)!.itemId,
      }));
      const outcome = await answerWithModel(services, gateway, effectiveRun, {
        name: KNOWLEDGE_MANAGER,
        actorRef: context.actorRef,
        authentication: context.authentication ?? null,
        selection: selectRoleModel(services, gateway, {
          roleId: KNOWLEDGE_MANAGER_AGENT_ID,
          userId: person,
          workspaceId: workspaceIdOf(runsIn),
        }),
        systemPrompt: assembleBuiltInSystemPrompt('knowledge-manager'),
        text: JSON.stringify({
          task: 'maintenance',
          now: new Date().toISOString(),
          instructions,
          ...(information ? { information } : {}),
          ...(admittedConversations.length > 0
            ? {
                recentConversations: admittedConversations.map((entry) => ({
                  threadId: entry.threadId,
                  threadName: entry.threadName,
                  turnId: entry.turnId,
                  messages: entry.messages.map((message) => ({
                    reference: `item:${message.itemId}`,
                    itemId: message.itemId,
                    text: message.text,
                    actor: message.actor,
                    createdAt: message.createdAt,
                  })),
                })),
              }
            : {}),
          ...(revisingProposal
            ? {
                revisingProposal: {
                  proposalId: revisingProposal.proposalId,
                  versionNumber: revisingProposal.versionNumber,
                  baseRevision: revisingProposal.baseRevision,
                  candidateRevision: revisingProposal.candidateRevision,
                  summary: revisingProposal.summary,
                  changedPaths: revisingProposal.changedPaths,
                  changes: revisingProposal.changes,
                },
              }
            : {}),
          sources,
          pages: listed.map((page) => ({
            path: `${page.id}.md`,
            pageId: reading.offerPage(page),
            title: pageTitle(page),
            ...(wanted.has(page.id) ? { isRequested: true } : {}),
          })),
          morePages: open.length > listed.length,
          unavailablePageIds: [...wanted].filter((id) => !listed.some((page) => page.id === id)),
          changedByPeopleSinceLastRun: await changesSinceLastRun(
            run.history,
            priorState.lastCompleted?.turnId,
            notebook
          ),
          overviews: reading.overview,
          authoring: notebookAuthoringGuidance(notebook.scopeSchemaText, ownerScope),
        }),
        tools: [...reading.tools, ...copy.tools],
        limits: KNOWLEDGE_MANAGER_LIMITS,
        // Asked before every model call. The run's own result changes pages, and no call follows it.
        assertCurrent: async () => {
          if (copy.isDone()) {
            await asker.assertCurrent();
            return;
          }
          await reading.assertUnchanged();
          await assertConversationOpen();
        },
        handedIn: {
          isDone: copy.isDone,
          reminder: `Nothing was handed in. Finish your edits, then call ${operationToolName('knowledge.notebook.update')} with a summary. Plain text is no result.`,
        },
        readAnswer: () => copy.outcome()?.summary ?? copy.failure()?.explanation ?? '',
        refusalOf: (error) => (error instanceof OperationError ? refusalOf(home, error) : null),
        knowledge: {
          purpose: 'maintenance',
          ownerScope,
          baseRevision: notebook.revision,
          trigger: isScheduledMaintenance(task.input.requestId) ? 'schedule' : 'request',
          instructions,
          sourceRange,
          ...(asking ? { askingThreadId: asking.threadId } : {}),
          ...(asking?.turnId ? { askingTurnId: asking.turnId } : {}),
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
      if (maintenance) {
        onLiveWaitingMessages(waitingMessagesCount, more);
        const summary = maintenance.summary + remaining;
        return { kind: 'answered', text: summary, maintenance: { ...maintenance, summary } };
      }
      const failure = copy.failure();
      if (failure) return failedWith(failure);
      return outcome.kind === 'refused' ? failedWith(inTime(outcome)) : outcome;
    } catch (error) {
      if (signal.aborted) throw error;
      return failedWith(refusalOf(home, error));
    }
  }

  /** What became of one request, by what is stored now. */
  async function resultOf<TContext extends MaintenanceContext>(
    home: MaintainedNotebook<TContext>,
    history: HistoryScope,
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
    const effect = await home.effect(maintenanceEffectRequestId(turnId));
    const why = turn.error?.message ?? 'The run ended without a result.';
    const ids = { threadId: turn.threadId, turnId };
    const committed = committedResult(ids, effect);
    if (committed) return committed;
    const notebookRevision = effect.baseRevision;
    if (!notebookRevision)
      throw new OperationError(
        'recovery_required',
        'It is not known which notebook this request met. Inspect its Turn before a new request.',
        409
      );
    return {
      ...ids,
      outcome: 'failed',
      notebookRevision,
      summary: withKeptSource(why, effect.sourceId),
    };
  }

  return async (home, task, asking, context) => {
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    const { runsIn: owner } = home;
    const { requestId, workspaceId: askedIn, ...conditions } = task.input;
    const { caller, actorRef, signal } = context;
    if (!isScheduledMaintenance(requestId)) {
      resolveDelegatedBy({
        kind: 'handover',
        actor: {
          kind: 'agent',
          id: KNOWLEDGE_MANAGER_AGENT_ID,
          responsibleUserId: responsibleUserIdForActor(actorRef),
        },
        previousActor: actorRef,
        previousDelegatedBy: context.delegatedBy,
      });
    }
    // The run and its result outlive the caller's connection.
    const history: HistoryScope = { dataRoot, owner, caller };
    const isAskedHere = home.ownerScope.kind === 'workspace';
    const target = await historyTarget({ ...history, signal }, 'write');
    const maintainCommand = {
      owner,
      caller,
      command: home.commands[task.kind],
      requestId,
      conditions: isAskedHere || !askedIn ? conditions : { ...conditions, askedIn },
      notebookRevision: await home.currentRevision(),
      contentRoot: contentMount(dataRoot, owner).root,
      actor: actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      name: home.threadName,
      request: instructionsOf(home, task),
      asking: isAskedHere ? asking : null,
      ingress: context.ingress,
      ...(isScheduledMaintenance(requestId) ? { trigger: 'schedule' as const } : {}),
      ...(asking && !isAskedHere
        ? {
            askingElsewhere: {
              id: asking.turnId ?? asking.threadId,
              // What is not known about the asking work counts as influenced.
              externallyInfluenced: asking.externallyInfluenced !== false,
            },
          }
        : {}),
      captureCoverage: captureCoverageOf(runtimeConfig.current(), workspaceIdOf(owner)),
    };
    if (task.kind === 'maintain' && task.input.proposalId) {
      const existingTurn = await getCoreStorageClient(dataRoot).findReplay(
        target,
        knowledgeWorkOperations.ops.maintain,
        maintainCommand,
        { signal }
      );
      if (!existingTurn) {
        await home.readProposal(task.input.proposalId, null, signal);
      }
    }
    const recheckBeforeTurnAdmit = async () => {
      if (context.kind === 'operations-agent') {
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new OperationError('aborted', 'Operations handoff was interrupted.', 499);
        }
        assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
      }
      await home.recheckAdmission?.(signal ?? services.shutdown);
    };
    const startTurn = async () => {
      await recheckBeforeTurnAdmit();
      return getCoreStorageClient(dataRoot).write(
        target,
        knowledgeWorkOperations.ops.maintain,
        maintainCommand,
        { signal }
      );
    };
    const follow = followUpFor(requestId);
    let captured = false;
    async function startOrKeep() {
      if (follow) {
        const now = await readMaintenancePriorState(history, follow.threadId);
        if (now.lastCompleted?.turnId !== follow.lastRun)
          throw new OperationError('thread_busy', 'The previous run has already finished.', 409);
        if (home.ownerScope.kind === 'workspace')
          await assertFollowUpOpen(
            { ...workspaceHistory(dataRoot, home.ownerScope.workspaceId, caller), signal },
            follow
          );
        return startTurn();
      }
      if (task.kind !== 'tell') return startTurn();
      const command = tellCommand(home.ownerScope);
      const sourceRequest = uuidv5(
        JSON.stringify([
          'knowledge-tell-source',
          command,
          historyDbKey(owner),
          actorRef.id,
          requestId,
        ])
      );
      const prior = (await home.effect(sourceRequest)).sourceId;
      const thread = await maintenanceThread(history, home.ownerScope);
      if (!prior) {
        if (thread) {
          const { waiting, damaged } = await waitingTells(history, home.ownerScope, thread.id);
          if (
            waiting.length + damaged.length >= MAX_PENDING_TELL_SOURCES &&
            !(await getCoreStorageClient(dataRoot).findReplay(
              target,
              knowledgeWorkOperations.ops.maintain,
              maintainCommand,
              { signal }
            ))
          )
            throw new OperationError(
              'thread_busy',
              '256 messages are already waiting. Nothing was stored. Try again when a run finishes.',
              409
            );
        }
        try {
          return await startTurn();
        } catch (error) {
          if (
            !(error instanceof StorageOperationRefusalError || error instanceof OperationError) ||
            error.code !== 'thread_busy' ||
            !context.authentication ||
            // The Coordinator calls Knowledge as public work with the Goal owner's identity.
            // Neither that nor a Worker's authority can be resumed as a person's request.
            (isAskedHere &&
              asking?.turnId &&
              (await getTurnMetadata({ ...history, signal }, asking.turnId)).agentId ===
                GOAL_COORDINATOR_AGENT_ID)
          )
            throw error;
        }
      }
      // An ordinary maintenance run can open this Thread concurrently with the first tell.
      const threadId = thread?.id ?? (await maintenanceThread(history, home.ownerScope))?.id;
      if (!threadId)
        throw new OperationError(
          'recovery_required',
          'The maintenance Thread is unavailable.',
          409
        );
      const { content, sources: references } = task.input;
      const { id: sourceId } = await home.keepSource(
        {
          requestId: sourceRequest,
          content,
          title: content.trim().split('\n', 1)[0]?.slice(0, 120) || 'Information',
          origin: asking ?? { threadId },
        },
        {
          ...context,
          busyTell: { command, references },
          // Memory does not keep links into the Workspace where the person spoke.
          toldFromInfluencedTurn: !!asking?.turnId && asking.externallyInfluenced !== false,
        }
      );
      const { settled, busy } = await readMaintenancePriorState(
        history,
        threadId,
        undefined,
        sourceId
      );
      captured = !prior && !busy;
      if (settled && !settled.skipped)
        return { ...(await resultOf(home, history, settled.turnId)), sourceId };
      const denied =
        prior &&
        (await readTellEvents(dataRoot, home.ownerScope, [sourceId], signal)).some(
          (e) => e.outcome === 'denied'
        );
      const keptReason = settled ? 'passed-over' : denied ? 'not-permitted' : 'busy';
      const why = settled
        ? 'Repeated failures stopped this Source.'
        : denied
          ? 'Permission was lost or the conversation is no longer open to everyone who reads the notebook.'
          : 'The Knowledge Manager is busy and will use it later.';
      return {
        outcome: 'kept',
        sourceId,
        threadId,
        notebookRevision: maintainCommand.notebookRevision,
        keptReason,
        summary: `Your information was kept as a Source. ${why}`,
      } satisfies KnowledgeMaintenanceOutcome;
    }
    const scope = home.ownerScope;
    const started =
      !follow && task.kind !== 'tell'
        ? await startTurn()
        : scope.kind === 'workspace'
          ? await withWorkspaceKnowledgeWrite(dataRoot, scope.workspaceId, startOrKeep)
          : await withNotebookGate(dataRoot, scope, startOrKeep);
    if (!('value' in started)) {
      if (captured) void followTells(services, history, scope).catch(reportFollowUpError);
      return started.outcome === 'kept'
        ? { ...started, notebookRevision: await home.currentRevision() }
        : started;
    }
    const { value: turn, replayed } = started;
    let liveWaitingMessages = 0;
    let continuePass = false;
    const startModel = async () => {
      const stopChildOnParentAbort = () => {
        void turns.interrupt(turn.id).catch(() => {});
      };
      const parentSignal = context.kind === 'operations-agent' ? context.signal : undefined;
      if (parentSignal) {
        if (parentSignal.aborted) stopChildOnParentAbort();
        else parentSignal.addEventListener('abort', stopChildOnParentAbort, { once: true });
      }
      try {
        await (replayed
          ? turns.ended(turn.id)
          : turns.start(turn, history, {
              name: KNOWLEDGE_MANAGER,
              answer: (run) =>
                maintain(home, run, task, asking, context, (count, more) => {
                  liveWaitingMessages = count;
                  continuePass = more || count > 0;
                }),
            }));
      } finally {
        parentSignal?.removeEventListener('abort', stopChildOnParentAbort);
      }
      if (!follow && !replayed && !services.shutdown.aborted)
        void followTells(services, history, scope).catch(reportFollowUpError);
    };
    // A daily Turn is already stored. The scan starts the model after it returns.
    if (isScheduledMaintenance(requestId)) {
      scheduledModelStarts.set(requestId, async () => {
        await startModel();
        return continuePass;
      });
      throw new OperationError('maintenance_retained', 'The maintenance Turn is retained.', 409);
    }
    // Nothing may be awaited before this: a repeat gets its reply later and must find the run.
    await startModel();
    const settled = await resultOf(home, history, turn.id);
    return !replayed && settled.outcome !== 'failed' && liveWaitingMessages > 0
      ? { ...settled, waitingMessages: liveWaitingMessages }
      : settled;
  };
}

/** The operations that give the Knowledge Manager work on the notebook of a Workspace. */
export function createKnowledgeMaintenanceOperations(
  { dataRoot, runtimeConfig }: CoreServices,
  maintain: MaintainNotebook,
  registerSource: OperationImplementations['knowledge.source.register']
): Pick<OperationImplementations, 'knowledge.tell' | 'knowledge.maintain'> {
  function request(workspaceId: string, task: MaintenanceTask, context: AdmittedOperationContext) {
    const { caller, signal } = context;
    const history = workspaceHistory(dataRoot, workspaceId, caller);
    const home: MaintainedNotebook = {
      ownerScope: { kind: 'workspace', workspaceId },
      runsIn: history.owner,
      threadName: KNOWLEDGE_MAINTENANCE,
      commands: { tell: 'knowledge.tell', maintain: 'knowledge.maintain' },
      readers: 'the people of the Workspace',
      currentRevision: async () => {
        const { head } = await readHeadOffMain(dataRoot, workspaceId, caller, {
          signal,
        });
        return (
          head ?? (await ensureWorkspaceKnowledgeInitialized(dataRoot, workspaceId, caller, signal))
        ).notebookCommit;
      },
      read: (threadId, during, withheld) =>
        readNotebookPages({ ...history, signal: during }, threadId, { withheldSources: withheld }),
      setting: () =>
        findWorkspaceConfig(runtimeConfig.current(), workspaceId)?.config.workspace
          .knowledgeMaintenance,
      keepSource: async ({ content, origin, ...source }, given) =>
        (
          await registerSource(
            {
              ...source,
              workspaceId,
              kind: 'document',
              content,
              originatingThreadId: origin.threadId,
              ...(origin.turnId ? { originatingTurnId: origin.turnId } : {}),
            },
            given
          )
        ).source,
      publish: (copy, delegation) =>
        publishMaintainedNotebook(dataRoot, { ...copy, workspaceId }, delegation),
      propose: (copy) => proposeMaintainedNotebook(dataRoot, { ...copy, workspaceId }),
      readProposal: (proposalId, outputThreadId, during) =>
        readWorkspaceProposalForRevisionAsync(
          dataRoot,
          workspaceId,
          proposalId,
          during ? { ...context, signal: during } : context,
          outputThreadId
        ),
      effect: async (requestId) =>
        getCoreStorageClient(dataRoot).read(
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          workspaceNotebookStorageOperations.ops.maintenanceEffect,
          { workspaceId, caller, requestId }
        ),
      mapError: mapKnowledgeError,
    };
    return maintain(home, task, callingWork(context), context);
  }

  return {
    'knowledge.tell': (input, context) =>
      request(input.workspaceId, { kind: 'tell', input }, context),
    'knowledge.maintain': (input, context) =>
      request(input.workspaceId, { kind: 'maintain', input }, context),
  };
}

/** Carries forward ongoing frontier/pending-tell snapshots without re-emitting one-run skip lists. */
function carryForwardMaintenanceState(
  prior: StoredKnowledgeMaintenance | null
): StoredKnowledgeMaintenance {
  const {
    learnedThroughAdmissionOrder,
    deferredRunningTurnIds,
    settledThroughRevision,
    pendingTellSourceIds,
  } = prior ?? {};
  return {
    ...(learnedThroughAdmissionOrder !== undefined && { learnedThroughAdmissionOrder }),
    ...(deferredRunningTurnIds && { deferredRunningTurnIds }),
    ...(settledThroughRevision && { settledThroughRevision }),
    ...(pendingTellSourceIds && { pendingTellSourceIds }),
  };
}

/** What the run is asked to do, in words. */
function instructionsOf<TContext extends MaintenanceContext>(
  { readers }: MaintainedNotebook<TContext>,
  task: MaintenanceTask
): string {
  return task.kind === 'maintain'
    ? task.input.instruction
    : `Work the given information into the notebook, where it helps ${readers} later. Cite its Source.`;
}

/** The result that a run stored at its end. */
function resultIn({ id, items }: Awaited<ReturnType<typeof getTurn>>): MaintenanceOutcome | null {
  const item = items.find((found) => found.id === conversationAnswerId(id));
  return (item?.type === 'status' && item.knowledgeMaintenanceResult) || null;
}

const sameEntry = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Tells a person why a run ended without a result. An unknown failure is thrown. */
function refusalOf<TContext extends MaintenanceContext>(
  { mapError }: MaintainedNotebook<TContext>,
  error: unknown
): AssistantRefusal {
  try {
    return mapError(error);
  } catch (mapped) {
    if (mapped instanceof OperationError) return refused(mapped.code, mapped.message);
    throw mapped;
  }
}

/** An interrupted request can have a committed effect. Only the notebook can prove it. */
function committedResult(
  ids: { threadId: string; turnId: string },
  effect: MaintenanceEffect
): MaintenanceOutcome | null {
  if (effect.notebookRevision)
    return {
      ...ids,
      outcome: 'published',
      notebookRevision: effect.notebookRevision,
      summary: `Revision ${effect.notebookRevision} was published before the run stopped.`,
    };
  const notebookRevision = effect.baseRevision;
  if (notebookRevision && effect.proposalId)
    return {
      ...ids,
      outcome: 'review-required',
      notebookRevision,
      proposalId: effect.proposalId,
      ...(effect.versionNumber ? { versionNumber: effect.versionNumber } : {}),
      summary: `Proposal ${effect.proposalId} was stored before the run stopped.`,
    };
  return null;
}

/** The stopped Turn already carries the exact selection. Only a stored change earns completion. */
export async function recoverKnowledgeMaintenance(dataRoot: string, turn: TurnMetadata) {
  const scope = turn.internalExecution?.knowledge?.ownerScope;
  if (!scope) return null;
  const client = getCoreStorageClient(dataRoot);
  const caller = CORE_CALLER;
  const requestId = maintenanceEffectRequestId(turn.id);
  const effect =
    scope.kind === 'workspace'
      ? await client.read(
          await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' }),
          workspaceNotebookStorageOperations.ops.maintenanceEffect,
          { workspaceId: scope.workspaceId, caller, requestId }
        )
      : scope.kind === 'user'
        ? await client.read(
            userTarget(dataRoot, scope.userId),
            userNotebookStorageOperations.ops.maintenanceEffect,
            {
              userId: scope.userId,
              caller: { kind: 'user', userId: scope.userId, isDeploymentAdministrator: false },
              requestId,
            }
          )
        : await readServerMaintenanceEffect({ dataRoot, caller }, requestId);
  return committedResult({ threadId: turn.threadId, turnId: turn.id }, effect);
}
