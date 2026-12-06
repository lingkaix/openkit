import {
  PolicyPermissionV1Schema,
  PolicyWriteOutcomeV1Schema,
  PolicyWriteProposalV1Schema,
  ThreadIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ACCESS_TOKEN_OPERATION_DEFINITIONS } from './access-token-operations.js';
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
import { CHANNEL_OPERATION_DEFINITIONS } from './channels.js';
import { COMPOSER_OPERATION_DEFINITIONS } from './composer-operations.js';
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
import { MEMORY_OPERATION_DEFINITIONS } from './memory.js';
import { NANOHOST_OPERATION_DEFINITIONS } from './nanohost-operations.js';
import {
  composeOperationTables,
  type NativeOperationDefinition,
  type OperationDefinition,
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
export { THREAD_OPERATION_DEFINITIONS } from './thread-operations.js';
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
  DATA_ROOT_ADMIN_OPERATION_DEFINITIONS,
  {
    'workspace.backup-capture':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-capture'],
    'workspace.backup-verify': WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-verify'],
    'workspace.backup-restore':
      WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-restore'],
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
  typeof CHANNEL_OPERATION_DEFINITIONS &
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
  typeof SERVER_MCP_OPERATION_DEFINITIONS &
  typeof SERVER_THREAD_OPERATION_DEFINITIONS &
  typeof LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS &
  typeof WORKER_OPERATION_DEFINITIONS &
  typeof GOVERNANCE_OPERATION_DEFINITIONS &
  typeof MATERIAL_OPERATION_DEFINITIONS &
  typeof EVALUATION_OPERATION_DEFINITIONS &
  typeof EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS = composeOperationTables(
  CALLER_OPERATION_DEFINITIONS,
  CHANNEL_OPERATION_DEFINITIONS,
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
  typeof INBOUND_CREDENTIAL_OPERATION_DEFINITIONS = composeOperationTables(
  PRODUCT_OPERATION_DEFINITIONS,
  ADMINISTRATION_OPERATION_DEFINITIONS,
  ACCESS_TOKEN_OPERATION_DEFINITIONS,
  INBOUND_CREDENTIAL_OPERATION_DEFINITIONS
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
        scope: PolicyPermissionV1Schema.shape.scope,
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
    binding: 'native',
    description:
      'Apply an exact human-confirmed Policy candidate or a bounded Goal Coordinator Task permission exception through the existing configuration owner.',
    inputSchema: z.union([PolicyWriteProposalV1Schema, GoalTaskPolicyWriteInputSchema]),
    outputSchema: z.union([PolicyWriteOutcomeV1Schema, GoalTaskPolicyWriteOutputSchema]),
    policyOperation: 'workspace.configure',
    crossings: ['administration'],
    stages: ['propose', 'decide', 'commit', 'completed'],
    modes: [],
    participantKinds: [],
    gateResults: [],
    gateFailures: [],
  } satisfies NativeOperationDefinition,
  'mcp.call-tool': {
    stability: 'release-coupled',
    binding: 'native',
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
    policyOperation: 'tool.use',
    crossings: ['dispatch'],
    stages: ['propose', 'decide', 'commit', 'completed'],
    modes: ['observe', 'advise', 'gate', 'transform'],
    participantKinds: ['deterministic', 'agent'],
    gateResults: ['allow', 'deny', 'escalate'],
    gateFailures: ['error', 'escalate-to-human'],
  } satisfies NativeOperationDefinition,
} as const;

type ExposedOperations<T> = {
  [K in keyof T]: T[K] & { readonly exposure: NonNullable<OperationDefinition['exposure']> };
};
// Recovery and current configuration retain their original independent authority.
const independentOperations = new Set([
  ...Object.keys(ADMINISTRATION_OPERATION_DEFINITIONS),
  ...Object.keys(ACCESS_TOKEN_OPERATION_DEFINITIONS),
  ...Object.keys(INBOUND_CREDENTIAL_OPERATION_DEFINITIONS),
  ...Object.keys(CALLER_OPERATION_DEFINITIONS),
  ...Object.keys(RUNTIME_CONFIG_OPERATION_DEFINITIONS),
  ...Object.keys(RECOVERY_OPERATION_DEFINITIONS),
  ...Object.keys(PENDING_REQUEST_OPERATION_DEFINITIONS),
  ...Object.keys(SERVER_THREAD_OPERATION_DEFINITIONS),
  'turn.interrupt',
  'policy.write',
]);

/** The shared registry includes native dispatch without publishing a transport projection. */
export const OPERATION_REGISTRY = Object.fromEntries(
  Object.entries(
    composeOperationTables(API_OPERATION_DEFINITIONS, NATIVE_OPERATION_DEFINITIONS)
  ).map(([id, definition]) => {
    const owner = id.slice(0, id.indexOf('.'));
    const exposure = independentOperations.has(id)
      ? { kind: 'independent' as const, owner }
      : {
          kind: 'switchable' as const,
          owner,
          group: id === 'mcp.call-tool' ? 'worker-mcp' : owner,
        };
    // Native family invokers retain these same declaration objects.
    return [id, Object.assign(definition, { exposure: Object.freeze(exposure) })];
  })
) as ExposedOperations<typeof API_OPERATION_DEFINITIONS & typeof NATIVE_OPERATION_DEFINITIONS>;

function sourceExposure(owner: string, group?: string) {
  return {
    exposure: Object.freeze(
      group === undefined
        ? { kind: 'independent' as const, owner }
        : { kind: 'switchable' as const, owner, group }
    ),
  };
}

/** Source-only non-API descriptors; metadata never adds an operation or transport projection. */
export const NON_API_EXPOSURE_DEFINITIONS = {
  'GET /v1/models': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /v1/chat/completions': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /v1/responses': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'ALL /*': sourceExposure('app'),
  'ALL /api/*': sourceExposure('auth'),
  'ALL /v1/*': sourceExposure('auth'),
  'ALL /v1/chat/completions': sourceExposure('auth'),
  'ALL /v1/responses': sourceExposure('auth'),
  'ALL /api/workspaces/:workspaceId/threads/:threadId/events': sourceExposure('auth'),
  'ALL /api/app/workspaces/:workspaceId/exports/:exportId/archive': sourceExposure('auth'),
  'GET /api/workspaces/:workspaceId/threads/:threadId/events': sourceExposure('thread', 'thread'),
  'ALL /mcp': sourceExposure('mcp', 'mcp'),
  'ALL /api/auth/*': sourceExposure('auth'),
  'POST /api/nanohost/transport/session/admit': sourceExposure('auth'),
  'ALL /api/nanohost/transport/session/readiness': sourceExposure('auth'),
  'GET /api/meta': sourceExposure('app'),
  'GET /health': sourceExposure('app'),
  'GET /api/health': sourceExposure('app'),
  'GET /api/diagnostics': sourceExposure('diagnostics'),
  'GET /api/openapi.json': sourceExposure('app'),
  'POST /api/channels/discord/interactions': sourceExposure('discord', 'discord'),
  'ALL /api/worker-control/*': sourceExposure('auth'),
  'ALL /api/worker-control/credential-helper': sourceExposure('auth'),
  'POST /api/worker-control/credential-helper': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/heartbeat': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/artifacts': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/events/append': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/final-status': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/supply-refresh-ack': sourceExposure('worker', 'worker-control'),
  'POST /api/worker-control/capability-summary': sourceExposure('worker', 'worker-control'),
  'ALL /api/worker-inference/*': sourceExposure('auth'),
  'POST /api/worker-inference/v1/chat/completions': sourceExposure('llm', 'llm-gateway'),
  'POST /api/worker-inference/v1/responses': sourceExposure('llm', 'llm-gateway'),
  'ALL /api/worker-capabilities/*': sourceExposure('auth'),
  'POST /api/worker-capabilities/mcp/_list-servers': sourceExposure('mcp', 'worker-mcp'),
  'POST /api/worker-capabilities/mcp/:serverId': sourceExposure('mcp', 'worker-mcp'),
  'POST /api/nanohost/transport/receipts/poll': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/receipts/report': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/image.build/input': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/sandbox.create': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/sandbox.create/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/sandbox.delete': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/sandbox.delete/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/bridge.open': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/bridge.open/result': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/bridge.close': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/bridge.close/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/image.acquire': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/image.acquire/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/image.build': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/image.build/result': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/image.inspect': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/image.inspect/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/storage.inspect': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/storage.inspect/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/storage.purge': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/storage.purge/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/file.export': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/file.export/result': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/reference.import': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/reference.import/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
  'POST /api/nanohost/transport/effects/workspace.collect': sourceExposure('nanohost', 'nanohost'),
  'POST /api/nanohost/transport/effects/workspace.collect/result': sourceExposure(
    'nanohost',
    'nanohost'
  ),
} as const;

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
