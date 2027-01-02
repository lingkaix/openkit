import { handsOutSecretValue } from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage, WorkerCredentialFileBinding } from '@openkit/config-schema';
import {
  canonicalJsonText,
  compareCodeUnits,
  type PolicyDocumentV1,
  policySubjectMatchesPerson,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import { resolveAgentSandboxNetwork } from '../agents/setup-resolver.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { readToolServersOffMain } from '../catalog/supply-storage.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import type { ThreadAudience } from '../history/history-operations.js';
import {
  closedThreadsOf,
  mayUseThread,
  policyAuthorFacts,
  type ThreadAccessEntry,
  workspaceResourcePolicy,
} from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import {
  isCurrentDeploymentAdministrator,
  readTokenFromAuthoritySnapshot,
} from '../policy/operation-authorizer.js';
import { selectHumanToolConditions, selectPolicyBindings } from '../policy/statements.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
  type TurnDecisionSubject,
  turnDecisionSubject,
} from '../policy/worker-lineage-authorizer.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import {
  getGrantedReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultReferencesOffMain,
} from '../vault/vault-storage.js';
import { OPENKIT_GENERATIVE_MCP_ID, OPENKIT_WORK_MCP_ID } from './built-in-tool-servers.js';
import {
  type OpenExecutionSandboxSummary,
  readSandboxTokenFenceOffMain,
} from './execution-turn-storage-ops.js';
import { OPENKIT_WORK_TOOLS } from './openkit-work-supply.js';
import {
  configuredMaxActiveTurnsFromRuntimeConfig,
  hasSandboxPlaceForJoin,
} from './sandbox-join-place.js';
import {
  mayUseToolServerCredentialGrant,
  type ToolServerOperation,
} from './team-tool-credentials.js';
import type { WorkerStorageTarget } from './worker-storage-binding-records.js';
import { DISCOVERY_MCP_ID, DISCOVERY_TOOLS } from './worker-tool-discovery.js';

/** Exposure version written for shared-Sandbox participants; legacy rows ('1') never share. */
export const SHARED_SANDBOX_EXPOSURE_VERSION = '2' as const;

/**
 * Plain-English Turn failure shown to an intact sibling when a shared Sandbox stops because
 * another Turn's access changed. Never names the other Thread or Agent.
 */
export const SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE =
  'The shared environment was stopped because access for another Turn in it changed. Start the work again.' as const;

/**
 * Truthful 503 message returned when shared-Sandbox access parity cannot be checked right now
 * before a mediated Worker call executes any effect.
 */
export const SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE =
  'OpenKit could not check the access of the Workers in this shared Sandbox right now. This call did nothing. Try it again.' as const;

const TOOL_SERVER_OPERATIONS: readonly ToolServerOperation[] = ['mcp.list-tools', 'mcp.call-tool'];
const BUILT_IN_TOOL_PROBES: readonly {
  readonly serverId: string;
  readonly toolName: string;
}[] = [
  ...OPENKIT_WORK_TOOLS.map((tool) => ({ serverId: OPENKIT_WORK_MCP_ID, toolName: tool.name })),
  ...DISCOVERY_TOOLS.map((tool) => ({ serverId: DISCOVERY_MCP_ID, toolName: tool.name })),
  { serverId: OPENKIT_GENERATIVE_MCP_ID, toolName: '*' },
];

/** Static compatibility manifest for one Sandbox incarnation (A-SBX-18). */
export interface SandboxStaticManifest {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly imageDigest: string;
  readonly environmentClass: string;
  readonly layoutDigest: string;
  readonly targets: readonly WorkerStorageTarget[];
  readonly ownerUid: number;
  readonly ownerGid: number;
  readonly workingDirectory: string;
  readonly platformOs: string;
  readonly platformArchitecture: string;
  readonly policyIntent: Readonly<Record<string, unknown>>;
  readonly createCredentialBindings: readonly WorkerCredentialFileBinding[];
}

/**
 * Decision subject and initiating credential for one Turn.
 *
 * `agentId` is carried for reach evaluation, while `sharingGroupKey` leaves Agent, Thread, Turn,
 * and launch out so two Agents of one person with the same credential and reach can share.
 */
export interface TurnSharingSubject {
  readonly responsibleHumanId: string;
  readonly peopleBehind: readonly string[];
  readonly agentId: string;
  readonly credential:
    | {
        readonly kind: 'token';
        readonly tokenId: string;
      }
    | {
        readonly kind: 'session';
        readonly sessionId: string;
        readonly serverAdminTokenId: string | null;
      }
    | {
        readonly kind: 'local';
      };
  readonly sharingGroupKey: string;
  readonly workspaceRole: string;
  readonly isAdministrator: boolean;
}

/** Live facts for one Worker (joiner or resident) participating in sharing admission or call parity. */
export interface SharingWorkerContext {
  /** Stored participant ID when this Worker is already an open member of the Sandbox. */
  readonly participantId?: string | undefined;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly agentId: string;
  readonly packageSnapshotId: string;
  readonly requestId?: string | null | undefined;
  readonly admission: SchedulerAdmissionAuthorityRecord | null;
  readonly environmentPackage: AgentEnvironmentPackage | null;
}

/** Live facts for one already-joined open Sandbox Worker; `participantId` must match stored rows. */
export interface OpenSharingWorkerContext extends SharingWorkerContext {
  readonly participantId: string;
}

