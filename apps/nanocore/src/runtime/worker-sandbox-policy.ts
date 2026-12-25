import {
  type AgentEnvironmentPackage,
  isNonPublicWorkerSandboxNetworkHost,
} from '@openkit/config-schema';
import type { z } from 'zod';
import type { ResolvedAgentManifest } from '../agents/setup-resolver.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { OperationError } from '../operation-error.js';
import { assertPublicNetworkGrants, canonicalPublicNetworkHost } from './public-network-grants.js';
import {
  type WorkerNetworkEndpointSchema,
  WorkerSandboxPolicyIntentSchema,
} from './worker-sandbox-policy-schema.js';

export type WorkerSandboxPolicyIntent = z.output<typeof WorkerSandboxPolicyIntentSchema>;
type Rules = Pick<AgentEnvironmentPackage['policy'], 'filesystem' | 'network'>;

/** What a Worker may reach: as its package says it, and as the Host enforces it. */
export interface WorkerSandboxPolicy {
  readonly rules: Rules;
  readonly intent: WorkerSandboxPolicyIntent;
}

const unsupported = (message: string, cause?: unknown) =>
  new OperationError('worker-policy-unsupported', message, 409, { cause });

/**
 * Turns the directories and destinations that an Agent grants into the policy of one Sandbox.
 *
 * The rules of the Thread come on top and can take the network away. Everything that is not named here
 * is closed.
 */
export function workerSandboxPolicy(
  manifest: Pick<ResolvedAgentManifest, 'sandbox' | 'mcp'>,
  hasNetwork: boolean,
  config: Pick<RuntimeConfigSnapshot, 'openKitConfig' | 'providerRegistry'>,
  mcpCatalog: Parameters<typeof assertPublicNetworkGrants>[1]['mcpCatalog']
): WorkerSandboxPolicy {
  const { sandbox } = manifest;
  const directories = (sandbox?.filesystem ?? []).map((grant) => ({
    id: grant.id,
    access: grant.access,
    workerPath: grant.targetPath,
    purpose: grant.purpose,
    scope: grant.scope,
  }));
  const destinations = hasNetwork ? (sandbox?.network ?? []) : [];
  const { server, nanohost } = config.openKitConfig;
  try {
    if (hasNetwork)
      assertPublicNetworkGrants(manifest, {
        providerRegistry: config.providerRegistry,
        controlHosts: [
          ...[server?.publicBaseUrl, nanohost?.rendezvousUrl].flatMap((url) =>
            url ? [new URL(url).hostname] : []
          ),
          ...[server?.bind?.host, nanohost?.bind.host].filter(
            (host) => host !== undefined && host !== '0.0.0.0' && host !== '::'
          ),
        ] as string[],
        ...(mcpCatalog ? { mcpCatalog } : {}),
      });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'The grants cannot be read.';
    throw new OperationError(
      'worker-policy-unsupported',
      `The network grants of this Agent are refused. ${reason}`,
      409,
      { cause: error }
    );
  }
  const endpoints: z.input<typeof WorkerNetworkEndpointSchema>[] = [];
  const network = destinations.map((grant, index) => {
    if (grant.protocol !== 'rest')
      throw unsupported(
        `The network grant ${grant.id} asks for ${grant.protocol}. A Sandbox enforces only rest.`
      );
    if (isNonPublicWorkerSandboxNetworkHost(grant.host))
      throw unsupported(
        `The network grant ${grant.id} names the host ${grant.host}, which is not public. Sandbox network grants reach public addresses only. Remove the grant from the Agent or name a public host.`
      );
    const { id, port, protocol, binaries, purpose, scope } = grant;
    const publicAccess = 'publicAccess' in grant ? grant.publicAccess : undefined;
    const host = publicAccess ? canonicalPublicNetworkHost(grant.host) : grant.host;
    const reach = {
      ...('allowEncodedSlash' in grant && grant.allowEncodedSlash !== undefined
        ? { allowEncodedSlash: grant.allowEncodedSlash }
        : {}),
      ...(grant.rules ? { rules: grant.rules } : { access: grant.access }),
    };
    // The index keeps the names of the Host apart: it does not allow every sign of an id.
    const name = `${id.replaceAll('-', '_')}_${index}`;
    endpoints.push({ name, host, port, protocol, binaries, ...reach });
    return {
      action: 'allow' as const,
      id,
      host,
      port,
      protocol,
      binaries,
      purpose,
      scope,
      ...reach,
      ...(publicAccess ? { publicAccess } : {}),
    };
  });
  const intent = WorkerSandboxPolicyIntentSchema.safeParse({
    additionalFilesystemGrants: directories.map(({ access, workerPath }) => ({
      access,
      path: workerPath,
    })),
    additionalNetworkEndpoints: endpoints,
  });
  if (!intent.success)
    throw unsupported(
      `The Sandbox cannot enforce the grants of this Agent. ${intent.error.issues[0]?.message ?? ''}`,
      intent.error
    );
  return {
    rules: {
      filesystem: { default: 'deny', enforcement: 'openshell', rules: directories },
      network: { default: 'deny', enforcement: 'openshell', rules: network },
    },
    intent: intent.data,
  };
}
