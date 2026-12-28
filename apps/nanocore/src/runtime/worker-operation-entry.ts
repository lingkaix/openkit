import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { CoreServices } from '../composition/core-module.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import type { ToolUse } from './worker-tool-server.js';

/** The Worker as the caller of one operation. What the model sends never names its place. */
export function workerEntry(
  { scope, snapshotId, supply }: AgentEnvironmentPackage,
  definition: OperationDefinition,
  requestId: string,
  { authorize, signal, turnMayBeOver, reviewAction }: ToolUse
): OperationInvocationContext {
  const { workspaceId, threadId, turnId, launchId, triggerActor, delegatedBy } = scope;
  const place = { workspaceId, threadId, turnId };
  const bindings = definition.mutating ? { ...place, requestId } : place;
  const workerConnectorPins = (supply.connectors ?? []).map((pin) => ({
    scope:
      pin.scope === 'server'
        ? ({ kind: 'server' } as const)
        : ({ kind: 'workspace', workspaceId } as const),
    entryId: pin.entryId,
    version: pin.version,
    bindingRevision: pin.bindingRevision,
  }));
  return {
    kind: 'worker',
    actor: triggerActor,
    delegatedBy,
    lineage: { ...place, launchId, packageSnapshotId: snapshotId },
    turnMayBeOver,
    requestId,
    workerConnectorPins,
    ...(reviewAction ? { reviewAction } : {}),
    bindings: Object.fromEntries(
      Object.entries(bindings).filter(([field]) =>
        Object.hasOwn(definition.inputSchema.shape, field)
      )
    ),
    delivery: 'model',
    signal,
    recheckEntry: async () => {
      await authorize();
    },
  };
}

/** The request of the operation that one call runs. The number inside the name of a call is a UUID. */
export const requestOfCall = (callId: string): string => callId.slice(callId.indexOf('_') + 1);

/** Those of the operations whose group no administrator turned off. */
export async function availableOperations(
  { admission, runtimeConfig }: CoreServices,
  ids: readonly JsonOperationId[]
): Promise<ReadonlySet<JsonOperationId>> {
  const policy = runtimeConfig.current().openKitConfig.policy?.mediation;
  const groups = new Map<string, Promise<boolean>>();
  const isAvailable = ({ exposure }: OperationDefinition): Promise<boolean> => {
    const key = JSON.stringify(exposure);
    const known = groups.get(key);
    if (known) return known;
    const read = PolicyInterception.isExposureAvailableOffMain({
      coreDb: admission,
      policy,
      exposure,
    });
    groups.set(key, read);
    return read;
  };
  const available = await Promise.all(ids.map((id) => isAvailable(OPERATION_DEFINITIONS[id])));
  return new Set(ids.filter((_, index) => available[index]));
}
