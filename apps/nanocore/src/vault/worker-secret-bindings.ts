import type { WorkerCredentialReceipt } from '@openkit/config-schema';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { recordVaultChange } from './recorded-vault-change.js';
import { recordVaultAuditEvent } from './vault-admin-audit-events.js';
import {
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  getVaultReferenceOffMain,
} from './vault-storage.js';
import {
  governWorkspaceVaultEffect,
  type WorkspaceVaultPolicyOwner,
} from './workspace-vault-policy.js';

/*
 * What a person can do about one stored secret that a running Worker has. The Vault decides who may do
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

/** Replaces the secret in one file of a running Worker, when the Policy of its Workspace allows it. */
export async function replaceSecretBinding(
  owner: WorkspaceVaultPolicyOwner & { readonly replaceSecretFile?: ReplaceSecretFile | undefined },
  {
    workspaceId,
    bindingThreadId: threadId,
    ...replacement
  }: SecretFileReplacement & { readonly workspaceId: string; readonly bindingThreadId: string },
  context: AdmittedOperationContext
): Promise<WorkerCredentialReceipt> {
  const { coreDb, replaceSecretFile } = owner;
  if (!coreDb || !replaceSecretFile)
    throw new OperationError(UNAVAILABLE.code, UNAVAILABLE.message, 503);
  const { dataRoot } = coreDb;
  const { planId, expectedReceiptId, requestId } = replacement;
  const readBinding = async () => {
    const plan = await getVaultInjectionPlanOffMain(dataRoot, planId);
    const workspace = { ownerScope: 'workspace', workspaceId } as const;
    const grant = plan && (await getVaultGrantOffMain(dataRoot, workspace, plan.grantId));
    const reference =
      grant && (await getVaultReferenceOffMain(dataRoot, workspace, grant.vaultReferenceId));
    if (!reference || grant.workspaceId !== workspaceId)
      throw new OperationError(
        'credential_binding_not_found',
        'This Workspace has no use of a secret under this plan.',
        404
      );
    return { plan, grant, reference };
  };
  const { plan, grant, reference } = await readBinding();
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
        readFacts: async () => {
          const latest = await readBinding();
          return {
            planStatus: latest.plan.status,
            grantStatus: latest.grant.status,
            referenceStatus: latest.reference.status,
            currentVersion: latest.reference.currentVersion,
          };
        },
        run: (_decisionId, beforeSubmit) =>
          replaceSecretFile({ workspaceId, threadId }, replacement, beforeSubmit),
      }),
    (outcome) =>
      recordVaultAuditEvent({
        coreDb,
        workspaceId,
        requestId,
        actor: context.actorRef,
        action: 'vault.binding-replace',
        resource: `vault-injection-plan:${planId}`,
        vaultGrantId: grant.grantId,
        outcome,
        summary: {
          succeeded: 'A running Worker got the current version of a secret in its file.',
          failed: 'A running Worker did not get a new version of a secret.',
          unknown:
            'Nobody knows whether a Worker got a new version of a secret, so it was stopped.',
        }[outcome],
      })
  );
}