/** Minimal stored open-participant identity verified against caller-supplied Worker contexts. */
export interface StoredOpenParticipantRef {
  readonly participantId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/** Stored parity facts for a disposed participant that stay binding until Sandbox end. */
export interface StoredDisposedParticipantRef {
  readonly participantId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly exposureVersion: string;
}

/** Owner dependencies for live off-Main sharing and call-parity evaluation. */
export interface SharingEvaluationOwner {
  readonly dataRoot: string;
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

/** Closed reason vocabulary explaining why two Workers do not share or why call parity broke. */
export type SharingDenialReason =
  | 'sandbox-not-accepting'
  | 'sandbox-token-fenced'
  | 'sandbox-recovery-required'
  | 'sandbox-capacity-full'
  | 'sandbox-duplicate-thread'
  | 'sandbox-legacy-incompatible'
  | 'sandbox-static-manifest-mismatch'
  | 'restricted-placement'
  | 'goal-task-not-shared'
  | 'stored-participants-mismatch'
  | 'candidate-authority-invalid'
  | 'resident-authority-invalid'
  | 'missing-required-fact'
  | 'person-or-credential-mismatch'
  | 'live-reach-mismatch'
  | 'own-thread-access-mismatch';

/**
 * Result of evaluating whether a Candidate Turn may join an existing open Sandbox.
 *
 * This function decides only "share" (`admit`) or "own Sandbox" (`separate-sandbox`); start-time
 * Turn admission owns whether a Turn may run.
 */
export type SandboxSharingAdmissionDecision =
  | {
      readonly decision: 'admit';
      readonly sharingGroup: string;
      readonly exposureDigest: string;
      readonly exposureVersion: typeof SHARED_SANDBOX_EXPOSURE_VERSION;
      readonly subject: TurnSharingSubject;
    }
  | {
      readonly decision: 'separate-sandbox';
      readonly reason: SharingDenialReason;
      readonly subject: TurnSharingSubject | null;
    };

/** Result of checking live sharing parity on a Worker-token call. */
export type SharedSandboxCallParityDecision =
  | {
      readonly allowed: true;
      readonly fastPath: boolean;
    }
  | {
      readonly allowed: false;
      readonly fastPath: false;
      readonly action: 'refuse-call-only';
      readonly reason: 'missing-required-fact' | 'stored-participants-mismatch';
    }
  | {
      readonly allowed: false;
      readonly fastPath: false;
      readonly action: 'refuse-and-stop';
      readonly reason: SharingDenialReason;
      readonly neighbourMessage: typeof SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE;
    };

function normalizeStaticManifest(manifest: SandboxStaticManifest) {
  return {
    version: 2 as const,
    workspaceId: manifest.workspaceId,
    dbGeneration: manifest.dbGeneration,
    imageDigest: manifest.imageDigest,
    environmentClass: manifest.environmentClass,
    layoutDigest: manifest.layoutDigest,
    targets: [...manifest.targets].sort((a, b) => compareCodeUnits(a.target, b.target)),
    ownerUid: manifest.ownerUid,
    ownerGid: manifest.ownerGid,
    workingDirectory: manifest.workingDirectory,
    platformOs: manifest.platformOs,
    platformArchitecture: manifest.platformArchitecture,
    policyIntent: manifest.policyIntent,
    createCredentialBindings: [...manifest.createCredentialBindings].sort((a, b) =>
      compareCodeUnits(a.target.path, b.target.path)
    ),
  };
}

/** Computes the canonical v2 static compatibility digest for a Sandbox incarnation (A-SBX-18). */
export function computeSandboxCompatibilityKeyV2(manifest: SandboxStaticManifest): string {
  return `compat-v2:${sha256CanonicalJson(normalizeStaticManifest(manifest))}`;
}

/** Compares both the v2 digest and the full normalized static manifest (never digest alone). */
export function sameSandboxStaticManifest(
  left: SandboxStaticManifest,
  right: SandboxStaticManifest
): boolean {
  return (
    computeSandboxCompatibilityKeyV2(left) === computeSandboxCompatibilityKeyV2(right) &&
    canonicalJsonText(normalizeStaticManifest(left)) ===
      canonicalJsonText(normalizeStaticManifest(right))
  );
}

/**
 * Resolves the live decision subject and initiating credential for one Turn inside an already
 * loaded off-Main `withWorkerWorkspaceMembership` authority snapshot, delegating identity and
 * credential verification to `turnDecisionSubject` (`gh-908`).
 */
function deriveTurnSharingSubject(
  owner: SharingEvaluationOwner,
  admission: SchedulerAdmissionAuthorityRecord,
  agentId: string,
  nowMs = Date.now()
):
  | { readonly ok: true; readonly subject: TurnSharingSubject }
  | { readonly ok: false; readonly missingFact: boolean } {
  let decisionSubject: TurnDecisionSubject | null;
  try {
    decisionSubject = turnDecisionSubject(owner, admission, agentId, {
      goalTask: false,
      isAgentCurrent: (id) =>
        Boolean(owner.runtimeConfig.current().agentManifests?.some((entry) => entry.id === id)),
      now: new Date(nowMs),
    });
  } catch (error) {
    if (error instanceof OperationError && error.status === 503) {
      return { ok: false, missingFact: true };
    }
    throw error;
  }
  if (!decisionSubject || decisionSubject.credential.kind === 'none') {
    return { ok: false, missingFact: false };
  }

  const turnAuthority = currentSchedulerAdmissionWorkspaceAuthority(
    owner,
    admission,
    'turn.run',
    true
  );
  if (!turnAuthority) return { ok: false, missingFact: false };
  const authority = currentSchedulerAdmissionWorkspaceAuthority(
    owner,
    admission,
    'runtime.launch',
    true
  );
  if (!authority) return { ok: false, missingFact: false };

  const responsibleHumanId = decisionSubject.responsibleHumanId;
  const peopleBehind = [
    ...new Set(
      decisionSubject.restrictingPrincipals
        .filter((principal) => principal.kind === 'human')
        .map((principal) => principal.id)
    ),
  ].sort(compareCodeUnits);
  if (peopleBehind.length === 0) return { ok: false, missingFact: false };

  if (decisionSubject.credential.kind === 'token') {
    const token = readTokenFromAuthoritySnapshot(owner, decisionSubject.credential.tokenId);
    if (!token) {
      return { ok: false, missingFact: false };
    }
    const sharingGroupKey = `sharing-v1:token:${sha256CanonicalJson({
      v: 1,
      kind: 'token',
      userId: responsibleHumanId,
      peopleBehind,
      tokenId: token.tokenId,
    })}`;
    return {
      ok: true,
      subject: {
        responsibleHumanId,
        peopleBehind,
        agentId,
        credential: { kind: 'token', tokenId: token.tokenId },
        sharingGroupKey,
        workspaceRole: authority,
        isAdministrator: isCurrentDeploymentAdministrator(owner, {
          kind: 'token',
          userId: responsibleHumanId,
          tokenId: token.tokenId,
          tokenScope: token.scope,
          tokenWorkspaceIds: token.workspaceIds,
        }),
      },
    };
  }

  if (decisionSubject.credential.kind === 'session') {
    const { sessionId, adminTokenId } = decisionSubject.credential;
    const sharingGroupKey = `sharing-v1:session:${sha256CanonicalJson({
      v: 1,
      kind: 'session',
      userId: responsibleHumanId,
      peopleBehind,
      serverAdminTokenId: adminTokenId,
    })}`;
    return {
      ok: true,
      subject: {
        responsibleHumanId,
        peopleBehind,
        agentId,
        credential: {
          kind: 'session',
          sessionId,
          serverAdminTokenId: adminTokenId,
        },
        sharingGroupKey,
        workspaceRole: authority,
        isAdministrator: isCurrentDeploymentAdministrator(owner, {
          kind: 'session',
          userId: responsibleHumanId,
          sessionId,
          ...(adminTokenId ? { adminTokenId } : {}),
        }),
      },
    };
  }

  const sharingGroupKey = `sharing-v1:local:${sha256CanonicalJson({
    v: 1,
    kind: 'local',
    userId: responsibleHumanId,
    peopleBehind,
  })}`;
  return {
    ok: true,
    subject: {
      responsibleHumanId,
      peopleBehind,
      agentId,
      credential: { kind: 'local' },
      sharingGroupKey,
      workspaceRole: authority,
      isAdministrator: isCurrentDeploymentAdministrator(owner, {
        kind: 'session',
        userId: responsibleHumanId,
      }),
    },
  };
}

/** Compares person, people behind the Token, and exact credential (same Token, same User + admin Token session, or local user). */
export function sameTurnSharingCredential(
  left: TurnSharingSubject,
  right: TurnSharingSubject
): boolean {
  if (left.responsibleHumanId !== right.responsibleHumanId) return false;
  if (left.peopleBehind.length !== right.peopleBehind.length) return false;
  for (let i = 0; i < left.peopleBehind.length; i += 1) {
    if (left.peopleBehind[i] !== right.peopleBehind[i]) return false;
  }
  if (left.credential.kind !== right.credential.kind) return false;
  if (left.credential.kind === 'token' && right.credential.kind === 'token') {
    return left.credential.tokenId === right.credential.tokenId;
  }
  if (left.credential.kind === 'session' && right.credential.kind === 'session') {
    return left.credential.serverAdminTokenId === right.credential.serverAdminTokenId;
  }
  if (left.credential.kind === 'local' && right.credential.kind === 'local') {
    return true;
  }
  return false;
}

function matchWorkersToStoredParticipants(
  workers: readonly OpenSharingWorkerContext[],
  storedOpenParticipants: readonly StoredOpenParticipantRef[]
): boolean {
  if (workers.length !== storedOpenParticipants.length) return false;
  const byId = new Map<string, StoredOpenParticipantRef>();
  for (const row of storedOpenParticipants) {
    if (byId.has(row.participantId)) return false;
    byId.set(row.participantId, row);
  }
  const seen = new Set<string>();
  for (const worker of workers) {
    if (seen.has(worker.participantId)) return false;
    const stored = byId.get(worker.participantId);
    if (
      !stored ||
      stored.workspaceId !== worker.workspaceId ||
      stored.threadId !== worker.threadId ||
      stored.turnId !== worker.turnId
    ) {
      return false;
    }
    seen.add(worker.participantId);
  }
  return seen.size === storedOpenParticipants.length;
}

function selectorForSharingWorker(
  admission: SchedulerAdmissionAuthorityRecord
): WorkspaceMembershipQuerySelector {
  const base = selectorForSchedulerAdmission(admission);
  const userId = responsibleUserIdForActor(admission.triggerActor);
  const extraTokenIds = new Set(base.extraTokenIds ?? []);
  if (admission.serverAdminTokenId) extraTokenIds.add(admission.serverAdminTokenId);
  const includeAdminTokensForUserIds = new Set(base.includeAdminTokensForUserIds ?? []);
  if (userId) includeAdminTokensForUserIds.add(userId);
  return {
    ...base,
    ...(extraTokenIds.size > 0 ? { extraTokenIds: [...extraTokenIds] } : {}),
    ...(includeAdminTokensForUserIds.size > 0
      ? { includeAdminTokensForUserIds: [...includeAdminTokensForUserIds] }
      : {}),
  };
}

function actorKeyOfSelector(selector: WorkspaceMembershipQuerySelector): string {
  const actor = selector.actor;
  if (!actor) return 'none';
  return canonicalJsonText({
    kind: actor.kind,
    userId: actor.userId,
    sessionId: actor.sessionId ?? null,
    tokenId: actor.tokenId ?? null,
    adminTokenId: actor.adminTokenId ?? null,
  });
}

function mergeMembershipSelectors(
  selectors: readonly WorkspaceMembershipQuerySelector[],
  workspaceId: string,
  primaryActor?: WorkspaceMembershipQuerySelector['actor']
): WorkspaceMembershipQuerySelector {
  const memberUserIds = new Set<string>();
  const extraUserIds = new Set<string>();
  const extraTokenIds = new Set<string>();
  const includeAdminTokensForUserIds = new Set<string>();
  let actor: WorkspaceMembershipQuerySelector['actor'] = primaryActor;
  for (const selector of selectors) {
    for (const id of selector.memberUserIds ?? []) memberUserIds.add(id);
    for (const id of selector.extraUserIds ?? []) extraUserIds.add(id);
    for (const id of selector.extraTokenIds ?? []) extraTokenIds.add(id);
    for (const id of selector.includeAdminTokensForUserIds ?? [])
      includeAdminTokensForUserIds.add(id);
    if (!actor && selector.actor) actor = selector.actor;
  }
  return {
    mode: 'workspace',
    workspaceId,
    memberUserIds: [...memberUserIds],
    ...(actor ? { actor } : {}),
    ...(extraUserIds.size > 0 ? { extraUserIds: [...extraUserIds] } : {}),
    ...(extraTokenIds.size > 0 ? { extraTokenIds: [...extraTokenIds] } : {}),
    ...(includeAdminTokensForUserIds.size > 0
      ? { includeAdminTokensForUserIds: [...includeAdminTokensForUserIds] }
      : {}),
  };
}

function threadAccessEntryOf(
  worker: SharingWorkerContext,
  admission: SchedulerAdmissionAuthorityRecord
): ThreadAccessEntry {
  return {
    kind: 'worker',
    actor: admission.triggerActor,
    lineage: {
      workspaceId: worker.workspaceId,
      threadId: worker.threadId,
      turnId: worker.turnId,
      launchId: worker.launchId,
      packageSnapshotId: worker.packageSnapshotId,
    },
    requestId: worker.requestId ?? `sharing:${worker.attemptId}`,
    bindings: {},
  };
}

function isGrantUsableAt(
  grant: VaultGrantRecord,
  use: Parameters<typeof allowsGrantUse>[1],
  nowMs: number
): boolean {
  if (!allowsGrantUse(grant, use)) return false;
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= nowMs) return false;
  return true;
}

/**
 * Resolves live Agent setup limits (`allowedLogicalModelIds` and live MCP server IDs) using the
 * exact precedence of `apps/nanocore/src/agents/setup-resolver.ts`. Returns `null` when the Agent
 * manifest or active profile is missing (fail closed).
 */
function resolveLiveAgentSetupLimits(
  owner: SharingEvaluationOwner,
  workspaceId: string,
  agentId: string
): {
  readonly allowedLogicalModelIds: 'all' | readonly string[];
  readonly liveMcpServerIds: readonly string[];
  readonly liveConnectorIds: readonly string[];
  readonly liveNetworkGrants: ReturnType<typeof resolveAgentSandboxNetwork>;
} | null {
  const snapshot = owner.runtimeConfig.current();
  const manifest = snapshot.agentManifests?.find((entry) => entry.id === agentId);
  if (!manifest) return null;
  const workspaceConfig = projectedWorkspaceSettings(snapshot, workspaceId)?.config;
  const workspaceBinding = workspaceConfig?.workspace?.agents?.find(
    (entry) => entry.agentId === agentId
  );
  const profileId = workspaceBinding?.profileId ?? manifest.defaultProfileId ?? null;
  const profile = profileId
    ? (manifest.profiles ?? []).find((candidate) => candidate.id === profileId)
    : undefined;
  if (profileId && !profile) return null;

  const allowedDeclaration =
    workspaceBinding?.allowedLogicalModelIds ??
    profile?.allowedLogicalModelIds ??
    manifest.models.allowedLogicalModelIds;
  const allowedLogicalModelIds: 'all' | readonly string[] =
    allowedDeclaration === 'all' ? 'all' : [...new Set(allowedDeclaration)].sort(compareCodeUnits);

  const liveMcpServerIds = [
    ...new Set([
      ...(manifest.mcp ?? []).map((entry) => entry.id),
      ...(profile?.mcp ?? []).map((entry) => entry.id),
      ...(workspaceBinding?.mcp ?? []).map((entry) => entry.id),
    ]),
  ].sort(compareCodeUnits);

  const liveNetworkGrants = resolveAgentSandboxNetwork(manifest.sandbox, workspaceBinding?.sandbox);

  return {
    allowedLogicalModelIds,
    liveMcpServerIds,
    liveConnectorIds: manifest.connectors ?? [],
    liveNetworkGrants,
  };
}

/**
 * Projects every active, non-expired Policy statement (Workspace or Server) that applies to
 * `(person, agent, workspace, thread, turn)`. Statements applying identically to every Agent
 * produce equal fingerprints; statements naming one Agent, Thread, or Turn produce distinct ones.
 */
const statementDigestCache = new WeakMap<object, string>();
const effectiveStatementDigestCache = new WeakMap<PolicyDocumentV1, WeakMap<object, string>>();

function cachedStatementDigest(statement: object): string {
  const existing = statementDigestCache.get(statement);
  if (existing !== undefined) return existing;
  const computed = sha256CanonicalJson(statement);
  statementDigestCache.set(statement, computed);
  return computed;
}

/** Caches `effectivePolicyStatementDigest` per `(policy, statement)` so repeated checks stay O(1) while any group-member change on a new Policy revision immediately invalidates the digest. */
function cachedEffectiveStatementDigest(
  policy: PolicyDocumentV1,
  statement: PolicyDocumentV1['statements'][number]
): string {
  let byStatement = effectiveStatementDigestCache.get(policy);
  const existing = byStatement?.get(statement);
  if (existing !== undefined) return existing;
  const computed = effectivePolicyStatementDigest(statement, policy);
  if (!byStatement) {
    byStatement = new WeakMap();
    effectiveStatementDigestCache.set(policy, byStatement);
  }
  byStatement.set(statement, computed);
  return computed;
}

/**
 * Projects every active Policy statement that applies to the Worker's responsible person,
 * Agent, or Turn process, preserving exact statement definitions and lifetimes.
 */
function projectEffectivePolicyStatements(
  policy: PolicyDocumentV1,
  subject: {
    readonly responsibleHumanId: string;
    readonly agentId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  },
  nowMs: number
): readonly string[] {
  const matched: string[] = [];
  for (const statement of policy.statements) {
    if (statement.state === 'inactive') continue;
    if ('lifetime' in statement) {
      if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= nowMs) {
        continue;
      }
      const anchor = statement.lifetime.anchor;
      if (anchor.owner.kind === 'workspace' && anchor.owner.workspaceId !== subject.workspaceId) {
        continue;
      }
      if (anchor.kind === 'turn' && anchor.id !== subject.turnId) {
        continue;
      }
    }
    if (statement.kind === 'agent-principal') {
      if (statement.agentId === subject.agentId) {
        matched.push(`ap:${statement.id}:${cachedStatementDigest(statement)}`);
      }
      continue;
    }
    if (
      statement.kind === 'permission' &&
      statement.grant.kind === 'agent-process' &&
      statement.grant.agentId !== subject.agentId
    ) {
      continue;
    }
    // Compare stable MCP rules on the supplied catalog and literal Tools below, not on namesakes.
    if (
      statement.kind === 'permission' &&
      statement.scope.resources.every(
        (resource) => resource.kind === 'action' && resource.sourceKind === 'mcp'
      )
    )
      continue;
    const subjects = statement.scope.subjects;
    const applies =
      subjects.length === 0 ||
      subjects.some(
        (entry) =>
          policySubjectMatchesPerson(entry, subject.responsibleHumanId, policy.groups) ||
          (entry.kind === 'agent' && entry.id === subject.agentId) ||
          (entry.kind === 'process' &&
            entry.workspaceId === subject.workspaceId &&
            entry.threadId === subject.threadId &&
            entry.turnId === subject.turnId)
      );
    if (!applies) continue;
    matched.push(
      `${statement.kind}:${statement.id}:${cachedEffectiveStatementDigest(policy, statement).replace(/^sha256:/, '')}`
    );
  }
  return matched.sort(compareCodeUnits);
}

