import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  BootV1Schema,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigScopeKind,
  type ServerRuntimeConfigV1,
} from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  PolicyDigestV1Schema,
  RequestIdSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import { countUsersInTx, readBootstrapSettingInTx } from '../auth/bootstrap-ensure-native.js';
import { permitsNativeEntryInTx, txAuthorityReader } from '../auth/identity-tx.js';
import { verifyLockedHostOperatorDataRootLock } from '../bootstrap/lock.js';
import {
  bootConfigPath,
  classifyDataRootConfigAuthority,
  parseStrictBootJsonc,
} from '../config/boot-config.js';
import { serverRuntimeKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import {
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import { readActiveMemberRevision, type StorageCaller } from '../storage/storage-caller.js';
import {
  type AuthorityFactReader,
  evaluateWithClientAuthority,
  readAccessTokenActor,
  readClientAuthorityInputs,
  readProductAuthInput,
  resolveSessionAdminToken,
} from './authority-evaluator.js';
import { readActiveCompiledPolicyInTx } from './policy-revision-kind.js';
import {
  recordProductPermissionDecisionInTx,
  type StoragePolicyActor,
  toRuntimeActor,
} from './policy-storage.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
} from './workspace-access.js';

/** The operation owner supplies these from public admission, not from the submitted document. */
export interface ConfigPublicationAuthorityInput {
  readonly actor: StoragePolicyActor;
  readonly actorRef: ActorRef;
  readonly caller: StorageCaller;
  readonly serverMode: boolean;
  readonly operation: 'config.apply' | 'config.bundle-apply';
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly key: ConfigEntityKey | null;
  readonly requestId: string;
}

/** Resolved by the configuration owner against one pre-state, including the typed rollback body. */
export interface ConfigPublicationMember {
  readonly key: ConfigEntityKey;
  readonly action: 'create' | 'replace' | 'remove' | 'rollback';
  readonly expectedRevisionId: string | null;
  readonly documentDigest: string | null;
  readonly widening: boolean;
  readonly removesChannelRefusal: boolean;
  readonly rollbackSourceRevisionId: string | null;
  readonly targetGeneration: string;
  readonly inputHash: string;
  readonly dependenciesDigest: string;
}

export interface ConfigPublicationGrant {
  check(member: ConfigPublicationMember): void;
  record(
    ctx: StorageWriteContext,
    member: ConfigPublicationMember
  ): {
    readonly decisionId: string;
    readonly auditEventId: string;
  };
  beforeCommit(): void;
}

function refuse(check: string, cause?: unknown): never {
  throw new StorageOperationRefusalError(
    'forbidden',
    {
      owner: 'Policy',
      check,
      stage: 'authorize',
    },
    cause === undefined ? undefined : { cause }
  );
}

/** Replay authorizes the original operation and target without treating today's head as its base. */
function currentAuthority(ctx: StorageReadContext, input: ConfigPublicationAuthorityInput) {
  const { scopeKind, ownerId, key, actorRef, caller, operation } = input;
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  const workspaceId = scopeKind === 'workspace' ? ownerId : null;
  const actor = toRuntimeActor(input.actor);
  if (
    !core ||
    caller.kind !== 'user' ||
    caller.userId !== actor.userId ||
    !RequestIdSchema.safeParse(input.requestId).success ||
    (operation === 'config.apply' ? !key : operation !== 'config.bundle-apply' || key !== null) ||
    (key &&
      (!ConfigEntityKeySchema.safeParse(key).success ||
        key.ownerId !== ownerId ||
        key.scopeKind !== scopeKind)) ||
    (scopeKind === 'server'
      ? ctx.scope !== 'core' || ctx.dbKey !== 'core' || ownerId !== 'server'
      : ctx.scope !== scopeKind || ctx.dbKey !== `${scopeKind}:${ownerId}`) ||
    (scopeKind === 'user' && ownerId !== actor.userId)
  )
    refuse('config-publication-target');

  const generation = readRevisionGenerationContextInTx(core, workspaceId ? [workspaceId] : []);
  const workspace = generation.workspaces[0];
  if (
    workspaceId &&
    (!workspace ||
      workspace.activeDbGeneration !== ctx.generation ||
      !core.get(
        "SELECT 1 FROM workspace_registry WHERE workspace_id = ? AND status = 'active' AND lifecycle_state = 'active'",
        workspaceId
      ) ||
      !ctx.tx.get('SELECT 1 FROM control_workspaces WHERE id = ?', workspaceId))
  ) {
    refuse('config-publication-workspace');
  }
  const reader: AuthorityFactReader = {
    ...txAuthorityReader(core),
    readWorkspaceTarget(id, userId) {
      if (!workspace || id !== workspaceId) refuse('config-publication-membership');
      const member =
        reader.isUserActive(userId) &&
        readActiveMemberRevision(ctx.tx, id, userId) !== null &&
        readActiveMemberRevision(ctx.tx, id, workspace.ownerUserId) !== null;
      return {
        kind: 'workspace',
        workspaceId: id,
        active: true,
        membership: !member ? null : workspace.ownerUserId === userId ? 'owner' : 'member',
      };
    },
  };
  const now = new Date();
  if (
    typeof input.serverMode !== 'boolean' ||
    (actor.kind !== 'session' &&
      (actor.adminTokenId !== undefined || actor.sessionId !== undefined)) ||
    (actor.kind !== 'token' &&
      (actor.tokenId !== undefined ||
        actor.tokenScope !== undefined ||
        actor.tokenWorkspaceIds !== undefined)) ||
    (actor.kind === 'local' &&
      (input.serverMode || reader.readUserKind(actor.userId) !== 'local')) ||
    (actor.kind === 'session' &&
      (!actor.sessionId ||
        (actor.adminTokenId ?? null) !== resolveSessionAdminToken(reader, actor.userId, now)))
  )
    refuse('config-publication-credential');
  const server = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  const serverPolicy = { document: server.revision.document, now: now.getTime() };
  const apiTarget = { kind: 'server' } as const;
  const api = readProductAuthInput(reader, actor, apiTarget, 'api.call', true, now);
  if (
    !api.facts.activeUser ||
    !api.facts.credential.current ||
    api.facts.administrator !== caller.isDeploymentAdministrator ||
    (scopeKind === 'server' && !api.facts.administrator) ||
    !isDeepStrictEqual(
      actorRef,
      actor.kind === 'token'
        ? readAccessTokenActor(reader, actor)
        : { kind: 'user', id: actor.userId }
    ) ||
    !permitsNativeEntryInTx(core, actor, operation, key ? { key } : { scopeKind })
  )
    refuse('config-publication-caller');
  const entry = evaluateWithClientAuthority(
    api,
    readClientAuthorityInputs(reader, actor, apiTarget, 'api.call', true, now),
    { serverPolicy }
  );
  if (entry.effect !== 'allow') refuse('config-publication-entry');
  const target = workspaceId
    ? { kind: 'workspace' as const, workspaceId }
    : scopeKind === 'user'
      ? { kind: 'user' as const, userId: ownerId }
      : apiTarget;
  const action = workspaceId ? 'workspace.configure' : 'api.call';
  const kernel =
    scopeKind === 'server'
      ? entry
      : evaluateWithClientAuthority(
          readProductAuthInput(reader, actor, target, action, true, now),
          readClientAuthorityInputs(reader, actor, target, action, true, now),
          { serverPolicy }
        );
  if (kernel.effect !== 'allow') refuse('config-publication-authority');
  const evaluatedRules = buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel));
  return {
    workspaceId,
    action,
    kernel,
    evaluatedRules,
    head: server.headRevisionId,
    generation: generation.generationDigest,
    authentication: auditAuthenticationFromActor(actor),
  };
}

