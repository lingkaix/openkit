import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { recordServerAuditEvent } from '../audit-events.js';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import type { WorkspaceAuthorityUserFact } from '../auth/workspace-membership-context.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { selectRoleModel } from '../internal-agents/assistant-answer.js';
import { OperationError } from '../operation-error.js';
import { KNOWLEDGE_MANAGER_AGENT_ID } from '../runtime/core-run-turns.js';
import type { TurnMetadata } from '../runtime/history-records.js';
import {
  KNOWLEDGE_MAINTENANCE,
  MEMORY_MAINTENANCE,
  SCHEDULED_MAINTENANCE_SUMMARY,
  SERVER_KNOWLEDGE_MAINTENANCE,
} from '../runtime/knowledge-work-operations.js';
import {
  listThreads,
  listThreadTurnMetadata,
  serverHistory,
  workspaceHistory,
} from '../runtime/work-history.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import type { ContentOwner } from '../storage/content-body.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import {
  isScheduledMaintenance,
  noteScheduledMaintenance,
  releaseScheduledMaintenance,
} from './knowledge-maintenance.js';
import {
  type KnowledgeMaintenanceScheduleTurn,
  scanDailyKnowledgeMaintenance,
} from './knowledge-maintenance-schedule.js';

/**
 * Keeps one notebook current. It does not ask the run to learn from recent conversations.
 * That slice is separate, and this pass does not start it.
 */
const WORKSPACE_INSTRUCTION =
  'Keep this notebook current. Preserve edits that a person made, keep the overview current, and do not invent sources.';
const SERVER_INSTRUCTION =
  'Organize explicit Server inputs and human notebook edits, preserve them, and keep the overview current. Do not learn from Workspace or User Threads.';
const USER_INSTRUCTION =
  'Consolidate this User notebook and its admitted explicit personal information. Preserve human edits and keep the Memory overview current. Do not learn from Workspace Threads.';

