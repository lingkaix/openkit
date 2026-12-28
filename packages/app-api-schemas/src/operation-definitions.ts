import {
  PolicyPermissionV1Schema,
  PolicyScopeV1Schema,
  PolicyWriteOutcomeV1Schema,
  PolicyWriteProposalV1Schema,
  ThreadIdSchema,
} from '@openkit/protocol';
import {
  NON_API_EXPOSURE_METADATA,
  OPERATION_METADATA,
  type OperationMetadata,
  type RegisteredOperationId,
  VAULT_OPERATION_IDS,
} from '@openkit/protocol/operations';
import { z } from 'zod';
import { ACCESS_TOKEN_OPERATION_DEFINITIONS } from './access-token-operations.js';
import { ACTION_OPERATION_DEFINITIONS } from './action-operations.js';
import { ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS } from './administration-operations.js';
import { ADMINISTRATOR_CLEANUP_OPERATION_DEFINITIONS } from './administrator-cleanup-operations.js';
import { AGENT_OPERATION_DEFINITIONS } from './agent-operations.js';
import { APP_SEARCH_OPERATION_DEFINITIONS } from './app-search-operations.js';
import { APP_UPDATE_OPERATION_DEFINITIONS } from './app-update-operations.js';
import { ARTIFACT_OPERATION_DEFINITIONS } from './artifact-operations.js';
import { ATTENTION_OPERATION_DEFINITIONS } from './attention-operations.js';
import { AUTOMATION_OPERATION_DEFINITIONS } from './automation-operations.js';
import { CALLER_OPERATION_DEFINITIONS } from './caller-operations.js';
import { CATALOG_OPERATION_DEFINITIONS } from './catalog-operations.js';
import { CHANNEL_MANAGEMENT_OPERATIONS } from './channel-management.js';
import { COMPOSER_OPERATION_DEFINITIONS } from './composer-operations.js';
import { CONFIG_OPERATION_DEFINITIONS } from './config-operations.js';
import { CONNECTOR_OPERATION_DEFINITIONS } from './connector-operations.js';
import {
  CONVERSATION_OPERATION_DEFINITIONS,
  TASK_OPERATION_DEFINITIONS,
} from './conversation-operations.js';
import { DATA_ROOT_ADMIN_OPERATION_DEFINITIONS } from './data-root-admin-operations.js';
import { DIAGNOSTICS_OPERATION_DEFINITIONS } from './diagnostics-operations.js';
import { ENVIRONMENT_OPERATION_DEFINITIONS } from './environment-operations.js';
import { EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS } from './evaluation-judgement-operations.js';
import { EVALUATION_OPERATION_DEFINITIONS } from './evaluation-operations.js';
import { EXTERNAL_TRIGGER_OPERATION_DEFINITIONS } from './external-trigger-operations.js';
import {
  GENERATIVE_UI_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
} from './generative-operations.js';
import { GOAL_OPERATION_DEFINITIONS } from './goal.js';
import { GOVERNANCE_OPERATION_DEFINITIONS } from './governance-operations.js';
import { HOST_FENCE_OPERATION_DEFINITIONS } from './host-fence-operations.js';
import { INBOUND_CREDENTIAL_OPERATION_DEFINITIONS } from './inbound-credential-operations.js';
import { KERNEL_OPERATION_DEFINITIONS } from './kernel-operations.js';
import {
  KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  KNOWLEDGE_OPERATION_DEFINITIONS,
} from './knowledge-operation-definitions.js';
import { KNOWLEDGE_PACKAGE_OPERATION_DEFINITIONS } from './knowledge-package-operations.js';
import { LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS } from './light-app-definitions.js';
import { LOCAL_AI_OPERATION_DEFINITIONS } from './local-ai-operations.js';
import { MATERIAL_OPERATION_DEFINITIONS } from './material-operations.js';
import { MCP_OAUTH_OPERATION_DEFINITIONS } from './mcp-oauth-operations.js';
import { MEMORY_OPERATION_DEFINITIONS } from './memory.js';
import { NANOHOST_OPERATION_DEFINITIONS } from './nanohost-operations.js';
import {
  composeOperationTables,
  type NativeOperationDefinition,
  type OperationDefinition,
  operationUsesBootstrapSecret,
} from './operation-contract.js';
import { PENDING_REQUEST_OPERATION_DEFINITIONS } from './pending-request-operations.js';
import { PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS } from './provider-subscription-operations.js';
import { RECOVERY_OPERATION_DEFINITIONS } from './recovery-operations.js';
import { RESOURCE_POLICY_OPERATION_DEFINITIONS } from './resource-policy-operations.js';
import { RUNTIME_CONFIG_OPERATION_DEFINITIONS } from './runtime-config-operations.js';
import { SCHEDULER_OPERATION_DEFINITIONS } from './scheduler-operations.js';
import { SERVER_MCP_OPERATION_DEFINITIONS } from './server-mcp-operations.js';
import { SERVER_THREAD_OPERATION_DEFINITIONS } from './server-threads.js';
import { SYNC_OPERATION_DEFINITIONS } from './sync-operations.js';
import { THREAD_OPERATION_DEFINITIONS } from './thread-operations.js';
import { TURN_OPERATION_DEFINITIONS } from './turn-operations.js';
import { VAULT_OPERATION_DEFINITIONS } from './vault-operations.js';
import { WORKER_ENVIRONMENT_OPERATION_DEFINITIONS } from './worker-environment-operations.js';
import { WORKER_OPERATION_DEFINITIONS } from './worker-operations.js';
import { WORKSPACE_ARCHIVE_OPERATION_DEFINITIONS } from './workspace-archive-operations.js';
import { WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS } from './workspace-lifecycle-operations.js';
import { WORKSPACE_OPERATION_DEFINITIONS } from './workspace-operations.js';
import { WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS } from './workspace-repository-operations.js';
import { WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS } from './workspace-snapshot-operations.js';
import { WORKSPACE_TRANSFER_OPERATION_DEFINITIONS } from './workspace-transfer.js';