/** Every check precedes the first member write. The final check re-reads authority, not the edited configuration. */
export function authorizeConfigPublicationInTx(
  ctx: StorageReadContext,
  input: ConfigPublicationAuthorityInput
): ConfigPublicationGrant {
  const authority = currentAuthority(ctx, input);
  const checked = new Map<string, string>();
  const { actorRef, operation, requestId, scopeKind } = input;
  let writing = false;
  let commandHash: string | undefined;
  return {
    check(member) {
      const { key, action, expectedRevisionId, rollbackSourceRevisionId, documentDigest } = member;
      const id = policyDigest(key);
      if (
        writing ||
        checked.has(id) ||
        !ConfigEntityKeySchema.safeParse(key).success ||
        key.scopeKind !== scopeKind ||
        key.ownerId !== input.ownerId ||
        (input.key && !isDeepStrictEqual(input.key, key)) ||
        member.targetGeneration !== authority.generation ||
        !PolicyDigestV1Schema.safeParse(member.dependenciesDigest).success ||
        !PolicyDigestV1Schema.safeParse(member.inputHash).success ||
        (commandHash !== undefined && commandHash !== member.inputHash) ||
        (action === 'remove') !== (documentDigest === null) ||
        (documentDigest !== null && !PolicyDigestV1Schema.safeParse(documentDigest).success) ||
        (action === 'create') !== (expectedRevisionId === null) ||
        (action === 'rollback') !== (rollbackSourceRevisionId !== null) ||
        (member.removesChannelRefusal && key.kind !== 'workspace.settings')
      )
        refuse('config-publication-member');
      commandHash = member.inputHash;
      checked.set(id, policyDigest(member));
    },
    record(write, member) {
      const id = policyDigest(member.key);
      if (
        write.readTx !== ctx.tx ||
        write.dbKey !== ctx.dbKey ||
        checked.get(id) !== policyDigest(member)
      ) {
        refuse('config-publication-unchecked');
      }
      writing = true;
      checked.delete(id);
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const now = new Date();
      const { workspaceId, kernel, evaluatedRules, authentication } = authority;
      const { key, action } = member;
      const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: actorRef });
      appendAuditEvent(
        write.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          workspaceId,
          requestId,
          actor: actorRef,
          authentication,
          ...(delegatedBy ? { delegatedBy } : {}),
          category: 'approval',
          action: operation,
          severity: 'info',
          outcome: 'succeeded',
          now,
          resource: `${key.scopeKind}:${key.ownerId}:${key.kind}:${key.instanceId}`,
          summary: `Configuration ${action}: ${key.kind}.`,
        })
      );
      recordProductPermissionDecisionInTx(write.tx, {
        ownerScope: scopeKind,
        workspaceId,
        decision: {
          decisionId,
          auditEventId,
          auditActor: actorRef,
          now: now.toISOString(),
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: authority.head,
          action: authority.action,
          result: kernel.effect,
          reasonCode: kernel.reasons[0]?.code ?? 'granted',
          enforcementPoint: `${operation}@decide`,
          ...(evaluatedRules ? { evaluatedRules } : {}),
          subjectSummary: {
            actor: actorRef,
            responsibleHumanId: input.actor.userId,
            authentication,
            adminTokenId: input.actor.adminTokenId ?? null,
          },
          resourceSummary: {
            key,
            action,
            expectedRevisionId: member.expectedRevisionId,
            documentDigest: member.documentDigest,
            widening: member.widening,
            removesChannelRefusal: member.removesChannelRefusal,
            rollbackSourceRevisionId: member.rollbackSourceRevisionId,
          },
          contextSummary: {
            operation,
            requestId,
            targetGeneration: authority.generation,
            inputHash: member.inputHash,
            dependenciesDigest: member.dependenciesDigest,
          },
        },
      });
      return { decisionId, auditEventId };
    },
    beforeCommit() {
      if (checked.size || !isDeepStrictEqual(authority, currentAuthority(ctx, input)))
        refuse('config-publication-changed');
    },
  };
}

