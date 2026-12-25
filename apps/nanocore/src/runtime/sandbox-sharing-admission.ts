import type { AgentEnvironmentPackage, WorkerCredentialFileBinding } from '@openkit/config-schema';
import {
  canonicalJsonText,
  compareCodeUnits,
  type PolicyDocumentV1,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  isCurrentDeploymentAdministrator,
  readTokenFromAuthoritySnapshot,
} from '../auth/operation-authorizer.js';
import {
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  peopleBehindSchedulerAdmission,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import {
  type OpenExecutionSandboxSummary,
  readSandboxTokenFenceOffMain,
  type SandboxParticipantSummary,
} from '../storage/execution-turn-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import { listVaultGrantsOffMain, listVaultReferencesOffMain } from '../vault/vault-storage.js';
import type { ThreadAudience } from './history-operations.js';
import {
  closedThreadsOf,
  mayUseThread,
  policyAuthorFacts,
  type ThreadAccessEntry,
  workspaceResourcePolicy,
} from './thread-access.js';
import { getThreadAudience, workspaceHistory } from './work-history.js';
import type { WorkerStorageTarget } from './worker-storage-binding-records.js';

/** Exposure version written for S8 shared-Sandbox participants; legacy rows ('1') never share. */
export const SHARED_SANDBOX_EXPOSURE_VERSION = 's8-v1' as const;

/**
 * Plain-English Turn failure shown to an intact sibling when a shared Sandbox stops because
 * another Turn's access changed. Never names the other Thread or Agent.
 */
export const SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE =
  'The shared environment was stopped because access for another Turn in it changed. Start the work again.' as const;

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
        readonly sessionId: string | null;
        readonly serverAdminTokenId: string | null;
      };
  readonly sharingGroupKey: string;
  readonly workspaceRole: string;
  readonly isAdministrator: boolean;
}

