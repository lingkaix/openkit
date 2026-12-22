import type { AgentEnvironmentPackage, ResolvedWorkspaceMcpServer } from '@openkit/config-schema';
import { type ActorRef, responsibleUserIdForActor } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { OperationError } from '../operation-error.js';
import { isTargetIssuedEffectAuthority } from '../storage/workspace-import-authority.js';
import { isCurrentServerMcpMaterial } from '../vault/server-mcp-authority.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import {
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import type { WorkerMcpGatewayCredentials } from './worker-mcp-gateway.js';

/** What Core does at a tool server. A grant can name one of them. */
export type ToolServerOperation = 'mcp.list-tools' | 'mcp.call-tool';

/** Who uses the credentials of one tool server, and for which recorded call. */
export interface ToolCredentialUse {
  readonly server: ResolvedWorkspaceMcpServer;
  readonly environment: AgentEnvironmentPackage;
  readonly operation: ToolServerOperation;
  readonly callId: string;
  /** The person who approved the call, or the actor of the Turn. */
  readonly actor: ActorRef;
}

/** The opened credentials of one tool server. They stay in Core and in its connection to the server. */
export interface ToolCredentials {
  readonly material?: WorkerMcpGatewayCredentials;
  readonly grantIds: readonly string[];
  /** Fails when a grant or its credential changed since it was opened. */
  readonly check: () => Promise<void>;
  /** Records that the server received them. */
  readonly delivered: () => Promise<void>;
}

/**
 * Opens the credentials that the catalog names for one tool server.
 *
 * Each opening is recorded in the Vault before the material exists in this process. The Worker learns
 * only that a credential cannot be used now, never which one or why.
 */