/** Existing host-local operator actor reused across stopped-server operator commands. */
export const INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR: ActorRef = {
  kind: 'system',
  id: 'openkit-operator',
  responsibleUserId: null,
};

/** Standing Server runtime configuration key updated before administrator bootstrap. */
export const INITIAL_BROWSER_ORIGIN_KEY: ConfigEntityKey = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
};

/** Specialized permission decision action recorded for pre-bootstrap host-operator origin writes. */
export const INITIAL_BROWSER_ORIGIN_DECISION_ACTION = 'config.initial-browser-origin.set';

/** Specialized permission decision reason recorded for pre-bootstrap host-operator origin writes. */
export const INITIAL_BROWSER_ORIGIN_DECISION_REASON = 'host_operator_pre_bootstrap_initial_origin';

/**
 * Validates one exact HTTP or HTTPS browser origin for the host-local pre-bootstrap operator flow.
 * Rejects wildcards (including WHATWG-accepted hostnames such as `https://*` and
 * `https://*.example.com`), paths, trailing slashes, query/hash, credentials, and non-HTTP schemes.
 */
export function parseInitialBrowserOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== value) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hostname.length === 0 || url.hostname.includes('*')) return null;
  return value;
}

/** Input to the locked pre-bootstrap host-operator initial browser origin authorizer. */
export interface InitialBrowserOriginAuthorityInput {
  readonly requestId: string;
  readonly origin: string;
}