type PolicyStatement = PolicyDocumentV1['statements'][number];

interface IndexedServerPolicyForWorkspace {
  readonly wildcardBindingStatements: PolicyStatement[];
  readonly byExactTool: ReadonlyMap<string, PolicyStatement[]>;
  readonly byMcpSource: ReadonlyMap<string, PolicyStatement[]>;
  readonly policyProbes: readonly { readonly serverId: string; readonly toolName: string }[];
}

const serverPolicyWorkspaceIndexCache = new WeakMap<
  PolicyDocumentV1,
  Map<string, IndexedServerPolicyForWorkspace>
>();

const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const PROBES_PER_MAIN_LOOP_SLICE = 8;

function indexServerPolicyForWorkspace(
  serverPolicy: PolicyDocumentV1,
  workspaceId: string
): IndexedServerPolicyForWorkspace {
  let byWorkspace = serverPolicyWorkspaceIndexCache.get(serverPolicy);
  const cached = byWorkspace?.get(workspaceId);
  if (cached) return cached;

  const wildcardBindingStatements: PolicyStatement[] = [];
  const byExactTool = new Map<string, PolicyStatement[]>();
  const byMcpSource = new Map<string, PolicyStatement[]>();
  const policyProbesMap = new Map<
    string,
    { readonly serverId: string; readonly toolName: string }
  >();
  const addBucket = (key: string, statement: PolicyStatement) => {
    const existing = byExactTool.get(key);
    if (existing) existing.push(statement);
    else byExactTool.set(key, [statement]);
  };

  for (const statement of serverPolicy.statements) {
    if (statement.state === 'inactive' || !('scope' in statement)) continue;
    if (statement.kind === 'permission' && statement.scope.resources[0]?.kind === 'action') {
      const sources = new Set(
        statement.scope.resources.flatMap((r) =>
          r.kind === 'action' && r.sourceKind === 'mcp' && r.workspaceId === workspaceId
            ? [r.sourceId]
            : []
        )
      );
      for (const id of sources) {
        const bucket = byMcpSource.get(id);
        if (bucket) bucket.push(statement);
        else byMcpSource.set(id, [statement]);
      }
      continue;
    }
    const isToolCondition =
      statement.kind === 'permission' &&
      statement.grant.kind === 'ordinary' &&
      statement.scope.actions.includes('tool.use');
    const isToolBinding =
      statement.kind === 'binding' &&
      statement.operation === 'mcp.call-tool' &&
      statement.stage === 'decide';
    if (!isToolCondition && !isToolBinding) continue;

    if (
      isToolBinding &&
      (statement.scope.resources.length === 0 ||
        statement.scope.resources.some((resource) => resource.kind !== 'mcp-tool'))
    ) {
      wildcardBindingStatements.push(statement);
    }
    const seenKeys = new Set<string>();
    for (const resource of statement.scope.resources) {
      if (resource.kind === 'mcp-tool' && resource.workspaceId === workspaceId) {
        const key = `${resource.serverId}\0${resource.toolName}`;
        policyProbesMap.set(key, { serverId: resource.serverId, toolName: resource.toolName });
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          addBucket(key, statement);
        }
      }
    }
  }

  const indexed: IndexedServerPolicyForWorkspace = {
    wildcardBindingStatements,
    byExactTool,
    byMcpSource,
    policyProbes: [...policyProbesMap.values()],
  };
  if (!byWorkspace) {
    byWorkspace = new Map();
    serverPolicyWorkspaceIndexCache.set(serverPolicy, byWorkspace);
  }
  byWorkspace.set(workspaceId, indexed);
  return indexed;
}

