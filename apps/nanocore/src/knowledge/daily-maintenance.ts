import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { recordServerAuditEvent } from '../audit-events.js';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import type { WorkspaceAuthorityUserFact } from '../auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { KNOWLEDGE_MANAGER_AGENT_ID } from '../history/core-run-turns.js';
import type { TurnMetadata } from '../history/history-records.js';
import { closedThreadsOf, policyAuthorFacts } from '../history/thread-access.js';
import {
  listThreads,
  listThreadTurnMetadata,
  serverHistory,
  workspaceHistory,
} from '../history/work-history.js';
import { selectRoleModel } from '../internal-agents/assistant-answer.js';
import { uuidv5 } from '../lib/uuid.js';
import { OperationError, TurnStartValidationError } from '../operation-error.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import type { ContentOwner } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import {
  isScheduledMaintenance,
  noteScheduledMaintenance,
  releaseScheduledMaintenance,
  takeScheduledModelStart,
} from './knowledge-maintenance.js';
import {
  type KnowledgeMaintenanceScheduleTurn,
  scanDailyKnowledgeMaintenance,
} from './knowledge-maintenance-schedule.js';
import {
  KNOWLEDGE_MAINTENANCE,
  MEMORY_MAINTENANCE,
  SCHEDULED_MAINTENANCE_SUMMARY,
  SERVER_KNOWLEDGE_MAINTENANCE,
} from './knowledge-work-operations.js';
import {
  followTells,
  maintenanceThread,
  reportFollowUpError,
  waitingTells,
} from './pending-tells.js';
import { listStaleOpenServerProposalsAsync } from './server-knowledge-service.js';
import { listStaleOpenUserProposalsAsync } from './user-memory-service.js';
import { listStaleOpenWorkspaceProposalsAsync } from './workspace-knowledge-service.js';

const STALE_PROPOSAL_INSTRUCTION =
  'Revise this open Proposal against the current notebook revision so a person can review the updated version.';
const MAX_DAILY_STALE_PROPOSALS = 5;
const MAX_DAILY_BATCHES = 8;

/** Keeps one notebook current and learns durable facts from recent eligible conversations. */
const WORKSPACE_INSTRUCTION =
  'Keep this notebook current and learn durable facts from recent Workspace conversations, citing each human message as item:<itemId>. Preserve edits that a person made, keep the overview current, and do not invent sources.';
const SERVER_INSTRUCTION =
  'Organize explicit Server inputs and human notebook edits, preserve them, and keep the overview current. Do not learn from Workspace or User Threads.';
const USER_INSTRUCTION =
  'Consolidate this User notebook from recent private conversations and admitted personal information, citing each human message as item:<itemId>. Preserve human edits and keep the Memory overview current. Do not learn from Workspace Threads.';

const ACTION = 'knowledge.maintenance.schedule';
/** How long after a pass the shared scan may look again. The stored Turn decides the day. */
const IDLE_MS = 60_000;

const NO_AUTHORITY = new Set([
  'workspace_access_denied',
  'forbidden',
  'deployment_admin_required',
  'memory_access_denied',
]);

type MaintainCommand = 'knowledge.maintain' | 'memory.maintain' | 'knowledge.server.maintain';

/** One notebook the pass may ask the Knowledge Manager to maintain. */
interface Due {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly command: MaintainCommand;
  readonly instruction: string;
  readonly actor: Actor;
  readonly userId: string | null;
  readonly inputWorkspaceId?: string;
  readonly modelWorkspaceId?: string;
  readonly historyOwner: ContentOwner;
  readonly caller: StorageCaller;
  readonly threadName: string;
  readonly kindLabel: 'Workspace' | 'Server' | 'User';
  readonly resource: string;
  readonly auditWorkspaceId?: string;
}

const codeOf = (error: unknown): string | null => {
  if (
    error instanceof OperationError ||
    error instanceof StorageOperationRefusalError ||
    error instanceof TurnStartValidationError
  )
    return error.code;
  return null;
};

const scopeKey = (ownerScope: KnowledgeOwnerScope): string => JSON.stringify(ownerScope);

