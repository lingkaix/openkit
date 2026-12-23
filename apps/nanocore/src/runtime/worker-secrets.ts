import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { ResolvedAgentManifest } from '../agents/setup-resolver.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import {
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';

/*
 * The stored secrets of a Workspace that a Worker gets in its environment.
 *
 * A secret goes into one Sandbox, which serves one Turn and is never used again. Every Turn asks the
 * Vault anew, so an ended grant or a revoked secret keeps the next Worker from starting. A withdrawal
 * also stops each Worker that already has the secret, because nobody can take the value back.
 */

type Declaration = AgentEnvironmentPackage['credentials']['declarations'][number];
type EnvironmentSecret = Extract<Declaration, { visibility: 'runtime-env' }>;
/** What a package says about its secrets: their names and grants, never their values. */
export type WorkerSecretSupply = Pick<AgentEnvironmentPackage, 'credentials' | 'vault'>;

/** Who the Turn runs for, as its admission recorded it. */
export type WorkerSecretAuthority = Parameters<typeof selectorForSchedulerAdmission>[0];

/** The opened secrets of one Worker. */
export interface OpenedWorkerSecrets {
  /** The value of each environment name. */
  readonly environment: Readonly<Record<string, string>>;
  /** Records that the session of the Worker has them. */
  readonly delivered: () => Promise<void>;
}

/** The ways to hand over a secret that an Agent can declare and this Core does not have. */
const WITHOUT_ROUTE = {
  'codex-login': 'as a Codex login',
  'credential-helper': 'through a credential helper',
  'external-handle': 'through an SSH agent',
  'runtime-file': 'as a file',
  'sandbox-provider': 'through a provider of the Sandbox',
} as const;

const refused = (message: string, cause?: unknown) =>
  new OperationError('worker-secret-unavailable', message, 409, { cause });

function requireEnvironmentSecret(declaration: Declaration): EnvironmentSecret {
  if (declaration.visibility === 'runtime-env') return declaration;
  const way =
    declaration.visibility === 'runtime-token' ? declaration.consumer : declaration.visibility;
  throw refused(
    `This Agent needs the secret ${declaration.id} ${WITHOUT_ROUTE[way]}. This Core cannot hand it over that way.`
  );
}

/** The grant and the secret behind it, when a Worker of this Agent may have them now. */
async function requireCurrent(
  dataRoot: string,
  worker: { readonly workspaceId: string; readonly agentId: string; readonly launchId: string },
  { id, vaultGrantId }: EnvironmentSecret
) {
  const { workspaceId } = worker;
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  const grant = await getVaultGrantOffMain(dataRoot, owner, vaultGrantId);
  const reference =
    grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
  if (
    !grant ||
    !reference ||
    !allowsGrantUse(grant, { ...worker, injectionPath: 'runtime-env', capabilityId: null }) ||
    grant.workspaceId !== workspaceId ||
    reference.workspaceId !== workspaceId ||
    reference.status !== 'active'
  )
    throw refused(`This Agent needs the secret ${id}, and no current grant gives it.`);
  return { grant, reference };
}

/** Resolves the secrets that an Agent declares into what its package says about them. */
export async function readWorkerSecretSupply(
  dataRoot: string,
  worker: { readonly workspaceId: string; readonly launchId: string },
  { id: agentId, sandbox }: Pick<ResolvedAgentManifest, 'id' | 'sandbox'>,
  mayUseVault: boolean
): Promise<WorkerSecretSupply> {
  const declarations = (sandbox?.credentialDeclarations ?? []).map(requireEnvironmentSecret);
  const [first] = declarations;
  if (first && !mayUseVault)
    throw refused(
      `This Agent needs the secret ${first.id}, and the rules of this Thread do not allow it the Vault.`
    );
  const grants = new Map<string, AgentEnvironmentPackage['vault']['grants'][number]>();
  const references = new Map<string, AgentEnvironmentPackage['vault']['references'][number]>();
  for (const declaration of declarations) {
    const { grant, reference } = await requireCurrent(
      dataRoot,
      { ...worker, agentId },
      declaration
    );
    const { grantId, expiresAt } = grant;
    const { referenceId } = reference;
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
  }
  return {
    credentials: { declarations },
    vault: { grants: [...grants.values()], references: [...references.values()] },
  };
}

/**
 * Opens the secrets that a package declares, right before the session of its Worker starts.
 *
 * The Vault plans and records each use before the value exists in this process. The value goes only
 * into the environment of the session. The caller keeps it out of everything that the run leaves.
 */
export async function openWorkerSecrets(
  { dataRoot, vault }: Pick<CoreServices, 'dataRoot' | 'vault'>,
  { scope, snapshotId, agent, runtime, credentials }: AgentEnvironmentPackage,
  authority: WorkerSecretAuthority,
  attemptId: string
): Promise<OpenedWorkerSecrets> {
  const declarations = credentials.declarations.map(requireEnvironmentSecret);
  const { workspaceId, launchId, triggerActor } = scope;
  if (declarations.length > 0 && runtime.session?.reuse !== 'never')
    throw refused('A Worker with a secret needs a Sandbox that is not used again.');

  const current = (declaration: EnvironmentSecret) =>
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

  const environment: Record<string, string> = {};
  const receipts: Parameters<typeof createVaultInjectionReceiptOffMain>[1][] = [];
  for (const declaration of declarations) {
    const { id, targetEnvVarName } = declaration;
    const { grant, reference } = await current(declaration);
    const { grantId, expiresAt } = grant;
    const { referenceId, currentVersion } = reference;
    const planId = `plan_${snapshotId}_${id}`;
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId,
      grantId,
      grantOwner: { ownerScope: 'workspace', workspaceId },
      packageSnapshotId: snapshotId,
      injectionVisibility: 'runtime-env',
      targetEnvVarName,
      expirationBehavior: expiresAt ? `expires-at:${expiresAt}` : 'grant-lifetime',
      revocationBehavior: 'stale-session',
      redactionRule: 'exact-resolved-material',
      backendCapabilityRequirement: 'runtime-env',
    });
    environment[targetEnvVarName] = vaultSecretMaterialToString(
      await createVaultUseAuditedBackend({
        backend: vault.backend(),
        db: { dataRoot, scope: 'workspace', workspaceId },
        ownerScope: 'workspace',
        workspaceId,
        actor: triggerActor,
        resolvingPath: 'grant',
        grantId,
        planId,
        launchId,
      })
        .resolve({ referenceId, version: currentVersion, reference })
        .catch((error: unknown) => {
          throw refused(`The Vault cannot open the secret ${id} of this Agent now.`, error);
        })
    );
    // The grant, the secret or the rights of the person can have ended while the Vault recorded it.
    if ((await current(declaration)).reference.currentVersion !== currentVersion)
      throw refused(`The secret ${id} of this Agent changed while its Worker started.`);
    receipts.push({
      receiptId: `receipt_${snapshotId}_${id}`,
      planId,
      grantId,
      launchId,
      attemptId,
      exposureClass: 'guest-direct-bytes',
      backendSummary: `runtime-env:${targetEnvVarName}`,
      injectedAt: '',
      expiresAt,
      revocationStatus: 'active',
      expectedVersion: currentVersion,
    });
  }
  return {
    environment,
    delivered: async () => {
      const injectedAt = new Date().toISOString();
      for (const receipt of receipts)
        await createVaultInjectionReceiptOffMain(dataRoot, { ...receipt, injectedAt });
    },
  };
}
