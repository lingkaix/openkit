import { createHash, randomUUID } from 'node:crypto';
import {
  type AgentEnvironmentPackage,
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WorkerCredentialBindingsSchema,
  type WorkerCredentialFileBinding,
  type WorkerCredentialReceipt,
  WorkerCredentialReceiptSchema,
} from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  credentialHelperComparisonValues,
  WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES,
  type WorkerCredentialHelperCommand,
  type WorkerCredentialHelperReply,
  WorkerCredentialHelperReplySchema,
} from '@openkit/worker-protocol';
import type { ResolvedAgentManifest } from '../agents/setup-resolver.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import {
  evaluateGoalTaskEnvelopeEffect,
  workspaceContainerResource,
} from '../goals/goal-task-plan.js';
import { policyAuthorFacts } from '../history/thread-access.js';
import { NanoHostEffectNotEnqueuedError } from '../hosts/nanohost-effect-identity.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import type { WorkspaceAuthorityOptions } from '../policy/operation-authorizer.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  selectorForSchedulerAdmission,
  turnDecisionSubject,
} from '../policy/worker-lineage-authorizer.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  answerCredentialHelper,
  assertCredentialHelperTarget,
} from '../vault/credential-helper-use.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import { VaultChangeUnknownError, vaultSecretMaterialToString } from '../vault/vault-backend.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import {
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  endVaultInjectionReceiptsOffMain,
  getVaultGrantOffMain,
  getVaultInjectionReceiptOffMain,
  getVaultReferenceOffMain,
  hasOpenStopRequestForLaunchOffMain,
  replaceVaultInjectionReceiptOffMain,
} from '../vault/vault-storage.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import type { SecretFileReplacement } from '../vault/worker-secret-bindings.js';
import { decideWorkspaceVaultEffect } from '../vault/workspace-vault-policy.js';

/*
 * The stored secrets of a Workspace that a Worker gets in its Sandbox: as environment values of its
 * session, as files that are there before the session starts, or by asking for them when a program
 * needs one.
 *
 * A secret goes into one Sandbox, which serves one Turn and is never used again. Every Turn asks the
 * Vault anew, so an ended grant or a revoked secret keeps the next Worker from starting. A withdrawal
 * also stops each Worker that already has the secret, because nobody can take the value back.
 *
 * Only a file can get a newer version of its secret while the Worker works. The programs in the Sandbox
 * see the replacement of the file as it goes on, so they can read an incomplete value and have to read
 * again. Core writes a receipt only for a file whose whole value the Host compared.
 *
 * A credential program or an SSH agent gets nothing at the start. Core opens the current version for each
 * request, and the end of the grant refuses the next one without stopping the Worker.
 */

type Declaration = AgentEnvironmentPackage['credentials']['declarations'][number];
type EnvironmentSecret = Extract<Declaration, { visibility: 'runtime-env' }>;
type FileSecret = Extract<Declaration, { visibility: 'runtime-file' }>;
type HandedSecret = EnvironmentSecret | FileSecret;
/** A secret that a program of the Worker asks for, each time that it needs it. */
type AskedSecret = Extract<
  Declaration,
  { consumer: 'credential-helper' } | { visibility: 'external-handle' }
>;
type RoutedSecret = HandedSecret | AskedSecret;
const isAsked = (declaration: RoutedSecret): declaration is AskedSecret =>
  declaration.visibility === 'runtime-token' || declaration.visibility === 'external-handle';
/** What a package says about its secrets: their names and grants, never their values. */
export type WorkerSecretSupply = Pick<AgentEnvironmentPackage, 'credentials' | 'vault'>;

/** Who the Turn runs for, as its admission recorded it. */
export type WorkerSecretAuthority = Parameters<typeof selectorForSchedulerAdmission>[0];

/** Sends one secret file to the Host of the Worker, and answers with the protection that the Host proves. */
export type SendSecretFile = (file: {
  readonly slot: 'runtime-credential' | 'runtime-credential-replace';
  readonly relativePath: string;
  readonly body: Buffer;
  /** Runs right before the bytes leave Core. When it fails, they do not leave. */
  readonly beforeDelivery: () => Promise<void>;
}) => Promise<unknown>;