function verifyServerModeForInitialBrowserOrigin(dataRoot: string): void {
  const bootPath = bootConfigPath(dataRoot);
  let bootMode: 'local' | 'server' | null = null;
  if (existsSync(bootPath)) {
    let rawText: string;
    try {
      const stat = lstatSync(bootPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        refuse('initial-browser-origin-server-mode');
      }
      rawText = readFileSync(bootPath, 'utf8');
    } catch (error) {
      if (error instanceof StorageOperationRefusalError) throw error;
      refuse('initial-browser-origin-server-mode', error);
    }
    let parsedBoot: ReturnType<typeof BootV1Schema.safeParse>;
    try {
      parsedBoot = BootV1Schema.safeParse(parseStrictBootJsonc(rawText, 'config/boot.jsonc'));
    } catch (error) {
      refuse('initial-browser-origin-server-mode', error);
    }
    if (!parsedBoot.success) {
      refuse('initial-browser-origin-server-mode');
    }
    bootMode = parsedBoot.data.mode ?? null;
    if (bootMode === 'local') {
      refuse('initial-browser-origin-server-mode');
    }
  }

  const rawEnvMode = process.env.OPENKIT_CORE_MODE?.trim();
  if (rawEnvMode !== undefined && rawEnvMode.length > 0 && rawEnvMode !== 'server') {
    refuse('initial-browser-origin-server-mode');
  }
  const envIsServer = rawEnvMode === 'server';
  if (bootMode !== 'server' && !envIsServer) {
    refuse('initial-browser-origin-server-mode');
  }
}

function currentPreBootstrapOperatorAuthority(ctx: StorageReadContext) {
  if (ctx.scope !== 'core' || ctx.dbKey !== 'core' || !ctx.dataRoot) {
    refuse('initial-browser-origin-target');
  }
  const dataRoot = ctx.dataRoot;
  const lock = verifyLockedHostOperatorDataRootLock(dataRoot);
  if (!lock) {
    refuse('initial-browser-origin-operator-lock');
  }
  if (classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config: true }) !== 's2-sqlite') {
    refuse('initial-browser-origin-s2-authority');
  }
  verifyServerModeForInitialBrowserOrigin(dataRoot);
  const core = ctx.tx;
  const bootstrap = readBootstrapSettingInTx(core);
  if (countUsersInTx(core) > 0 || !bootstrap || bootstrap.consumedAt !== null) {
    refuse('initial-browser-origin-bootstrap-ineligible');
  }
  const serverPolicy = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  const generation = readRevisionGenerationContextInTx(core, []);
  return {
    bootId: lock.bootId,
    pid: lock.pid,
    head: serverPolicy.headRevisionId,
    generation: generation.generationDigest,
  };
}

function readOnlyConfigSql(tx: StorageReadContext['tx']): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      refuse('initial-browser-origin-readonly-tx');
    },
  };
}

/**
 * Authorizes the stopped, locked host-local Server operator to set or correct
 * `server.publicBaseUrl` on `server.runtime/default` before administrator bootstrap completes,
 * producing a genuine `permission_decisions` row and reciprocal `category: 'system'` Audit inside
 * the normal ordered apply transaction.
 */
