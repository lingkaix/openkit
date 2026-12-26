import type { CredentialHolders, OperationOutput } from '@openkit/app-api-schemas';
import {
  type WorkerCredentialReceipt,
  WorkerCredentialReceiptSchema,
} from '@openkit/config-schema';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readAgentEnvironmentPackageSnapshotByIdOffMain } from '../runtime/aep-snapshot-store.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type RecordVaultChange, recordVaultChange } from './recorded-vault-change.js';
import { recordVaultAuditEvent } from './vault-admin-audit-events.js';
import {
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  getVaultInjectionReceiptOffMain,
  getVaultReferenceOffMain,
  markPlanLaunchStopRequestedOffMain,
  recoverRevokedVaultBindingOffMain,
  VaultWithdrawalUnfinishedError,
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
  readonly planId: string;
  readonly expectedReceiptId: string;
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
  place: { readonly workspaceId: string; readonly threadId: string },
  replacement: SecretFileReplacement,
  beforeSubmit: () => Promise<void>
) => Promise<WorkerCredentialReceipt>;

const UNAVAILABLE = {
  code: 'credential_binding_unavailable',
  message: 'Credential binding operation is unavailable.',
} as const;

/** One use of a secret by the Worker of one conversation, as an operation names it. */
interface SecretUse {
  readonly workspaceId: string;
  readonly bindingThreadId: string;
  readonly planId: string;
}

/** Reads the use with its grant and its secret, or refuses names that do not belong together. */
async function readSecretUse(
  dataRoot: string,
  { workspaceId, bindingThreadId, planId }: SecretUse,
  signal?: AbortSignal
) {
  const plan = await getVaultInjectionPlanOffMain(dataRoot, planId);
  const workspace = { ownerScope: 'workspace', workspaceId } as const;
  const grant = plan && (await getVaultGrantOffMain(dataRoot, workspace, plan.grantId));
  const reference =
    grant && (await getVaultReferenceOffMain(dataRoot, workspace, grant.vaultReferenceId));
  if (reference && plan.packageSnapshotId && grant.workspaceId === workspaceId) {
    const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal,
    });
    const place = { workspaceId, databasePath };
    const snapshotId = plan.packageSnapshotId;
    const read = await readAgentEnvironmentPackageSnapshotByIdOffMain(place, snapshotId, signal);
    if (read?.snapshot.scope.threadId === bindingThreadId) return { plan, grant, reference };
  }
  throw new OperationError(
    'credential_binding_not_found',
    'No Worker of this conversation has a use of a secret under this plan.',
    404
  );
}

/** The facts behind a decision of the saved Policy about one use, as they are now. */
const factsOf = ({ plan, grant, reference }: Awaited<ReturnType<typeof readSecretUse>>) => ({
  planStatus: plan.status,
  grantStatus: grant.status,
  referenceStatus: reference.status,
  currentVersion: reference.currentVersion,
});

