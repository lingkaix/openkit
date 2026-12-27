import {
  grantValueDisclosure,
  handsOutSecretValue,
  type VaultGrantRequestTerms,
  VaultGrantRequestTermsSchema,
  type VaultGrantRequestView,
} from '@openkit/app-api-schemas';
import { type AgentEnvironmentPackage, resolveWorkspaceMcpServer } from '@openkit/config-schema';
import {
  AccessTokenIdSchema,
  type ActorRef,
  allocateEntityId,
  canonicalJsonText,
  isSealedTurnTerminal,
  LaunchIdSchema,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { readToolServersOffMain } from '../catalog/supply-storage.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { runApprovedCommand } from '../history/approved-commands.js';
import {
  createGate,
  type GateReadCaller,
  getGate,
  listGates,
  type PendingRequestRecord,
  preflightPendingRequest,
} from '../history/gate.js';
import { PendingRequestCommandError } from '../history/pending-request-error.js';
import { policyAuthorFacts } from '../history/thread-access.js';
import {
  getActiveTurn,
  getThread,
  getThreadAudience,
  getTurnMetadata,
  workspaceHistory,
} from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import {
  type AdmittedOperationContext,
  type OperationImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type AuthorityDataRoot,
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
  requireCurrentDeploymentAdmin,
} from '../policy/operation-authorizer.js';
import { evaluatePolicyKernel, readThreadPolicyFacts } from '../policy/policy-port.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from '../runtime/aep-snapshot-store.js';
import { findAdmissionOfWorkerRequestOffMain } from '../runtime/execution-turn-storage-ops.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  normalizeExactOrigin,
  originOfEndpoint,
  VaultGrantLimitError,
  validateGrantFieldAndDestination,
} from './destination.js';
import { isServerMcpReference } from './server-mcp-authority.js';
import { isUsableSecret } from './usable-secret.js';
import { type VaultReferenceRecord, vaultReferenceWorkersMayHold } from './vault-native-codecs.js';
import {
  createVaultGrantOffMain,
  findVaultGrantOffMain,
  findVaultReferenceOffMain,
  getVaultGrantOffMain,
  listVaultSharesOffMain,
  readIssuedGrantIdOffMain,
} from './vault-storage.js';
import type { VaultUnlockState } from './vault-unlock-state.js';

/** Uses only the existing request, grant, material and current authorization owners. */
type Dependencies = {
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly dataRoot?: string | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
  readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'> | undefined;
};

/** Existing Policy owner surrounds the claim/effect with one actual final decision off Main. */
export type GovernReviewedGrantIssue = <T>(
  input: {
    workspaceId: string;
    requestId: string;
    threadId: string;
    turnId: string;
    requesterId: string;
    decidingActorId: string;
  },
  context: AdmittedOperationContext,
  currentReference: () => Promise<VaultReferenceRecord>,
  effect: (decisionId: string, beforeSubmit: () => Promise<void>) => Promise<T>
) => Promise<T>;

/** The grant scope describes its destination; only trusted reference metadata identifies personal consent. */
function personalLoginReference(
  reference: VaultReferenceRecord | null,
  terms: VaultGrantRequestTerms
): reference is VaultReferenceRecord & { userId: string } {
  return !!(
    reference?.login?.provider === 'codex' &&
    reference.ownerScope === 'user' &&
    reference.userId &&
    reference.workspaceId === null &&
    terms.ownerScope === 'workspace' &&
    terms.lifetime === 'workspace' &&
    terms.injectionPath === 'runtime-token' &&
    !terms.mcpSource
  );
}

const ActorSchema = z
  .object({
    userId: UserIdSchema,
    kind: z.enum(['local', 'session', 'token']),
    sessionId: z.string().min(1).optional(),
    tokenId: AccessTokenIdSchema.optional(),
    tokenScope: OpenKitAccessTokenScopeSchema.optional(),
    tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
    adminTokenId: AccessTokenIdSchema.optional(),
  })
  .strict();

const OriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('public'), actor: ActorSchema }).strict(),
  z
    .object({
      kind: z.literal('worker'),
      actor: z
        .object({
          kind: z.enum(['user', 'agent', 'system']),
          id: z.string(),
          responsibleUserId: UserIdSchema.nullable().optional(),
        })
        .strict()
        .superRefine((actor, ctx) => {
          if (actor.kind === 'user' && !UserIdSchema.safeParse(actor.id).success)
            ctx.addIssue({
              code: 'custom',
              path: ['id'],
              message: 'Canonical User identity is required.',
            });
        }),
      lineage: z
        .object({
          workspaceId: WorkspaceIdSchema,
          threadId: ThreadIdSchema,
          turnId: TurnIdSchema,
          launchId: LaunchIdSchema,
          packageSnapshotId: z.string(),
        })
        .strict(),
    })
    .strict(),
]);

const IntentSchema = z
  .object({
    operation: z.literal('vault.grant-issue'),
    terms: VaultGrantRequestTermsSchema,
    origin: OriginSchema,
  })
  .strict();

function resolveDataRoot(dependencies: Pick<Dependencies, 'coreDb' | 'dataRoot'>): string {
  const root = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  if (!root) {
    throw new PendingRequestCommandError(
      'vault_storage_unavailable',
      'Vault storage is unavailable.',
      503
    );
  }
  return root;
}

