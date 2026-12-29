import {
  type AgentNativeEnvironmentResponse,
  type RUNTIME_CONFIG_OPERATION_DEFINITIONS,
  RuntimeConfigSchemaCatalogResponseSchema,
} from '@openkit/app-api-schemas';
import { getStandingConfigSchemaCatalog } from '@openkit/config-schema';
import type { Actor } from '../auth/identity.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';

/** Optional off-Main Agent native-environment administrator seam. */
export interface AgentNativeEnvironmentAdminService {
  readonly view: (actor: Actor, fileId: string) => Promise<AgentNativeEnvironmentResponse>;
  readonly update: (actor: Actor, request: unknown) => Promise<AgentNativeEnvironmentResponse>;
}

/** Existing configuration owners; authority and request cancellation come from admitted context. */
interface RuntimeConfigOperationServices {
  readonly nativeEnvironment?: AgentNativeEnvironmentAdminService | undefined;
}

/** Joins the configuration family without request parsing, transport framing or a second file lifecycle. */
export function createRuntimeConfigOperationImplementations(
  services?: RuntimeConfigOperationServices
) {
  const owner = () => {
    if (!services)
      throw new OperationError('runtime_unavailable', 'Runtime configuration is unavailable.', 503);
    return services;
  };
  const nativeEnvironment = () => {
    const service = owner().nativeEnvironment;
    if (!service)
      throw new OperationError(
        'runtime_unavailable',
        'Native environment administration is unavailable.',
        503
      );
    return service;
  };
  return {
    'runtime.agent-environment-read': (input, context) =>
      runConfigOperation(() =>
        nativeEnvironment().view(publicOperationActor(context), input.fileId)
      ),
    'runtime.agent-environment-update': (input, context) =>
      runConfigOperation(
        async () => await nativeEnvironment().update(publicOperationActor(context), input)
      ),
    'runtime.schemas': (_input, context) =>
      runConfigOperation(() => {
        owner();
        publicOperationActor(context);
        return RuntimeConfigSchemaCatalogResponseSchema.parse({
          schemas: getStandingConfigSchemaCatalog(),
        });
      }),
  } satisfies FamilyImplementations<typeof RUNTIME_CONFIG_OPERATION_DEFINITIONS>;
}
