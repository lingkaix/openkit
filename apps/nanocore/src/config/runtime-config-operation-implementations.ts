import {
  type RUNTIME_CONFIG_OPERATION_DEFINITIONS,
  RuntimeConfigSchemaCatalogResponseSchema,
} from '@openkit/app-api-schemas';
import { getStandingConfigSchemaCatalog } from '@openkit/config-schema';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';

export function createRuntimeConfigOperationImplementations(
) {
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
        publicOperationActor(context);
        return RuntimeConfigSchemaCatalogResponseSchema.parse({
          schemas: getStandingConfigSchemaCatalog(),
        });
      }),
  } satisfies FamilyImplementations<typeof RUNTIME_CONFIG_OPERATION_DEFINITIONS>;
}