/** Live facts for one Worker (joiner or resident) participating in sharing admission or call parity. */
export interface SharingWorkerContext {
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

/** Owner dependencies for live off-Main sharing and call-parity evaluation. */
export interface SharingEvaluationOwner {
  readonly dataRoot: string;
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

/** Closed reason vocabulary explaining why two Workers do not share or why call parity broke. */
export type SharingDenialReason =
  | 'sandbox-not-accepting'
  | 'sandbox-token-fenced'
  | 'sandbox-capacity-full'
  | 'sandbox-duplicate-thread'
  | 'sandbox-legacy-incompatible'
  | 'sandbox-static-manifest-mismatch'
  | 'restricted-placement'
  | 'candidate-authority-invalid'
  | 'resident-authority-invalid'
  | 'missing-required-fact'
  | 'person-or-credential-mismatch'
  | 'live-reach-mismatch'
  | 'own-thread-access-mismatch'
  | 'disposed-residual-exposure-denied';

/** Result of evaluating whether a Candidate Turn may join an existing open Sandbox. */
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
      readonly subject: TurnSharingSubject;
    }
  | {
      readonly decision: 'candidate-unauthorized';
      readonly reason: SharingDenialReason;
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
  return `s8v2:${sha256CanonicalJson(normalizeStaticManifest(manifest))}`;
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
 * loaded off-Main `withWorkerWorkspaceMembership` authority snapshot.
 *
 * Single `gh-908` swap point: when `turnDecisionSubject` lands in
 * `apps/nanocore/src/policy/worker-lineage-authorizer.ts`, replace only this function.
 */
export function resolveTurnSharingSubject(
  owner: { readonly dataRoot: string },
  admission: SchedulerAdmissionAuthorityRecord,
  agentId: string,
  nowMs = Date.now()
): TurnSharingSubject | null {
  const turnAuthority = currentSchedulerAdmissionWorkspaceAuthority(
    owner,
    admission,
    'turn.run',
    true
  );
  if (!turnAuthority) return null;
  const authority = currentSchedulerAdmissionWorkspaceAuthority(
    owner,
    admission,
    'runtime.launch',
    true
  );
  if (!authority) return null;
  const responsibleHumanId = responsibleUserIdForActor(admission.triggerActor);
  if (!responsibleHumanId) return null;
  const peopleBehind = [...new Set(peopleBehindSchedulerAdmission(owner, admission))].sort();
  if (peopleBehind.length === 0) return null;
  if (admission.credentialRef?.kind === 'token') {
    const token = readTokenFromAuthoritySnapshot(owner, admission.credentialRef.id);
    const expiresMs = token ? Date.parse(token.expiresAt) : Number.NaN;
    if (
      !token ||
      token.ownerUserId !== responsibleHumanId ||
      token.status !== 'active' ||
      token.revokedAt !== null ||
      token.runSubject !== null ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= nowMs
    ) {
      return null;
    }
    const sharingGroupKey = `s8-v1:tok:${sha256CanonicalJson({
      v: 1,
      kind: 'token',
      userId: responsibleHumanId,
      peopleBehind,
      tokenId: token.tokenId,
    })}`;
    return {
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
    };
  }
  if (admission.triggerActor.kind !== 'user') return null;
  if (admission.serverAdminTokenId !== null) {
    const adminToken = readTokenFromAuthoritySnapshot(owner, admission.serverAdminTokenId);
    const expiresMs = adminToken ? Date.parse(adminToken.expiresAt) : Number.NaN;
    if (
      !adminToken ||
      adminToken.ownerUserId !== responsibleHumanId ||
      adminToken.scope !== 'server-admin' ||
      adminToken.status !== 'active' ||
      adminToken.revokedAt !== null ||
      adminToken.runSubject !== null ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= nowMs
    ) {
      return null;
    }
  }
  const sessionId = admission.credentialRef?.kind === 'session' ? admission.credentialRef.id : null;
  const sharingGroupKey = `s8-v1:ses:${sha256CanonicalJson({
    v: 1,
    kind: 'session',
    userId: responsibleHumanId,
    peopleBehind,
    serverAdminTokenId: admission.serverAdminTokenId,
  })}`;
  return {
    responsibleHumanId,
    peopleBehind,
    agentId,
    credential: {
      kind: 'session',
      sessionId,
      serverAdminTokenId: admission.serverAdminTokenId,
    },
    sharingGroupKey,
    workspaceRole: authority,
    isAdministrator: isCurrentDeploymentAdministrator(owner, {
      kind: 'session',
      userId: responsibleHumanId,
      ...(sessionId ? { sessionId } : {}),
      ...(admission.serverAdminTokenId ? { adminTokenId: admission.serverAdminTokenId } : {}),
    }),
  };
}

/** Compares person, people behind the Token, and exact credential (same Token, or same User + admin Token session). */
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
  return false;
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
    requestId: worker.requestId ?? `s8-share:${worker.attemptId}`,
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
 * Projects every active, non-expired Workspace Policy statement that applies to `(person, agent,
 * thread, turn)`. Statements applying equally to all agents yield identical fingerprints; any
 * statement naming one specific Agent, Thread, or Turn produces a distinct fingerprint.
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
    if (
      'lifetime' in statement &&
      statement.lifetime.notAfter &&
      Date.parse(statement.lifetime.notAfter) <= nowMs
    ) {
      continue;
    }
    if (statement.kind === 'agent-principal') {
      if (statement.agentId === subject.agentId) {
        matched.push(`ap:${statement.id}:${sha256CanonicalJson(statement)}`);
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
    const subjects = statement.scope.subjects;
    const applies =
      subjects.length === 0 ||
      subjects.some(
        (entry) =>
          (entry.kind === 'human' && entry.id === subject.responsibleHumanId) ||
          (entry.kind === 'agent' && entry.id === subject.agentId) ||
          (entry.kind === 'process' &&
            entry.workspaceId === subject.workspaceId &&
            entry.threadId === subject.threadId &&
            entry.turnId === subject.turnId)
      );
    if (!applies) continue;
    matched.push(`${statement.kind}:${statement.id}:${sha256CanonicalJson(statement)}`);
  }
  return matched.sort();
}

interface EvaluatedWorkerReach {
  readonly worker: SharingWorkerContext;
  readonly admission: SchedulerAdmissionAuthorityRecord;
  readonly aep: AgentEnvironmentPackage;
  readonly subject: TurnSharingSubject;
  readonly entry: ThreadAccessEntry;
  readonly ownThreadAudience: ThreadAudience;
  readonly reachKey: string;
  readonly exposureDigest: string;
  readonly declaredGrantIds: readonly string[];
  readonly llmMode: AgentEnvironmentPackage['llm']['mode'];
  readonly allowedProviderIds: readonly string[];
}

function isRestrictedPlacement(aep: AgentEnvironmentPackage): boolean {
  if (aep.runtime.session?.reuse === 'never') return true;
  if (aep.llm.mode === 'harness') return true;
  return false;
}

function canonicalMcpServers(aep: AgentEnvironmentPackage) {
  return [...aep.supply.mcpServers]
    .map((server) => ({
      id: server.id,
      catalogDigest: server.catalogDigest,
      componentVersionDigest: server.componentVersionDigest,
      bindingRevision: server.bindingRevision,
      bindingScope: server.bindingScope,
      allowedTools: [...server.allowedTools].sort(),
    }))
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

function evaluateWorkerReachInSnapshot(input: {
  readonly owner: SharingEvaluationOwner;
  readonly worker: SharingWorkerContext;
  readonly policy: PolicyDocumentV1;
  readonly audiencesByThread: ReadonlyMap<string, ThreadAudience>;
  readonly activeGrants: readonly VaultGrantRecord[];
  readonly activeReferenceIds: ReadonlySet<string>;
  readonly closedThreadIds: readonly string[];
  readonly nowMs: number;
}):
  | { readonly ok: true; readonly reach: EvaluatedWorkerReach }
  | {
      readonly ok: false;
      readonly reason: SharingDenialReason;
      readonly isAuthorityLoss: boolean;
    } {
  const { owner, worker, policy, audiencesByThread, activeGrants, activeReferenceIds, nowMs } =
    input;
  if (!worker.admission || !worker.environmentPackage) {
    return { ok: false, reason: 'missing-required-fact', isAuthorityLoss: false };
  }
  const admission = worker.admission;
  const aep = worker.environmentPackage;
  const subject = resolveTurnSharingSubject(owner, admission, worker.agentId, nowMs);
  if (!subject) {
    return { ok: false, reason: 'candidate-authority-invalid', isAuthorityLoss: true };
  }
  const ownThreadAudience = audiencesByThread.get(worker.threadId);
  if (!ownThreadAudience) {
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

  // Verify every declared secret of this Worker is still currently authorized and unexpired.
  const declaredGrantIds: string[] = [];
  for (const decl of aep.credentials.declarations) {
    if (!mayUseVault) {
      return { ok: false, reason: 'candidate-authority-invalid', isAuthorityLoss: true };
    }
    const grant = activeGrants.find((g) => g.grantId === decl.vaultGrantId);
    if (
      !grant ||
      !activeReferenceIds.has(grant.vaultReferenceId) ||
      !isGrantUsableAt(
        grant,
        {
          agentId: worker.agentId,
          launchId: worker.launchId,
          injectionPath: decl.visibility,
          capabilityId: null,
        },
        nowMs
      )
    ) {
      return { ok: false, reason: 'candidate-authority-invalid', isAuthorityLoss: true };
    }
    declaredGrantIds.push(decl.vaultGrantId);
  }

  // Full live Vault grant reach available to this (person, agent) in the Workspace.
  const reachableVaultGrants = mayUseVault
    ? activeGrants
        .filter((grant) => {
          if (!activeReferenceIds.has(grant.vaultReferenceId)) return false;
          if (grant.targetLaunchId !== null && grant.targetLaunchId !== worker.launchId)
            return false;
          return grant.allowedInjectionPaths.some((injectionPath) =>
            isGrantUsableAt(
              grant,
              {
                agentId: worker.agentId,
                launchId: worker.launchId,
                injectionPath,
                capabilityId: null,
              },
              nowMs
            )
          );
        })
        .map((grant) => ({
          grantId: grant.grantId,
          vaultReferenceId: grant.vaultReferenceId,
          paths: [...grant.allowedInjectionPaths].sort(),
        }))
        .sort((a, b) => compareCodeUnits(a.grantId, b.grantId))
    : [];

  const effectivePolicyStatements = projectEffectivePolicyStatements(
    policy,
    {
      responsibleHumanId: subject.responsibleHumanId,
      agentId: worker.agentId,
      workspaceId: worker.workspaceId,
      threadId: worker.threadId,
      turnId: worker.turnId,
    },
    nowMs
  );

  // Compare everything reachable by the Worker's tokens and Sandbox, while leaving the Agent's
  // own default model/adapter choice out when live Policy permits both Agents equally.
  const reachPayload = {
    version: SHARED_SANDBOX_EXPOSURE_VERSION,
    workspaceRole: subject.workspaceRole,
    isAdministrator: subject.isAdministrator,
    mayNetwork,
    mayUseVault,
    closedThreadIds: [...input.closedThreadIds].sort(),
    effectivePolicyStatements,
    mcpServers: canonicalMcpServers(aep),
    llmMode: aep.llm.mode,
    sandboxPolicy: {
      filesystem: aep.policy.filesystem,
      network: aep.policy.network,
      process: aep.policy.process,
      secrets: aep.policy.secrets,
      artifacts: aep.policy.artifacts,
    },
    reachableVaultGrants,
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

  const reachKey = canonicalJsonText(reachPayload);
  return {
    ok: true,
    reach: {
      worker,
      admission,
      aep,
      subject,
      entry,
      ownThreadAudience,
      reachKey,
      exposureDigest: sha256CanonicalJson(reachPayload),
      declaredGrantIds: [...new Set(declaredGrantIds)].sort(),
      llmMode: aep.llm.mode,
      allowedProviderIds: Array.isArray(aep.policy.inference?.allowedProviderInstanceIds)
        ? (aep.policy.inference.allowedProviderInstanceIds as readonly string[]).slice().sort()
        : [],
    },
  };
}

function checkBidirectionalThreadsAndReach(
  owner: SharingEvaluationOwner,
  workers: readonly EvaluatedWorkerReach[],
  disposedAudiences: readonly ThreadAudience[],
  disposedResidualDeclarations: readonly {
    readonly vaultGrantId: string;
    readonly visibility: VaultGrantRecord['allowedInjectionPaths'][number];
  }[],
  activeGrants: readonly VaultGrantRecord[],
  activeReferenceIds: ReadonlySet<string>,
  nowMs: number
): SharingDenialReason | null {
  const first = workers[0]!;
  for (const current of workers.slice(1)) {
    if (!sameTurnSharingCredential(first.subject, current.subject)) {
      return 'person-or-credential-mismatch';
    }
    if (first.llmMode !== current.llmMode) {
      return 'live-reach-mismatch';
    }
    if (first.reachKey !== current.reachKey) {
      return 'live-reach-mismatch';
    }
  }
  // Bidirectional own-Thread access (416e6323 condition 3): every open Worker must currently
  // have read AND write/work access in every sibling's Thread.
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
    // Every open Worker must also retain read access to any disposed contributor's Thread on the shared Volume.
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
    // Every open Worker must remain eligible for any residual secret placed by a disposed participant.
    for (const residual of disposedResidualDeclarations) {
      const mayVault = mayUseThread(
        owner,
        actorWorker.entry,
        actorWorker.worker.workspaceId,
        actorWorker.ownThreadAudience,
        'vault.use',
        agent
      );
      const grant = activeGrants.find((g) => g.grantId === residual.vaultGrantId);
      if (
        !mayVault ||
        !grant ||
        !activeReferenceIds.has(grant.vaultReferenceId) ||
        !isGrantUsableAt(
          grant,
          {
            agentId: actorWorker.worker.agentId,
            launchId: actorWorker.worker.launchId,
            injectionPath: residual.visibility,
            capabilityId: null,
          },
          nowMs
        )
      ) {
        return 'disposed-residual-exposure-denied';
      }
    }
  }
  return null;
}

async function loadSharedContext(input: {
  readonly owner: SharingEvaluationOwner;
  readonly workspaceId: string;
  readonly threadIds: readonly string[];
}) {
  const { owner, workspaceId, threadIds } = input;
  const history = workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER);
  const uniqueThreadIds = [...new Set(threadIds)];
  const [audiences, activeGrants, references] = await Promise.all([
    Promise.all(
      uniqueThreadIds.map(async (id) => [id, await getThreadAudience(history, id)] as const)
    ),
    listVaultGrantsOffMain(
      owner.dataRoot,
      { ownerScope: 'workspace', workspaceId },
      { status: 'active' }
    ),
    listVaultReferencesOffMain(owner.dataRoot, { ownerScope: 'workspace', workspaceId }),
  ]);
  const audiencesByThread = new Map<string, ThreadAudience>();
  for (const [id, audience] of audiences) {
    if (audience) audiencesByThread.set(id, audience);
  }
  const activeReferenceIds = new Set(
    references.filter((ref) => ref.status === 'active').map((ref) => ref.referenceId)
  );
  return { audiencesByThread, activeGrants, activeReferenceIds };
}

/**
 * Evaluates whether `candidate` may share an open Sandbox with its current `openResidents`
 * (and prior `disposedParticipants` of the same incarnation), re-checking every subject,
 * credential, Policy, Vault grant, and Thread right live.
 *
 * Returns `separate-sandbox` whenever sharing does not hold while the candidate's own rights
 * remain valid so the candidate gets a fresh Sandbox instead of losing its Turn.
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
    | 'maxActiveTurns'
    | 'sandboxCompatibilityKey'
    | 'participants'
  >;
  readonly sandboxManifest: SandboxStaticManifest | null;
  readonly openResidents: readonly SharingWorkerContext[];
  readonly disposedResidualPackages?: readonly AgentEnvironmentPackage[] | undefined;
  readonly nowMs?: number | undefined;
}): Promise<SandboxSharingAdmissionDecision> {
  const { owner, candidate, candidateManifest, sandbox, sandboxManifest, openResidents } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (!candidate.admission || !candidate.environmentPackage) {
    return { decision: 'candidate-unauthorized', reason: 'missing-required-fact' };
  }

  const policyFacts = policyAuthorFacts(
    owner,
    candidate.workspaceId
  ) as WorkspaceMembershipQuerySelector;
  const candidateSelector = selectorForSharingWorker(candidate.admission);
  const candidateActorKey = actorKeyOfSelector(candidateSelector);
  const residentSelectors = openResidents.map((resident) =>
    resident.admission ? selectorForSharingWorker(resident.admission) : null
  );
  const allSelectors: WorkspaceMembershipQuerySelector[] = [
    candidateSelector,
    policyFacts,
    ...residentSelectors.filter((s): s is WorkspaceMembershipQuerySelector => s !== null),
  ];
  const mergedCandidateSelector = mergeMembershipSelectors(
    allSelectors,
    candidate.workspaceId,
    candidateSelector.actor
  );

  const disposedParticipants: readonly SandboxParticipantSummary[] = sandbox.participants.filter(
    (p) => p.state === 'disposed'
  );
  const allThreadIds = [
    candidate.threadId,
    ...openResidents.map((r) => r.threadId),
    ...disposedParticipants.map((p) => p.threadId),
  ];
  const { audiencesByThread, activeGrants, activeReferenceIds } = await loadSharedContext({
    owner,
    workspaceId: candidate.workspaceId,
    threadIds: allThreadIds,
  });

  // Evaluate Candidate first in its own authority snapshot (which also holds shared policy & user
  // facts). Any resident whose initiating actor differs (e.g., a second active Session of the same
  // person, or a different Token/Session kind) is evaluated in its own snapshot because Core's
  // serving authority snapshot carries one presented actor at a time.
  const evaluatedResidentsByIndex = new Map<
    number,
    ReturnType<typeof evaluateWorkerReachInSnapshot>
  >();
  for (let i = 0; i < openResidents.length; i++) {
    const resident = openResidents[i]!;
    const residentSelector = residentSelectors[i];
    if (!resident.admission || !resident.environmentPackage || !residentSelector) continue;
    if (actorKeyOfSelector(residentSelector) === candidateActorKey) continue;
    const perResidentSelector = mergeMembershipSelectors(
      [residentSelector, policyFacts],
      candidate.workspaceId,
      residentSelector.actor
    );
    const resEval = await withWorkerWorkspaceMembership(
      { dataRoot: owner.dataRoot },
      perResidentSelector,
      async () => {
        const policy = workspaceResourcePolicy(owner, candidate.workspaceId);
        if (!policy) {
          return {
            ok: false as const,
            reason: 'missing-required-fact' as const,
            isAuthorityLoss: false,
          };
        }
        const residentClosed = await closedThreadsOf(
          owner,
          threadAccessEntryOf(resident, resident.admission!),
          [resident.workspaceId],
          { agentId: resident.agentId }
        );
        return evaluateWorkerReachInSnapshot({
          owner,
          worker: resident,
          policy,
          audiencesByThread,
          activeGrants,
          activeReferenceIds,
          closedThreadIds: residentClosed?.threadIds ?? [],
          nowMs,
        });
      }
    );
    evaluatedResidentsByIndex.set(i, resEval);
  }

  return withWorkerWorkspaceMembership(
    { dataRoot: owner.dataRoot },
    mergedCandidateSelector,
    async () => {
      const policy = workspaceResourcePolicy(owner, candidate.workspaceId);
      if (!policy) {
        return { decision: 'candidate-unauthorized', reason: 'missing-required-fact' };
      }

      const candidateClosed = await closedThreadsOf(
        owner,
        threadAccessEntryOf(candidate, candidate.admission!),
        [candidate.workspaceId],
        { agentId: candidate.agentId }
      );
      const candidateEval = evaluateWorkerReachInSnapshot({
        owner,
        worker: candidate,
        policy,
        audiencesByThread,
        activeGrants,
        activeReferenceIds,
        closedThreadIds: candidateClosed?.threadIds ?? [],
        nowMs,
      });
      if (!candidateEval.ok) {
        return { decision: 'candidate-unauthorized', reason: candidateEval.reason };
      }
      const candidateReach = candidateEval.reach;

      // Candidate's own rights are valid; any remaining mismatch gives Candidate its own Sandbox.
      if (isRestrictedPlacement(candidateReach.aep)) {
        return {
          decision: 'separate-sandbox',
          reason: 'restricted-placement',
          subject: candidateReach.subject,
        };
      }
      if (
        sandbox.lifecycleState !== 'open' ||
        sandbox.drainState !== 'accepting' ||
        sandbox.wholeRetirementPinned
      ) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-not-accepting',
          subject: candidateReach.subject,
        };
      }
      if (sandbox.tokenFenced) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-token-fenced',
          subject: candidateReach.subject,
        };
      }
      const openParticipantRows = sandbox.participants.filter((p) => p.state !== 'disposed');
      if (openParticipantRows.length >= sandbox.maxActiveTurns) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-capacity-full',
          subject: candidateReach.subject,
        };
      }
      if (openParticipantRows.some((p) => p.threadId === candidate.threadId)) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-duplicate-thread',
          subject: candidateReach.subject,
        };
      }
      if (
        sandbox.participants.some((p) => p.exposureVersion !== SHARED_SANDBOX_EXPOSURE_VERSION) ||
        !sandbox.sandboxCompatibilityKey.startsWith('s8v2:')
      ) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-legacy-incompatible',
          subject: candidateReach.subject,
        };
      }
      if (
        !sandboxManifest ||
        computeSandboxCompatibilityKeyV2(candidateManifest) !== sandbox.sandboxCompatibilityKey ||
        !sameSandboxStaticManifest(candidateManifest, sandboxManifest)
      ) {
        return {
          decision: 'separate-sandbox',
          reason: 'sandbox-static-manifest-mismatch',
          subject: candidateReach.subject,
        };
      }
      if (openResidents.length !== openParticipantRows.length) {
        return {
          decision: 'separate-sandbox',
          reason: 'missing-required-fact',
          subject: candidateReach.subject,
        };
      }

      const evaluatedResidents: EvaluatedWorkerReach[] = [];
      for (let i = 0; i < openResidents.length; i++) {
        const resident = openResidents[i]!;
        if (!resident.admission || !resident.environmentPackage) {
          return {
            decision: 'separate-sandbox',
            reason: 'missing-required-fact',
            subject: candidateReach.subject,
          };
        }
        if (isRestrictedPlacement(resident.environmentPackage)) {
          return {
            decision: 'separate-sandbox',
            reason: 'restricted-placement',
            subject: candidateReach.subject,
          };
        }
        let residentEval = evaluatedResidentsByIndex.get(i);
        if (!residentEval) {
          const residentClosed = await closedThreadsOf(
            owner,
            threadAccessEntryOf(resident, resident.admission),
            [resident.workspaceId],
            { agentId: resident.agentId }
          );
          residentEval = evaluateWorkerReachInSnapshot({
            owner,
            worker: resident,
            policy,
            audiencesByThread,
            activeGrants,
            activeReferenceIds,
            closedThreadIds: residentClosed?.threadIds ?? [],
            nowMs,
          });
        }
        if (!residentEval.ok) {
          return {
            decision: 'separate-sandbox',
            reason: residentEval.isAuthorityLoss
              ? 'resident-authority-invalid'
              : residentEval.reason,
            subject: candidateReach.subject,
          };
        }
        evaluatedResidents.push(residentEval.reach);
      }

      const disposedAudiences: ThreadAudience[] = [];
      for (const disposed of disposedParticipants) {
        const audience = audiencesByThread.get(disposed.threadId);
        if (!audience) {
          return {
            decision: 'separate-sandbox',
            reason: 'missing-required-fact',
            subject: candidateReach.subject,
          };
        }
        disposedAudiences.push(audience);
      }
      const disposedResidualDeclarations = (input.disposedResidualPackages ?? []).flatMap((pkg) =>
        pkg.credentials.declarations.map((decl) => ({
          vaultGrantId: decl.vaultGrantId,
          visibility: decl.visibility,
        }))
      );

      const mismatch = checkBidirectionalThreadsAndReach(
        owner,
        [candidateReach, ...evaluatedResidents],
        disposedAudiences,
        disposedResidualDeclarations,
        activeGrants,
        activeReferenceIds,
        nowMs
      );
      if (mismatch) {
        return {
          decision: 'separate-sandbox',
          reason: mismatch,
          subject: candidateReach.subject,
        };
      }

      return {
        decision: 'admit',
        sharingGroup: candidateReach.subject.sharingGroupKey,
        exposureDigest: candidateReach.exposureDigest,
        exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
        subject: candidateReach.subject,
      };
    }
  );
}

/**
 * Evaluates call-time sharing parity for a mediated Worker-token request (416e6323 Q2).
 *
 * - Always checks durable stored token-fence state first (`sbx-fence:` / `sbx-drain:`), so once
 *   parity has failed for a Sandbox, every Worker token stays refused until stop proof — even
 *   after a sibling closes leaving `<= 1` open Worker and even across Core restarts.
 * - Takes the zero-cost fast path when unfenced and `openWorkers.length <= 1`.
 * - When `openWorkers.length > 1`, re-evaluates live person/credential, live reach (including
 *   silent clock expiries with no DB write), and bidirectional own-Thread access.
 */
export async function evaluateSharedSandboxCallParity(input: {
  readonly owner: SharingEvaluationOwner;
  readonly sandboxRuntimeId: string;
  /** Optional already-checked stored fence state; if omitted, reads `nanohost.sqlite` directly. */
  readonly tokenFenced?: boolean | undefined;
  readonly openWorkers: readonly SharingWorkerContext[];
  readonly nowMs?: number | undefined;
}): Promise<SharedSandboxCallParityDecision> {
  const { owner, sandboxRuntimeId, openWorkers } = input;
  const nowMs = input.nowMs ?? Date.now();

  const fenced =
    input.tokenFenced ??
    (await readSandboxTokenFenceOffMain(owner.dataRoot, sandboxRuntimeId)).fenced;
  if (fenced) {
    return {
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'sandbox-token-fenced',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    };
  }

  // Zero-cost fast path for a Sandbox with a single unfenced Worker.
  if (openWorkers.length <= 1) {
    return { allowed: true, fastPath: true };
  }

  const workspaceId = openWorkers[0]!.workspaceId;
  if (
    openWorkers.some(
      (worker) =>
        worker.workspaceId !== workspaceId || !worker.admission || !worker.environmentPackage
    )
  ) {
    return {
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'missing-required-fact',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    };
  }

  const policyFacts = policyAuthorFacts(owner, workspaceId) as WorkspaceMembershipQuerySelector;
  const workerSelectors = openWorkers.map((worker) => selectorForSharingWorker(worker.admission!));
  const primaryActorKey = actorKeyOfSelector(workerSelectors[0]!);
  const mergedPrimarySelector = mergeMembershipSelectors(
    [policyFacts, ...workerSelectors],
    workspaceId,
    workerSelectors[0]!.actor
  );
  const { audiencesByThread, activeGrants, activeReferenceIds } = await loadSharedContext({
    owner,
    workspaceId,
    threadIds: openWorkers.map((w) => w.threadId),
  });

  // Evaluate any worker whose initiating actor differs from worker[0] in its own snapshot
  // (e.g., two different Sessions of the same User); the common same-actor case uses 1 snapshot.
  const evaluatedByIndex = new Map<number, ReturnType<typeof evaluateWorkerReachInSnapshot>>();
  for (let i = 1; i < openWorkers.length; i++) {
    const worker = openWorkers[i]!;
    const selector = workerSelectors[i]!;
    if (actorKeyOfSelector(selector) === primaryActorKey) continue;
    const perWorkerSelector = mergeMembershipSelectors(
      [selector, policyFacts],
      workspaceId,
      selector.actor
    );
    const res = await withWorkerWorkspaceMembership(
      { dataRoot: owner.dataRoot },
      perWorkerSelector,
      async () => {
        const policy = workspaceResourcePolicy(owner, workspaceId);
        if (!policy) {
          return {
            ok: false as const,
            reason: 'missing-required-fact' as const,
            isAuthorityLoss: false,
          };
        }
        const closed = await closedThreadsOf(
          owner,
          threadAccessEntryOf(worker, worker.admission!),
          [workspaceId],
          { agentId: worker.agentId }
        );
        return evaluateWorkerReachInSnapshot({
          owner,
          worker,
          policy,
          audiencesByThread,
          activeGrants,
          activeReferenceIds,
          closedThreadIds: closed?.threadIds ?? [],
          nowMs,
        });
      }
    );
    evaluatedByIndex.set(i, res);
  }

  return withWorkerWorkspaceMembership(
    { dataRoot: owner.dataRoot },
    mergedPrimarySelector,
    async () => {
      const policy = workspaceResourcePolicy(owner, workspaceId);
      if (!policy) {
        return {
          allowed: false,
          fastPath: false,
          action: 'refuse-and-stop',
          reason: 'missing-required-fact',
          neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
        };
      }

      const evaluated: EvaluatedWorkerReach[] = [];
      for (let i = 0; i < openWorkers.length; i++) {
        const worker = openWorkers[i]!;
        let res = evaluatedByIndex.get(i);
        if (!res) {
          const closed = await closedThreadsOf(
            owner,
            threadAccessEntryOf(worker, worker.admission!),
            [workspaceId],
            { agentId: worker.agentId }
          );
          res = evaluateWorkerReachInSnapshot({
            owner,
            worker,
            policy,
            audiencesByThread,
            activeGrants,
            activeReferenceIds,
            closedThreadIds: closed?.threadIds ?? [],
            nowMs,
          });
        }
        if (!res.ok) {
          return {
            allowed: false,
            fastPath: false,
            action: 'refuse-and-stop',
            reason: res.isAuthorityLoss ? 'resident-authority-invalid' : res.reason,
            neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
          };
        }
        evaluated.push(res.reach);
      }

      const mismatch = checkBidirectionalThreadsAndReach(
        owner,
        evaluated,
        [],
        [],
        activeGrants,
        activeReferenceIds,
        nowMs
      );
      if (mismatch) {
        return {
          allowed: false,
          fastPath: false,
          action: 'refuse-and-stop',
          reason: mismatch,
          neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
        };
      }

      return { allowed: true, fastPath: false };
    }
  );
}
