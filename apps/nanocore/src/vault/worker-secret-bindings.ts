import {
  type CredentialHolders,
  type OperationOutput,
  type VaultBindingDeliveryProof,
  VaultBindingDeliveryProofSchema,
} from '@openkit/app-api-schemas';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readAgentEnvironmentPackageSnapshotByIdOffMain } from '../runtime/aep-snapshot-store.js';
import { listOpenExecutionSandboxesOffMain } from '../runtime/execution-turn-storage-ops.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { RecordVaultChange } from './recorded-vault-change.js';
import { recordVaultChange } from './recorded-vault-change.js';
import { recordVaultAuditEvent } from './vault-admin-audit-events.js';
import {
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  getVaultUseRecordOffMain,
  listVaultUseRecordsOffMain,
  markUseIdsStopRequestedOffMain,
} from './vault-storage.js';
import {
  governWorkspaceVaultEffect,
  type WorkspaceVaultPolicyOwner,
} from './workspace-vault-policy.js';

/*
 * What a person can do about one stored secret of one Worker. The Vault decides who may do
 * it and records that. Execution owns the Worker, and proves what became of its file.
 */

/** A newer version of a secret for a file that a Worker has. */
export interface SecretFileReplacement {
  readonly useId: string;
  readonly materialVersion: number;
  readonly requestId: string;
}

/**
 * Gives a running Worker a newer version of a secret in the file that it has. Execution owns it.
 *
 * It returns when the Host proved the whole new version. When nobody knows whether it is there, it fails
 * with `VaultChangeUnknownError` and stops the Worker. After every other failure the Worker still has
 * the earlier version.
 *
 * @param beforeSubmit Runs before the new version leaves Core. When it fails, nothing leaves.
 */
export type ReplaceSecretFile = (
  place: { readonly workspaceId: string; readonly threadId: string; readonly launchId: string },
  replacement: SecretFileReplacement,
  beforeSubmit: () => Promise<void>
) => Promise<VaultBindingDeliveryProof>;

const UNAVAILABLE = {
  code: 'credential_binding_unavailable',
  message: 'Credential binding operation is unavailable.',
} as const;

/** One use of a secret by the Worker of one conversation, as an operation names it. */
interface SecretUse {
  readonly workspaceId: string;
  readonly bindingThreadId: string;
  readonly useId: string;
}

/** Reads the use with its grant and its secret, or refuses names that do not belong together. */
async function readSecretUse(
  dataRoot: string,
  { workspaceId, bindingThreadId, useId }: SecretUse,
  signal?: AbortSignal
) {
  const workspace = { ownerScope: 'workspace', workspaceId } as const;
  const use = await getVaultUseRecordOffMain(dataRoot, workspace, useId);
  const grant =
    use?.grantId && use.outcome === 'succeeded' && use.workspaceId === workspaceId
      ? await getVaultGrantOffMain(dataRoot, workspace, use.grantId)
      : null;
  const reference =
    grant && (await getVaultReferenceOffMain(dataRoot, workspace, grant.vaultReferenceId));

  if (use && grant && reference && grant.workspaceId === workspaceId) {
    const proof = use.deliveryProof;
    if (proof && typeof proof.threadId === 'string') {
      if (proof.threadId === bindingThreadId) return { use, grant, reference };
    } else if (proof && typeof proof.packageSnapshotId === 'string') {
      const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
        access: 'read',
        signal,
      });
      const read = await readAgentEnvironmentPackageSnapshotByIdOffMain(
        { workspaceId, databasePath },
        proof.packageSnapshotId,
        signal
      );
      if (read?.snapshot.scope.threadId === bindingThreadId) return { use, grant, reference };
    } else if (use.launchId) {
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, signal).catch(
        () => []
      );
      const belongsToThread = openSandboxes.some(
        (sandbox) =>
          (sandbox.launchId === use.launchId &&
            sandbox.workspaceId === workspaceId &&
            sandbox.threadId === bindingThreadId) ||
          sandbox.members.some(
            (member) =>
              member.launchId === use.launchId &&
              member.workspaceId === workspaceId &&
              member.threadId === bindingThreadId
          )
      );
      if (belongsToThread) return { use, grant, reference };
    }
  }
  throw new OperationError(
    'credential_binding_not_found',
    'No Worker of this conversation has a use of a secret under this id.',
    404
  );
}

/** The facts behind a decision of the saved Policy about one use, as they are now. */
const factsOf = ({ use, grant, reference }: Awaited<ReturnType<typeof readSecretUse>>) => ({
  useOutcome: use.outcome,
  stopRequestedAt: use.stopRequestedAt ?? null,
  grantStatus: grant.status,
  referenceStatus: reference.status,
  currentVersion: reference.currentVersion,
});