/**
 * Evaluates live Server Policy tool conditions and required gate bindings using the exact
 * `selectHumanToolConditions` and `selectPolicyBindings` calls that `worker-tools.ts` uses.
 * Pre-buckets statements once per `(serverPolicy, workspaceId)` (`O(P + S)`) and yields between
 * small probe slices so even multi-hundred-statement Policies stay within the main-loop budget.
 */
async function projectLiveServerPolicyToolDecisions(input: {
  readonly serverPolicy: PolicyDocumentV1;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly agentId: string;
  readonly packageSnapshotId: string;
  readonly responsibleHumanId: string;
  readonly triggerActor: SchedulerAdmissionAuthorityRecord['triggerActor'];
  readonly liveServerIds: readonly string[];
  readonly suppliedServers: AgentEnvironmentPackage['supply']['mcpServers'];
  readonly nowMs: number;
}): Promise<readonly string[]> {
  if (input.serverPolicy.statements.length === 0) return [];

  const indexed = indexServerPolicyForWorkspace(input.serverPolicy, input.workspaceId);
  if (
    indexed.wildcardBindingStatements.length === 0 &&
    indexed.byExactTool.size === 0 &&
    indexed.byMcpSource.size === 0
  )
    return [];
  const suppliedById = new Map(input.suppliedServers.map((server) => [server.id, server]));

  const probes = new Map<string, { readonly serverId: string; readonly toolName: string }>();
  const addProbe = (serverId: string, toolName: string) => {
    probes.set(`${serverId}\0${toolName}`, { serverId, toolName });
  };
  for (const probe of BUILT_IN_TOOL_PROBES) addProbe(probe.serverId, probe.toolName);
  for (const serverId of input.liveServerIds) addProbe(serverId, '*');
  for (const supplied of input.suppliedServers) {
    addProbe(supplied.id, '*');
    for (const toolName of supplied.allowedTools) addProbe(supplied.id, toolName);
  }
  for (const probe of indexed.policyProbes) addProbe(probe.serverId, probe.toolName);

  const process = {
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
  };
  const subject = {
    principal: { kind: 'human' as const, id: input.responsibleHumanId },
    onBehalfOf: null,
    actor: input.triggerActor,
    process,
    credentialKind: 'worker-package' as const,
    responsibleHumanId: input.responsibleHumanId,
  };
  const restrictingPrincipals = [{ kind: 'agent' as const, id: input.agentId }];
  const anchorCurrent = (anchor: {
    readonly owner: { readonly kind: string; readonly workspaceId?: string };
    readonly kind: string;
    readonly id: string;
  }) =>
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === input.workspaceId &&
    (anchor.kind === 'workspace'
      ? anchor.id === input.workspaceId
      : anchor.kind === 'turn' && anchor.id === input.turnId);

  const sortedProbes = [...probes.values()].sort(
    (a, b) => compareCodeUnits(a.serverId, b.serverId) || compareCodeUnits(a.toolName, b.toolName)
  );
  const decisions: string[] = [];
  let evaluatedInSlice = 0;
  for (const { serverId, toolName } of sortedProbes) {
    const bucket = indexed.byExactTool.get(`${serverId}\0${toolName}`);
    const supplied = suppliedById.get(serverId);
    const stable = supplied?.allowedTools.includes(toolName)
      ? indexed.byMcpSource.get(serverId)
      : undefined;
    if (!stable && !bucket && indexed.wildcardBindingStatements.length === 0) continue;
    if (evaluatedInSlice >= PROBES_PER_MAIN_LOOP_SLICE) {
      evaluatedInSlice = 0;
      await yieldToEventLoop();
    }
    evaluatedInSlice += 1;
    const candidateDocument: PolicyDocumentV1 = {
      schemaVersion: 1,
      ...(input.serverPolicy.groups ? { groups: input.serverPolicy.groups } : {}),
      statements: [...indexed.wildcardBindingStatements, ...(bucket ?? []), ...(stable ?? [])],
    };
    const conditions = selectHumanToolConditions({
      document: candidateDocument,
      proposal: {
        workspaceId: input.workspaceId,
        serverId,
        toolName,
        sourceScope: supplied?.bindingScope ?? undefined,
        subject,
        restrictingPrincipals,
      },
      now: input.nowMs,
    })
      .map(({ effect }) => effect)
      .sort(compareCodeUnits);

    const bindings = selectPolicyBindings({
      document: candidateDocument,
      proposal: {
        operation: 'mcp.call-tool',
        workspaceId: input.workspaceId,
        resource: {
          kind: 'mcp-tool',
          workspaceId: input.workspaceId,
          serverId,
          toolName,
        },
        inputReferences: {
          argumentsDigest: '',
          catalogRevision: null,
          packageSnapshotId: input.packageSnapshotId,
          schemaDigest: null,
        },
        inputAttributes: { contract: 'mcp-tool-summary-v1' },
        capabilityCallId: '',
        subject,
        restrictingPrincipals,
      },
      stage: 'decide',
      now: input.nowMs,
      // Match worker-tools.ts: required gates survive author loss via statementAuthorApplies.
      authorCurrent: () => false,
      anchorCurrent,
    }).map(
      (binding) =>
        `${binding.id}:${binding.mode}:${cachedEffectiveStatementDigest(input.serverPolicy, binding)}`
    );

    if (conditions.length > 0 || bindings.length > 0) {
      decisions.push(
        canonicalJsonText({
          serverId,
          toolName,
          conditions,
          bindings,
        })
      );
    }
  }
  return decisions;
}

interface SharedEvaluationContext {
  readonly audiencesByThread: ReadonlyMap<string, ThreadAudience>;
  readonly workspaceGrants: readonly VaultGrantRecord[];
  readonly workspaceReferencesByGrantId: ReadonlyMap<string, VaultReferenceRecord>;
  readonly serverGrants: readonly VaultGrantRecord[];
  readonly serverReferencesById: ReadonlyMap<string, VaultReferenceRecord>;
  readonly serverPolicy: PolicyDocumentV1;
  readonly liveToolServersById: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof readToolServersOffMain>>['servers'][number]
  >;
  readonly hasGoalTaskByWorkerKey: ReadonlyMap<string, boolean>;
}

/** Live only: distinguish ordinary grant withdrawal from loss of access to resident data. */
export interface IncarnationExposure {
  readonly exposureDigest: string;
  readonly nonGrantDigest: string;
  readonly grantUses: ReadonlySet<string>;
}

interface EvaluatedWorkerReach extends IncarnationExposure {
  readonly worker: SharingWorkerContext;
  readonly admission: SchedulerAdmissionAuthorityRecord;
  readonly aep: AgentEnvironmentPackage;
  readonly subject: TurnSharingSubject;
  readonly entry: ThreadAccessEntry;
  readonly ownThreadAudience: ThreadAudience;
  readonly reachKey: string;
}

function workerGoalKey(worker: Pick<SharingWorkerContext, 'threadId' | 'turnId'>): string {
  return `${worker.threadId}\0${worker.turnId}`;
}