export { ARTIFACT_OPERATION_DEFINITIONS } from './artifact-operations.js';
export { ATTENTION_OPERATION_DEFINITIONS } from './attention-operations.js';
export {
  COMPOSER_OPERATION_DEFINITIONS,
  COMPOSER_TRANSCRIBE_MAX_AUDIO_BYTES,
  COMPOSER_TRANSCRIBE_MAX_BODY_BYTES,
} from './composer-operations.js';
export {
  CONVERSATION_OPERATION_DEFINITIONS,
  TASK_OPERATION_DEFINITIONS,
} from './conversation-operations.js';
export type {
  KernelOperationId,
  KernelOperationInput,
  KernelOperationOutput,
} from './kernel-operations.js';
export { KERNEL_OPERATION_DEFINITIONS } from './kernel-operations.js';
export {
  KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  KNOWLEDGE_OPERATION_DEFINITIONS,
} from './knowledge-operation-definitions.js';
export { LOCAL_AI_OPERATION_DEFINITIONS } from './local-ai-operations.js';
export type {
  NativeOperationDefinition,
  OperationCrossing,
  OperationDefinition,
  OperationMutationTarget,
  OperationParticipationMode,
  OperationProjectionFacts,
  OperationScope,
  OperationStability,
  OperationStage,
  OperationTarget,
} from './operation-contract.js';
export {
  composeOperationTables,
  operationMcpEligible,
  operationUsesBootstrapSecret,
} from './operation-contract.js';
export { PENDING_REQUEST_OPERATION_DEFINITIONS } from './pending-request-operations.js';
export { PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS } from './provider-subscription-operations.js';
export { RUNTIME_CONFIG_OPERATION_DEFINITIONS } from './runtime-config-operations.js';
export {
  THREAD_OPERATION_DEFINITIONS,
  type ThreadEarlierDirectory,
  ThreadEarlierDirectoryChoiceSchema,
  ThreadEarlierDirectorySchema,
  ThreadEarlierDirectoryUnavailableReasonSchema,
  ThreadReadResponseSchema,
} from './thread-operations.js';
export { TURN_OPERATION_DEFINITIONS } from './turn-operations.js';
export { WORKSPACE_OPERATION_DEFINITIONS } from './workspace-operations.js';
export { WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS } from './workspace-repository-operations.js';

