import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { PortOutcome, PortReadBackKey, PortRefusal, PortResult } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { WorkspaceSourceAuthorityConfiguration } from '../runtime/workspace-source-admission.js';
import type { createWorkspaceRepositoryOperations } from '../workspace/repository-supply.js';
import type { AgentManifest } from './manifest.js';
import type { AgentSetupResolveResult, AgentSetupResolverDependencies } from './setup-resolver.js';

/** Closed refusal codes returned by P13 `SupplyPort`. */
export type SupplyRefusalCode =
  | 'access_denied'
  | 'unsupported_resources'
  | 'unsupported_required_feature'
  | 'invalid_agent_setup'
  | 'source_constraints_unsupported'
  | 'source_policy_unproved'
  | 'source_revision_drift'
  | 'host_local_path_forbidden'
  | 'repository_invalid'
  | 'revision_conflict'
  | 'runtime_unavailable';

/** Workspace Git repository supply projection returned by `createWorkspaceRepositoryOperations`. */
export type WorkspaceRepositorySupplyView = NonNullable<
  ReturnType<ReturnType<typeof createWorkspaceRepositoryOperations>['read']>
>;

/**
 * P13 Supply public port (`apps/nanocore/src/agents/setup-resolver.ts`).
 * Resolves immutable Agent setups, required features, workspace source policy/drift checks,
 * and compare-and-set Workspace Git repository attachments.
 */
export interface SupplyPort {
  resolveSetup(input: {
    readonly manifest: AgentManifest;
    readonly dependencies: AgentSetupResolverDependencies;
  }): PortResult<AgentSetupResolveResult, SupplyRefusalCode>;

  readSupportedFeatures(input: {
    readonly backend?: { supportsHarnessLogin?(): boolean };
  }): PortResult<readonly string[], SupplyRefusalCode>;

  validateSourceAdmission(input: {
    readonly workspaceId: string;
    readonly threadId?: string;
    readonly manifest?: AgentManifest;
    readonly remoteTarget?: boolean;
    readonly hostLocalSourcePaths?: readonly string[];
    readonly authorityConfiguration?: WorkspaceSourceAuthorityConfiguration;
    readonly environmentPackage?: Pick<AgentEnvironmentPackage, 'scope' | 'workspace'>;
    readonly readCurrentAuthority?: () => WorkspaceSourceAuthorityConfiguration;
  }): PortResult<{ readonly admitted: true }, SupplyRefusalCode>;

  readRepositorySupply(input: {
    readonly workspaceId: string;
    readonly context: AdmittedOperationContext;
  }): PortResult<WorkspaceRepositorySupplyView | undefined, SupplyRefusalCode>;

  configureRepositorySupply(input: {
    readonly workspaceId: string;
    readonly url: string;
    readonly branch?: string;
    readonly expectedRevision: string | null;
    readonly requestId: string;
    readonly actor: Actor;
    readonly context: AdmittedOperationContext;
  }): Promise<PortOutcome<WorkspaceRepositorySupplyView, SupplyRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P13 `SupplyPort`. */
export interface SupplyPortDependencies {
  resolveAgentSetup(
    manifest: AgentManifest,
    dependencies: AgentSetupResolverDependencies
  ): AgentSetupResolveResult;
  readSupportedFeatures(
    backend: { supportsHarnessLogin?(): boolean } | undefined
  ): readonly string[];
  assertSupportedSourceInputs(manifest: AgentManifest): void;
  assertSourcePolicy(
    current: WorkspaceSourceAuthorityConfiguration | undefined,
    workspaceId: string,
    threadId?: string
  ): void;
  assertCurrentSources(
    environmentPackage: Pick<AgentEnvironmentPackage, 'scope' | 'workspace'>,
    readCurrent: (() => WorkspaceSourceAuthorityConfiguration) | undefined
  ): void;
  readRepositorySupply(
    workspaceId: string,
    context: AdmittedOperationContext
  ): WorkspaceRepositorySupplyView | undefined;
  configureRepositorySupply(
    input: {
      readonly workspaceId: string;
      readonly url: string;
      readonly branch?: string;
      readonly expectedRevision: string | null;
    },
    context: AdmittedOperationContext
  ): Promise<WorkspaceRepositorySupplyView>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: SupplyRefusalCode;
    readonly message: string;
    readonly safeRecoveryAction?: string;
  };
}