/** Selects only this effect owner; unrelated command intents keep their existing owner. */
export function isVaultGrantRequest(record: PendingRequestRecord): boolean {
  return (
    record.kind === 'approval' &&
    record.serverId === null &&
    record.governedIntent?.operation === 'vault.grant-issue'
  );
}

/** Captured session administration cannot silently switch to a replacement administrator Token. */
function administrator(owner: AuthorityDataRoot, actor: Actor): void {
  let authority: ReturnType<typeof requireCurrentDeploymentAdmin>;
  try {
    authority = requireCurrentDeploymentAdmin(owner, actor);
  } catch (cause) {
    throw new PendingRequestCommandError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403,
      { cause }
    );
  }
  if (actor.kind === 'session' && authority.tokenId !== actor.adminTokenId)
    throw new PendingRequestCommandError(
      'deployment_admin_required',
      'The deciding administrator credential is no longer current.',
      403
    );
}

/** Validates supported terms and exact active material metadata without resolving any secret. */
async function validateCurrentReference(
  dependencies: Pick<Dependencies, 'vaultUnlockState' | 'dataRoot' | 'coreDb'>,
  responsibleUserId: string,
  workspaceId: string,
  terms: VaultGrantRequestTerms,
  reference: VaultReferenceRecord | null,
  options?: {
    readonly missingDestinationHintEndpoint?: string | undefined;
    readonly missingDestinationStatus?: 400 | 409 | undefined;
  }
): Promise<VaultReferenceRecord> {
  const backend = dependencies.vaultUnlockState?.backend();
  if (!backend)
    throw new PendingRequestCommandError(
      'vault_storage_unavailable',
      'Vault storage is unavailable.',
      503
    );
  if (backend.health().state !== 'available')
    throw new PendingRequestCommandError(
      'vault_backend_not_available',
      'Vault backend is not available.',
      423
    );
  if (terms.expiresAt && Date.parse(terms.expiresAt) <= Date.now())
    throw new PendingRequestCommandError(
      'vault_request_stale',
      'The requested expiry is no longer in the future.',
      409
    );
  const validateLimits = (ref: VaultReferenceRecord): VaultReferenceRecord => {
    try {
      validateGrantFieldAndDestination({
        reference: ref,
        injectionPath: terms.injectionPath,
        field: terms.field,
        destination: terms.destination,
        missingDestinationHintEndpoint: options?.missingDestinationHintEndpoint,
        missingDestinationStatus: options?.missingDestinationStatus,
      });
    } catch (error) {
      if (error instanceof VaultGrantLimitError) {
        throw new PendingRequestCommandError(error.code, error.message, error.status, {
          cause: error,
        });
      }
      throw error;
    }
    return ref;
  };
  if (reference?.ownerScope === 'user' && reference.userId) {
    const share =
      terms.ownerScope === 'workspace' && terms.shareId
        ? (
            await listVaultSharesOffMain(
              resolveDataRoot(dependencies),
              reference.userId,
              workspaceId
            )
          ).find(
            (s) =>
              s.shareId === terms.shareId &&
              s.referenceId === reference.referenceId &&
              s.status === 'active'
          )
        : undefined;
    if (
      !share ||
      (share.audience === 'own-work' && responsibleUserId !== reference.userId) ||
      (!reference.login &&
        ['runtime-file', 'runtime-env', 'runtime-token'].includes(terms.injectionPath) &&
        (!share.workersMayHold || !vaultReferenceWorkersMayHold(reference))) ||
      (reference.login && !personalLoginReference(reference, terms)) ||
      reference.login?.quarantined
    )
      throw new PendingRequestCommandError(
        'vault_request_stale',
        'The requested consent is unavailable.',
        409
      );
    if (!(await isUsableSecret(backend, reference)))
      throw new PendingRequestCommandError(
        'vault_reference_not_active',
        'Current personal Vault material is unavailable.',
        409
      );
    if (terms.injectionPath === 'runtime-env' && reference.secretKind !== 'github-token')
      throw new PendingRequestCommandError(
        'invalid_request',
        'Runtime environment grants require a GitHub token reference.',
        400
      );
    return validateLimits(reference);
  }
  if (terms.shareId)
    throw new PendingRequestCommandError(
      'vault_request_stale',
      'The requested consent is unavailable.',
      409
    );
  if (terms.ownerScope === 'server') {
    if (!isServerMcpReference(reference) || !(await isUsableSecret(backend, reference)))
      throw new PendingRequestCommandError(
        'vault_reference_not_active',
        'Current shared-MCP material authority is unavailable.',
        409
      );
    return validateLimits(reference);
  }
  if (
    !reference ||
    reference.status !== 'active' ||
    reference.ownerScope !== 'workspace' ||
    reference.workspaceId !== workspaceId ||
    reference.userId !== null
  )
    throw new PendingRequestCommandError(
      'vault_reference_not_active',
      'Current Workspace material authority is unavailable.',
      409
    );
  if (!(await isUsableSecret(backend, reference)))
    throw new PendingRequestCommandError(
      'vault_recovery_required',
      'Vault storage requires inspection.',
      409
    );
  if (terms.injectionPath === 'runtime-env' && reference.secretKind !== 'github-token')
    throw new PendingRequestCommandError(
      'invalid_request',
      'Runtime environment grants require a GitHub token reference.',
      400
    );
  return validateLimits(reference);
}