export function authorizeInitialBrowserOriginOperatorInTx(
  ctx: StorageReadContext,
  input: InitialBrowserOriginAuthorityInput
): ConfigPublicationGrant {
  const exactOrigin = parseInitialBrowserOrigin(input.origin);
  if (!exactOrigin || !RequestIdSchema.safeParse(input.requestId).success) {
    refuse('initial-browser-origin-input');
  }
  const authority = currentPreBootstrapOperatorAuthority(ctx);
  const checked = new Map<string, string>();
  let previousOrigin: string | null = null;
  let writing = false;
  return {
    check(member) {
      const { key, action, expectedRevisionId, rollbackSourceRevisionId, documentDigest } = member;
      const id = policyDigest(key);
      if (
        writing ||
        checked.has(id) ||
        !isDeepStrictEqual(key, INITIAL_BROWSER_ORIGIN_KEY) ||
        action !== 'replace' ||
        expectedRevisionId === null ||
        rollbackSourceRevisionId !== null ||
        member.widening ||
        member.removesChannelRefusal ||
        member.targetGeneration !== authority.generation ||
        !PolicyDigestV1Schema.safeParse(member.dependenciesDigest).success ||
        !PolicyDigestV1Schema.safeParse(member.inputHash).success ||
        !documentDigest ||
        !PolicyDigestV1Schema.safeParse(documentDigest).success
      ) {
        refuse('initial-browser-origin-member');
      }
      const currentHead = readConfigHeadInTx(
        readOnlyConfigSql(ctx.tx),
        serverRuntimeKindDescriptor,
        INITIAL_BROWSER_ORIGIN_KEY
      );
      if (
        !currentHead ||
        currentHead.removed ||
        !currentHead.document ||
        currentHead.revisionId !== expectedRevisionId
      ) {
        refuse('initial-browser-origin-head');
      }
      const currentDoc = currentHead.document as ServerRuntimeConfigV1;
      const expectedNextDoc = serverRuntimeKindDescriptor.parseDocument(
        {
          ...currentDoc,
          server: {
            ...(currentDoc.server ?? {}),
            publicBaseUrl: exactOrigin,
          },
        },
        INITIAL_BROWSER_ORIGIN_KEY
      ).document;
      const expectedDigest = serverRuntimeKindDescriptor.computeDocumentDigest(expectedNextDoc);
      if (documentDigest !== expectedDigest) {
        refuse('initial-browser-origin-single-field');
      }
      previousOrigin = currentDoc.server?.publicBaseUrl ?? null;
      checked.set(id, policyDigest(member));
    },
    record(write, member) {
      const id = policyDigest(member.key);
      if (
        write.readTx !== ctx.tx ||
        write.dbKey !== ctx.dbKey ||
        checked.get(id) !== policyDigest(member)
      ) {
        refuse('config-publication-unchecked');
      }
      writing = true;
      checked.delete(id);
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const now = new Date();
      const summary =
        previousOrigin === null
          ? `Host operator set initial server.publicBaseUrl to ${exactOrigin} before administrator bootstrap.`
          : `Host operator updated initial server.publicBaseUrl from ${previousOrigin} to ${exactOrigin} before administrator bootstrap.`;
      appendAuditEvent(
        write.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          workspaceId: null,
          requestId: input.requestId,
          actor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
          category: 'system',
          action: 'config.apply',
          severity: 'info',
          outcome: 'succeeded',
          now,
          resource: 'server:server:server.runtime:default',
          summary,
        })
      );
      recordProductPermissionDecisionInTx(write.tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          auditEventId,
          auditActor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
          now: now.toISOString(),
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: authority.head,
          action: INITIAL_BROWSER_ORIGIN_DECISION_ACTION,
          result: 'allow',
          reasonCode: INITIAL_BROWSER_ORIGIN_DECISION_REASON,
          enforcementPoint: 'config.apply@decide',
          subjectSummary: {
            actor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
            responsibleHumanId: null,
            authentication: null,
          },
          resourceSummary: {
            key: member.key,
            action: member.action,
            expectedRevisionId: member.expectedRevisionId,
            documentDigest: member.documentDigest,
            widening: member.widening,
            removesChannelRefusal: member.removesChannelRefusal,
            rollbackSourceRevisionId: member.rollbackSourceRevisionId,
          },
          contextSummary: {
            operation: 'config.apply',
            requestId: input.requestId,
            targetGeneration: authority.generation,
            inputHash: member.inputHash,
            dependenciesDigest: member.dependenciesDigest,
          },
        },
      });
      return { decisionId, auditEventId };
    },
    beforeCommit() {
      if (
        checked.size ||
        !isDeepStrictEqual(authority, currentPreBootstrapOperatorAuthority(ctx))
      ) {
        refuse('config-publication-changed');
      }
    },
  };
}