/** The opened secrets of one Worker. */
export interface OpenedWorkerSecrets {
  /** The value of each environment name. */
  readonly environment: Readonly<Record<string, string>>;
  /** Every value that the Worker gets, in its environment or in a file. */
  readonly values: readonly string[];
  /** Puts the files into the Sandbox. The session starts after that. */
  readonly deliverFiles: (send: SendSecretFile) => Promise<void>;
  /** Records that the session of the Worker has its environment values. */
  readonly delivered: () => Promise<void>;
  /**
   * Gives the Worker a newer version of a secret in the same file.
   *
   * @param keep Gets the new value before it leaves Core, so that the Host looks for it later.
   * @param beforeSubmit Fails when the replacement is not allowed any more. Nothing leaves Core then.
   * @throws VaultChangeUnknownError when nobody knows which value the file has. Every other error means
   * that the Worker still has the earlier one.
   */
  readonly replaceFile: (
    replacement: SecretFileReplacement,
    send: SendSecretFile,
    beforeSubmit: () => Promise<void>,
    keep: (value: string) => void
  ) => Promise<WorkerCredentialReceipt>;
  /**
   * Answers one request of a credential program or of the SSH agent with the current version.
   *
   * @param requireRun Fails when the run ended or has no time left.
   * @param keep Gets the values before they leave Core, so that the Host looks for them later.
   * @throws When the Worker may not have it now. The reason stays in Core.
   */
  readonly useCredentialHelper: (
    declarationId: string,
    command: WorkerCredentialHelperCommand,
    requireRun: () => Promise<void>,
    keep: (values: readonly string[]) => void
  ) => Promise<WorkerCredentialHelperReply>;
}

/** Nobody knows which value the file of a running Worker has. */
class SecretFileUnknownError extends VaultChangeUnknownError {
  constructor(options: ErrorOptions) {
    super(
      options,
      'OpenKit does not know whether the Worker got the new version of this secret, so it asks a Worker that still works to stop. The next Worker gets the current version.'
    );
  }
}

/** The ways to hand over a secret that an Agent can declare and this Core does not have. */
const WITHOUT_ROUTE = {
  'codex-login': 'as a Codex login. This Core cannot hand it over that way.',
  'sandbox-provider':
    'through a provider of the Sandbox (sandbox-provider). This version of OpenKit does not offer that delivery. Let the Agent declare another one.',
} as const;

const refused = (message: string, cause?: unknown) =>
  new OperationError('worker-secret-unavailable', message, 409, { cause });

function requireRoute(declaration: Declaration): RoutedSecret {
  if (declaration.visibility === 'runtime-token') {
    if (declaration.consumer === 'credential-helper') return declaration;
  } else if (declaration.visibility !== 'sandbox-provider') return declaration;
  const way =
    declaration.visibility === 'runtime-token' ? declaration.consumer : declaration.visibility;
  throw refused(`This Agent needs the secret ${declaration.id} ${WITHOUT_ROUTE[way]}`);
}

/** The grant and the secret behind it, when a Worker of this Agent may have them now. */
async function requireCurrent(
  dataRoot: string,
  worker: { readonly workspaceId: string; readonly agentId: string; readonly launchId: string },
  { id, vaultGrantId, visibility }: RoutedSecret
) {
  const { workspaceId } = worker;
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  const grant = await getVaultGrantOffMain(dataRoot, owner, vaultGrantId);
  const reference =
    grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
  if (
    !grant ||
    !reference ||
    !allowsGrantUse(grant, { ...worker, injectionPath: visibility, capabilityId: null }) ||
    grant.workspaceId !== workspaceId ||
    reference.workspaceId !== workspaceId ||
    reference.status !== 'active'
  )
    throw refused(`This Agent needs the secret ${id}, and no current grant gives it.`);
  return { grant, reference };
}

const policyInterception = new PolicyInterception();

/** Marks the plan of a secret that programs ask Core for. The Worker has nothing of it at the start. */
export const ASKED_AT_CORE = 'worker-control';

/** The names of one use of a secret: the plan before it, and the receipt after it. */
const usesOf = (packageSnapshotId: string, declarationId: string) => ({
  planId: `plan_${packageSnapshotId}_${declarationId}`,
  receiptId: `receipt_${packageSnapshotId}_${declarationId}`,
});