async function currentReferenceOffMain(
  dependencies: Pick<Dependencies, 'coreDb' | 'dataRoot' | 'vaultUnlockState'>,
  responsibleUserId: string,
  workspaceId: string,
  terms: VaultGrantRequestTerms
): Promise<VaultReferenceRecord> {
  const dataRoot = resolveDataRoot(dependencies);
  const reference = await findVaultReferenceOffMain(dataRoot, terms.referenceId);
  return validateCurrentReference(dependencies, responsibleUserId, workspaceId, terms, reference);
}

type WorkerOrigin = Extract<z.infer<typeof OriginSchema>, { kind: 'worker' }>;

/** The package of the Worker that asked, or null when Core has no such Worker. It may have ended. */
async function readRequestingPackage(
  dataRoot: string,
  { actor, lineage }: WorkerOrigin
): Promise<AgentEnvironmentPackage | null> {
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId } = lineage;
  const { dbPath } = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const kept = await findAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId, databasePath: dbPath },
    { launchId, snapshotId: packageSnapshotId }
  );
  const isItsOwn =
    kept?.threadId === threadId &&
    kept.turnId === turnId &&
    kept.launchId === launchId &&
    canonicalJsonText(kept.snapshot.scope.triggerActor) === canonicalJsonText(actor);
  return isItsOwn ? kept.snapshot : null;
}

/** Validates request target selection off Main without opening synchronous Workspace SQLite. */
async function assertRequestSelectionOffMain(
  dependencies: Pick<Dependencies, 'coreDb' | 'dataRoot'>,
  workspaceId: string,
  terms: VaultGrantRequestTerms,
  origin: z.infer<typeof OriginSchema>,
  reference: VaultReferenceRecord | null
): Promise<void> {
  const dataRoot = resolveDataRoot(dependencies);
  const owner: AuthorityDataRoot = { dataRoot };
  const denied = () =>
    new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'Credential request target is unavailable.',
      403
    );
  if (origin.kind === 'public') {
    if (terms.ownerScope === 'server') administrator(owner, origin.actor as Actor);
    else if (
      !authorizeWorkspace(owner, origin.actor as Actor, workspaceId, {
        policyOperation: 'vault.read',
        mutating: false,
      })
    )
      throw denied();
    return;
  }
  // A Worker can ask only for what its own package names, or for the Login of its own person.
  const environment = await readRequestingPackage(dataRoot, origin);
  if (!environment) throw denied();
  if (personalLoginReference(reference, terms)) {
    if (reference.userId !== responsibleUserIdForActor(origin.actor as ActorRef)) throw denied();
    return;
  }
  const { mcpSource } = terms;
  if (mcpSource) {
    const { serverId, slot } = mcpSource;
    const supplied = environment.supply.mcpServers.find(({ id }) => id === serverId);
    const catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER);
    const listed = catalog.servers.find(({ id }) => id === serverId);
    // A disabled server is a refusal. Resolving it throws, and that throw is not a refusal.
    if (!supplied || !listed?.enabled) throw denied();
    const current = resolveWorkspaceMcpServer({ catalog, serverId });
    if (
      !current.enabled ||
      current.catalogDigest !== supplied.catalogDigest ||
      (current.scope ?? 'workspace') !== terms.ownerScope ||
      terms.injectionPath !== 'gateway-only'
    )
      throw denied();
    const binding = current.credentialBindings.find((entry) => entry.slot === slot);
    const grant = binding ? await findVaultGrantOffMain(dataRoot, binding.vaultGrantId) : null;
    if (
      !grant ||
      grant.vaultReferenceId !== terms.referenceId ||
      grant.ownerScope !== terms.ownerScope ||
      grant.workspaceId !== (terms.ownerScope === 'workspace' ? workspaceId : null)
    )
      throw denied();
    if (
      terms.destination !== undefined &&
      current.transport.kind === 'http' &&
      normalizeExactOrigin(terms.destination) !== originOfEndpoint(current.transport.endpoint)
    ) {
      throw denied();
    }
    return;
  }
  if (
    terms.ownerScope !== 'workspace' ||
    !environment.vault.references.some(
      ({ id, kind }) => id === terms.referenceId && kind === 'secret-ref'
    )
  )
    throw denied();
}

/** Current personal consent is distinct from destination admission; old issuers remain administrative. */
function reviewerAuthority(
  owner: AuthorityDataRoot,
  record: PendingRequestRecord,
  actor: Actor
): void {
  const denied = (message: string) =>
    new PendingRequestCommandError(WORKSPACE_ACCESS_DENIED.code, message, 403);
  const intent = IntentSchema.parse(record.governedIntent);
  if (intent.terms.ownerScope === 'server') administrator(owner, actor);
  if (
    !authorizeWorkspace(owner, actor, record.workspaceId, {
      policyOperation: 'vault.admin',
      mutating: true,
    })
  )
    throw denied('Workspace access denied.');
}

/**
 * Asynchronous off-Main reviewer and requester command-intent check for `approval.respond`.
 * Performs zero synchronous SQLite reads on Main; decides strictly from off-Main Vault, History,
 * and Core/Workspace authority snapshot reads.
 */