/** Statically composed deployment administration; bootstrap retains its separate authentication procedure. */
export const ADMINISTRATION_OPERATION_DEFINITIONS = composeOperationTables(
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS,
  ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS,
  ADMINISTRATOR_CLEANUP_OPERATION_DEFINITIONS,
  APP_UPDATE_OPERATION_DEFINITIONS,
  DIAGNOSTICS_OPERATION_DEFINITIONS,
  NANOHOST_OPERATION_DEFINITIONS,
  HOST_FENCE_OPERATION_DEFINITIONS,
  DATA_ROOT_ADMIN_OPERATION_DEFINITIONS,
  {
    'workspace.backup-capture':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-capture'],
    'workspace.backup-verify': WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-verify'],
    'workspace.backup-restore-preview':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-restore-preview'],
    'workspace.backup-restore':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-restore'],
    'workspace.backup-remove': WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-remove'],
    'workspace.recovery-inspect':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.recovery-inspect'],
    'workspace.recovery-finish':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.recovery-finish'],
    'workspace.recovery-abandon':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.recovery-abandon'],
    'workspace.backup-download':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-download'],
  }
);

/** Statically composed product contracts. */
export const PRODUCT_OPERATION_DEFINITIONS: typeof CALLER_OPERATION_DEFINITIONS &
  typeof CHANNEL_MANAGEMENT_OPERATIONS &
  typeof CONFIG_OPERATION_DEFINITIONS &
  typeof RUNTIME_CONFIG_OPERATION_DEFINITIONS &
  typeof PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS &
  typeof LOCAL_AI_OPERATION_DEFINITIONS &
  typeof VAULT_OPERATION_DEFINITIONS &
  typeof APP_SEARCH_OPERATION_DEFINITIONS &
  typeof ENVIRONMENT_OPERATION_DEFINITIONS &
  typeof AUTOMATION_OPERATION_DEFINITIONS &
  typeof EXTERNAL_TRIGGER_OPERATION_DEFINITIONS &
  typeof SCHEDULER_OPERATION_DEFINITIONS &
  typeof RECOVERY_OPERATION_DEFINITIONS &
  typeof KERNEL_OPERATION_DEFINITIONS &
  typeof KERNEL_REMAINING_OPERATION_DEFINITIONS &
  typeof GENERATIVE_UI_OPERATION_DEFINITIONS &
  typeof WORKSPACE_OPERATION_DEFINITIONS &
  typeof WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS &
  typeof RESOURCE_POLICY_OPERATION_DEFINITIONS &
  typeof WORKSPACE_TRANSFER_OPERATION_DEFINITIONS &
  typeof WORKSPACE_ARCHIVE_OPERATION_DEFINITIONS &
  typeof WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS &
  typeof THREAD_OPERATION_DEFINITIONS &
  typeof TURN_OPERATION_DEFINITIONS &
  typeof KNOWLEDGE_OPERATION_DEFINITIONS &
  typeof KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS &
  typeof KNOWLEDGE_PACKAGE_OPERATION_DEFINITIONS &
  typeof MEMORY_OPERATION_DEFINITIONS &
  typeof ARTIFACT_OPERATION_DEFINITIONS &
  typeof GOAL_OPERATION_DEFINITIONS &
  typeof SYNC_OPERATION_DEFINITIONS &
  typeof CONVERSATION_OPERATION_DEFINITIONS &
  typeof COMPOSER_OPERATION_DEFINITIONS &
  typeof TASK_OPERATION_DEFINITIONS &
  typeof ATTENTION_OPERATION_DEFINITIONS &
  typeof PENDING_REQUEST_OPERATION_DEFINITIONS &
  typeof AGENT_OPERATION_DEFINITIONS &
  typeof CATALOG_OPERATION_DEFINITIONS &
  typeof ACTION_OPERATION_DEFINITIONS &
  typeof CONNECTOR_OPERATION_DEFINITIONS &
  typeof SERVER_MCP_OPERATION_DEFINITIONS &
  typeof SERVER_THREAD_OPERATION_DEFINITIONS &
  typeof LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS &
  typeof WORKER_OPERATION_DEFINITIONS &
  typeof GOVERNANCE_OPERATION_DEFINITIONS &
  typeof MATERIAL_OPERATION_DEFINITIONS &
  typeof EVALUATION_OPERATION_DEFINITIONS &
  typeof EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS = composeOperationTables(
  CALLER_OPERATION_DEFINITIONS,
  CHANNEL_MANAGEMENT_OPERATIONS,
  CONFIG_OPERATION_DEFINITIONS,
  RUNTIME_CONFIG_OPERATION_DEFINITIONS,
  PROVIDER_SUBSCRIPTION_OPERATION_DEFINITIONS,
  LOCAL_AI_OPERATION_DEFINITIONS,
  VAULT_OPERATION_DEFINITIONS,
  APP_SEARCH_OPERATION_DEFINITIONS,
  ENVIRONMENT_OPERATION_DEFINITIONS,
  AUTOMATION_OPERATION_DEFINITIONS,
  EXTERNAL_TRIGGER_OPERATION_DEFINITIONS,
  SCHEDULER_OPERATION_DEFINITIONS,
  RECOVERY_OPERATION_DEFINITIONS,
  KERNEL_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
  GENERATIVE_UI_OPERATION_DEFINITIONS,
  WORKSPACE_OPERATION_DEFINITIONS,
  WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS,
  RESOURCE_POLICY_OPERATION_DEFINITIONS,
  WORKSPACE_TRANSFER_OPERATION_DEFINITIONS,
  WORKSPACE_ARCHIVE_OPERATION_DEFINITIONS,
  WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS,
  THREAD_OPERATION_DEFINITIONS,
  TURN_OPERATION_DEFINITIONS,
  KNOWLEDGE_OPERATION_DEFINITIONS,
  KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  KNOWLEDGE_PACKAGE_OPERATION_DEFINITIONS,
  MEMORY_OPERATION_DEFINITIONS,
  ARTIFACT_OPERATION_DEFINITIONS,
  GOAL_OPERATION_DEFINITIONS,
  SYNC_OPERATION_DEFINITIONS,
  CONVERSATION_OPERATION_DEFINITIONS,
  COMPOSER_OPERATION_DEFINITIONS,
  TASK_OPERATION_DEFINITIONS,
  ATTENTION_OPERATION_DEFINITIONS,
  PENDING_REQUEST_OPERATION_DEFINITIONS,
  AGENT_OPERATION_DEFINITIONS,
  CATALOG_OPERATION_DEFINITIONS,
  ACTION_OPERATION_DEFINITIONS,
  CONNECTOR_OPERATION_DEFINITIONS,
  SERVER_MCP_OPERATION_DEFINITIONS,
  SERVER_THREAD_OPERATION_DEFINITIONS,
  LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS,
  WORKER_OPERATION_DEFINITIONS,
  GOVERNANCE_OPERATION_DEFINITIONS,
  MATERIAL_OPERATION_DEFINITIONS,
  EVALUATION_OPERATION_DEFINITIONS,
  EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS
);