/** Replaces the secret in one file of a running Worker, when the Policy of its Workspace allows it. */
export async function replaceSecretBinding(
  owner: WorkspaceVaultPolicyOwner & { readonly replaceSecretFile?: ReplaceSecretFile | undefined },
  { workspaceId, bindingThreadId: threadId, ...replacement }: SecretFileReplacement & SecretUse,
  context: AdmittedOperationContext
): Promise<WorkerCredentialReceipt> {
  const { coreDb, replaceSecretFile } = owner;
  if (!coreDb || !replaceSecretFile)
    throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { planId, expectedReceiptId, requestId } = replacement;
  const readUse = () =>
    readSecretUse(
      coreDb.dataRoot,
      { workspaceId, bindingThreadId: threadId, planId },
      context.signal
    );
  const { plan, grant, reference } = await readUse();
  if (plan.injectionVisibility !== 'runtime-file')
    throw new OperationError(
      UNAVAILABLE.code,
      'Only a secret in a file can be replaced while the Worker runs. The next Worker gets the current version.',
      409
    );
  return recordVaultChange(
    () =>
      governWorkspaceVaultEffect(owner, context, {
        operation: 'vault.binding-replace',
        right: 'vault.use',
        workspaceId,
        references: {
          ...{ planId, workspaceId, requestId, receiptId: expectedReceiptId },
          ...{ grantId: grant.grantId, referenceId: reference.referenceId },
        },
        lineage: { contextSummary: { requestId, threadId, planId } },
        unavailable: UNAVAILABLE,
        readFacts: async () => factsOf(await readUse()),
        run: (_decisionId, beforeSubmit) =>
          replaceSecretFile({ workspaceId, threadId }, replacement, beforeSubmit),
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
        resource: `vault-injection-plan:${planId}`,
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
  use: { readonly planId: string; readonly launchId: string },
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
  input: SecretUse & { readonly expectedReceiptId: string; readonly requestId: string },
  context: AdmittedOperationContext
): Promise<OperationOutput<'vault.binding-revoke'>> {
  const { coreDb, withdrawFromWorker } = owner;
  if (!coreDb) throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { dataRoot } = coreDb;
  const { workspaceId, bindingThreadId: threadId, planId, requestId } = input;
  const { expectedReceiptId: receiptId } = input;
  const { plan, grant, reference } = await readSecretUse(dataRoot, input, context.signal);
  if (!['runtime-file', 'runtime-env'].includes(plan.injectionVisibility))
    throw new OperationError(
      UNAVAILABLE.code,
      'Only a secret that the Worker got at its start can be taken back from one Worker. For a credential program or the SSH agent, withdraw the grant with vault.grant-revoke: OpenKit then refuses the next request.',
      409
    );
  const receipt = await getVaultInjectionReceiptOffMain(dataRoot, receiptId);
  const launchId = receipt?.planId === planId && receipt.launchId;
  if (!launchId)
    throw new OperationError(
      'credential_binding_not_found',
      'This use of a secret has no such receipt.',
      404
    );
  const isRevoked = plan.status === 'revoked';
  // A withdrawal leaves the receipt that counted then as a stale session. A replacement revokes the one before.
  if (receipt.revocationStatus !== (isRevoked ? 'stale-session' : 'active'))
    throw new OperationError(
      'credential_binding_changed',
      'This receipt does not count any more. Read vault.injection-receipt-list and name the active one of this plan. When it has none, OpenKit already asked the Worker to stop.',
      409
    );
  const { stoppedTurns, stillMayHave } = await governWorkspaceVaultEffect(owner, context, {
    operation: 'vault.binding-revoke',
    right: 'vault.use',
    workspaceId,
    references: {
      ...{ planId, workspaceId, requestId, receiptId },
      ...{ grantId: grant.grantId, referenceId: reference.referenceId },
    },
    lineage: { contextSummary: { requestId, threadId, planId } },
    unavailable: UNAVAILABLE,
    readFacts: async () => factsOf(await readSecretUse(dataRoot, input, context.signal)),
    run: (_decisionId, beforeSubmit) =>
      withdrawFromWorker(
        { planId, launchId },
        async () => {
          await beforeSubmit();
          const { markedCount } = await markPlanLaunchStopRequestedOffMain(dataRoot, {
            ownerScope: 'workspace',
            workspaceId,
            planId,
            launchId,
          });
          if (markedCount === 0 && !isRevoked)
            throw new OperationError(
              'recovery_required',
              'OpenKit could not record the stop request for this Worker secret use.',
              409
            );
          if (!isRevoked) {
            try {
              await recoverRevokedVaultBindingOffMain(dataRoot, { planId, launchId });
            } catch (error) {
              throw new VaultWithdrawalUnfinishedError(undefined, { cause: error });
            }
          }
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
            resource: `vault-injection-plan:${planId}`,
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
        { workspaceId, resource: `vault-injection-plan:${planId}`, grantId: grant.grantId }
      ),
  });
  const allStopped =
    stillMayHave.turns.length === 0 && stillMayHave.hiddenCount === 0 && stillMayHave.complete;
  return {
    planId,
    receiptId,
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
    readonly receiptId: string;
    readonly materialVersion: number;
    readonly requestId: string;
  },
  context: AdmittedOperationContext
): Promise<WorkerCredentialReceipt> {
  if (!coreDb || context.kind !== 'public')
    throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { dataRoot } = coreDb;
  const { workspaceId, planId, receiptId, materialVersion, requestId } = input;
  const { plan, grant } = await readSecretUse(dataRoot, input, context.signal);
  if (plan.injectionVisibility !== 'runtime-file')
    throw new OperationError(
      UNAVAILABLE.code,
      'Only the delivery of a file has a proof of its version and its protection. vault.injection-receipt-list shows the receipts of every other delivery.',
      409
    );
  const receipt = await getVaultInjectionReceiptOffMain(dataRoot, receiptId);
  const proof =
    receipt?.planId === planId && receipt.revocationStatus === 'active'
      ? WorkerCredentialReceiptSchema.parse(JSON.parse(receipt.backendSummary))
      : null;
  if (proof?.materialVersion !== materialVersion)
    throw new OperationError(
      'credential_binding_not_live',
      'OpenKit has no current proof that a Worker got this version of the secret under this receipt. OpenKit gives a secret to a Worker only when it starts the Worker. To give a newer version to a running Worker, use vault.binding-replace.',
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
    resource: `vault-injection-plan:${planId}`,
    vaultGrantId: grant.grantId,
    outcome: 'succeeded',
    summary: 'A person read the proof that a Worker got a secret in its file.',
  });
  return proof;
}