const dayOf = (now = new Date()): string => now.toISOString().slice(0, 10);

/**
 * Asks for the maintenance that a person can already ask for, once each UTC day, for every notebook
 * whose schedule is on.
 *
 * The retained Turn is what says the day is done. A skip is an Audit event and leaves no such Turn,
 * so a later pass the same day can still run. A day that was missed is not repeated at the start.
 */
export function createDailyKnowledgeMaintenance(services: CoreServices, gateway: GatewayModule) {
  const { dataRoot, mode, runtimeConfig, shutdown } = services;
  const reported = new Map<string, string>();
  let running: Promise<void> | undefined;
  let scannedAt = 0;
  let lastTellPass: string | undefined;
  let stopped = false;
  const inflight = new Set<Promise<void>>();

  async function audit(
    due: Pick<Due, 'ownerScope' | 'userId' | 'kindLabel' | 'resource' | 'auditWorkspaceId'>,
    outcome: 'denied' | 'failed',
    reason: string | null,
    errorCode?: string | null
  ): Promise<void> {
    const day = dayOf();
    const summary = reason
      ? `Scheduled ${due.kindLabel} maintenance was skipped because ${reason}.`
      : `Scheduled ${due.kindLabel} maintenance did not run.`;
    const key = `${scopeKey(due.ownerScope)}:${summary}`;
    if (reported.get(key) === day) return;
    try {
      await recordServerAuditEvent(dataRoot, {
        ...(due.auditWorkspaceId ? { workspaceId: due.auditWorkspaceId } : {}),
        action: ACTION,
        actor: {
          kind: 'system',
          id: 'knowledge-manager',
          responsibleUserId: due.userId,
        },
        outcome,
        ...(errorCode ? { errorCode } : {}),
        resource: due.resource,
        summary,
      });
      reported.set(key, day);
    } catch (error) {
      if (!shutdown.aborted)
        logRedactedErrorCause('knowledge_daily_maintenance_audit_failed', error);
    }
  }

  /** The people and Tokens this pass may act for. One read, off Main. */
  async function loadUsers(userIds: readonly string[]) {
    const listed = await readCoreAuthorityOffMain(dataRoot, { dataRoot, mode: 'all' });
    const owners = new Map(
      listed.visibleWorkspaces
        .filter((workspace) => workspace.lifecycleState === 'active')
        .map((workspace) => [workspace.workspaceId, workspace.ownerUserId] as const)
    );
    const ids = [...new Set([...owners.values(), ...userIds])];
    const loaded =
      ids.length === 0
        ? listed
        : await readCoreAuthorityOffMain(dataRoot, {
            dataRoot,
            mode: 'none',
            extraUserIds: ids,
            includeAdminTokensForUserIds: ids,
          });
    return { owners, users: loaded.authority.users };
  }

  function localUserId(users: Readonly<Record<string, WorkspaceAuthorityUserFact>>): string | null {
    const found = Object.entries(users).find(([, user]) => user.kind === 'local' && user.active);
    return found?.[0] ?? null;
  }

  function administrator(
    users: Readonly<Record<string, WorkspaceAuthorityUserFact>>
  ): Actor | null {
    if (mode === 'local') {
      const userId = localUserId(users);
      return userId ? { kind: 'local', userId } : null;
    }
    const now = new Date();
    for (const [userId, user] of Object.entries(users)) {
      if (!user.active) continue;
      const tokens = (user.ownedServerAdminTokens ?? []).filter(
        (token): token is OpenKitAccessTokenRecord =>
          token.scope === 'server-admin' && evaluateOpenKitAccessTokenUsability(token, now).usable
      );
      const chosen =
        tokens.find((token) => token.tokenId === user.defaultServerAdminTokenId) ?? tokens[0];
      if (!chosen) continue;
      return {
        kind: 'token',
        userId,
        tokenId: chosen.tokenId,
        tokenScope: 'server-admin',
      };
    }
    return null;
  }

  function workspaceNoted(workspaceId: string) {
    return {
      ownerScope: { kind: 'workspace' as const, workspaceId },
      userId: null,
      kindLabel: 'Workspace' as const,
      resource: `workspace:${workspaceId}`,
      auditWorkspaceId: workspaceId,
    };
  }

  function userNoted(userId: string) {
    return {
      ownerScope: { kind: 'user' as const, userId },
      userId,
      kindLabel: 'User' as const,
      resource: `user:${userId}`,
    };
  }

  function serverNoted() {
    return {
      ownerScope: { kind: 'server' as const },
      userId: null,
      kindLabel: 'Server' as const,
      resource: 'server',
    };
  }

  /** A failed dependency is visible for each known notebook, and that notebook stays eligible. */
  async function noteDependencyFailure(
    notebooks: readonly Pick<
      Due,
      'ownerScope' | 'userId' | 'kindLabel' | 'resource' | 'auditWorkspaceId'
    >[],
    reason: string,
    error: unknown
  ): Promise<void> {
    if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
    for (const notebook of notebooks) await audit(notebook, 'failed', reason, codeOf(error));
  }

  /** The notebooks whose schedule is on, and the person Core will ask as. */
  async function collect(): Promise<Due[]> {
    const snapshot = runtimeConfig.current();
    const scheduledWorkspaces = snapshot.workspaceConfigs.flatMap(({ workspaceId }) =>
      projectedWorkspaceSettings(snapshot, workspaceId)?.config.workspace.knowledgeMaintenance
        ?.schedule?.enabled === true
        ? [workspaceId]
        : []
    );
    const usersOn = snapshot.userConfigs.flatMap((entry) =>
      entry.config.knowledgeMaintenance?.schedule?.enabled === true ? [entry.userId] : []
    );
    const serverOn = snapshot.openKitConfig.knowledgeMaintenance?.schedule?.enabled === true;
    const resume = lastTellPass !== dayOf() && !snapshot.openKitConfig.security?.pauseAgentWork;
    if (scheduledWorkspaces.length === 0 && usersOn.length === 0 && !serverOn && !resume) return [];

    let workspaces: string[] = [];
    if (scheduledWorkspaces.length > 0) {
      try {
        const active = new Set(
          (await activeWorkspaceTargets(dataRoot)).map(({ dbKey }) =>
            dbKey.slice('workspace:'.length)
          )
        );
        workspaces = scheduledWorkspaces.filter((workspaceId) => active.has(workspaceId));
      } catch (error) {
        await noteDependencyFailure(
          scheduledWorkspaces.map(workspaceNoted),
          'the Workspace list could not be read',
          error
        );
      }
    }

    let owners: Map<string, string>;
    let users: Readonly<Record<string, WorkspaceAuthorityUserFact>>;
    try {
      ({ owners, users } = await loadUsers(usersOn));
    } catch (error) {
      await noteDependencyFailure(
        [
          ...workspaces.map(workspaceNoted),
          ...usersOn.map(userNoted),
          ...(serverOn ? [serverNoted()] : []),
        ],
        'the authority could not be read',
        error
      );
      return [];
    }
    if (resume && !shutdown.aborted) {
      // The same authority read serves both scans. A model working on a tell must not hold
      // up the daily admission of an unrelated notebook.
      lastTellPass = dayOf();
      const pending = resumeTells(owners, users).catch(reportFollowUpError);
      inflight.add(pending);
      void pending.finally(() => inflight.delete(pending));
    }
    const due: Due[] = [];
    for (const workspaceId of workspaces) {
      if (shutdown.aborted) return due;
      const ownerUserId = owners.get(workspaceId);
      const owner = ownerUserId ? users[ownerUserId] : undefined;
      const noted = {
        ...workspaceNoted(workspaceId),
        userId: ownerUserId ?? null,
      };
      if (!ownerUserId || !owner?.active) {
        await audit(noted, 'denied', 'there is no authority');
        continue;
      }
      const actor: Actor =
        mode === 'local' && owner.kind === 'local'
          ? { kind: 'local', userId: ownerUserId }
          : { kind: 'session', userId: ownerUserId };
      due.push({
        ...noted,
        userId: ownerUserId,
        command: 'knowledge.maintain',
        instruction: WORKSPACE_INSTRUCTION,
        actor,
        inputWorkspaceId: workspaceId,
        modelWorkspaceId: workspaceId,
        historyOwner: { kind: 'workspace', workspaceId },
        caller: CORE_CALLER,
        threadName: KNOWLEDGE_MAINTENANCE,
      });
    }
    for (const userId of usersOn) {
      if (shutdown.aborted) return due;
      const user = users[userId];
      const noted = userNoted(userId);
      const localId = localUserId(users);
      if (mode !== 'local' || user?.kind !== 'local' || userId !== localId) {
        await audit(noted, 'denied', 'this User is not the local User');
        continue;
      }
      if (!user.active) {
        await audit(noted, 'denied', 'there is no authority');
        continue;
      }
      const personal = services.admission.readers.personalWorkspace;
      if (!personal) {
        await audit(noted, 'denied', 'there is no authority');
        continue;
      }
      let workspaceId: string;
      try {
        workspaceId = await personal(userId);
      } catch (error) {
        if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
        await audit(noted, 'denied', 'there is no authority');
        continue;
      }
      const actor: Actor = { kind: 'local', userId };
      const authors = policyAuthorFacts({ runtimeConfig: services.runtimeConfig }, workspaceId);
      const closed = await withWorkerWorkspaceMembership(
        services.admission,
        {
          ...authors,
          mode: 'workspace',
          workspaceId,
          extraUserIds: [...new Set([userId, ...(authors.extraUserIds ?? [])])],
        },
        () =>
          closedThreadsOf(
            { dataRoot, runtimeConfig: services.runtimeConfig },
            { kind: 'public', actor },
            [workspaceId]
          )
      );
      due.push({
        ...noted,
        command: 'memory.maintain',
        instruction: USER_INSTRUCTION,
        actor,
        inputWorkspaceId: workspaceId,
        modelWorkspaceId: workspaceId,
        historyOwner: { kind: 'workspace', workspaceId },
        caller: { kind: 'user', userId, isDeploymentAdministrator: false, closed },
        threadName: MEMORY_MAINTENANCE,
        auditWorkspaceId: workspaceId,
      });
    }
    if (serverOn && !shutdown.aborted) {
      const actor = administrator(users);
      const noted = {
        ...serverNoted(),
        userId: actor?.userId ?? null,
      };
      if (!actor) await audit(noted, 'denied', 'there is no authority');
      else
        due.push({
          ...noted,
          userId: actor.userId,
          command: 'knowledge.server.maintain',
          instruction: SERVER_INSTRUCTION,
          actor,
          historyOwner: { kind: 'server' },
          caller: CORE_CALLER,
          threadName: SERVER_KNOWLEDGE_MAINTENANCE,
        });
    }
    return due;
  }

  function projectTurn(
    turn: TurnMetadata,
    ownerScope: KnowledgeOwnerScope
  ): KnowledgeMaintenanceScheduleTurn {
    const startedAt = turn.startedAt ?? '';
    const execution = turn.internalExecution;
    const knowledge = execution?.knowledge;
    if (
      execution?.roleId &&
      knowledge &&
      (knowledge.purpose === 'maintenance' || knowledge.purpose === 'query') &&
      (knowledge.trigger === 'schedule' || knowledge.trigger === 'request')
    )
      return {
        startedAt,
        internalExecution: {
          roleId: execution.roleId,
          knowledge: {
            purpose: knowledge.purpose,
            ownerScope: knowledge.ownerScope,
            trigger: knowledge.trigger,
          },
        },
      };
    if (
      turn.agentId === KNOWLEDGE_MANAGER_AGENT_ID &&
      turn.triggerSource?.summary === SCHEDULED_MAINTENANCE_SUMMARY
    )
      return {
        startedAt,
        internalExecution: {
          roleId: KNOWLEDGE_MANAGER_AGENT_ID,
          knowledge: { purpose: 'maintenance', ownerScope, trigger: 'schedule' },
        },
      };
    return { startedAt };
  }

  async function turnsOf(due: Due): Promise<readonly KnowledgeMaintenanceScheduleTurn[]> {
    const opened =
      due.historyOwner.kind === 'workspace'
        ? workspaceHistory(dataRoot, due.historyOwner.workspaceId, due.caller)
        : serverHistory(dataRoot, due.caller);
    const history = { ...opened, signal: shutdown };
    let threads: Awaited<ReturnType<typeof listThreads>>;
    try {
      threads = await listThreads(history);
    } catch (error) {
      await audit(due, 'failed', 'the history could not be read', codeOf(error));
      throw error;
    }
    const open = threads.filter(
      (thread) =>
        thread.entryPath === 'knowledge-manager' &&
        thread.name === due.threadName &&
        thread.status === 'active'
    );
    const turns: KnowledgeMaintenanceScheduleTurn[] = [];
    for (const thread of open) {
      if (shutdown.aborted) return turns;
      try {
        for (const turn of await listThreadTurnMetadata(history, thread.id))
          turns.push(projectTurn(turn, due.ownerScope));
      } catch (error) {
        await audit(due, 'failed', 'the history could not be read', codeOf(error));
        throw error;
      }
    }
    return turns;
  }

  /** Revises open Proposals whose touched pages moved on head, sequentially after the daily pass. */
  async function reviseStaleProposals(due: Due): Promise<void> {
    if (shutdown.aborted) return;
    let stale: readonly { readonly proposalId: string; readonly versionNumber: number }[];
    try {
      stale =
        due.ownerScope.kind === 'workspace'
          ? await listStaleOpenWorkspaceProposalsAsync(
              dataRoot,
              due.ownerScope.workspaceId,
              due.caller,
              shutdown
            )
          : due.ownerScope.kind === 'user'
            ? await listStaleOpenUserProposalsAsync(
                dataRoot,
                due.ownerScope.userId,
                due.caller,
                shutdown
              )
            : await listStaleOpenServerProposalsAsync({
                dataRoot,
                caller: due.caller,
                signal: shutdown,
              });
    } catch (error) {
      if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      return;
    }
    for (const item of stale.slice(0, MAX_DAILY_STALE_PROPOSALS)) {
      if (shutdown.aborted) return;
      const requestId = uuidv5(
        JSON.stringify([
          due.command,
          due.ownerScope,
          dayOf(),
          'proposal',
          item.proposalId,
          item.versionNumber,
        ])
      );
      try {
        await services.invoke(
          due.command,
          {
            requestId,
            proposalId: item.proposalId,
            instruction: STALE_PROPOSAL_INSTRUCTION,
            ...(due.inputWorkspaceId ? { workspaceId: due.inputWorkspaceId } : {}),
          },
          { kind: 'public', actor: due.actor, signal: shutdown }
        );
      } catch (error) {
        if (shutdown.aborted) return;
        const code = codeOf(error);
        if (code === 'conflict' || code === 'not_found' || code === 'thread_busy') continue;
        logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      }
    }
  }

  /**
   * Retains the Turn, then hands back the model work.
   * The scan does not wait for that work. A skip leaves no Turn.
   */
  async function prepareDue(
    due: Due,
    batch = 1
  ): Promise<
    import('./knowledge-maintenance-schedule.js').PreparedKnowledgeMaintenanceScheduleRun | null
  > {
    const selection = selectRoleModel(services, gateway, {
      roleId: KNOWLEDGE_MANAGER_AGENT_ID,
      userId: due.actor.userId,
      ...(due.modelWorkspaceId ? { workspaceId: due.modelWorkspaceId } : {}),
    });
    if (!selection) {
      await audit(due, 'failed', 'the model is not available');
      return null;
    }
    const requestId = uuidv5(JSON.stringify([due.command, due.ownerScope, dayOf(), batch]));
    noteScheduledMaintenance(requestId);
    const release = () => {
      if (isScheduledMaintenance(requestId)) releaseScheduledMaintenance(requestId);
    };
    try {
      await services.invoke(
        due.command,
        {
          requestId,
          instruction: due.instruction,
          ...(due.inputWorkspaceId ? { workspaceId: due.inputWorkspaceId } : {}),
        },
        { kind: 'public', actor: due.actor, signal: shutdown }
      );
      release();
      return null;
    } catch (error) {
      const code = codeOf(error);
      if (code === 'maintenance_retained') {
        const start = takeScheduledModelStart(requestId);
        return {
          execute: () => {
            const pending = (start?.() ?? Promise.resolve(false))
              .finally(release)
              .then(async (more) => {
                if (more && !shutdown.aborted && batch < MAX_DAILY_BATCHES) {
                  const next = await prepareDue(due, batch + 1);
                  if (next) return next.execute();
                }
                await reviseStaleProposals(due);
              });
            const settled = pending.catch((caught) => {
              if (!shutdown.aborted)
                logRedactedErrorCause('knowledge_daily_maintenance_failed', caught);
            });
            inflight.add(settled);
            return settled.finally(() => inflight.delete(settled));
          },
          fail: () => undefined,
        };
      }
      release();
      if (shutdown.aborted) return null;
      if (code === 'agent_work_paused') {
        await audit(due, 'failed', 'work is paused', code);
        return null;
      }
      if (code === 'thread_busy') {
        await audit(due, 'failed', 'another run is active', code);
        return null;
      }
      if (code && NO_AUTHORITY.has(code)) {
        await audit(due, 'denied', 'there is no authority', code);
        return null;
      }
      logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      await audit(due, 'failed', null, code);
      return null;
    }
  }

  // Like boot admission, leave the optional Server database closed until it has work.
  const server = serverHistory(dataRoot, CORE_CALLER);
  const serverOwner = { kind: 'server' } as const;
  let serverWaiting = true;
  async function recover() {
    try {
      const thread = await maintenanceThread(server, serverOwner);
      serverWaiting =
        !!thread && (await waitingTells(server, serverOwner, thread.id)).waiting.length > 0;
    } catch (error) {
      reportFollowUpError(error);
    } finally {
      await getCoreStorageClient(dataRoot).closeDb('server-knowledge', { checkpoint: false });
    }
  }

  async function resumeTells(
    owners: ReadonlyMap<string, string>,
    users: Readonly<Record<string, WorkspaceAuthorityUserFact>>
  ) {
    for (const workspaceId of owners.keys()) {
      if (shutdown.aborted) return;
      await followTells(services, workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
        kind: 'workspace',
        workspaceId,
      }).catch(reportFollowUpError);
    }
    for (const [userId, person] of Object.entries(users)) {
      if (shutdown.aborted) return;
      if (person.personalWorkspaceId)
        await followTells(
          services,
          workspaceHistory(dataRoot, person.personalWorkspaceId, CORE_CALLER),
          { kind: 'user', userId }
        ).catch(reportFollowUpError);
    }
    if (serverWaiting) await followTells(services, server, serverOwner).catch(reportFollowUpError);
    serverWaiting = true;
  }

  async function pass(): Promise<void> {
    if (shutdown.aborted) return;
    const due = await collect();
    if (due.length === 0 || shutdown.aborted) return;
    try {
      assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    } catch (error) {
      for (const one of due) await audit(one, 'failed', 'work is paused', codeOf(error));
      return;
    }
    const byScope = new Map(due.map((one) => [scopeKey(one.ownerScope), one]));
    await scanDailyKnowledgeMaintenance({
      now: new Date().toISOString(),
      scopes: due.map((one) => ({ ownerScope: one.ownerScope, schedule: { enabled: true } })),
      listTurns: (scope) => {
        const one = byScope.get(scopeKey(scope.ownerScope));
        if (!one) return [];
        return turnsOf(one);
      },
      prepare: (scope) => {
        const one = byScope.get(scopeKey(scope.ownerScope));
        if (!one || shutdown.aborted) return null;
        return prepareDue(one);
      },
      onError: (error) => {
        if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      },
    });
  }

  /** One look, when the shared scan asks. A pass that is already going is left alone. */
  function scan(): void {
    if (stopped || shutdown.aborted || running) return;
    const now = Date.now();
    if (scannedAt !== 0 && now - scannedAt < IDLE_MS) return;
    scannedAt = now;
    running = pass()
      .catch((error) => {
        if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      })
      .finally(() => {
        running = undefined;
      });
  }

  return {
    recover,
    scan,
    stop: async () => {
      stopped = true;
      await running;
      await Promise.all([...inflight]);
    },
  };
}