/**
 * Resolves the secrets that an Agent declares into what its package says about them, and into the
 * files that the Host has to prepare. Neither has a value.
 */
export async function readWorkerSecretSupply(
  dataRoot: string,
  worker: {
    readonly workspaceId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  },
  { id: agentId, sandbox }: Pick<ResolvedAgentManifest, 'id' | 'sandbox'>,
  mayUseVault: boolean
): Promise<WorkerSecretSupply & { readonly files: readonly WorkerCredentialFileBinding[] }> {
  const declarations = (sandbox?.credentialDeclarations ?? []).map(requireRoute);
  const [first] = declarations;
  if (first && !mayUseVault)
    throw refused(
      `This Agent needs the secret ${first.id}, and the rules of this Thread do not allow it the Vault.`
    );
  const grants = new Map<string, AgentEnvironmentPackage['vault']['grants'][number]>();
  const references = new Map<string, AgentEnvironmentPackage['vault']['references'][number]>();
  const files: WorkerCredentialFileBinding[] = [];
  for (const declaration of declarations) {
    const { grant, reference } = await requireCurrent(
      dataRoot,
      { ...worker, agentId },
      declaration
    );
    const { grantId, expiresAt } = grant;
    const { referenceId, currentVersion } = reference;
    grants.set(grantId, {
      id: grantId,
      vaultRefId: referenceId,
      scope: 'workspace',
      ...(expiresAt ? { expiresAt } : {}),
    });
    references.set(referenceId, {
      id: referenceId,
      kind: 'secret-ref',
      secretRef: `vault://${referenceId}`,
    });
    if (declaration.visibility === 'runtime-file') {
      const { format, ...protection } = WORKER_CREDENTIAL_FILE_REQUIREMENT;
      files.push({
        ...{ declarationId: declaration.id, ...protection },
        ...usesOf(worker.packageSnapshotId, declaration.id),
        material: { referenceId, version: currentVersion, format },
        target: { kind: 'file', path: declaration.targetPath },
      });
    }
  }
  const prepared = WorkerCredentialBindingsSchema.safeParse(files);
  if (!prepared.success)
    throw refused(
      'The secret files of this Agent cannot be in one Sandbox: there are more than 32, or one lies inside another.',
      prepared.error
    );
  return {
    files: prepared.data,
    credentials: { declarations },
    vault: { grants: [...grants.values()], references: [...references.values()] },
  };
}

/** Where the Host keeps one secret file. The names are digests, because the Host shows them in its records. */
const addressOf = ({ declarationId, planId, receiptId }: WorkerCredentialFileBinding) =>
  sha256Hex(JSON.stringify([declarationId, planId, receiptId]));
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

/** The receipt of a file whose whole value the Host compared, with the protection that it proved. */
const provedReceipt = (
  { declarationId, planId }: WorkerCredentialFileBinding,
  receiptId: string,
  materialVersion: number,
  realizedProtection: unknown
): WorkerCredentialReceipt =>
  WorkerCredentialReceiptSchema.parse({
    ...{ declarationId, planId, receiptId, materialVersion, realizedProtection },
    access: 'read-only',
  });

/** A secret file that a Worker has, under the receipt and in the version that count now. */
interface DeliveredFile {
  readonly declaration: FileSecret;
  readonly binding: WorkerCredentialFileBinding;
  readonly value: string;
  receiptId: string;
  version: number;
  /** Whether a replacement is on its way, or ended without an answer. */
  isClosed: boolean;
}

/**
 * Opens the secrets that a package declares, right before the session of its Worker starts.
 *
 * The Vault plans and records each use before the value exists in this process. The value goes only
 * into the environment of the session or into the file that the Host prepared for it. The caller keeps
 * it out of everything that the run leaves.
 *
 * @param files The secret files that the Sandbox was created with.
 */