/** Static composition of the implemented families; this is not a registration surface. */
const API_OPERATION_DEFINITIONS: typeof PRODUCT_OPERATION_DEFINITIONS &
  typeof ADMINISTRATION_OPERATION_DEFINITIONS &
  typeof ACCESS_TOKEN_OPERATION_DEFINITIONS &
  typeof INBOUND_CREDENTIAL_OPERATION_DEFINITIONS &
  typeof MCP_OAUTH_OPERATION_DEFINITIONS = composeOperationTables(
  PRODUCT_OPERATION_DEFINITIONS,
  ADMINISTRATION_OPERATION_DEFINITIONS,
  ACCESS_TOKEN_OPERATION_DEFINITIONS,
  INBOUND_CREDENTIAL_OPERATION_DEFINITIONS,
  MCP_OAUTH_OPERATION_DEFINITIONS
);
/** Native selection names a Task; the Goal owner restores all current authority and lineage. */
export const GoalTaskPolicyWriteInputSchema = z
  .object({
    taskThreadId: ThreadIdSchema,
    expectedPolicyRevision: PolicyWriteProposalV1Schema.shape.baseRevision,
    grant: z
      .object({
        id: PolicyPermissionV1Schema.shape.id,
        effect: PolicyPermissionV1Schema.shape.effect.exclude(['require_approval']),
        scope: PolicyScopeV1Schema,
        lifetime: PolicyPermissionV1Schema.shape.lifetime,
        rationale: PolicyWriteProposalV1Schema.shape.rationale,
      })
      .strict(),
  })
  .strict();