export async function checkVaultGrantCommandIntentAsync(
  dependencies: Dependencies,
  record: PendingRequestRecord,
  actor: Actor
): Promise<void> {
  const dataRoot = resolveDataRoot(dependencies);
  const owner = {
    dataRoot,
    ...(dependencies.runtimeConfig ? { runtimeConfig: dependencies.runtimeConfig } : {}),
  };
  const intent = IntentSchema.safeParse(record.governedIntent);
  if (!isVaultGrantRequest(record) || !intent.success) {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The captured Vault request cannot be verified.',
      409
    );
  }
  const { terms, origin } = intent.data;
  const reference = await findVaultReferenceOffMain(dataRoot, terms.referenceId);

  const policyAuthors = dependencies.runtimeConfig
    ? policyAuthorFacts({ runtimeConfig: dependencies.runtimeConfig }, record.workspaceId)
    : {};
  const memberUserIds = [actor.userId, record.responsibleUserId];
  const requesterUserId =
    origin.kind === 'public'
      ? origin.actor.userId
      : responsibleUserIdForActor(origin.actor as ActorRef);
  if (requesterUserId) memberUserIds.push(requesterUserId);
  if (reference?.userId) memberUserIds.push(reference.userId);
  const extraUserIds = [...new Set([...memberUserIds, ...(policyAuthors.extraUserIds ?? [])])];
  const includeAdminTokensForUserIds = [
    ...new Set([
      ...(actor.kind === 'session' && actor.adminTokenId ? [actor.userId] : []),
      ...(origin.kind === 'public' && origin.actor.kind === 'session' && origin.actor.adminTokenId
        ? [origin.actor.userId]
        : []),
      ...(policyAuthors.includeAdminTokensForUserIds ?? []),
    ]),
  ];
  const extraTokenIds = [
    ...(origin.kind === 'public' && origin.actor.kind === 'token' && origin.actor.tokenId
      ? [origin.actor.tokenId]
      : []),
  ];

  /**
   * Runs a check of the person who asked. The facts that are loaded for the reviewer hold only the
   * credential of the reviewer, so the credential of another person needs its own.
   */
  const asRequester = async <T>(check: () => Promise<T> | T): Promise<T> => {
    if (origin.kind === 'worker') return check();
    const requester = origin.actor as Actor;
    const samePresentedCredential =
      requester.kind === actor.kind &&
      requester.userId === actor.userId &&
      requester.sessionId === actor.sessionId &&
      requester.tokenId === actor.tokenId &&
      requester.adminTokenId === actor.adminTokenId;
    if (samePresentedCredential) return check();
    const userIds = [
      ...new Set([requester.userId, ...(reference?.userId ? [reference.userId] : [])]),
    ];
    const tokenIds = [requester.tokenId, requester.adminTokenId].filter((id) => id !== undefined);
    return withWorkerWorkspaceMembership(
      owner,
      {
        mode: 'workspace',
        workspaceId: record.workspaceId,
        actor: requester,
        memberUserIds: userIds,
        extraUserIds: userIds,
        ...(tokenIds.length > 0 ? { extraTokenIds: tokenIds } : {}),
        includeAdminTokensForUserIds: [requester.userId],
      },
      check
    );
  };

  // Check reviewer authority under loaded Core + Workspace snapshot.
  await withWorkerWorkspaceMembership(
    owner,
    {
      mode: 'workspace',
      workspaceId: record.workspaceId,
      actor,
      memberUserIds: extraUserIds,
      extraUserIds,
      ...(includeAdminTokensForUserIds.length > 0 ? { includeAdminTokensForUserIds } : {}),
      ...(extraTokenIds.length > 0 ? { extraTokenIds } : {}),
    },
    async () => {
      reviewerAuthority(owner, record, actor);

      const history = workspaceHistory(dataRoot, record.workspaceId, CORE_CALLER);
      const audience = await getThreadAudience(history, record.threadId);
      if (!audience || audience.thread.status === 'archived') {
        throw new PendingRequestCommandError(
          'vault_request_stale',
          'The request Thread is archived.',
          409
        );
      }
      const turn =
        origin.kind === 'worker' ? await getTurnMetadata(history, origin.lineage.turnId) : null;
      const requestingAgent =
        turn?.agentId && origin.kind === 'worker' && requesterUserId
          ? {
              kind: 'agent' as const,
              userId: requesterUserId,
              agentId: turn.agentId,
              processId: origin.lineage.launchId,
            }
          : undefined;

      const workerAdmission =
        origin.kind === 'worker'
          ? await findAdmissionOfWorkerRequestOffMain(dataRoot, origin.lineage)
          : null;

      let authorized: unknown;
      if (origin.kind === 'public') {
        const originActor = origin.actor as Actor;
        authorized = await asRequester(() => {
          if (originActor.kind === 'session' && originActor.adminTokenId) {
            administrator(owner, originActor);
          }
          return authorizeWorkspace(owner, originActor, record.workspaceId, {
            policyOperation: 'workspace.write',
            mutating: true,
          });
        });
      } else {
        // The credential that started the Worker decides, as it does for each call of the Worker.
        authorized =
          workerAdmission &&
          (await withWorkerWorkspaceMembership(
            owner,
            selectorForSchedulerAdmission(workerAdmission),
            () =>
              currentWorkerLineageWorkspaceAuthority(
                owner,
                workerAdmission,
                origin.actor as ActorRef,
                'workspace.write',
                true
              )
          ));
      }

      const isPublicAdmin =
        origin.kind === 'public' &&
        Boolean(
          origin.actor.kind === 'local' ||
            origin.actor.adminTokenId ||
            origin.actor.tokenScope === 'server-admin'
        );
      const loadedPolicy = dependencies.runtimeConfig
        ? findWorkspaceConfig(dependencies.runtimeConfig.current(), record.workspaceId)?.config
            .workspace.policy?.mediation
        : undefined;
      const workspacePolicy = loadedPolicy?.statements.length
        ? readCurrentWorkspacePolicy({
            coreDb: owner,
            workspaceId: record.workspaceId,
            policy: loadedPolicy,
          })
        : ({ schemaVersion: 1, statements: [] } as const);
      const visible =
        typeof requesterUserId === 'string' &&
        evaluatePolicyKernel(
          readThreadPolicyFacts({
            thread: audience.thread,
            workspaceId: record.workspaceId,
            userId: requesterUserId,
            administrator: isPublicAdmin,
            operation: 'workspace.write',
            policy: workspacePolicy,
            actor: requestingAgent ?? { kind: 'user', userId: requesterUserId },
            ancestorThreadIds: audience.ancestorThreadIds,
          })
        ).effect === 'allow';

      if (
        !authorized ||
        requesterUserId !== record.responsibleUserId ||
        (origin.kind === 'worker' && !requestingAgent) ||
        !visible
      ) {
        throw new PendingRequestCommandError(
          WORKSPACE_ACCESS_DENIED.code,
          'The original requester is no longer authorized.',
          403
        );
      }
      if (origin.kind === 'worker') {
        if (
          !turn ||
          workspaceIdForOwner(turn.owner) !== record.workspaceId ||
          turn.threadId !== record.threadId ||
          turn.agentId !== record.agentId ||
          record.launchId !== origin.lineage.launchId
        ) {
          throw new PendingRequestCommandError(
            'recovery_required',
            'The requesting Worker lineage cannot be verified.',
            409
          );
        }
        if (
          !dependencies.runtimeConfig
            ?.current()
            .agentManifests.some(({ id }) => id === record.agentId)
        )
          throw new PendingRequestCommandError(
            WORKSPACE_ACCESS_DENIED.code,
            'The Agent that asked is not there any more.',
            403
          );
      }
      await asRequester(() =>
        assertRequestSelectionOffMain(dependencies, record.workspaceId, terms, origin, reference)
      );
      let hintEndpoint: string | undefined;
      if (terms.injectionPath === 'gateway-only' && !terms.destination && terms.mcpSource) {
        try {
          const catalog = await readToolServersOffMain(dataRoot, record.workspaceId, CORE_CALLER);
          const resolved = resolveWorkspaceMcpServer({
            catalog,
            serverId: terms.mcpSource.serverId,
          });
          if (resolved.transport.kind === 'http') hintEndpoint = resolved.transport.endpoint;
        } catch {
          hintEndpoint = undefined;
        }
      }
      await validateCurrentReference(
        dependencies,
        record.responsibleUserId,
        record.workspaceId,
        terms,
        reference,
        {
          missingDestinationHintEndpoint: hintEndpoint,
          missingDestinationStatus: 409,
        }
      );
    }
  );
}