export async function openWorkerSecrets(
  { dataRoot, runtimeConfig, vault }: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>,
  { scope, snapshotId, agent, runtime, credentials }: AgentEnvironmentPackage,
  authority: WorkerSecretAuthority,
  attemptId: string,
  files: readonly WorkerCredentialFileBinding[]
): Promise<OpenedWorkerSecrets> {
  const declarations = credentials.declarations.map(requireRoute);
  const { workspaceId, threadId, turnId, launchId, triggerActor } = scope;
  const userId = responsibleUserIdForActor(triggerActor);
  if (declarations.length > 0 && runtime.session?.reuse !== 'never')
    throw refused('A Worker with a secret needs a Sandbox that is not used again.');

  const current = (declaration: RoutedSecret) =>
    withWorkerWorkspaceMembership({ dataRoot }, selectorForSchedulerAdmission(authority), () => {
      if (!currentSchedulerAdmissionWorkspaceAuthority({ dataRoot }, authority, 'vault.use', true))
        throw refused(
          `This Agent needs the secret ${declaration.id}, and its person may not use the Vault.`
        );
      return requireCurrent(
        dataRoot,
        { workspaceId, launchId, agentId: agent.agentId },
        declaration
      );
    });

  /** Fails unless the Worker may have exactly this version now. */
  const requireVersion = async (declaration: RoutedSecret, version: number): Promise<void> => {
    if ((await current(declaration)).reference.currentVersion !== version)
      throw refused(`The secret ${declaration.id} of this Agent changed on its way to the Worker.`);
  };

  /** Opens one version under a plan that is stored, when the saved Policy of the Workspace allows it. */
  async function open(
    declaration: RoutedSecret,
    supply: Awaited<ReturnType<typeof current>>,
    planId: string,
    receiptId?: string
  ): Promise<string> {
    if (!userId) throw refused('A Worker with a secret needs a person whose rights count.');
    const { grantId } = supply.grant;
    const { referenceId } = supply.reference;
    const goal = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalTaskOperations.ops.scope,
      { workspaceId, threadId, turnId, caller: CORE_CALLER }
    );
    const workspaceResource = workspaceContainerResource(workspaceId);
    const person = selectorForSchedulerAdmission(authority);
    const authors = policyAuthorFacts({ runtimeConfig }, workspaceId);
    return withWorkerWorkspaceMembership(
      { dataRoot },
      {
        ...person,
        ...authors,
        extraUserIds: [...(person.extraUserIds ?? []), ...(authors.extraUserIds ?? [])],
      },
      () => {
        const decisionSubject = turnDecisionSubject(
          { dataRoot },
          { ...authority, threadId, turnId },
          agent.agentId,
          {
            goalTask: goal !== null,
            isAgentCurrent: (id) =>
              runtimeConfig.current().agentManifests.some((manifest) => manifest.id === id),
          }
        );
        if (!decisionSubject)
          throw refused(
            `This Agent needs the secret ${declaration.id}, and its person may not use the Vault.`
          );
        return decideWorkspaceVaultEffect(
          { coreDb: { dataRoot }, runtimeConfigManager: runtimeConfig, policyInterception },
          {
            userId: decisionSubject.responsibleHumanId,
            subject: decisionSubject.subject,
            restrictingPrincipals: decisionSubject.restrictingPrincipals,
            ...(scope.delegatedBy ? { auditDelegatedBy: scope.delegatedBy } : {}),
            decideRight: (policyContext) => {
              if (!goal) {
                return rightOf(declaration, {
                  ...policyContext,
                  subject: decisionSubject.subject,
                });
              }
              const humanKernel = rightOf(declaration);
              const goalAccess = evaluateGoalTaskEnvelopeEffect(goal, {
                subject: decisionSubject.subject,
                operation: 'vault.use',
                resource: workspaceResource,
                humanKernel,
              });
              if (goalAccess.kernel.effect !== 'allow' || !goal.domain || goal.ended !== null)
                return goalAccess;
              const domainDecision = evaluatePolicyKernel({
                subject: decisionSubject.subject,
                operation: 'vault.use',
                resource: workspaceResource,
                domain: { id: goal.domain.id, scope: goal.domain.scope },
                policy: policyContext,
              });
              return domainDecision.effect === 'allow'
                ? goalAccess
                : { ...goalAccess, kernel: domainDecision };
            },
          },
          {
            operation: 'vault.binding-deliver',
            workspaceId,
            references: { planId, workspaceId, grantId, referenceId },
            lineage: { contextSummary: { threadId, turnId, planId } },
            unavailable: {
              code: 'worker-secret-unavailable',
              message: 'This Core cannot ask the saved Policy about a secret.',
            },
            readFacts: async () => {
              const { grant, reference } = await current(declaration);
              return {
                grantStatus: grant.status,
                referenceStatus: reference.status,
                currentVersion: reference.currentVersion,
              };
            },
            run: async (decisionId, beforeSubmit) => {
              const value = await openAllowed(declaration, supply, planId, receiptId, decisionId);
              await beforeSubmit();
              return value;
            },
          }
        );
      }
    );
  }

  /** Decides whether the person (or direct-Task Worker) may use the Vault, and gives the decision. */
  function rightOf(
    { id }: RoutedSecret,
    policy?: WorkspaceAuthorityOptions['policy']
  ): PolicyDecision {
    let decision: PolicyDecision | undefined;
    currentSchedulerAdmissionWorkspaceAuthority({ dataRoot }, authority, 'vault.use', true, {
      ...(policy ? { policy } : {}),
      onEvaluation: (evaluation) => {
        decision = evaluation.decision;
      },
    });
    if (!decision)
      throw refused(`This Agent needs the secret ${id}, and its person may not use the Vault.`);
    return decision;
  }

  /** Lets the Vault record the use, and checks again that the Worker may have this version. */
  async function openAllowed(
    declaration: RoutedSecret,
    { grant, reference }: Awaited<ReturnType<typeof current>>,
    planId: string,
    receiptId?: string,
    permissionDecisionId?: string
  ): Promise<string> {
    const { grantId } = grant;
    const { referenceId, currentVersion: version } = reference;
    if (await hasOpenStopRequestForLaunchOffMain(dataRoot, { workspaceId, launchId }))
      throw refused(
        `This Worker was asked to stop and can no longer receive the secret ${declaration.id}.`
      );
    const workerActor = userId
      ? ({ kind: 'agent' as const, id: agent.agentId, responsibleUserId: userId } as const)
      : triggerActor;
    const material = await createVaultUseAuditedBackend({
      backend: vault.backend(),
      db: { dataRoot, scope: 'workspace', workspaceId },
      ownerScope: 'workspace',
      workspaceId,
      actor: workerActor,
      ...(scope.delegatedBy ? { delegatedBy: scope.delegatedBy } : {}),
      ...(permissionDecisionId ? { permissionDecisionId } : {}),
      resolvingPath: 'grant',
      ...{ grantId, planId, launchId, ...(receiptId ? { receiptId } : {}) },
    })
      .resolve({ referenceId, version, reference })
      .catch((error: unknown) => {
        throw refused(
          `The Vault cannot open the secret ${declaration.id} of this Agent now.`,
          error
        );
      });
    // The grant, the secret, a stop wish, or the rights of the person can have changed while the Vault recorded it.
    if (await hasOpenStopRequestForLaunchOffMain(dataRoot, { workspaceId, launchId }))
      throw refused(
        `This Worker was asked to stop and can no longer receive the secret ${declaration.id}.`
      );
    await requireVersion(declaration, version);
    return vaultSecretMaterialToString(material);
  }

  const receiptOf = (planId: string, { grantId, expiresAt }: VaultGrantRecord) => ({
    ...{ planId, grantId, launchId, attemptId, expiresAt },
    exposureClass: 'guest-direct-bytes' as const,
    revocationStatus: 'active' as const,
  });
  /** What the Vault keeps of a file that the Host proved. */
  const fileReceipt = (proof: WorkerCredentialReceipt, grant: VaultGrantRecord) => ({
    ...receiptOf(proof.planId, grant),
    receiptId: proof.receiptId,
    backendSummary: JSON.stringify(proof),
    injectedAt: new Date().toISOString(),
    expectedVersion: proof.materialVersion,
  });

  const environment: Record<string, string> = {};
  const environmentReceipts: Parameters<typeof createVaultInjectionReceiptOffMain>[1][] = [];
  const openedFiles: DeliveredFile[] = [];
  const values: string[] = [];
  for (const declaration of declarations) {
    const { id } = declaration;
    const supply = await current(declaration);
    const { grant, reference } = supply;
    const { grantId, expiresAt } = grant;
    const { currentVersion } = reference;
    const { planId, receiptId } = usesOf(snapshotId, id);
    const binding = files.find(({ declarationId }) => declarationId === id);
    // The Host already prepared the file for one version of one secret.
    const isFile = declaration.visibility === 'runtime-file';
    const plan = {
      planId,
      grantId,
      grantOwner: { ownerScope: 'workspace' as const, workspaceId },
      packageSnapshotId: snapshotId,
      injectionVisibility: declaration.visibility,
      expirationBehavior: expiresAt ? `expires-at:${expiresAt}` : 'grant-lifetime',
      redactionRule: 'exact-resolved-material',
    };
    if (isAsked(declaration)) {
      await createVaultInjectionPlanOffMain(dataRoot, {
        ...plan,
        revocationBehavior: 'refuse-next-request',
        backendCapabilityRequirement: ASKED_AT_CORE,
      });
      continue;
    }
    if (
      isFile &&
      (binding?.material.referenceId !== reference.referenceId ||
        binding.material.version !== currentVersion)
    )
      throw refused(`The secret ${id} of this Agent changed while its Worker started.`);
    await createVaultInjectionPlanOffMain(dataRoot, {
      ...plan,
      ...(isFile
        ? { targetPath: declaration.targetPath }
        : { targetEnvVarName: declaration.targetEnvVarName }),
      revocationBehavior: isFile ? 'revoke-binding-or-fence-placement' : 'stale-session',
      backendCapabilityRequirement: isFile
        ? JSON.stringify(WORKER_CREDENTIAL_FILE_REQUIREMENT)
        : 'runtime-env',
    });
    const value = await open(declaration, supply, planId);
    values.push(value);
    if (declaration.visibility === 'runtime-file') {
      if (binding)
        openedFiles.push({
          ...{ declaration, binding, value, receiptId, version: currentVersion },
          isClosed: false,
        });
      continue;
    }
    environment[declaration.targetEnvVarName] = value;
    environmentReceipts.push({
      ...receiptOf(planId, grant),
      receiptId,
      backendSummary: `runtime-env:${declaration.targetEnvVarName}`,
      injectedAt: '',
      expectedVersion: currentVersion,
    });
  }

  async function deliverFiles(send: SendSecretFile): Promise<void> {
    for (const { declaration, binding, value, receiptId, version } of openedFiles) {
      const { grant } = await current(declaration);
      const protection = await send({
        slot: 'runtime-credential',
        relativePath: addressOf(binding),
        body: Buffer.from(value, 'utf8'),
        beforeDelivery: () => requireVersion(declaration, version),
      });
      const proof = provedReceipt(binding, receiptId, version, protection);
      await createVaultInjectionReceiptOffMain(dataRoot, fileReceipt(proof, grant));
    }
  }

  async function replaceFile(
    { planId, expectedReceiptId, materialVersion, requestId }: SecretFileReplacement,
    send: SendSecretFile,
    beforeSubmit: () => Promise<void>,
    keep: (value: string) => void
  ): Promise<WorkerCredentialReceipt> {
    const file = openedFiles.find(({ binding }) => binding.planId === planId);
    if (!file) throw noSuchFile();
    const { declaration, binding } = file;
    if (file.isClosed || file.receiptId !== expectedReceiptId)
      throw new OperationError(
        'credential_binding_changed',
        'Another replacement of this file came first. Read the current receipt before a new request.',
        409
      );
    file.isClosed = true;
    // Each file has receipts of its own, also when one request names more than one file.
    const receiptId = `${binding.receiptId}_${requestId}`;
    let mayBeSent = false;
    try {
      const supply = await current(declaration);
      if (materialVersion !== supply.reference.currentVersion || materialVersion === file.version)
        throw new OperationError(
          'credential_material_changed',
          'This is not a newer current version of the secret of this file.',
          409
        );
      if (await getVaultInjectionReceiptOffMain(dataRoot, receiptId))
        throw new OperationError(
          'credential_binding_changed',
          'This request was used before. Send a new request.',
          409
        );
      const value = await open(declaration, supply, planId, receiptId);
      keep(value);
      const protection = await send({
        slot: 'runtime-credential-replace',
        relativePath: [addressOf(binding), sha256Hex(expectedReceiptId), sha256Hex(receiptId)].join(
          '/'
        ),
        body: Buffer.from(value, 'utf8'),
        beforeDelivery: async () => {
          // The request is decided before the Host hears of it. After that it goes on without its caller.
          if (!mayBeSent) await beforeSubmit();
          await requireVersion(declaration, materialVersion);
          mayBeSent = true;
        },
      });
      const proof = provedReceipt(binding, receiptId, materialVersion, protection);
      await replaceVaultInjectionReceiptOffMain(dataRoot, {
        previousReceiptId: expectedReceiptId,
        receipt: fileReceipt(proof, supply.grant),
      });
      Object.assign(file, { receiptId, version: materialVersion, isClosed: false });
      return proof;
    } catch (cause) {
      if (!mayBeSent || cause instanceof NanoHostEffectNotEnqueuedError) {
        file.isClosed = false;
        if (cause instanceof OperationError) throw cause;
        throw new OperationError(
          'credential_binding_not_live',
          'The new version did not leave OpenKit, and the Worker still has the earlier one. Try again.',
          409,
          { cause }
        );
      }
      // The file can have the earlier value, the new one or a part of it, so no receipt tells the truth.
      await endVaultInjectionReceiptsOffMain(
        dataRoot,
        [expectedReceiptId, receiptId],
        'stale-session'
      ).catch((error: unknown) =>
        logRedactedErrorCause('worker.secret_file.receipts_not_ended', error, { launchId })
      );
      throw new SecretFileUnknownError({ cause });
    }
  }

  async function useCredentialHelper(
    declarationId: string,
    command: WorkerCredentialHelperCommand,
    requireRun: () => Promise<void>,
    keep: (values: readonly string[]) => void
  ): Promise<WorkerCredentialHelperReply> {
    const declaration = declarations.find(({ id }) => id === declarationId);
    if (!declaration || !isAsked(declaration))
      throw refused('A program asked for a secret that its Agent does not declare for programs.');
    assertCredentialHelperTarget(declaration, command);
    const supply = await current(declaration);
    const { grant, reference } = supply;
    const { currentVersion: version, displayName } = reference;
    const { planId } = usesOf(snapshotId, declarationId);
    const receiptId = `receipt_${randomUUID()}`;
    const material = await open(declaration, supply, planId, receiptId);
    const { body, expiresAt } = answerCredentialHelper(command, material, {
      displayName,
      grantExpiresAt: grant.expiresAt,
    });
    const reply = WorkerCredentialHelperReplySchema.parse({
      ...{ receiptId, materialGeneration: version },
      ...body,
    });
    if (Buffer.byteLength(JSON.stringify(reply)) > WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES)
      throw refused(`The answer for the secret ${declarationId} is too long.`);
    if ('credential' in reply) keep(credentialHelperComparisonValues(command, reply));
    // The run or the right can have ended while the Vault opened the secret.
    await requireRun();
    await requireVersion(declaration, version);
    const { protocol, operation } = command;
    await createVaultInjectionReceiptOffMain(dataRoot, {
      ...receiptOf(planId, grant),
      ...{ receiptId, expiresAt, expectedVersion: version },
      exposureClass: protocol === 'ssh-agent' ? 'mediated-handle' : 'guest-direct-bytes',
      backendSummary: `credential-helper:${protocol}:${operation}-produced`,
      injectedAt: new Date().toISOString(),
    });
    return reply;
  }

  return {
    environment,
    values,
    useCredentialHelper,
    deliverFiles,
    replaceFile,
    delivered: async () => {
      const injectedAt = new Date().toISOString();
      for (const receipt of environmentReceipts)
        await createVaultInjectionReceiptOffMain(dataRoot, { ...receipt, injectedAt });
    },
  };
}

/** No Worker that runs has a file under this plan. */
export const noSuchFile = () =>
  new OperationError(
    'credential_binding_not_found',
    'No Worker of this conversation has a secret file under this plan.',
    404
  );