const ACTION = 'knowledge.maintenance.schedule';
/** How long Core waits after a pass. The stored Turn, not this timer, decides the day. */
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
  if (error instanceof OperationError || error instanceof StorageOperationRefusalError)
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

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

  /** The notebooks whose schedule is on, and the person Core will ask as. */
  async function collect(): Promise<Due[]> {
    const snapshot = runtimeConfig.current();
    const workspaceIds = (await activeWorkspaceTargets(dataRoot)).map(({ dbKey }) =>
      dbKey.slice('workspace:'.length)
    );
    const workspaces = workspaceIds.filter(
      (workspaceId) =>
        findWorkspaceConfig(snapshot, workspaceId)?.config.workspace.knowledgeMaintenance?.schedule
          ?.enabled === true
    );
    const usersOn = snapshot.userConfigs.flatMap((entry) =>
      entry.config.knowledgeMaintenance?.schedule?.enabled === true ? [entry.userId] : []
    );
    const serverOn = snapshot.openKitConfig.knowledgeMaintenance?.schedule?.enabled === true;
    if (workspaces.length === 0 && usersOn.length === 0 && !serverOn) return [];
    const { owners, users } = await loadUsers(usersOn);
    const due: Due[] = [];
    for (const workspaceId of workspaces) {
      if (shutdown.aborted) return due;
      const ownerUserId = owners.get(workspaceId);
      const owner = ownerUserId ? users[ownerUserId] : undefined;
      const noted = {
        ownerScope: { kind: 'workspace' as const, workspaceId },
        userId: ownerUserId ?? null,
        kindLabel: 'Workspace' as const,
        resource: `workspace:${workspaceId}`,
        auditWorkspaceId: workspaceId,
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
      const noted = {
        ownerScope: { kind: 'user' as const, userId },
        userId,
        kindLabel: 'User' as const,
        resource: `user:${userId}`,
      };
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
      due.push({
        ...noted,
        command: 'memory.maintain',
        instruction: USER_INSTRUCTION,
        actor: { kind: 'local', userId },
        inputWorkspaceId: workspaceId,
        modelWorkspaceId: workspaceId,
        historyOwner: { kind: 'workspace', workspaceId },
        caller: { kind: 'user', userId, isDeploymentAdministrator: false },
        threadName: MEMORY_MAINTENANCE,
        auditWorkspaceId: workspaceId,
      });
    }
    if (serverOn && !shutdown.aborted) {
      const actor = administrator(users);
      const noted = {
        ownerScope: { kind: 'server' as const },
        userId: actor?.userId ?? null,
        kindLabel: 'Server' as const,
        resource: 'server',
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
    const threads = (await listThreads(history)).filter(
      (thread) =>
        thread.entryPath === 'knowledge-manager' &&
        thread.name === due.threadName &&
        thread.status === 'active'
    );
    const turns: KnowledgeMaintenanceScheduleTurn[] = [];
    for (const thread of threads) {
      if (shutdown.aborted) return turns;
      for (const turn of await listThreadTurnMetadata(history, thread.id))
        turns.push(projectTurn(turn, due.ownerScope));
    }
    return turns;
  }

  async function runDue(due: Due): Promise<void> {
    const requestId = uuidv5(JSON.stringify([due.command, due.ownerScope, dayOf()]));
    noteScheduledMaintenance(requestId);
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
    } catch (error) {
      if (shutdown.aborted) return;
      const code = codeOf(error);
      if (code === 'agent_work_paused') return;
      if (code === 'thread_busy') {
        await audit(due, 'failed', 'another run is active', code);
        return;
      }
      if (code && NO_AUTHORITY.has(code)) {
        await audit(due, 'denied', 'there is no authority', code);
        return;
      }
      logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      await audit(due, 'failed', null, code);
    } finally {
      // The model read this mark while the operation ran. It must not outlive the call.
      if (isScheduledMaintenance(requestId)) releaseScheduledMaintenance(requestId);
    }
  }

  async function pass(): Promise<void> {
    if (shutdown.aborted) return;
    try {
      assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    } catch {
      // The pause is already visible. This pass starts no Turn.
      return;
    }
    const due = await collect();
    if (due.length === 0 || shutdown.aborted) return;
    // Role selection is the same one a person's request uses.
    const byScope = new Map(due.map((one) => [scopeKey(one.ownerScope), one]));
    const runs: Promise<void>[] = [];
    await scanDailyKnowledgeMaintenance({
      now: new Date().toISOString(),
      scopes: due.map((one) => ({ ownerScope: one.ownerScope, schedule: { enabled: true } })),
      listTurns: (scope) => {
        const one = byScope.get(scopeKey(scope.ownerScope));
        if (!one) return [];
        return turnsOf(one);
      },
      prepare: async (scope) => {
        const one = byScope.get(scopeKey(scope.ownerScope));
        if (!one || shutdown.aborted) return null;
        const selection = selectRoleModel(services, gateway, {
          roleId: KNOWLEDGE_MANAGER_AGENT_ID,
          userId: one.actor.userId,
          ...(one.modelWorkspaceId ? { workspaceId: one.modelWorkspaceId } : {}),
        });
        if (!selection) {
          await audit(one, 'failed', 'the model is not available');
          return null;
        }
        return {
          execute: () => {
            const pending = runDue(one);
            runs.push(pending);
            return pending;
          },
          // runDue records the failure. A second record would hide which one happened.
          fail: () => undefined,
        };
      },
      onError: (error) => {
        if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      },
    });
    // The scan starts each run on a later turn of the event loop. Wait until those starts are queued.
    await Promise.resolve();
    await Promise.all(runs);
  }

  const run = (): void => {
    running = pass()
      .catch((error) => {
        if (!shutdown.aborted) logRedactedErrorCause('knowledge_daily_maintenance_failed', error);
      })
      .then(() => {
        if (shutdown.aborted) return;
        timer = setTimeout(run, IDLE_MS);
        timer.unref?.();
      });
  };

  return {
    start: run,
    stop: async () => {
      clearTimeout(timer);
      await running;
      clearTimeout(timer);
    },
  };
}