/** Returns whether a newer file delivery replaced `useId` on the same Worker launch. */
async function isSupersededFileUse(
  dataRoot: string,
  workspaceId: string,
  launchId: string,
  useId: string
): Promise<boolean> {
  const uses = await listVaultUseRecordsOffMain(
    dataRoot,
    { ownerScope: 'workspace', workspaceId },
    { launchId, outcome: 'succeeded' }
  );
  return uses.some(
    (entry) => entry.useId !== useId && entry.deliveryProof?.previousUseId === useId
  );
}

/** Replaces the secret in one file of a running Worker, when the Policy of its Workspace allows it. */
export async function replaceSecretBinding(
  owner: WorkspaceVaultPolicyOwner & { readonly replaceSecretFile?: ReplaceSecretFile | undefined },
  { workspaceId, bindingThreadId: threadId, ...replacement }: SecretFileReplacement & SecretUse,
  context: AdmittedOperationContext
): Promise<VaultBindingDeliveryProof> {
  const { coreDb, replaceSecretFile } = owner;
  if (!coreDb || !replaceSecretFile)
    throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { useId, requestId } = replacement;
  const readUse = () =>
    readSecretUse(
      coreDb.dataRoot,
      { workspaceId, bindingThreadId: threadId, useId },
      context.signal
    );
  const { use, grant, reference } = await readUse();
  if (use.injectionPath !== 'runtime-file')
    throw new OperationError(
      UNAVAILABLE.code,
      'Only a secret in a file can be replaced while the Worker runs. The next Worker gets the current version.',
      409
    );
  const { launchId } = use;
  if (!launchId)
    throw new OperationError(
      'credential_binding_not_found',
      'No Worker of this conversation has a use of a secret under this id.',
      404
    );
  return recordVaultChange(
    () =>
      governWorkspaceVaultEffect(owner, context, {
        operation: 'vault.binding-replace',
        right: 'vault.use',
        workspaceId,
        references: {
          useId,
          workspaceId,
          requestId,
          grantId: grant.grantId,
          referenceId: reference.referenceId,
        },
        lineage: { contextSummary: { requestId, threadId, useId } },
        unavailable: UNAVAILABLE,
        readFacts: async () => factsOf(await readUse()),
        run: (_decisionId, beforeSubmit) =>
          replaceSecretFile({ workspaceId, threadId, launchId }, replacement, beforeSubmit),
      }),
    (outcome) =>
      recordVaultAuditEvent({
        coreDb,
        workspaceId,
        requestId,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        ...(context.authentication ? { authentication: context.authentication } : {}),
        action: 'vault.binding-replace',
        resource: `vault-use:${useId}`,
        vaultGrantId: grant.grantId,
        outcome,
        summary: {
          succeeded: 'A running Worker got the current version of a secret in its file.',
          failed: 'A running Worker did not get a new version of a secret.',
          unknown: 'Nobody knows whether a running Worker got a new version of a secret.',
        }[outcome],
      })
  );
}

/** Withdraws the use of a secret at the start of one Worker, stops that Worker, and reports holder status. */
export type WithdrawFromWorker = (
  use: { readonly useId: string; readonly launchId: string; readonly workspaceId: string },
  store: () => Promise<void>,
  record: RecordVaultChange,
  context: AdmittedOperationContext,
  auditScope: { readonly workspaceId: string; readonly resource: string; readonly grantId: string }
) => Promise<{
  readonly stoppedTurns: CredentialHolders;
  readonly stillMayHave: CredentialHolders;
}>;

/**
 * Takes a secret back from the one Worker that got it at its start, when the Policy of its Workspace
 * allows it. Nobody can take the value out of a Sandbox, so the Worker is stopped, as after the
 * withdrawal of the grant. The grant stays, and the next Worker gets the secret again.
 *
 * A repeat asks for the proof of the stop again.
 */