/**
 * Closed placement rule (A-VLT-21): harness-login mode (`llm.mode === 'harness'`) and any secret
 * declaration whose injection path hands out a secret value (`runtime-file`, `runtime-env`,
 * `runtime-token`, or any unknown/future path) always require an isolated Sandbox in both directions.
 * Only `gateway-only` and `external-handle` (`ssh-agent`) declarations may share.
 */
export function isRestrictedPlacement(aep: AgentEnvironmentPackage): boolean {
  if (aep.llm.mode === 'harness') return true;
  return aep.credentials.declarations.some(
    (declaration) =>
      handsOutSecretValue(declaration.visibility) ||
      (declaration.visibility === 'external-handle' &&
        (!('consumer' in declaration) || declaration.consumer !== 'ssh-agent'))
  );
}

function canonicalSuppliedMcpServers(aep: AgentEnvironmentPackage) {
  return [...aep.supply.mcpServers]
    .map((server) => ({
      id: server.id,
      catalogDigest: server.catalogDigest,
      componentVersionDigest: server.componentVersionDigest,
      bindingRevision: server.bindingRevision,
      bindingScope: server.bindingScope,
      allowedTools: [...server.allowedTools].sort(compareCodeUnits),
      schemaPolicy: server.schemaPolicy,
    }))
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

function projectLiveTeamToolAccess(input: {
  readonly worker: SharingWorkerContext;
  readonly liveServerIds: readonly string[];
  readonly suppliedServers: AgentEnvironmentPackage['supply']['mcpServers'];
  readonly context: SharedEvaluationContext;
  readonly mayUseVault: boolean;
  readonly nowMs: number;
}) {
  const relevantServerIds = [
    ...new Set([...input.liveServerIds, ...input.suppliedServers.map((s) => s.id)]),
  ].sort(compareCodeUnits);

  return relevantServerIds.map((serverId) => {
    const live = input.context.liveToolServersById.get(serverId);
    if (!live) {
      return { serverId, available: false as const };
    }
    const scope = live.scope ?? 'workspace';
    const grants = scope === 'server' ? input.context.serverGrants : input.context.workspaceGrants;
    const refs =
      scope === 'server'
        ? input.context.serverReferencesById
        : input.context.workspaceReferencesByGrantId;
    const grantsById = new Map(grants.map((g) => [g.grantId, g]));
    const bindings = [...live.credentialBindings]
      .map((binding) => {
        const grant = grantsById.get(binding.vaultGrantId);
        const ref = grant
          ? refs.get(scope === 'server' ? grant.vaultReferenceId : grant.grantId)
          : undefined;
        const allowedOps = input.mayUseVault
          ? TOOL_SERVER_OPERATIONS.filter(
              (operation) =>
                grant !== undefined &&
                ref !== undefined &&
                mayUseToolServerCredentialGrant(
                  {
                    serverScope: scope,
                    workspaceId: input.worker.workspaceId,
                    agentId: input.worker.agentId,
                    launchId: input.worker.launchId,
                    operation,
                    nowMs: input.nowMs,
                  },
                  grant,
                  ref
                )
            )
          : [];
        return {
          slot: binding.slot,
          vaultGrantId: binding.vaultGrantId,
          allowedOps,
        };
      })
      .sort(
        (a, b) =>
          compareCodeUnits(a.slot, b.slot) || compareCodeUnits(a.vaultGrantId, b.vaultGrantId)
      );
    return {
      serverId,
      available: live.enabled,
      scope,
      allowedTools: [...live.allowedTools].sort(compareCodeUnits),
      schemaPolicy: live.schemaPolicy,
      bindings,
    };
  });
}

async function evaluateWorkerReachInSnapshot(input: {
  readonly owner: SharingEvaluationOwner;
  readonly worker: SharingWorkerContext;
  readonly workspacePolicy: PolicyDocumentV1;
  readonly context: SharedEvaluationContext;
  readonly closedThreadIds: readonly string[];
  readonly nowMs: number;
}): Promise<
  | { readonly ok: true; readonly reach: EvaluatedWorkerReach }
  | {
      readonly ok: false;
      readonly reason: SharingDenialReason;
      readonly isAuthorityLoss: boolean;
    }
> {
  const { owner, worker, workspacePolicy, context, nowMs } = input;
  if (!worker.admission || !worker.environmentPackage) {
    return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
  }
  if (context.hasGoalTaskByWorkerKey.get(workerGoalKey(worker)) !== false) {
    return { ok: false, reason: 'goal-task-not-shared', isAuthorityLoss: false };
  }
  const admission = worker.admission;
  const aep = worker.environmentPackage;
  if (isRestrictedPlacement(aep)) {
    return { ok: false, reason: 'restricted-placement', isAuthorityLoss: false };
  }
  const subjectResult = deriveTurnSharingSubject(owner, admission, worker.agentId, nowMs);
  if (!subjectResult.ok) {
    return subjectResult.missingFact
      ? { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false }
      : { ok: false, reason: 'candidate-authority-invalid', isAuthorityLoss: true };
  }
  const subject = subjectResult.subject;
  const ownThreadAudience = context.audiencesByThread.get(worker.threadId);
  if (!ownThreadAudience) {
    return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
  }
  const liveSetup = resolveLiveAgentSetupLimits(owner, worker.workspaceId, worker.agentId);
  if (!liveSetup) {
    return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
  }
  const entry = threadAccessEntryOf(worker, admission);
  const agent = { agentId: worker.agentId };
  const mayReadOwn = mayUseThread(
    owner,
    entry,
    worker.workspaceId,
    ownThreadAudience,
    'thread.read',
    agent
  );
  const mayWriteOwn = mayUseThread(
    owner,
    entry,
    worker.workspaceId,
    ownThreadAudience,
    'workspace.write',
    agent
  );
  if (!mayReadOwn || !mayWriteOwn) {
    return { ok: false, reason: 'candidate-authority-invalid', isAuthorityLoss: true };
  }
  const mayNetwork = mayUseThread(
    owner,
    entry,
    worker.workspaceId,
    ownThreadAudience,
    'network.egress',
    agent
  );
  const mayUseVault = mayUseThread(
    owner,
    entry,
    worker.workspaceId,
    ownThreadAudience,
    'vault.use',
    agent
  );

  // Full live Workspace Vault grant reach across both general and per-operation MCP capabilities.
  const capabilityChecks: readonly (string | null)[] = [null, ...TOOL_SERVER_OPERATIONS];
  const reachableWorkspaceVaultGrants = mayUseVault
    ? context.workspaceGrants
        .flatMap((grant) => {
          const reference = context.workspaceReferencesByGrantId.get(grant.grantId);
          if (reference?.status !== 'active') return [];
          if (grant.targetLaunchId !== null && grant.targetLaunchId !== worker.launchId) return [];
          const allowed = grant.allowedInjectionPaths.flatMap((injectionPath) =>
            capabilityChecks
              .filter((capabilityId) =>
                isGrantUsableAt(
                  grant,
                  {
                    agentId: worker.agentId,
                    launchId: worker.launchId,
                    injectionPath,
                    capabilityId,
                  },
                  nowMs
                )
              )
              .map((capabilityId) => `${injectionPath}:${capabilityId ?? '*'}`)
          );
          if (allowed.length === 0) return [];
          return [
            {
              grantId: grant.grantId,
              vaultReferenceId: grant.vaultReferenceId,
              allowed: allowed.sort(compareCodeUnits),
            },
          ];
        })
        .sort((a, b) => compareCodeUnits(a.grantId, b.grantId))
    : [];

  // Full live Server MCP Vault grant reach using team-tool-credentials.ts's exact predicate.
  const reachableServerMcpGrants = mayUseVault
    ? context.serverGrants
        .flatMap((grant) => {
          const reference = context.serverReferencesById.get(grant.vaultReferenceId);
          if (!reference) return [];
          const allowedOps = TOOL_SERVER_OPERATIONS.filter((operation) =>
            mayUseToolServerCredentialGrant(
              {
                serverScope: 'server',
                workspaceId: worker.workspaceId,
                agentId: worker.agentId,
                launchId: worker.launchId,
                operation,
                nowMs,
              },
              grant,
              reference
            )
          );
          if (allowedOps.length === 0) return [];
          return [
            {
              grantId: grant.grantId,
              vaultReferenceId: grant.vaultReferenceId,
              allowedOps,
            },
          ];
        })
        .sort((a, b) => compareCodeUnits(a.grantId, b.grantId))
    : [];

  const policySubject = {
    responsibleHumanId: subject.responsibleHumanId,
    agentId: worker.agentId,
    workspaceId: worker.workspaceId,
    threadId: worker.threadId,
    turnId: worker.turnId,
  };
  const effectiveWorkspacePolicyStatements = projectEffectivePolicyStatements(
    workspacePolicy,
    policySubject,
    nowMs
  );
  const effectiveServerPolicyStatements = projectEffectivePolicyStatements(
    context.serverPolicy,
    policySubject,
    nowMs
  );
  const liveServerPolicyToolDecisions = await projectLiveServerPolicyToolDecisions({
    serverPolicy: context.serverPolicy,
    workspaceId: worker.workspaceId,
    threadId: worker.threadId,
    turnId: worker.turnId,
    agentId: worker.agentId,
    packageSnapshotId: worker.packageSnapshotId,
    responsibleHumanId: subject.responsibleHumanId,
    triggerActor: admission.triggerActor,
    liveServerIds: liveSetup.liveMcpServerIds,
    suppliedServers: aep.supply.mcpServers,
    nowMs,
  });

  // Operation admission requires both the Turn pin and the Agent's current Server selection.
  const suppliedConnectors = aep.supply.connectors
    ?.map((pin) => ({
      ...pin,
      selected: pin.scope === 'server' && liveSetup.liveConnectorIds.includes(pin.entryId),
    }))
    .sort((a, b) => compareCodeUnits(a.scope, b.scope) || compareCodeUnits(a.entryId, b.entryId));

  // Compare everything reachable by the Worker's tokens and Sandbox while leaving Agent-specific
  // default model (`preferredLogicalModelId`) and Harness/adapter choice out so two different
  // Agents of one person with equal rights still share.
  const reachPayload = {
    version: SHARED_SANDBOX_EXPOSURE_VERSION,
    workspaceRole: subject.workspaceRole,
    isAdministrator: subject.isAdministrator,
    mayNetwork,
    mayUseVault,
    closedThreadIds: [...input.closedThreadIds].sort(compareCodeUnits),
    effectiveWorkspacePolicyStatements,
    effectiveServerPolicyStatements,
    liveServerPolicyToolDecisions,
    liveAllowedLogicalModelIds: liveSetup.allowedLogicalModelIds,
    packageAllowedLogicalModels: [...new Set(aep.llm.routes.map((route) => route.model))].sort(
      compareCodeUnits
    ),
    llmMode: aep.llm.mode,
    suppliedMcpServers: canonicalSuppliedMcpServers(aep),
    // Preserve the v2 exposure digest for participants with no connector pins.
    ...(suppliedConnectors?.length ? { suppliedConnectors } : {}),
    liveTeamToolAccess: projectLiveTeamToolAccess({
      worker,
      liveServerIds: liveSetup.liveMcpServerIds,
      suppliedServers: aep.supply.mcpServers,
      context,
      mayUseVault,
      nowMs,
    }),
    sandboxPolicy: {
      filesystem: aep.policy.filesystem,
      network: aep.policy.network,
      process: aep.policy.process,
      secrets: aep.policy.secrets,
      artifacts: aep.policy.artifacts,
    },
    liveNetworkGrants: liveSetup.liveNetworkGrants,
    reachableWorkspaceVaultGrants,
    reachableServerMcpGrants,
    declaredSecrets: [...aep.credentials.declarations]
      .map((d) => ({
        id: d.id,
        vaultGrantId: d.vaultGrantId,
        visibility: d.visibility,
        targetPath: 'targetPath' in d ? d.targetPath : null,
        targetEnvVarName: 'targetEnvVarName' in d ? d.targetEnvVarName : null,
        consumer: 'consumer' in d ? d.consumer : null,
      }))
      .sort((a, b) => compareCodeUnits(a.id, b.id)),
  };

  // Keep the complete v2 comparison at JOIN. At use, A-VLT-13 permits only subtraction
  // of mediated grant operations, not a new operation or a change to any other right.
  const grantUses = new Set<string>();
  for (const grant of reachableWorkspaceVaultGrants) {
    for (const use of grant.allowed) {
      grantUses.add(canonicalJsonText(['workspace', grant.grantId, grant.vaultReferenceId, use]));
    }
  }
  for (const grant of reachableServerMcpGrants) {
    for (const use of grant.allowedOps) {
      grantUses.add(canonicalJsonText(['server', grant.grantId, grant.vaultReferenceId, use]));
    }
  }
  const nonGrantDigest = sha256CanonicalJson({
    ...reachPayload,
    reachableWorkspaceVaultGrants: [],
    reachableServerMcpGrants: [],
    liveTeamToolAccess: reachPayload.liveTeamToolAccess.map((server) => {
      if (!server.bindings) return server;
      const bindings = server.bindings.map(({ allowedOps, ...binding }) => {
        for (const use of allowedOps) {
          grantUses.add(canonicalJsonText(['tool', server.serverId, binding, use]));
        }
        return binding;
      });
      return { ...server, bindings };
    }),
  });

  return {
    ok: true,
    reach: {
      nonGrantDigest,
      grantUses,
      worker,
      admission,
      aep,
      subject,
      entry,
      ownThreadAudience,
      reachKey: canonicalJsonText(reachPayload),
      exposureDigest: `sha256:${sha256CanonicalJson(reachPayload)}`,
    },
  };
}

function checkBidirectionalThreadsAndReach(
  owner: SharingEvaluationOwner,
  workers: readonly EvaluatedWorkerReach[],
  disposedAudiences: readonly ThreadAudience[]
): SharingDenialReason | null {
  const first = workers[0]!;
  for (const current of workers.slice(1)) {
    if (!sameTurnSharingCredential(first.subject, current.subject)) {
      return 'person-or-credential-mismatch';
    }
    if (first.reachKey !== current.reachKey) {
      return 'live-reach-mismatch';
    }
  }
  // Bidirectional own-Thread access: every open Worker must currently have read AND write/work
  // access in every sibling's Thread.
  for (const actorWorker of workers) {
    const agent = { agentId: actorWorker.worker.agentId };
    for (const targetWorker of workers) {
      if (actorWorker.worker.threadId === targetWorker.worker.threadId) continue;
      const mayRead = mayUseThread(
        owner,
        actorWorker.entry,
        actorWorker.worker.workspaceId,
        targetWorker.ownThreadAudience,
        'thread.read',
        agent
      );
      const mayWrite = mayUseThread(
        owner,
        actorWorker.entry,
        actorWorker.worker.workspaceId,
        targetWorker.ownThreadAudience,
        'workspace.write',
        agent
      );
      if (!mayRead || !mayWrite) {
        return 'own-thread-access-mismatch';
      }
    }
    for (const disposedAudience of disposedAudiences) {
      if (
        !mayUseThread(
          owner,
          actorWorker.entry,
          actorWorker.worker.workspaceId,
          disposedAudience,
          'thread.read',
          agent
        )
      ) {
        return 'own-thread-access-mismatch';
      }
    }
  }
  return null;
}

async function loadSharedContext(input: {
  readonly owner: SharingEvaluationOwner;
  readonly workspaceId: string;
  readonly workers: readonly SharingWorkerContext[];
  readonly extraThreadIds: readonly string[];
}): Promise<SharedEvaluationContext | null> {
  const { owner, workspaceId, workers, extraThreadIds } = input;
  try {
    const history = workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER);
    const uniqueThreadIds = [...new Set([...workers.map((w) => w.threadId), ...extraThreadIds])];
    const wsTarget = await workspaceTarget(owner.dataRoot, workspaceId, { access: 'read' });
    const storageClient = getCoreStorageClient(owner.dataRoot);

    const settled = await Promise.allSettled([
      Promise.all(
        uniqueThreadIds.map(async (id) => [id, await getThreadAudience(history, id)] as const)
      ),
      listVaultGrantsOffMain(
        owner.dataRoot,
        { ownerScope: 'workspace', workspaceId },
        { status: 'active' }
      ),
      listVaultReferencesOffMain(owner.dataRoot, { ownerScope: 'workspace', workspaceId }),
      listVaultGrantsOffMain(owner.dataRoot, { ownerScope: 'server' }, { status: 'active' }),
      listVaultReferencesOffMain(owner.dataRoot, { ownerScope: 'server' }),
      readAdmittedPolicyDocumentOffMain(owner.dataRoot),
      readToolServersOffMain(owner.dataRoot, workspaceId, CORE_CALLER),
      Promise.all(
        workers.map(
          async (worker) =>
            [
              workerGoalKey(worker),
              (await storageClient.read(wsTarget, goalTaskOperations.ops.scope, {
                workspaceId,
                threadId: worker.threadId,
                turnId: worker.turnId,
                caller: CORE_CALLER,
              })) !== null,
            ] as const
        )
      ),
    ]);
    if (settled.some((entry) => entry.status === 'rejected')) {
      return null;
    }
    const [
      audiences,
      workspaceGrants,
      workspaceReferences,
      serverGrants,
      serverReferences,
      serverPolicy,
      liveToolCatalog,
      goalScopes,
    ] = [
      (settled[0] as PromiseFulfilledResult<readonly (readonly [string, ThreadAudience | null])[]>)
        .value,
      (settled[1] as PromiseFulfilledResult<readonly VaultGrantRecord[]>).value,
      (settled[2] as PromiseFulfilledResult<readonly VaultReferenceRecord[]>).value,
      (settled[3] as PromiseFulfilledResult<readonly VaultGrantRecord[]>).value,
      (settled[4] as PromiseFulfilledResult<readonly VaultReferenceRecord[]>).value,
      (settled[5] as PromiseFulfilledResult<PolicyDocumentV1>).value,
      (settled[6] as PromiseFulfilledResult<Awaited<ReturnType<typeof readToolServersOffMain>>>)
        .value,
      (settled[7] as PromiseFulfilledResult<readonly (readonly [string, boolean])[]>).value,
    ];

    // Only Workers of the same responsible person can share. Two grants on one item can name different consents.
    const person = responsibleUserIdForActor(workers[0]!.admission!.triggerActor) ?? null;
    const local = new Map(workspaceReferences.map((ref) => [ref.referenceId, ref]));
    const workspaceReferencesByGrantId = new Map<string, VaultReferenceRecord>();
    for (const grant of workspaceGrants) {
      const reference =
        grant.shareId || grant.referenceUserId
          ? await getGrantedReferenceOffMain(owner.dataRoot, grant, person)
          : local.get(grant.vaultReferenceId);
      if (reference) workspaceReferencesByGrantId.set(grant.grantId, reference);
    }
    const audiencesByThread = new Map<string, ThreadAudience>();
    for (const [id, audience] of audiences) {
      if (audience) audiencesByThread.set(id, audience);
    }
    return {
      audiencesByThread,
      workspaceGrants,
      workspaceReferencesByGrantId,
      serverGrants,
      serverReferencesById: new Map(serverReferences.map((ref) => [ref.referenceId, ref])),
      serverPolicy,
      liveToolServersById: new Map(liveToolCatalog.servers.map((server) => [server.id, server])),
      hasGoalTaskByWorkerKey: new Map(goalScopes),
    };
  } catch {
    return null;
  }
}