async function projectGrantRequestViewOffMain(
  dependencies: Dependencies,
  record: PendingRequestRecord,
  actor?: Actor
): Promise<VaultGrantRequestView> {
  const dataRoot = resolveDataRoot(dependencies);
  const owner: AuthorityDataRoot = { dataRoot };
  const intent = IntentSchema.parse(record.governedIntent);
  const grantId = await readIssuedGrantIdOffMain(dataRoot, record.requestId, {
    ownerScope: intent.terms.ownerScope,
    workspaceId: record.workspaceId,
  });
  let currentAdministrator = false;
  if (actor) {
    try {
      reviewerAuthority(owner, record, actor);
      currentAdministrator = true;
    } catch {
      currentAdministrator = false;
    }
  }
  if (record.disposition === 'approved-executed') {
    const grant = grantId
      ? await getVaultGrantOffMain(
          dataRoot,
          intent.terms.ownerScope === 'workspace'
            ? { ownerScope: 'workspace', workspaceId: record.workspaceId }
            : { ownerScope: 'server' },
          grantId
        )
      : null;
    if (!grantId || !grant) {
      throw new PendingRequestCommandError(
        'recovery_required',
        'The issued grant is unavailable.',
        409
      );
    }
  }
  return {
    approvalRequestId: record.requestId,
    workspaceId: record.workspaceId,
    threadId: record.threadId,
    raisingTurnId: record.raisingTurnId,
    responsibleUserId: record.responsibleUserId,
    requesterKind: record.requesterKind as 'person' | 'worker',
    agentId: record.agentId,
    launchId: record.launchId,
    terms: intent.terms,
    state: record.state,
    resolution: record.resolution,
    ending: record.ending,
    claim: record.claim,
    disposition: record.disposition,
    delivery: record.delivery,
    decidingActorId: record.decidingActorId,
    grantId,
    createdAt: record.createdAt,
    handsOutSecretValue: handsOutSecretValue(intent.terms.injectionPath),
    valueDisclosure: grantValueDisclosure([intent.terms.injectionPath]),
    canApprove: currentAdministrator && record.state === 'pending',
    canIssue:
      currentAdministrator &&
      record.resolution === 'granted' &&
      record.claim === 'unclaimed' &&
      record.disposition === null,
    effect:
      record.disposition === 'approved-executed'
        ? {
            status: 'available',
            summary: 'Vault grant issued.',
            detail: grantId ? `Issued grant ${grantId}.` : 'Issued grant.',
          }
        : {
            status: 'unavailable',
            reason:
              record.disposition ??
              (record.claim === 'claimed'
                ? 'running'
                : record.resolution === 'granted'
                  ? 'ready'
                  : 'pending'),
          },
  };
}