/** The existing writer returns its admitted permission and compare-and-swap revision. */
export const GoalTaskPolicyWriteOutputSchema = z
  .object({
    statement: PolicyPermissionV1Schema,
    policyRevision: PolicyWriteProposalV1Schema.shape.baseRevision,
  })
  .strict();

/** Named native declarations keep exact registry types within declaration-emission limits. */
const NATIVE_OPERATION_DEFINITIONS = {
  'policy.write': {
    stability: 'release-coupled',
    binding: OPERATION_METADATA['policy.write'].binding,
    description:
      'Apply an exact human-confirmed Policy candidate or a bounded Goal Coordinator Task permission exception through the existing configuration owner.',
    inputSchema: z.union([PolicyWriteProposalV1Schema, GoalTaskPolicyWriteInputSchema]),
    outputSchema: z.union([PolicyWriteOutcomeV1Schema, GoalTaskPolicyWriteOutputSchema]),
    policyOperation: OPERATION_METADATA['policy.write'].policyOperation,
    ...OPERATION_METADATA['policy.write'].insertionPoints,
  } satisfies NativeOperationDefinition,
  'mcp.call-tool': {
    stability: 'release-coupled',
    binding: OPERATION_METADATA['mcp.call-tool'].binding,
    description: 'Dispatch one admitted Worker MCP Tool call through its existing native owner.',
    inputSchema: z
      .object({
        serverId: z.string().min(1),
        toolName: z.string().min(1),
        arguments: z.record(z.string(), z.json()),
      })
      .strict(),
    // The MCP owner validates its vendor result; this boundary carries a JSON value.
    outputSchema: z.json(),
    policyOperation: OPERATION_METADATA['mcp.call-tool'].policyOperation,
    ...OPERATION_METADATA['mcp.call-tool'].insertionPoints,
  } satisfies NativeOperationDefinition,
} as const;

type ExposedOperations<T> = {
  [K in keyof T]: T[K] & { readonly exposure: NonNullable<OperationDefinition['exposure']> };
};

function metadataValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => metadataValueEqual(item, right[index]))
    );
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftEntries = Object.entries(left as Record<string, unknown>);
    const rightEntries = Object.entries(right as Record<string, unknown>);
    return (
      leftEntries.length === rightEntries.length &&
      leftEntries.every(
        ([key, value]) =>
          Object.hasOwn(right, key) &&
          metadataValueEqual(value, (right as Record<string, unknown>)[key])
      )
    );
  }
  return false;
}