export async function openToolCredentials(
  dataRoot: string,
  vault: VaultUnlockState,
  use: ToolCredentialUse
): Promise<ToolCredentials> {
  const { server, environment, operation, callId, actor } = use;
  const { workspaceId, launchId } = environment.scope;
  if (server.credentialBindings.length === 0)
    return { grantIds: [], check: async () => {}, delivered: async () => {} };
  const isShared = server.scope === 'server';
  const owner = isShared
    ? ({ ownerScope: 'server' } as const)
    : ({ ownerScope: 'workspace', workspaceId } as const);

  /** The grant and the credential behind it, when this use is allowed to have them now. */
  const requireCurrent = async (grantId: string) => {
    const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
    const reference =
      grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
    const backend = vault.backend();
    if (
      !grant ||
      !reference ||
      !mayUse(use, grant, reference) ||
      reference.backendKind !== backend.kind ||
      (isShared && !isCurrentServerMcpMaterial(backend, reference))
    )
      throw new Error('The grant of a tool server is not current.');
    return { grant, reference, backend };
  };

  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  let bearer: string | undefined;
  const opened: {
    readonly grant: VaultGrantRecord;
    readonly version: number;
    readonly planId: string;
    readonly receiptId: string;
    readonly summary: string;
  }[] = [];
  try {
    if (isShared && !responsibleUserIdForActor(actor))
      throw new Error('Nobody is responsible for this use of a shared credential.');
    for (const { slot, sink, presentation, vaultGrantId } of server.credentialBindings) {
      const { grant, reference, backend } = await requireCurrent(vaultGrantId);
      const recordId = (kind: 'plan' | 'receipt') =>
        `${kind}_mcp_${sha256CanonicalJson([callId, server.id, operation, slot, grant.grantId]).slice('sha256:'.length, 31)}`;
      const planId = recordId('plan');
      await createVaultInjectionPlanOffMain(dataRoot, {
        planId,
        grantId: grant.grantId,
        capabilityId: operation,
        packageSnapshotId: environment.snapshotId,
        injectionVisibility: 'gateway-only',
        expirationBehavior: grant.expiresAt ? `expires-at:${grant.expiresAt}` : 'grant-lifetime',
        revocationBehavior: 'close-gateway-session',
        redactionRule: 'exact-resolved-material',
        backendCapabilityRequirement: 'mcp-gateway:http',
      });
      const value = vaultSecretMaterialToString(
        await createVaultUseAuditedBackend({
          backend,
          db: { dataRoot },
          ownerScope: owner.ownerScope,
          ...(isShared ? { consumerWorkspaceId: workspaceId } : { workspaceId }),
          actor,
          resolvingPath: 'grant',
          grantId: grant.grantId,
          planId,
          launchId,
          capabilityCallId: callId,
        }).resolve({ referenceId: reference.referenceId, version: reference.currentVersion })
      );
      if (presentation === 'bearer') {
        if (!value) throw new Error('A credential of a tool server is empty.');
        bearer = value;
      } else if (sink.kind === 'header') headers[sink.name] = value;
      else if (sink.kind === 'query') query[sink.name] = value;
      else throw new Error('A tool server over HTTP has no environment.');
      opened.push({
        grant,
        version: reference.currentVersion,
        planId,
        receiptId: recordId('receipt'),
        summary: `mcp-gateway:http:${sink.kind}`,
      });
    }
  } catch (error) {
    throw refused(error);
  }

  return {
    material: {
      ...(bearer === undefined ? {} : { bearer }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(Object.keys(query).length ? { query } : {}),
    },
    grantIds: opened.map(({ grant }) => grant.grantId),
    check: async () => {
      try {
        for (const { grant, version } of opened) {
          const { reference } = await requireCurrent(grant.grantId);
          if (reference.currentVersion !== version)
            throw new Error('A credential of a tool server changed while it was used.');
        }
      } catch (error) {
        throw refused(error);
      }
    },
    delivered: async () => {
      const injectedAt = new Date().toISOString();
      for (const { grant, planId, receiptId, summary } of opened)
        await createVaultInjectionReceiptOffMain(dataRoot, {
          receiptId,
          planId,
          grantId: grant.grantId,
          launchId,
          capabilityCallId: callId,
          backendSummary: summary,
          injectedAt,
          expiresAt: grant.expiresAt,
          revocationStatus: 'active',
        });
    },
  };
}

function refused(cause: unknown): OperationError {
  logRedactedErrorCause('worker.mcp.credential-failure', cause, {});
  return new OperationError(
    'mcp-denied',
    'This tool server cannot be used with its credentials now.',
    403,
    { cause }
  );
}

/** Whether one grant gives this Worker the credential behind it, for this operation and at this time. */
function mayUse(
  { server, environment, operation }: ToolCredentialUse,
  grant: VaultGrantRecord,
  reference: VaultReferenceRecord
): boolean {
  const isShared = server.scope === 'server';
  const scope = isShared ? 'server' : 'workspace';
  const workspaceId = isShared ? null : environment.scope.workspaceId;
  const isNamedOr = (target: string | null, value: string) => target === null || target === value;
  const hasIssuer =
    grant.issuance === 'target' &&
    isTargetIssuedEffectAuthority(grant.grantId) &&
    (grant.approvalId === null ||
      (isTargetIssuedEffectAuthority(grant.approvalId) && grant.policyDecisionId !== null));
  const hasTime =
    grant.expiresAt === null ||
    // A time in another form is not one that OpenKit wrote.
    (grant.expiresAt === canonicalTime(grant.expiresAt) &&
      Date.parse(grant.expiresAt) > Date.now());
  const isServerGrant =
    grant.userId === null &&
    grant.lifetime === 'server' &&
    grant.allowedInjectionPaths.length === 1 &&
    reference.userId === null &&
    reference.secretKind === 'mcp-credential';
  return (
    hasIssuer &&
    hasTime &&
    grant.status === 'active' &&
    reference.status === 'active' &&
    grant.ownerScope === scope &&
    reference.ownerScope === scope &&
    grant.workspaceId === workspaceId &&
    reference.workspaceId === workspaceId &&
    (!isShared || isServerGrant) &&
    grant.allowedInjectionPaths.includes('gateway-only') &&
    isNamedOr(grant.targetAgentId, environment.agent.agentId) &&
    isNamedOr(grant.targetLaunchId, environment.scope.launchId) &&
    isNamedOr(grant.targetCapabilityId, operation)
  );
}

function canonicalTime(time: string): string | null {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
