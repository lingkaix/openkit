import {
  type RUNTIME_CONFIG_OPERATION_DEFINITIONS,
  RuntimeConfigSchemaCatalogResponseSchema,
} from '@openkit/app-api-schemas';
import { getStandingConfigSchemaCatalog } from '@openkit/config-schema';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import type { createAgentNativeEnvironmentService } from './agent-native-environment.js';

/** Binds the standing Agent environment and schema catalog to admitted requests. */
export function createRuntimeConfigOperationImplementations(
  nativeEnvironment: ReturnType<typeof createAgentNativeEnvironmentService>
) {
  return {
    'runtime.agent-environment-read': (input, context) =>
      nativeEnvironment.view(publicOperationActor(context), input.agentId),
    'runtime.agent-environment-update': (input, context) =>
      nativeEnvironment.update(publicOperationActor(context), input),
    'runtime.schemas': (_input, context) => {
      publicOperationActor(context);
      return RuntimeConfigSchemaCatalogResponseSchema.parse({
        schemas: getStandingConfigSchemaCatalog(),
      });
    },
  } satisfies FamilyImplementations<typeof RUNTIME_CONFIG_OPERATION_DEFINITIONS>;
}