function gateReadCallerForContext(
  owner: AuthorityDataRoot,
  context: AdmittedOperationContext
): GateReadCaller {
  if (context.kind === 'worker') {
    const responsibleUserId = responsibleUserIdForActor(context.actor) ?? context.actor.id;
    return {
      actorId: responsibleUserId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'vault-grant-request',
      },
    };
  }
  const actor = publicOperationActor(context);
  return {
    actorId: actor.userId,
    actorAuthority: {
      isDeploymentAdministrator: isCurrentDeploymentAdministrator(owner, actor),
      policyPermits: true,
      policyVersionId: 'vault-grant-request',
    },
  };
}

function historyCallerForContext(
  owner: AuthorityDataRoot,
  context: AdmittedOperationContext
): StorageCaller {
  if (context.kind === 'worker') return CORE_CALLER;
  const actor = publicOperationActor(context);
  return {
    kind: 'user',
    userId: actor.userId,
    isDeploymentAdministrator: isCurrentDeploymentAdministrator(owner, actor),
  };
}

/** Returns a fixed typed refusal without publishing captured input or backend exception content. */
function failure(error: unknown): never {
  if (error instanceof PendingRequestCommandError)
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  if (error instanceof OperationError) throw error;
  throw new OperationError(
    'vault_request_failed',
    'Vault request failed. Inspect current request and grant inventory.',
    409,
    { cause: error }
  );
}

function parseDecidingActorFromGate(record: PendingRequestRecord): Actor {
  const decidingUserId = record.decidingActorId;
  const raw = record.decidingActorContext;
  if (!decidingUserId || !raw || typeof raw !== 'object') {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The deciding credential cannot be verified.',
      409
    );
  }
  const candidate = {
    userId: raw.userId,
    kind: raw.kind,
    ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
    ...(raw.tokenId !== undefined ? { tokenId: raw.tokenId } : {}),
    ...(raw.tokenScope !== undefined ? { tokenScope: raw.tokenScope } : {}),
    ...(raw.tokenWorkspaceIds !== undefined ? { tokenWorkspaceIds: raw.tokenWorkspaceIds } : {}),
    ...(raw.adminTokenId !== undefined ? { adminTokenId: raw.adminTokenId } : {}),
  };
  const parsed = ActorSchema.safeParse(candidate);
  if (!parsed.success || parsed.data.userId !== decidingUserId) {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The deciding credential cannot be verified.',
      409
    );
  }
  return parsed.data as Actor;
}

/** Joins the bounded request and issue commands onto the off-Main Gate, History, and Vault owners. */
export function createVaultGrantRequestImplementations(
  dependencies: Dependencies,
  governIssue: GovernReviewedGrantIssue
): Pick<
  OperationImplementations,
  'vault.grant-request' | 'vault.grant-request-list' | 'vault.grant-issue'