/**
 * Single shared evaluator used by both `evaluateSandboxSharingAdmission` and
 * `evaluateSharedSandboxCallParity` so admission and call-time parity cannot drift.
 */
async function evaluateWorkerSetParity(input: {
  readonly owner: SharingEvaluationOwner;
  readonly workspaceId: string;
  readonly workers: readonly SharingWorkerContext[];
  readonly disposedThreadIds: readonly string[];
  readonly nowMs: number;
}): Promise<
  | { readonly ok: true; readonly evaluated: readonly EvaluatedWorkerReach[] }
  | {
      readonly ok: false;
      readonly reason: SharingDenialReason;
      readonly firstSubject: TurnSharingSubject | null;
    }
> {
  const { owner, workspaceId, workers, disposedThreadIds, nowMs } = input;
  if (
    workers.length === 0 ||
    workers.some(
      (worker) =>
        worker.workspaceId !== workspaceId || !worker.admission || !worker.environmentPackage
    )
  ) {
    return { ok: false, reason: 'missing-required-fact', firstSubject: null };
  }

  const context = await loadSharedContext({
    owner,
    workspaceId,
    workers,
    extraThreadIds: disposedThreadIds,
  });
  if (!context) {
    return { ok: false, reason: 'missing-required-fact', firstSubject: null };
  }

  let policyFacts: WorkspaceMembershipQuerySelector;
  try {
    policyFacts = policyAuthorFacts(owner, workspaceId) as WorkspaceMembershipQuerySelector;
  } catch {
    return { ok: false, reason: 'missing-required-fact', firstSubject: null };
  }
  const workerSelectors = workers.map((worker) => selectorForSharingWorker(worker.admission!));
  const primaryActorKey = actorKeyOfSelector(workerSelectors[0]!);
  const mergedPrimarySelector = mergeMembershipSelectors(
    [policyFacts, ...workerSelectors],
    workspaceId,
    workerSelectors[0]!.actor
  );

  const evaluateInCurrentSnapshot = async (
    worker: SharingWorkerContext
  ): Promise<Awaited<ReturnType<typeof evaluateWorkerReachInSnapshot>>> => {
    let closed: Awaited<ReturnType<typeof closedThreadsOf>>;
    try {
      closed = await closedThreadsOf(
        owner,
        threadAccessEntryOf(worker, worker.admission!),
        [workspaceId],
        { agentId: worker.agentId }
      );
    } catch {
      return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
    }
    // Unreadable Workspace Policy restrictions must fail closed as a missing fact.
    if (closed?.workspaceIds.includes(workspaceId)) {
      return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
    }
    let workspacePolicy: PolicyDocumentV1 | null;
    try {
      workspacePolicy = workspaceResourcePolicy(owner, workspaceId);
    } catch {
      return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
    }
    if (!workspacePolicy) {
      return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
    }
    return evaluateWorkerReachInSnapshot({
      owner,
      worker,
      workspacePolicy,
      context,
      closedThreadIds: closed?.threadIds ?? [],
      nowMs,
    });
  };

  // Evaluate any worker whose initiating actor differs from workers[0] in its own authority
  // snapshot (Core's serving authority snapshot carries one presented actor at a time); the
  // common same-actor case uses a single snapshot.
  const evaluatedByIndex = new Map<
    number,
    Awaited<ReturnType<typeof evaluateWorkerReachInSnapshot>>
  >();
  for (let i = 1; i < workers.length; i += 1) {
    const worker = workers[i]!;
    const selector = workerSelectors[i]!;
    if (actorKeyOfSelector(selector) === primaryActorKey) continue;
    const perWorkerSelector = mergeMembershipSelectors(
      [selector, policyFacts],
      workspaceId,
      selector.actor
    );
    evaluatedByIndex.set(
      i,
      await withWorkerWorkspaceMembership({ dataRoot: owner.dataRoot }, perWorkerSelector, () =>
        evaluateInCurrentSnapshot(worker)
      )
    );
  }

  return withWorkerWorkspaceMembership(
    { dataRoot: owner.dataRoot },
    mergedPrimarySelector,
    async () => {
      const evaluated: EvaluatedWorkerReach[] = [];
      let firstSubject: TurnSharingSubject | null = null;
      for (let i = 0; i < workers.length; i += 1) {
        const worker = workers[i]!;
        const res = evaluatedByIndex.get(i) ?? (await evaluateInCurrentSnapshot(worker));
        if (!res.ok) {
          return {
            ok: false,
            reason: i > 0 && res.isAuthorityLoss ? 'resident-authority-invalid' : res.reason,
            firstSubject,
          };
        }
        if (i === 0) firstSubject = res.reach.subject;
        evaluated.push(res.reach);
      }

      const disposedAudiences: ThreadAudience[] = [];
      for (const disposedThreadId of disposedThreadIds) {
        const audience = context.audiencesByThread.get(disposedThreadId);
        if (!audience) {
          return { ok: false, reason: 'missing-required-fact', firstSubject };
        }
        disposedAudiences.push(audience);
      }

      const mismatch = checkBidirectionalThreadsAndReach(owner, evaluated, disposedAudiences);
      if (mismatch) {
        return { ok: false, reason: mismatch, firstSubject };
      }

      return { ok: true, evaluated };
    }
  );
}