/** Verifies exact parity between live App operation tables and schema-free protocol metadata. */
export function assertOperationMetadataParity(
  registry: Readonly<Record<string, OperationDefinition | NativeOperationDefinition>>,
  vaultDefinitions: Readonly<Record<string, OperationDefinition>>,
  metadata: Readonly<Record<string, OperationMetadata>> = OPERATION_METADATA,
  vaultIds: readonly string[] = VAULT_OPERATION_IDS
): void {
  const registryKeys = Object.keys(registry);
  const metadataKeys = Object.keys(metadata);
  if (
    registryKeys.length !== metadataKeys.length ||
    registryKeys.some((id, index) => metadataKeys[index] !== id)
  ) {
    const missing = registryKeys.filter((id) => !Object.hasOwn(metadata, id));
    const extra = metadataKeys.filter((id) => !Object.hasOwn(registry, id));
    throw new Error(
      `Operation metadata key mismatch (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}).`
    );
  }
  for (const id of registryKeys) {
    const definition = registry[id]!;
    const expected = metadata[id]!;
    if (definition.binding !== expected.binding) {
      throw new Error(`Operation metadata binding mismatch for ${id}.`);
    }
    if (definition.policyOperation !== expected.policyOperation) {
      throw new Error(`Operation metadata policyOperation mismatch for ${id}.`);
    }
    if (!metadataValueEqual(definition.exposure, expected.exposure)) {
      throw new Error(`Operation metadata exposure mismatch for ${id}.`);
    }
    if (definition.binding === 'native') {
      if (expected.binding !== 'native') {
        throw new Error(`Operation metadata native binding mismatch for ${id}.`);
      }
      const actualPoints = {
        crossings: definition.crossings,
        stages: definition.stages,
        modes: definition.modes,
        participantKinds: definition.participantKinds,
        gateResults: definition.gateResults,
        gateFailures: definition.gateFailures,
      };
      if (!metadataValueEqual(actualPoints, expected.insertionPoints)) {
        throw new Error(`Operation metadata insertionPoints mismatch for ${id}.`);
      }
    } else {
      if (expected.binding === 'native') {
        throw new Error(`Operation metadata API binding mismatch for ${id}.`);
      }
      if (!metadataValueEqual(definition.scope, expected.scope)) {
        throw new Error(`Operation metadata scope mismatch for ${id}.`);
      }
      if (definition.mutating !== expected.mutating) {
        throw new Error(`Operation metadata mutating mismatch for ${id}.`);
      }
      if (operationUsesBootstrapSecret(definition) !== expected.usesBootstrapSecret) {
        throw new Error(`Operation metadata usesBootstrapSecret mismatch for ${id}.`);
      }
      if (!metadataValueEqual(definition.insertionPoints, expected.insertionPoints)) {
        throw new Error(`Operation metadata insertionPoints mismatch for ${id}.`);
      }
    }
  }
  const actualVaultIds = Object.keys(vaultDefinitions);
  if (
    actualVaultIds.length !== vaultIds.length ||
    actualVaultIds.some((id, index) => vaultIds[index] !== id)
  ) {
    throw new Error('Vault operation metadata IDs do not match VAULT_OPERATION_DEFINITIONS.');
  }
}

/** The shared registry includes native dispatch without publishing a transport binding. */
export const OPERATION_REGISTRY = Object.fromEntries(
  Object.entries(
    composeOperationTables(API_OPERATION_DEFINITIONS, NATIVE_OPERATION_DEFINITIONS)
  ).map(([id, definition]) => {
    if (!Object.hasOwn(OPERATION_METADATA, id)) {
      throw new Error(`Missing static operation metadata for ${id}.`);
    }
    const metadata = OPERATION_METADATA[id as RegisteredOperationId];
    // Native family invokers retain these same declaration objects.
    return [id, Object.assign(definition, { exposure: metadata.exposure })];
  })
) as ExposedOperations<typeof API_OPERATION_DEFINITIONS & typeof NATIVE_OPERATION_DEFINITIONS>;

assertOperationMetadataParity(OPERATION_REGISTRY, VAULT_OPERATION_DEFINITIONS);

/** Source-only non-API descriptors; metadata never adds an operation or transport binding. */
export const NON_API_EXPOSURE_DEFINITIONS = NON_API_EXPOSURE_METADATA;

/** Existing API projections are selected from the single composed registry. */
export const OPERATION_DEFINITIONS = Object.fromEntries(
  Object.entries(OPERATION_REGISTRY).filter(([, definition]) => definition.binding !== 'native')
) as ExposedOperations<typeof API_OPERATION_DEFINITIONS>;