function makeSupplyRefusal(
  code: SupplyRefusalCode,
  message: string,
  requestId?: string,
  safeRecoveryAction?: string
): PortRefusal<SupplyRefusalCode> {
  return {
    code,
    message,
    owner: 'supply',
    ...(requestId !== undefined ? { requestId } : {}),
    ...(safeRecoveryAction !== undefined ? { safeRecoveryAction } : {}),
  };
}

function makeSupplyReadBackKey(
  workspaceId: string,
  operation: string,
  requestId: string
): PortReadBackKey {
  return {
    owner: 'supply',
    scope: { kind: 'workspace', workspaceId },
    operation,
    requestId,
  };
}

/** Binds P13 `SupplyPort` to `resolveAgentSetup`, workspace source admission, and repository supply. */
export function bindSupplyPort(dependencies: SupplyPortDependencies): SupplyPort {
  return {
    resolveSetup({ manifest, dependencies: resolverDependencies }) {
      const resolved = dependencies.resolveAgentSetup(manifest, resolverDependencies);
      if (resolved.setup === null) {
        const first = resolved.diagnostics[0];
        const code: SupplyRefusalCode =
          first?.code === 'agent_setup.unsupported_resources'
            ? 'unsupported_resources'
            : first?.code === 'agent_setup.unsupported_required_feature'
              ? 'unsupported_required_feature'
              : 'invalid_agent_setup';
        return {
          ok: false,
          refusal: makeSupplyRefusal(
            code,
            first?.message ?? `Agent setup resolution failed for ${manifest.id}.`
          ),
        };
      }
      return { ok: true, value: resolved };
    },

    readSupportedFeatures({ backend }) {
      return { ok: true, value: dependencies.readSupportedFeatures(backend) };
    },

    validateSourceAdmission(input) {
      if (
        input.remoteTarget &&
        input.hostLocalSourcePaths &&
        input.hostLocalSourcePaths.length > 0
      ) {
        return {
          ok: false,
          refusal: makeSupplyRefusal(
            'host_local_path_forbidden',
            'Remote Worker targets cannot bind host-local filesystem source paths.',
            undefined,
            'Configure a credential-free HTTPS Git repository source instead.'
          ),
        };
      }
      try {
        if (input.manifest) {
          dependencies.assertSupportedSourceInputs(input.manifest);
        }
        if (input.authorityConfiguration !== undefined) {
          dependencies.assertSourcePolicy(
            input.authorityConfiguration,
            input.workspaceId,
            input.threadId
          );
        }
        if (input.environmentPackage) {
          dependencies.assertCurrentSources(input.environmentPackage, input.readCurrentAuthority);
        }
        return { ok: true, value: { admitted: true } };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeSupplyRefusal(
            classified.code,
            classified.message,
            undefined,
            classified.safeRecoveryAction
          ),
        };
      }
    },

    readRepositorySupply({ workspaceId, context }) {
      try {
        return { ok: true, value: dependencies.readRepositorySupply(workspaceId, context) };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeSupplyRefusal(classified.code, classified.message),
        };
      }
    },

    async configureRepositorySupply(input) {
      if (input.url.startsWith('file:') || input.url.startsWith('/')) {
        return {
          status: 'refused-before-post',
          refusal: makeSupplyRefusal(
            'host_local_path_forbidden',
            'Workspace repository supply requires an HTTPS Git URL; host-local paths are forbidden.',
            input.requestId
          ),
        };
      }
      try {
        const value = await dependencies.configureRepositorySupply(
          {
            workspaceId: input.workspaceId,
            url: input.url,
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
            expectedRevision: input.expectedRevision,
          },
          input.context
        );
        return { status: 'committed', value };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        if (classified.status === 'unknown-after-post') {
          return {
            status: 'unknown-after-post',
            readBackKey: makeSupplyReadBackKey(
              input.workspaceId,
              'supply.configureRepositorySupply',
              input.requestId
            ),
            reason: classified.message,
          };
        }
        return {
          status: 'refused-before-post',
          refusal: makeSupplyRefusal(
            classified.code,
            classified.message,
            input.requestId,
            classified.safeRecoveryAction
          ),
        };
      }
    },
  };
}