export async function revokeSecretBinding(
  owner: WorkspaceVaultPolicyOwner & { readonly withdrawFromWorker: WithdrawFromWorker },
  input: SecretUse & { readonly requestId: string },
  context: AdmittedOperationContext
): Promise<OperationOutput<'vault.binding-revoke'>> {
  const { coreDb, withdrawFromWorker } = owner;
  if (!coreDb) throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { dataRoot } = coreDb;
  const { workspaceId, bindingThreadId: threadId, useId, requestId } = input;
  const { use, grant, reference } = await readSecretUse(dataRoot, input, context.signal);
  if (use.injectionPath !== 'runtime-file' && use.injectionPath !== 'runtime-env')
    throw new OperationError(
      UNAVAILABLE.code,
      'Only a secret that the Worker got at its start can be taken back from one Worker. For a credential program or the SSH agent, withdraw the grant with vault.grant-revoke: OpenKit then refuses the next request.',
      409
    );
  const { launchId } = use;
  if (!launchId)
    throw new OperationError(
      'credential_binding_not_found',
      'This use of a secret has no Worker launch.',
      404
    );
  if (await isSupersededFileUse(dataRoot, workspaceId, launchId, useId))
    throw new OperationError(
      'credential_binding_changed',
      'This use does not count any more. Read vault.use-list and name the current one for this file.',
      409
    );
  const alreadyRequested = use.stopRequestedAt !== null || use.holderEndedAt !== null;
  const { stoppedTurns, stillMayHave } = await governWorkspaceVaultEffect(owner, context, {
    operation: 'vault.binding-revoke',
    right: 'vault.use',
    workspaceId,
    references: {
      useId,
      workspaceId,
      requestId,
      grantId: grant.grantId,
      referenceId: reference.referenceId,
    },
    lineage: { contextSummary: { requestId, threadId, useId } },
    unavailable: UNAVAILABLE,
    readFacts: async () => factsOf(await readSecretUse(dataRoot, input, context.signal)),
    run: (_decisionId, beforeSubmit) =>
      withdrawFromWorker(
        { useId, launchId, workspaceId },
        async () => {
          await beforeSubmit();
          const { markedCount } = await markUseIdsStopRequestedOffMain(
            dataRoot,
            { ownerScope: 'workspace', workspaceId },
            [useId]
          );
          if (markedCount === 0 && !alreadyRequested)
            throw new OperationError(
              'recovery_required',
              'OpenKit could not record the stop request for this Worker secret use.',
              409
            );
        },
        (outcome) =>
          recordVaultAuditEvent({
            coreDb,
            workspaceId,
            requestId,
            actor: context.actorRef,
            ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
            ...(context.authentication ? { authentication: context.authentication } : {}),
            action: 'vault.binding-revoke',
            resource: `vault-use:${useId}`,
            vaultGrantId: grant.grantId,
            outcome,
            summary: {
              succeeded:
                'A person revoked the use of a secret by one Worker. The Worker can have the value until the stop of its Sandbox is proved.',
              failed: 'The use of a secret by one Worker was not revoked.',
              unknown: 'Nobody knows whether the use of a secret by one Worker was revoked.',
            }[outcome],
          }),
        context,
        { workspaceId, resource: `vault-use:${useId}`, grantId: grant.grantId }
      ),
  });
  const allStopped =
    stillMayHave.turns.length === 0 &&
    stillMayHave.hiddenCount === 0 &&
    (stillMayHave.programs?.length ?? 0) === 0 &&
    stillMayHave.complete;
  return {
    useId,
    state: allStopped ? 'removed' : 'stopping',
    fenceRef: null,
    stoppedTurns,
    stillMayHave,
  };
}

/**
 * Reads the proof that a Worker got one version of a secret in its file. It delivers nothing: only the
 * start of a Worker does, and `replaceSecretBinding` gives a newer version.
 */
export async function readSecretDelivery(
  { coreDb }: Pick<WorkspaceVaultPolicyOwner, 'coreDb'>,
  input: SecretUse & {
    readonly materialVersion: number;
    readonly requestId: string;
  },
  context: AdmittedOperationContext
): Promise<VaultBindingDeliveryProof> {
  if (!coreDb || context.kind !== 'public')
    throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { dataRoot } = coreDb;
  const { workspaceId, useId, materialVersion, requestId } = input;
  const { use, grant } = await readSecretUse(dataRoot, input, context.signal);
  if (use.injectionPath !== 'runtime-file')
    throw new OperationError(
      UNAVAILABLE.code,
      'Only the delivery of a file has a proof of its version and its protection. vault.use-list shows every other delivery.',
      409
    );
  const superseded =
    use.launchId !== null &&
    (await isSupersededFileUse(dataRoot, workspaceId, use.launchId, useId));
  const candidate =
    !superseded && use.stopRequestedAt === null && use.deliveredAt !== null && use.deliveryProof
      ? VaultBindingDeliveryProofSchema.safeParse({
          declarationId: use.deliveryProof.declarationId,
          useId: use.deliveryProof.useId,
          materialVersion: use.deliveryProof.materialVersion,
          access: use.deliveryProof.access,
          realizedProtection: use.deliveryProof.realizedProtection,
        })
      : null;
  const proof = candidate?.success ? candidate.data : null;
  if (proof?.materialVersion !== materialVersion)
    throw new OperationError(
      'credential_binding_not_live',
      'OpenKit has no current proof that a Worker got this version of the secret under this use. OpenKit gives a secret to a Worker only when it starts the Worker. To give a newer version to a running Worker, use vault.binding-replace.',
      409
    );
  await recordVaultAuditEvent({
    coreDb,
    workspaceId,
    requestId,
    actor: context.actorRef,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    ...(context.authentication ? { authentication: context.authentication } : {}),
    action: 'vault.binding-deliver',
    resource: `vault-use:${useId}`,
    vaultGrantId: grant.grantId,
    outcome: 'succeeded',
    summary: 'A person read the proof that a Worker got a secret in its file.',
  });
  return proof;
}