/**
 * Computes the creator's exact v2 sharing group and exposure digest before `join-participant` on a
 * newly allocated Sandbox. Returns `null` when the creator is restricted-placement (e.g. Goal Task,
 * automation, harness login, runtime-file secret) or missing a required fact, in which case the
 * creator's Sandbox stays unshareable (`exposureVersion: '1'`).
 */
export async function evaluateCreatorSharingEnvelope(input: {
  readonly owner: SharingEvaluationOwner;
  readonly creator: SharingWorkerContext;
  readonly nowMs?: number | undefined;
}): Promise<{
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly initialExposure: IncarnationExposure;
  readonly exposureVersion: typeof SHARED_SANDBOX_EXPOSURE_VERSION;
  readonly subject: TurnSharingSubject;
} | null> {
  const result = await evaluateWorkerSetParity({
    owner: input.owner,
    workspaceId: input.creator.workspaceId,
    workers: [input.creator],
    disposedThreadIds: [],
    nowMs: input.nowMs ?? Date.now(),
  });
  if (!result.ok) return null;
  const reach = result.evaluated[0]!;
  return {
    sharingGroup: reach.subject.sharingGroupKey,
    exposureDigest: reach.exposureDigest,
    initialExposure: {
      exposureDigest: reach.exposureDigest,
      nonGrantDigest: reach.nonGrantDigest,
      grantUses: reach.grantUses,
    },
    exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
    subject: reach.subject,
  };
}

/**
 * Evaluates whether `candidate` may share an open Sandbox with its current `openResidents`
 * (and prior `disposedParticipants` of the same incarnation), re-checking every subject,
 * credential, Server/Workspace Policy, Goal Task, Model, Team Tool, Vault grant, and Thread right.
 *
 * Returns only `admit` or `separate-sandbox`: every doubt gives the candidate its
 * own Sandbox rather than refusing a permitted Turn.
 */
