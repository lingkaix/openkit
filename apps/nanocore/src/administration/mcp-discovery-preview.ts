import { randomUUID } from 'node:crypto';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { McpDiscoveryToolsSchema } from '@openkit/config-schema/mcp-credentials';
import { allocateEntityId } from '@openkit/protocol';
import { recordServerAuditEvent } from '../audit-events.js';
import {
  type AuthorityDataRoot,
  authorizeWorkspace,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { catalogTargetKey, mcpTransportFromDeclaration } from '../catalog/resource-catalog.js';
import {
  readResourceCatalogOffMain,
  verifyWorkspacePluginPackageDigestOffMain,
} from '../catalog/supply-storage.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  createDefaultWorkerMcpGateway,
  MCP_RESULT_MAX_BYTES,
  WorkerMcpGatewayCallError,
  type WorkerMcpGatewayCredentials,
  type WorkerMcpGatewayServerInput,
} from '../runtime/worker-mcp-gateway.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { isActiveWorkspaceGeneration } from '../storage/fs-layout.js';
import { isTargetIssuedEffectAuthority } from '../storage/workspace-import-authority.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { isCurrentServerMcpMaterial } from '../vault/server-mcp-authority.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import {
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';

type Input = OperationInput<'administration.mcp-discovery-preview'>;

/** Dependencies for off-Main MCP discovery preview. */
export interface McpDiscoveryPreviewDependencies {
  readonly dataRoot?: string | undefined;
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
}

/** Observe one canonical configuration through a fresh existing Gateway; no Worker admission is fabricated. */
export async function previewMcpDiscovery(
  dependencies: McpDiscoveryPreviewDependencies,
  input: Input,
  context: AdmittedOperationContext
): Promise<OperationOutput<'administration.mcp-discovery-preview'>> {
  try {
    const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
    if (!dataRoot) {
      throw new OperationError('storage_unavailable', 'MCP preview storage is unavailable.', 503);
    }
    const owner: AuthorityDataRoot = { dataRoot };
    const actor = publicOperationActor(context);
    const scope = input.catalogScope;
    const workspaceId = scope.kind === 'workspace' ? scope.workspaceId : null;
    const vaultOwner =
      scope.kind === 'server'
        ? ({ ownerScope: 'server' } as const)
        : ({ ownerScope: 'workspace', workspaceId: scope.workspaceId } as const);
    const previewId = randomUUID();

    const authoritySelector = workspaceId
      ? ({
          mode: 'workspace',
          workspaceId,
          memberUserIds: [actor.userId],
          actor: authorityActorFromActor(actor),
        } as const)
      : ({
          mode: 'none',
          memberUserIds: [actor.userId],
          actor: authorityActorFromActor(actor),
        } as const);

    const withFreshAuthority = <T>(fn: () => Promise<T> | T): Promise<T> =>
      withWorkerWorkspaceMembership(owner, authoritySelector, fn);

    const currentAdmin = () => {
      try {
        return requireAdministratorOperation(owner, actor, 'api.call', undefined, 'mcp');
      } catch (cause) {
        throw new OperationError('forbidden', 'Current administrator authority is required.', 403, {
          cause,
        });
      }
    };

    const current = () =>
      withFreshAuthority(async () => {
        currentAdmin();
        if (workspaceId) {
          let hasActiveTarget = false;
          try {
            await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
            hasActiveTarget = true;
          } catch {
            hasActiveTarget = false;
          }
          if (
            !hasActiveTarget ||
            !isActiveWorkspaceGeneration(dataRoot, workspaceId) ||
            !authorizeWorkspace(owner, actor, workspaceId, {
              policyOperation: 'workspace.read',
              mutating: false,
            })
          ) {
            throw new OperationError('not_found', 'MCP preview Workspace is unavailable.', 404);
          }
        }
        const catalog = await readResourceCatalogOffMain(
          dataRoot,
          scope,
          context.caller,
          context.signal,
          {
            requireConfirmed: true,
            confirmedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: input.mcpId })],
          }
        );
        const entry = catalog.mcp.entries.find((candidate) => candidate.id === input.mcpId);
        const version = catalog.mcp.versions.find(
          (candidate) =>
            candidate.entryId === input.mcpId && candidate.digest === input.versionDigest
        );
        const binding = catalog.mcp.bindings.find((candidate) => candidate.entryId === input.mcpId);
        if (
          catalog.revision !== input.expectedRevision ||
          (binding?.revision ?? null) !== input.expectedBindingRevision
        ) {
          throw new OperationError(
            'conflict',
            'MCP preview identity is stale. Read current configuration.',
            409
          );
        }
        if (!entry || entry.availability === 'removed' || !version) {
          throw new OperationError('not_found', 'MCP preview configuration is unavailable.', 404);
        }
        if (version.declaration.kind !== 'http') {
          throw new OperationError(
            'forbidden',
            'Retained stdio is inactive. Create a new HTTP entry.',
            403
          );
        }
        return { catalog, version };
      });

    const source = await current();
    const backend = dependencies.vaultUnlockState?.backend();
    const headers: Record<string, string> = {};
    const query: Record<string, string> = {};
    let bearer: string | undefined;
    const injections: Array<{
      grantId: string;
      referenceId: string;
      version: number;
      planId: string;
      receiptId: string;
      injectedAt: string;
      expiresAt: string | null;
    }> = [];
    const transport = mcpTransportFromDeclaration(source.version.declaration);
    const sinks = new Set<string>();
    const slots = new Set<string>();

    const authority = (grantId: string) =>
      withFreshAuthority(async () => {
        const grant = await getVaultGrantOffMain(dataRoot, vaultOwner, grantId);
        const reference = grant
          ? await getVaultReferenceOffMain(dataRoot, vaultOwner, grant.vaultReferenceId)
          : null;
        const expiry = grant?.expiresAt ? Date.parse(grant.expiresAt) : null;
        if (
          !backend ||
          backend.health().state !== 'available' ||
          !grant ||
          !reference ||
          grant.status !== 'active' ||
          reference.status !== 'active' ||
          grant.issuance !== 'target' ||
          (grant.approvalId !== null &&
            (!isTargetIssuedEffectAuthority(grant.approvalId) ||
              grant.policyDecisionId === null)) ||
          (expiry !== null &&
            (!Number.isFinite(expiry) ||
              expiry <= Date.now() ||
              new Date(expiry).toISOString() !== grant.expiresAt)) ||
          grant.ownerScope !== scope.kind ||
          grant.lifetime !== scope.kind ||
          (workspaceId !== null &&
            !authorizeWorkspace(owner, actor, workspaceId, {
              policyOperation: 'vault.use',
              mutating: true,
            })) ||
          reference.ownerScope !== scope.kind ||
          grant.workspaceId !== workspaceId ||
          reference.workspaceId !== workspaceId ||
          grant.userId !== null ||
          reference.userId !== null ||
          grant.targetAgentId !== null ||
          grant.targetLaunchId !== null ||
          (grant.targetCapabilityId !== null && grant.targetCapabilityId !== 'mcp.list-tools') ||
          grant.allowedInjectionPaths.length !== 1 ||
          grant.allowedInjectionPaths[0] !== 'gateway-only' ||
          reference.backendKind !== backend.kind ||
          (scope.kind === 'server' && !isCurrentServerMcpMaterial(backend, reference))
        ) {
          throw new OperationError(
            'forbidden',
            'MCP preview credential authority is unavailable.',
            403
          );
        }
        const inventory = backend
          .listReferences({
            ownerScope: scope.kind,
            referenceId: reference.referenceId,
            ...(workspaceId ? { workspaceId } : {}),
          })
          .find((candidate) => candidate.referenceId === reference.referenceId);
        if (
          !inventory ||
          inventory.revoked ||
          inventory.currentVersion !== reference.currentVersion ||
          inventory.ownerScope !== scope.kind ||
          (inventory.workspaceId ?? null) !== workspaceId ||
          inventory.userId !== undefined ||
          inventory.providerSubscriptionAccount !== undefined
        ) {
          throw new OperationError(
            'forbidden',
            'MCP preview credential authority is unavailable.',
            403
          );
        }
        return { grant, reference };
      });

    const materialChanged = () =>
      new OperationError('forbidden', 'MCP preview material changed.', 403);

    const assertCurrentInjections = async () => {
      await current();
      for (const item of injections) {
        const now = await authority(item.grantId);
        if (
          now.reference.referenceId !== item.referenceId ||
          now.reference.currentVersion !== item.version
        ) {
          throw materialChanged();
        }
      }
    };

    for (const binding of input.credentialBindings) {
      const sinkKey = `${binding.sink.kind}:${binding.sink.kind === 'header' ? binding.sink.name.toLowerCase() : binding.sink.name}`;
      if (
        slots.has(binding.slot) ||
        sinks.has(sinkKey) ||
        !['header', 'query'].includes(binding.sink.kind) ||
        (new URL(transport.endpoint).protocol !== 'https:' &&
          !['localhost', '127.0.0.1', '[::1]'].includes(new URL(transport.endpoint).hostname))
      ) {
        throw new OperationError(
          'forbidden',
          'MCP preview credential binding is unavailable.',
          403
        );
      }
      slots.add(binding.slot);
      sinks.add(sinkKey);
      await authority(binding.vaultGrantId);
    }

    if (source.version.packageRootDigest) {
      const plugin = source.catalog.plugins.versions.find(
        (candidate) => candidate.digest === source.version.packageRootDigest
      );
      if (!workspaceId || !plugin) {
        throw new OperationError('not_found', 'MCP preview package is unavailable.', 404);
      }
      const digestState = await verifyWorkspacePluginPackageDigestOffMain(dataRoot, {
        caller: context.caller,
        workspaceId,
        entryId: plugin.entryId,
        packageRootDigest: source.version.packageRootDigest,
        signal: context.signal,
      });
      if (digestState === 'missing') {
        throw new OperationError('not_found', 'MCP preview package is unavailable.', 404);
      }
      if (digestState === 'mismatch') {
        throw new OperationError(
          'mcp_preview_unavailable',
          'MCP preview package integrity is unavailable.',
          503
        );
      }
    }

    const audit = async (outcome: 'succeeded' | 'failed', summary: string) =>
      recordServerAuditEvent(dataRoot, {
        actor: context.actorRef,
        authentication: context.authentication,
        workspaceId,
        requestId: previewId,
        action: 'administration.mcp-discovery-preview',
        resource: `mcp:${input.mcpId}`,
        outcome,
        summary,
      });

    const deadline = AbortSignal.timeout(input.timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
    await audit(
      'succeeded',
      'Explicit temporary MCP discovery started; no tool execution is authorized.'
    );

    const gateway = createDefaultWorkerMcpGateway(owner, {
      actor: context.actorRef,
      ...(context.authentication ? { authentication: context.authentication } : {}),
      workspaceId,
      requestId: previewId,
    });

    let delivered = false;
    let cleanupProved = false;
    let failure: OperationError | undefined;
    let observation: OperationOutput<'administration.mcp-discovery-preview'> | undefined;

    try {
      for (const binding of input.credentialBindings) {
        const { grant, reference } = await authority(binding.vaultGrantId);
        const recheck = async () => {
          await context.recheckAdmission?.();
          await current();
          const fresh = await authority(binding.vaultGrantId);
          if (
            fresh.reference.referenceId !== reference.referenceId ||
            fresh.reference.currentVersion !== reference.currentVersion
          ) {
            throw materialChanged();
          }
          signal.throwIfAborted();
        };
        await recheck();
        const planId = `plan_${randomUUID()}`;
        await createVaultInjectionPlanOffMain(dataRoot, {
          planId,
          grantId: grant.grantId,
          capabilityId: 'mcp.list-tools',
          injectionVisibility: 'gateway-only',
          expirationBehavior: grant.expiresAt ? `expires-at:${grant.expiresAt}` : 'grant-lifetime',
          revocationBehavior: 'close-temporary-gateway-session',
          redactionRule: 'exact-resolved-material',
          backendCapabilityRequirement: `mcp-gateway:${transport.kind}`,
        });
        await recheck();
        const material = await createVaultUseAuditedBackend({
          backend: backend!,
          db: owner,
          ownerScope: scope.kind,
          ...(workspaceId ? { workspaceId } : {}),
          actor: context.actorRef,
          resolvingPath: 'grant',
          grantId: grant.grantId,
          planId,
        }).resolve({ referenceId: reference.referenceId, version: reference.currentVersion });
        const value = vaultSecretMaterialToString(material);
        await recheck();
        if (!value.length) {
          throw new OperationError(
            'forbidden',
            'MCP preview credential material is unavailable.',
            403
          );
        }
        if (binding.presentation === 'bearer') bearer = value;
        else if (binding.sink.kind === 'header') headers[binding.sink.name] = value;
        else query[binding.sink.name] = value;
        injections.push({
          grantId: grant.grantId,
          referenceId: reference.referenceId,
          version: reference.currentVersion,
          planId,
          receiptId: `receipt_${randomUUID()}`,
          injectedAt: new Date().toISOString(),
          expiresAt: grant.expiresAt,
        });
      }

      const credentials: WorkerMcpGatewayCredentials = {
        ...(bearer !== undefined ? { bearer } : {}),
        headers,
        query,
      };
      const connection: WorkerMcpGatewayServerInput = {
        recheckAdmission: async () => {
          await context.recheckAdmission?.();
          await assertCurrentInjections();
          if (signal.aborted) {
            throw new OperationError(
              'mcp_preview_unavailable',
              'MCP preview was interrupted.',
              503
            );
          }
        },
        workspaceId: workspaceId ?? previewId,
        server: {
          id: input.mcpId,
          ...(scope.kind === 'server' ? { scope: 'server' } : {}),
          transport,
          timeoutMs: input.timeoutMs,
          packageRootDigest: source.version.packageRootDigest,
          catalogDigest: source.version.digest,
        },
        credentials,
        signal,
      };
      if (signal.aborted) {
        throw new OperationError('mcp_preview_unavailable', 'MCP preview was interrupted.', 503);
      }
      await context.recheckAdmission?.();
      await assertCurrentInjections();
      if (signal.aborted) {
        throw new OperationError('mcp_preview_unavailable', 'MCP preview was interrupted.', 503);
      }
      const live = await gateway.listTools(connection);
      delivered = true;
      await assertCurrentInjections();
      if (signal.aborted) {
        throw new OperationError('mcp_preview_unavailable', 'MCP preview was interrupted.', 503);
      }
      await gateway.close();
      cleanupProved = true;
      await current();
      for (const item of injections) {
        const now = await authority(item.grantId);
        if (now.reference.currentVersion !== item.version) throw materialChanged();
      }
      observation = {
        mcpId: input.mcpId,
        versionDigest: input.versionDigest,
        observedAt: new Date().toISOString(),
        serverVersion: live.serverVersion,
        tools: McpDiscoveryToolsSchema.parse(live.tools),
      };
      if (Buffer.byteLength(JSON.stringify(observation), 'utf8') > MCP_RESULT_MAX_BYTES) {
        throw new OperationError(
          'mcp_preview_unavailable',
          'MCP preview observation exceeds the response limit.',
          503
        );
      }
    } catch (error) {
      if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized) {
        delivered = true;
      }
      failure =
        error instanceof OperationError
          ? error
          : new OperationError(
              'mcp_preview_unavailable',
              'MCP preview failed. Upstream contact may have occurred.',
              503,
              { cause: error }
            );
    }

    try {
      if (!cleanupProved) {
        await gateway.close();
        cleanupProved = true;
      }
    } catch (error) {
      failure = new OperationError(
        'recovery_required',
        'MCP preview cleanup is unconfirmed. Inspect before another invocation.',
        409,
        {
          cause: new AggregateError(
            failure ? [failure, error] : [error],
            'MCP preview cleanup failed.',
            { cause: previewUnknownCommit(failure) ?? error }
          ),
        }
      );
    }

    try {
      if (delivered) {
        for (const item of injections) {
          const auditEventId = allocateEntityId('aud');
          await recordServerAuditEvent(dataRoot, {
            auditEventId,
            actor: context.actorRef,
            authentication: context.authentication,
            workspaceId,
            requestId: previewId,
            vaultGrantId: item.grantId,
            action: 'administration.mcp-discovery-preview.delivery',
            resource: `vault-injection-plan:${item.planId}`,
            outcome: 'succeeded',
            summary:
              'Gateway-only material reached the temporary MCP transport; this does not prove preview success or tool execution.',
          });
          await createVaultInjectionReceiptOffMain(dataRoot, {
            auditEventId,
            receiptId: item.receiptId,
            planId: item.planId,
            grantId: item.grantId,
            backendSummary: `mcp-gateway:${transport.kind}:preview`,
            injectedAt: item.injectedAt,
            expiresAt: item.expiresAt,
            revocationStatus: 'active',
          });
        }
      }
    } catch (error) {
      failure = new OperationError(
        'recovery_required',
        'MCP preview delivery evidence is incomplete. Inspect before another invocation.',
        409,
        {
          cause: new AggregateError(
            failure ? [failure, error] : [error],
            'MCP preview delivery evidence failed.',
            { cause: previewUnknownCommit(failure) ?? error }
          ),
        }
      );
    }

    if (signal.aborted && !failure) {
      failure = new OperationError(
        'mcp_preview_unavailable',
        'MCP preview exceeded its deadline or was interrupted.',
        503
      );
    }

    try {
      await audit(
        failure ? 'failed' : 'succeeded',
        failure
          ? 'MCP discovery failed or was interrupted; inspect delivery evidence separately.'
          : 'Temporary MCP discovery completed and its connection closed; no tool executed.'
      );
    } catch (error) {
      if (failure && previewUnknownCommit(failure)) throw failure;
      throw error;
    }

    if (failure) throw failure;
    if (!observation) {
      throw new OperationError('mcp_preview_unavailable', 'MCP preview is unavailable.', 503);
    }
    await context.recheckAdmission?.();
    await assertCurrentInjections();
    if (signal.aborted) {
      throw new OperationError(
        'mcp_preview_unavailable',
        'MCP preview exceeded its deadline or was interrupted.',
        503
      );
    }
    return observation;
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw new OperationError(
      'mcp_preview_unavailable',
      'MCP preview is unavailable. Inspect current state before a new invocation.',
      503,
      { cause: error }
    );
  }
}

/** Reads only actual native unknown errors through the private causal chain; public preview fields remain fixed. */
function previewUnknownCommit(error: unknown): ControlStoreWorkerError | undefined {
  const visited = new Set<Error>();
  let current: unknown = error;
  while (current instanceof Error && !visited.has(current)) {
    if (current instanceof ControlStoreWorkerError && current.commit === 'unknown') return current;
    visited.add(current);
    current = current.cause;
  }
  return undefined;
}