/** JSON product ids inferred from the static public composition. */
export type ProductOperationId = keyof typeof PRODUCT_OPERATION_DEFINITIONS;
/** Exact implemented ids inferred from the definitions. */
export type OperationId = keyof typeof OPERATION_DEFINITIONS;
/** Only JSON bindings join transport-free invocation and the generated JSON client. */
export type JsonOperationId = {
  [K in OperationId]: (typeof OPERATION_DEFINITIONS)[K]['binding'] extends 'json' ? K : never;
}[OperationId];
/** Narrow keys exclusively from the code-owned JSON table. Runtime keys never enter that table. */
export function isJsonOperationId(id: string): id is JsonOperationId {
  const definitions: Readonly<Record<string, OperationDefinition>> = OPERATION_DEFINITIONS;
  return Object.hasOwn(definitions, id) && definitions[id]?.binding === 'json';
}

/** A live descriptor retains its source. Static entries keep their code-owned operation IDs. */
export type OperationView<T extends { key: { origin: 'connector' | 'app' } }> =
  | { origin: 'core'; id: JsonOperationId; definition: OperationDefinition }
  | { origin: T['key']['origin']; descriptor: T };

/** Complete logical input of an implemented operation. */
export type OperationInput<K extends OperationId> = z.infer<
  (typeof OPERATION_DEFINITIONS)[K]['inputSchema']
>;
/** Validated output of an implemented operation. */
export type OperationOutput<K extends OperationId> = z.infer<
  (typeof OPERATION_DEFINITIONS)[K]['outputSchema']
>;

/** Derives the canonical one-route JSON binding without a second path catalog. */
export function operationHttpPath<K extends string>(id: K): `/api/app/operations/${K}` {
  return `/api/app/operations/${id}`;
}
/** Derives the provider/MCP spelling by replacing dots only; assemblers check supplied Tool collisions. */
export function operationToolName(id: string): string {
  return id.replaceAll('.', '_');
}
/**
 * Checks current logical operation and Tool names before their model projection.
 *
 * Reused contracts may repeat the same id. Distinct ids must remain distinct after wrappers also fold hyphens to underscores.
 *
 * @param ids Canonical ids from the actual composed declarations or supplied Tools.
 * @throws When an id has invalid grammar, exceeds the model limit, or collides.
 */
export function assertOperationNames(ids: Iterable<string>): void {
  const projected = new Map<string, string>();
  for (const id of ids) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/.test(id)) {
      throw new Error(`Invalid operation name: ${id}`);
    }
    const name = operationToolName(id);
    if (name.length > 40) throw new Error(`Operation Tool name exceeds 40 characters: ${id}`);
    const folded = name.replaceAll('-', '_');
    const previous = projected.get(folded);
    if (previous !== undefined && previous !== id) {
      throw new Error(`Operation Tool name collision: ${previous} and ${id}`);
    }
    projected.set(folded, id);
  }
}
/** Mechanically omits context-bound fields while preserving the remaining schema objects. */
export function operationModelInput(
  schema: z.ZodObject,
  boundFields: readonly string[]
): z.ZodObject {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).filter(([key]) => !boundFields.includes(key))
  );
  // Zod omit rejects refined objects; cloning the shape retains each field and the owner's cross-field checks.
  return schema.clone({ ...schema.def, shape });
}

export { ACCESS_TOKEN_OPERATION_DEFINITIONS } from './access-token-operations.js';
export { ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS } from './administration-operations.js';
export { APP_UPDATE_OPERATION_DEFINITIONS } from './app-update-operations.js';
export { CALLER_OPERATION_DEFINITIONS } from './caller-operations.js';
export { WORKER_ENVIRONMENT_OPERATION_DEFINITIONS } from './worker-environment-operations.js';
export { ACTION_OPERATION_DEFINITIONS, CONNECTOR_OPERATION_DEFINITIONS };