export async function evaluateSandboxSharingAdmission(input: {
  readonly owner: SharingEvaluationOwner;
  readonly candidate: SharingWorkerContext;
  readonly candidateManifest: SandboxStaticManifest;
  readonly sandbox: Pick<
    OpenExecutionSandboxSummary,
    | 'sandboxRuntimeId'
    | 'lifecycleState'
    | 'drainState'
    | 'wholeRetirementPinned'
    | 'tokenFenced'
    | 'recoveryRequired'
    | 'maxActiveTurns'
    | 'sandboxCompatibilityKey'
    | 'participants'
  >;
  readonly sandboxManifest: SandboxStaticManifest | null;
  readonly openResidents: readonly OpenSharingWorkerContext[];
  readonly nowMs?: number | undefined;
}): Promise<SandboxSharingAdmissionDecision> {
  const { owner, candidate, candidateManifest, sandbox, sandboxManifest, openResidents } = input;
  const nowMs = input.nowMs ?? Date.now();
  const separate = (
    reason: SharingDenialReason,
    subject: TurnSharingSubject | null = null
  ): SandboxSharingAdmissionDecision => ({
    decision: 'separate-sandbox',
    reason,
    subject,
  });

  if (sandbox.recoveryRequired) return separate('sandbox-recovery-required');
  if (
    sandbox.lifecycleState !== 'open' ||
    sandbox.drainState !== 'accepting' ||
    sandbox.wholeRetirementPinned
  ) {
    return separate('sandbox-not-accepting');
  }
  if (sandbox.tokenFenced) return separate('sandbox-token-fenced');

  const openParticipantRows = sandbox.participants.filter((p) => p.state !== 'disposed');
  if (
    !hasSandboxPlaceForJoin({
      sandboxMaxActiveTurns: sandbox.maxActiveTurns,
      configuredMaxActiveTurns: configuredMaxActiveTurnsFromRuntimeConfig(owner.runtimeConfig),
      occupiedPlaces: openParticipantRows.length,
    })
  ) {
    return separate('sandbox-capacity-full');
  }
  if (openParticipantRows.some((p) => p.threadId === candidate.threadId)) {
    return separate('sandbox-duplicate-thread');
  }
  const exposed = sandbox.participants.filter(
    (p) => p.state !== 'disposed' || !p.unusedReservation
  );
  if (
    exposed.some((p) => p.exposureVersion !== SHARED_SANDBOX_EXPOSURE_VERSION) ||
    !sandbox.sandboxCompatibilityKey.startsWith('compat-v2:')
  ) {
    return separate('sandbox-legacy-incompatible');
  }
  if (
    !sandboxManifest ||
    computeSandboxCompatibilityKeyV2(candidateManifest) !== sandbox.sandboxCompatibilityKey ||
    !sameSandboxStaticManifest(candidateManifest, sandboxManifest)
  ) {
    return separate('sandbox-static-manifest-mismatch');
  }
  if (!matchWorkersToStoredParticipants(openResidents, openParticipantRows)) {
    return separate('stored-participants-mismatch');
  }

  const disposedParticipants = exposed.filter((p) => p.state === 'disposed');

  const result = await evaluateWorkerSetParity({
    owner,
    workspaceId: candidate.workspaceId,
    workers: [candidate, ...openResidents],
    disposedThreadIds: disposedParticipants.map((p) => p.threadId),
    nowMs,
  });
  if (!result.ok) {
    return separate(result.reason, result.firstSubject);
  }
  const candidateReach = result.evaluated[0]!;
  if (disposedParticipants.length > 0) {
    if (exposed.some((p) => p.sharingGroup !== candidateReach.subject.sharingGroupKey)) {
      return separate('person-or-credential-mismatch', candidateReach.subject);
    }
    if (exposed.some((p) => p.exposureDigest !== candidateReach.exposureDigest)) {
      return separate('live-reach-mismatch', candidateReach.subject);
    }
  }
  return {
    decision: 'admit',
    sharingGroup: candidateReach.subject.sharingGroupKey,
    exposureDigest: candidateReach.exposureDigest,
    exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
    subject: candidateReach.subject,
  };
}

/**
 * Evaluates call-time sharing parity for a mediated Worker-token request (A-SBX-29, A-SBX-44).
 *
 * - Reads durable token-fence state AND stored open/disposed participants from `nanohost.sqlite`
 *   first (unless the caller passes an already-read `storedState` from the same request).
 * - Takes the zero-cost fast path ONLY when unfenced, `storedOpenParticipants.length <= 1`,
 *   `disposedParticipants.length === 0`, and `openWorkers` matches the stored open participant(s).
 * - Whenever `storedOpenParticipants.length > 1` or any participant has disposed on this Sandbox,
 *   runs the exact same `evaluateWorkerSetParity` evaluator used at join time (including disposed
 *   Thread audience and sharing-group parity through actual Sandbox end).
 */
export async function evaluateSharedSandboxCallParity(input: {
  readonly owner: SharingEvaluationOwner;
  readonly sandboxRuntimeId: string;
  readonly initialExposure?: IncarnationExposure | undefined;
  /** Optional already-read stored fence + participant state; if omitted, reads `nanohost.sqlite`. */
  readonly storedState?:
    | {
        readonly fenced: boolean;
        readonly recoveryRequired?: boolean | undefined;
        readonly openParticipants: readonly StoredOpenParticipantRef[];
        readonly disposedParticipants?: readonly StoredDisposedParticipantRef[] | undefined;
      }
    | undefined;
  readonly openWorkers: readonly OpenSharingWorkerContext[];
  readonly nowMs?: number | undefined;
}): Promise<SharedSandboxCallParityDecision> {
  const { owner, sandboxRuntimeId, openWorkers } = input;
  const nowMs = input.nowMs ?? Date.now();
  const refuseAndStop = (reason: SharingDenialReason): SharedSandboxCallParityDecision => ({
    allowed: false,
    fastPath: false,
    action: 'refuse-and-stop',
    reason,
    neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  });
  const refuseCallOnly = (
    reason: 'missing-required-fact' | 'stored-participants-mismatch'
  ): SharedSandboxCallParityDecision => ({
    allowed: false,
    fastPath: false,
    action: 'refuse-call-only',
    reason,
  });

  let stored: {
    readonly fenced: boolean;
    readonly recoveryRequired?: boolean | undefined;
    readonly openParticipants: readonly StoredOpenParticipantRef[];
    readonly disposedParticipants?: readonly StoredDisposedParticipantRef[] | undefined;
  };
  try {
    stored =
      input.storedState ?? (await readSandboxTokenFenceOffMain(owner.dataRoot, sandboxRuntimeId));
  } catch {
    // A transient storage read error (for example a busy database) is not a proven loss of rights:
    // refuse this single call without fencing or stopping the Sandbox.
    return refuseCallOnly('missing-required-fact');
  }
  if (stored.recoveryRequired) return refuseAndStop('sandbox-recovery-required');
  if (stored.fenced) return refuseAndStop('sandbox-token-fenced');

  if (!matchWorkersToStoredParticipants(openWorkers, stored.openParticipants)) {
    // A participant may have joined or ended between the in-memory view and storage read: refuse
    // this single call and let the next call ask again rather than stopping healthy siblings.
    return refuseCallOnly('stored-participants-mismatch');
  }

  const disposedParticipants = stored.disposedParticipants ?? [];
  if (stored.openParticipants.length === 0) {
    return { allowed: true, fastPath: disposedParticipants.length === 0 };
  }

  // Zero-cost fast path ONLY when the stored rows prove <= 1 unfenced open Worker AND zero
  // disposed participants (a disposed participant's exposure lives until actual Sandbox end).
  if (stored.openParticipants.length <= 1 && disposedParticipants.length === 0) {
    return { allowed: true, fastPath: true };
  }

  if (disposedParticipants.some((p) => p.exposureVersion !== SHARED_SANDBOX_EXPOSURE_VERSION)) {
    return refuseAndStop('sandbox-legacy-incompatible');
  }

  const workspaceId = stored.openParticipants[0]!.workspaceId;
  if (disposedParticipants.some((p) => p.workspaceId !== workspaceId)) {
    return refuseAndStop('own-thread-access-mismatch');
  }
  const result = await evaluateWorkerSetParity({
    owner,
    workspaceId,
    workers: openWorkers,
    disposedThreadIds: disposedParticipants.map((p) => p.threadId),
    nowMs,
  });
  if (!result.ok) {
    if (result.reason === 'missing-required-fact') {
      return refuseCallOnly('missing-required-fact');
    }
    return refuseAndStop(result.reason);
  }
  const live = result.evaluated[0]!;
  if (disposedParticipants.some((p) => p.sharingGroup !== live.subject.sharingGroupKey)) {
    return refuseAndStop('person-or-credential-mismatch');
  }
  const initial = input.initialExposure;
  const expected = initial?.exposureDigest ?? live.exposureDigest;
  if (disposedParticipants.some((p) => p.exposureDigest !== expected)) {
    return refuseAndStop('live-reach-mismatch');
  }
  if (
    initial &&
    live.exposureDigest !== expected &&
    (live.nonGrantDigest !== initial.nonGrantDigest ||
      [...live.grantUses].some((use) => !initial.grantUses.has(use)))
  ) {
    return refuseAndStop('live-reach-mismatch');
  }
  return { allowed: true, fastPath: false };
}