> {
  function mayInspect(
    owner: AuthorityDataRoot,
    record: PendingRequestRecord,
    context: AdmittedOperationContext,
    workerAgentId?: string | null
  ): boolean {
    if (context.kind === 'worker') {
      return (
        record.requesterKind === 'worker' &&
        record.threadId === context.lineage.threadId &&
        record.responsibleUserId === responsibleUserIdForActor(context.actor) &&
        record.agentId === (workerAgentId ?? null)
      );
    }
    const actor = publicOperationActor(context);
    if (actor.userId === record.responsibleUserId) return true;
    try {
      administrator(owner, actor);
      return true;
    } catch {
      return false;
    }
  }

  return {
    'vault.grant-request': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot(dependencies);
        const owner: AuthorityDataRoot = { dataRoot };
        let normalizedDestination: string | undefined;
        if (input.terms.destination !== undefined) {
          try {
            normalizedDestination = normalizeExactOrigin(input.terms.destination);
          } catch (error) {
            throw new PendingRequestCommandError(
              'invalid_request',
              error instanceof Error ? error.message : 'Grant destination origin is invalid.',
              400,
              { cause: error }
            );
          }
        }
        const terms = VaultGrantRequestTermsSchema.parse({
          ...input.terms,
          ...(input.terms.expiresAt
            ? { expiresAt: new Date(input.terms.expiresAt).toISOString() }
            : {}),
          ...(normalizedDestination !== undefined ? { destination: normalizedDestination } : {}),
        });
        const worker = context.kind === 'worker';
        const origin = worker
          ? {
              kind: 'worker' as const,
              actor: context.actor,
              lineage: {
                workspaceId: context.lineage.workspaceId,
                threadId: context.lineage.threadId,
                turnId: context.lineage.turnId,
                launchId: context.lineage.launchId,
                packageSnapshotId: context.lineage.packageSnapshotId,
              },
            }
          : { kind: 'public' as const, actor: publicOperationActor(context) };
        const responsibleUserId = worker
          ? responsibleUserIdForActor(context.actor)
          : publicOperationActor(context).userId;
        if (!responsibleUserId) {
          throw new PendingRequestCommandError(
            WORKSPACE_ACCESS_DENIED.code,
            'Responsible user is required.',
            403
          );
        }
        const intent = IntentSchema.parse({ operation: 'vault.grant-issue', terms, origin });
        // Whoever may not name this secret learns the same, whether it exists or not.
        const reference = await findVaultReferenceOffMain(dataRoot, terms.referenceId);
        await assertRequestSelectionOffMain(
          dependencies,
          input.workspaceId,
          terms,
          intent.origin,
          reference
        );
        await validateCurrentReference(
          dependencies,
          responsibleUserId,
          input.workspaceId,
          terms,
          reference
        );

        const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
        const gateCaller = gateReadCallerForContext(owner, context);
        const prior = await getGate(dataRoot, target, input.requestId, gateCaller);
        if (prior) {
          if (
            !isVaultGrantRequest(prior) ||
            prior.workspaceId !== input.workspaceId ||
            prior.threadId !== input.threadId ||
            canonicalJsonText(prior.governedIntent) !== canonicalJsonText(intent)
          ) {
            throw new PendingRequestCommandError(
              'idempotency_key_conflict',
              'The request identity has different captured terms or actor.',
              409
            );
          }
          return await projectGrantRequestViewOffMain(
            dependencies,
            prior,
            worker ? undefined : publicOperationActor(context)
          );
        }

        const existingGates = await listGates(dataRoot, target, input.workspaceId, gateCaller, {
          threadIds: [input.threadId],
        });
        const duplicate = existingGates.find(
          (record) =>
            record.state === 'pending' &&
            isVaultGrantRequest(record) &&
            canonicalJsonText(record.governedIntent) === canonicalJsonText(intent)
        );
        if (duplicate) {
          return await projectGrantRequestViewOffMain(
            dependencies,
            duplicate,
            worker ? undefined : publicOperationActor(context)
          );
        }

        const history = workspaceHistory(
          dataRoot,
          input.workspaceId,
          historyCallerForContext(owner, context)
        );
        const thread = await getThread(history, input.threadId);
        if (thread.status === 'archived') {
          throw new PendingRequestCommandError(
            'vault_request_stale',
            'The request Thread is archived.',
            409
          );
        }

        const turn = worker ? await getTurnMetadata(history, context.lineage.turnId) : null;
        if (
          worker &&
          (!turn ||
            workspaceIdForOwner(turn.owner) !== input.workspaceId ||
            turn.threadId !== input.threadId ||
            !turn.agentId ||
            isSealedTurnTerminal(turn.status))
        ) {
          throw new PendingRequestCommandError(
            WORKSPACE_ACCESS_DENIED.code,
            'The requesting Worker lineage is unavailable.',
            403
          );
        }
        if (!worker) {
          const active = await getActiveTurn(history, input.threadId);
          if (active) {
            throw new PendingRequestCommandError(
              'thread_busy',
              'The request Thread already has a Turn in flight.',
              409
            );
          }
        }

        const now = new Date().toISOString();
        const raisingTurnId = turn?.id ?? allocateEntityId('tu');
        const requestItemId = allocateEntityId('it');
        const disclosure = grantValueDisclosure([terms.injectionPath]);
        const destinationClause = terms.destination ? ` Destination: ${terms.destination}.` : '';
        const fieldClause = terms.field ? ` Field: ${terms.field}.` : '';
        const approval = {
          kind: 'permission' as const,
          title: 'Credential-use grant requested',
          description: disclosure
            ? `Review exact terms.${fieldClause} ${disclosure}`
            : `Review exact terms.${destinationClause}${fieldClause} This grant permits Gateway-only credential use.`,
        };
        preflightPendingRequest({
          requestId: input.requestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          kind: 'approval',
          responsibleUserId,
        });

        const expectedTurnRevision = 1;
        if (!worker) {
          await createTurn(history, {
            turn: {
              id: raisingTurnId,
              owner: { kind: 'workspace', workspaceId: input.workspaceId },
              threadId: input.threadId,
              triggerActor: { kind: 'user', id: responsibleUserId },
              error: null,
              configVersion: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
            preview: 'Request credential-use authority',
            start: true,
          });
        }
        try {
          const created = await createGate(dataRoot, target, {
            requestId: input.requestId,
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            raisingTurnId,
            requestItemId,
            kind: 'approval',
            requesterKind: worker ? 'worker' : 'person',
            responsibleUserId,
            expectedGeneration: target.generation,
            expectedTurnRevision,
            blocking: false,
            agentId: turn?.agentId ?? null,
            launchId: worker ? context.lineage.launchId : null,
            approval,
            governedIntent: intent,
            now,
          });
          if (!worker) {
            await endTurn(
              workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER),
              raisingTurnId,
              {
                outcome: 'completed',
              }
            );
          }
          return await projectGrantRequestViewOffMain(
            dependencies,
            created,
            worker ? undefined : publicOperationActor(context)
          );
        } catch (error) {
          if (!worker) {
            try {
              await endTurn(
                workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER),
                raisingTurnId,
                {
                  outcome: 'failed',
                }
              );
            } catch {
              // Preserve the original Gate creation failure.
            }
          }
          throw error;
        }
      } catch (error) {
        failure(error);
      }
    },

    'vault.grant-request-list': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot(dependencies);
        const owner: AuthorityDataRoot = { dataRoot };
        const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
        const gateCaller = gateReadCallerForContext(owner, context);
        let workerAgentId: string | null = null;
        if (context.kind === 'worker') {
          const history = workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER);
          const turn = await getTurnMetadata(history, context.lineage.turnId);
          workerAgentId = turn.agentId ?? null;
        }
        const gates = await listGates(dataRoot, target, input.workspaceId, gateCaller, {
          threadIds: [input.threadId],
        });
        const visible = gates.filter(
          (record) =>
            isVaultGrantRequest(record) && mayInspect(owner, record, context, workerAgentId)
        );
        const actor = context.kind === 'worker' ? undefined : publicOperationActor(context);
        const items = await Promise.all(
          visible.map((record) => projectGrantRequestViewOffMain(dependencies, record, actor))
        );
        return {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          items,
        };
      } catch (error) {
        failure(error);
      }
    },

    'vault.grant-issue': async (input, context) => {
      try {
        const dataRoot = resolveDataRoot(dependencies);
        const owner: AuthorityDataRoot = { dataRoot };
        const actor = publicOperationActor(context);
        // Check transient availability (such as a locked Vault) before claiming the approval.
        const backend = dependencies.vaultUnlockState?.backend();
        if (!backend) {
          throw new PendingRequestCommandError(
            'vault_storage_unavailable',
            'Vault storage is unavailable.',
            503
          );
        }
        if (backend.health().state !== 'available') {
          throw new PendingRequestCommandError(
            'vault_backend_not_available',
            'Vault backend is not available.',
            423
          );
        }
        const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
        const gateCaller = gateReadCallerForContext(owner, context);
        const record = await getGate(dataRoot, target, input.approvalRequestId, gateCaller);
        if (
          !record ||
          !isVaultGrantRequest(record) ||
          record.workspaceId !== input.workspaceId ||
          record.threadId !== input.threadId
        ) {
          throw new PendingRequestCommandError(
            'pending_request_not_found',
            'Pending request not found.',
            404
          );
        }
        reviewerAuthority(owner, record, actor);
        // One approval gives one grant, so a repeat gets the answer of the first call.
        if (record.claim === 'finished' && record.disposition === 'approved-executed')
          return await projectGrantRequestViewOffMain(dependencies, record, actor);
        // Check the deciding credential and current authority BEFORE consuming the approval.
        if (
          record.state === 'resolved' &&
          record.resolution === 'granted' &&
          record.claim === 'unclaimed'
        ) {
          const initialDecidingActor = parseDecidingActorFromGate(record);
          await checkVaultGrantCommandIntentAsync(dependencies, record, initialDecidingActor);
          await checkVaultGrantCommandIntentAsync(dependencies, record, actor);
        }

        const history = workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER);
        await runApprovedCommand(
          history,
          { requestId: input.approvalRequestId, operation: 'vault.grant-issue' },
          async (claimedRequest, effect) => {
            const decidingActor = parseDecidingActorFromGate(claimedRequest);
            const claimedIntent = IntentSchema.parse(claimedRequest.governedIntent);
            const { terms } = claimedIntent;
            await context.recheckAdmission?.();

            const grantId = allocateEntityId('grant');
            await governIssue(
              {
                workspaceId: input.workspaceId,
                requestId: claimedRequest.requestId,
                threadId: claimedRequest.threadId,
                turnId: claimedRequest.raisingTurnId,
                requesterId: claimedRequest.responsibleUserId,
                decidingActorId: decidingActor.userId,
              },
              context,
              () =>
                currentReferenceOffMain(
                  dependencies,
                  claimedRequest.responsibleUserId,
                  input.workspaceId,
                  terms
                ),
              async (policyDecisionId, beforeSubmit) => {
                await beforeSubmit();
                // The decision of the Policy can take a while. The person who asked, the one who
                // approved and the one who issues must all have their rights after it.
                await checkVaultGrantCommandIntentAsync(
                  dependencies,
                  claimedRequest,
                  decidingActor
                );
                await checkVaultGrantCommandIntentAsync(dependencies, claimedRequest, actor);
                const audit = prepareAuditEvent({
                  workspaceId: terms.ownerScope === 'workspace' ? input.workspaceId : null,
                  actor: context.actorRef,
                  ...(context.delegatedBy === undefined
                    ? {}
                    : { delegatedBy: context.delegatedBy }),
                  ...(context.authentication ? { authentication: context.authentication } : {}),
                  requestId: claimedRequest.requestId,
                  action: 'vault.grant-issue',
                  outcome: 'succeeded',
                  resource: `approval:${claimedRequest.requestId}`,
                  vaultGrantId: grantId,
                  permissionDecisionId: policyDecisionId,
                  summary: `Credential-use grant issued. ${claimedRequest.responsibleUserId} asked for it and ${decidingActor.userId} approved it. Explicit binding is required.`,
                });
                await effect(async () => {
                  await createVaultGrantOffMain(dataRoot, {
                    grantId,
                    vaultReferenceId: terms.referenceId,
                    ...(terms.shareId ? { shareId: terms.shareId } : {}),
                    ownerScope: terms.ownerScope,
                    workspaceId: terms.ownerScope === 'workspace' ? input.workspaceId : null,
                    lifetime: terms.lifetime,
                    allowedInjectionPaths: [terms.injectionPath],
                    targetAgentId: terms.targetAgentId ?? null,
                    targetLaunchId: terms.targetLaunchId ?? null,
                    targetCapabilityId: terms.targetCapabilityId ?? null,
                    expiresAt: terms.expiresAt ?? null,
                    field: terms.field ?? null,
                    destination: terms.destination ?? null,
                    subjectSummary: 'Reviewed credential-use request',
                    policyDecisionId,
                    approvalId: claimedRequest.requestId,
                    audit,
                  });
                });
              }
            );
            return { grantId };
          }
        );

        const finished = await getGate(dataRoot, target, input.approvalRequestId, gateCaller);
        if (!finished) {
          throw new PendingRequestCommandError(
            'recovery_required',
            'The issued request state could not be read back.',
            409
          );
        }
        return await projectGrantRequestViewOffMain(dependencies, finished, actor);
      } catch (error) {
        failure(error);
      }
    },
  };
}
