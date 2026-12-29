import {
  type ApplyAdministrationConfigurationResponse,
  ApplyDelegatedAdministrationConfigurationRequestSchema,
  type ConfigReadSet,
  ConfigReadSetSchema,
  ConfigurationGitFailureRefSchema,
  type PolicyConfigurationProposalSchema,
  ProposeAdministrationConfigurationRequestSchema,
  WorkerGitReadConfigurationProposalSchema,
} from '@openkit/app-api-schemas';
import { type AuthoredAgentConfig, getConfigSchemaCatalog } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { z } from 'zod';

import {
  type CatalogFamily,
  type ConfigurationCandidateOwner,
  catalogChangeSchema,
  findAgentConfiguration,
  type PublishedCandidate,
  preparePolicyCandidate,
  proposeConfiguration,
  readCatalogConfiguration,
} from '../config/configuration-candidate.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { RuntimeConfigFileServiceError } from '../config/runtime-config-files.js';
import { connectArtifacts } from '../files/artifacts.js';
import { administrationInvocationOperations } from '../history/administration-invocation.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import {
  type AgentTool,
  type AgentToolResult,
  type ToolExecutionContext,
  ToolOutcomeUnknown,
} from '../internal-agents/internal-agent-loop.js';
import { OperationError } from '../operation-error.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { formatToolInputError } from '../tool-input.js';
import { ADMINISTRATION_AGENT_ID } from './conversation-identity.js';

/** Exact public Policy refusal that the Administration surface may publish without disclosing private Tool output. */
export const POLICY_SELF_WIDENING_REFUSAL = 'Policy authors cannot widen their own authority.';

type ApplyDelegatedAdministrationConfigurationRequest = z.output<
  typeof ApplyDelegatedAdministrationConfigurationRequestSchema
>;

/** Configuration Tools fixed by the private administration contract. */
export type AdministrationConfigurationTools = readonly [
  AgentTool,
  AgentTool,
  AgentTool,
  AgentTool,
];

/** The configuration that one administration Turn may read and propose to change. */
export interface AdministrationConfigurationOwner extends ConfigurationCandidateOwner {
  /** Configuration that was loaded when the Turn started. */
  readonly snapshot: RuntimeConfigSnapshot;
  readonly history: WorkspaceHistoryScope;
  readonly threadId: string;
  readonly turnId: string;
  readonly assertCurrent: () => Promise<void>;
  /** Stores the text of a candidate as an output of this Turn. */
  readonly publish: (text: string) => Promise<PublishedCandidate>;
  /** Applies a stored repair of the Git read of a Worker, as far as the Server Policy delegates it. */
  readonly dispatch: (
    request: ApplyDelegatedAdministrationConfigurationRequest
  ) => Promise<ApplyAdministrationConfigurationResponse>;
}

const CONFIGURATION_FAMILY = z.enum(['agent', 'provider', 'gateway', 'policy']);
const CONFIGURATION_READ_INPUT = z.strictObject({
  targetFamily: CONFIGURATION_FAMILY,
  targetId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
});
const SCHEMA_READ_INPUT = z.strictObject({
  targetFamily: CONFIGURATION_FAMILY,
  targetId: z.string().min(1).optional(),
});
const PROPOSE_INPUT = z
  .strictObject({
    targetFamily: CONFIGURATION_FAMILY,
    targetId: z.string().min(1),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    readSet: ConfigReadSetSchema.optional(),
    failure: ConfigurationGitFailureRefSchema.optional(),
    scope: z.record(z.string(), z.unknown()).optional(),
    reviewContextDigest: z.string().optional(),
    changes: z.record(z.string(), z.unknown()),
  })
  .pipe(ProposeAdministrationConfigurationRequestSchema);

type PolicyRequest = z.output<typeof PolicyConfigurationProposalSchema>;
const { ops } = administrationInvocationOperations;

/** Select the live predecessor views only. The History transaction verifies the original review. */
async function prepareAcceptance(
  owner: ConfigurationCandidateOwner,
  request: PolicyRequest,
  historyWorkspaceId: string,
  proposer: { kind: 'human' | 'agent'; id: string },
  client: Awaited<ReturnType<typeof connectArtifacts>>['client']
) {
  const { preview, plan } = await preparePolicyCandidate(owner, request, {
    historyWorkspaceId,
    proposer,
  });
  const { predecessorViews } = await client.read(
    coreTarget(owner.dataRoot),
    policyRevisionKind.storage.ops.serverHeadRead,
    { scope: { kind: 'server' }, caller: CORE_CALLER, planPublication: true }
  );
  return { acceptance: { preview, predecessorViews: [...(predecessorViews ?? [])] }, plan };
}

/** Private authenticated human command. No Tool call, model Turn or imported Artifact can stand in for it. */
export async function proposeDirectPolicy(
  owner: ConfigurationCandidateOwner,
  history: WorkspaceHistoryScope,
  threadId: string,
  requestId: string,
  request: PolicyRequest
) {
  const connection = await connectArtifacts(history, 'write');
  const command = {
    ...connection.request,
    threadId,
    requestId,
    credential: toStoragePolicyActor(owner.actor),
    serverMode: owner.mode === 'server',
    request,
  };
  // Ask History before preview: the accepted command remains the same after the active head advances.
  const replay = await connection.client.findReplay(
    connection.target,
    ops.direct,
    command,
    connection.options
  );
  if (replay) return replay.value;
  const { acceptance } = await prepareAcceptance(
    owner,
    request,
    history.owner.workspaceId,
    { kind: 'human', id: owner.actor.userId },
    connection.client
  );
  return (
    await connection.client.write(
      connection.target,
      ops.direct,
      { ...command, ...acceptance },
      connection.options
    )
  ).value;
}

/** Only this invocation's acknowledged insert can reach preparation. Neither inspection nor recovery returns a continuation. */
async function proposePolicy(
  owner: AdministrationConfigurationOwner,
  request: PolicyRequest,
  context: ToolExecutionContext
) {
  const { signal, toolOccurrence: stepOrdinal } = context;
  const {
    client,
    target,
    request: scope,
    options,
  } = await connectArtifacts({ ...owner.history, signal }, 'write');
  const input = {
    ...scope,
    threadId: owner.threadId,
    turnId: owner.turnId,
    callId: allocateEntityId('cap'),
    stepOrdinal,
    credential: toStoragePolicyActor(owner.actor),
    serverMode: owner.mode === 'server',
    request,
  };
  try {
    const admitted = await client.write(target, ops.admit, input, options);
    if (admitted.value.callId !== input.callId) throw new ToolOutcomeUnknown();
  } catch (error) {
    // Inspection is separate from dispatch. Even a proved success cannot resume this live chain.
    throw new ToolOutcomeUnknown('Policy admission not acknowledged.', { cause: error });
  }
  let settling = false;
  try {
    await owner.assertCurrent();
    signal.throwIfAborted();
    const { acceptance, plan } = await prepareAcceptance(
      owner,
      request,
      scope.workspaceId,
      { kind: 'agent', id: ADMINISTRATION_AGENT_ID },
      client
    );
    signal.throwIfAborted();
    settling = true;
    const { value } = await client.write(target, ops.settle, { ...input, ...acceptance }, options);
    const { artifactId, artifactVersion, contentDigest } = value;
    return {
      candidate: { artifactId, artifactVersion, contentDigest },
      preview: acceptance.preview,
      plan,
      confirmation: { action: acceptance.preview.command, contentDigest },
    };
  } catch (error) {
    if (settling && (!(error instanceof ControlStoreWorkerError) || error.commit === 'unknown'))
      throw new ToolOutcomeUnknown('Policy settlement not acknowledged.', { cause: error });
    try {
      await client.write(target, ops.fail, input);
    } catch (cause) {
      throw new ToolOutcomeUnknown('Policy failure not acknowledged.', { cause });
    }
    throw error;
  }
}

// Returned inside administration.schema.read so models see the finite Agent Git-read proposal shape.
const GIT_READ_CORRECTION_SCHEMA = z.toJSONSchema(WorkerGitReadConfigurationProposalSchema, {
  io: 'input',
});

/** Creates the read, schema, proposal and delegated apply Tools of one Turn, in a fixed order. */
export function createAdministrationConfigurationTools(
  owner: AdministrationConfigurationOwner
): AdministrationConfigurationTools {
  return [
    {
      name: 'administration.configuration.read',
      description:
        'List or read current Agent, Provider, Gateway or Policy configuration. Agent detail includes its current network rules, exact source revision, and current readSet (revision, generation, and resolved dependency heads) when backed by SQLite configuration storage. Provider/Gateway reads return editable catalog fields, the exact revision, and current readSet; use targetId gateway for gateway.jsonc, model-presets for model-presets.jsonc, and server for Policy. A Policy read with shippedDefaults names the defaults that decide where OpenKit answers until a first Policy is applied.',
      input: CONFIGURATION_READ_INPUT,
      execute: async (value) => {
        const args = value as { targetFamily: string; targetId?: string };
        if (args.targetFamily === 'agent') return await readAgentConfiguration(owner, value);
        if (
          args.targetFamily !== 'gateway' &&
          args.targetFamily !== 'provider' &&
          args.targetFamily !== 'policy'
        )
          return configurationFailure('configuration_target_not_found');
        return catalogResult(() =>
          readCatalogConfiguration(owner, args.targetFamily as CatalogFamily, args.targetId)
        );
      },
    },
    {
      name: 'administration.schema.read',
      description:
        'Read the registered Agent schema for image preparation and its finite Git-read proposal shape, or allowed Provider/Gateway/Policy change fields (pass targetFamily "gateway" and targetId "model-presets" for model-presets.jsonc tiers). Configuration application excludes credential and endpoint changes.',
      input: SCHEMA_READ_INPUT,
      execute: async (value) => {
        const { targetFamily: family, targetId } = value as {
          targetFamily: string;
          targetId?: string;
        };
        if (family !== 'agent') {
          if (family !== 'gateway' && family !== 'provider' && family !== 'policy')
            return configurationFailure('configuration_schema_unavailable');
          return catalogResult(() => catalogChangeSchema(family, targetId));
        }
        const entry = getConfigSchemaCatalog().find((candidate) => candidate.kind === 'agent');
        if (!entry) return configurationFailure('configuration_schema_unavailable');
        return configurationResult({
          targetFamily: 'agent',
          title: entry.title,
          schema: entry.schema,
          gitReadCorrection: GIT_READ_CORRECTION_SCHEMA,
        });
      },
    },
    {
      name: 'administration.configuration.propose',
      description:
        'Publish an immutable registered Provider, Gateway, Policy or finite Worker Git-read candidate. For a Worker correction, include the exact failed Turn and the complete rule list of the grant, with every rule for anything else as it is. The first Policy ends each of the shippedDefaults whose statement it leaves out: include those that the person does not want to end, and tell the person from the shippedDefaults of the candidate which conversations end. This Tool never writes configuration.',
      input: PROPOSE_INPUT,
      execute: async (value, context) => {
        const parsed = ProposeAdministrationConfigurationRequestSchema.safeParse(value);
        if (!parsed.success) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  code: 'invalid_tool_input',
                  message: formatToolInputError(parsed.error),
                }),
              },
            ],
            isError: true,
          };
        }
        const request = parsed.data;
        if (request.targetFamily === 'policy') {
          try {
            return configurationResult(await proposePolicy(owner, request, context));
          } catch (error) {
            if (error instanceof ToolOutcomeUnknown) throw error;
            return configurationError(error);
          }
        }
        return catalogResult(() => proposeConfiguration(owner, request, owner.publish));
      },
    },
    {
      name: 'administration.configuration.dispatch',
      description:
        'Apply an exact Worker Git-read candidate only under the current finite Server Policy assignment. Provider, Gateway and Policy candidates require human confirmation through their public command. After an unknown outcome, read the Agent again and compare it with the candidate; do not send another request for the same repair.',
      input: ApplyDelegatedAdministrationConfigurationRequestSchema,
      execute: async (value) =>
        catalogResult(() =>
          owner.dispatch(value as ApplyDelegatedAdministrationConfigurationRequest)
        ),
    },
  ];
}

async function readAgentConfiguration(
  {
    dataRoot,
    snapshot,
    files,
  }: Pick<AdministrationConfigurationOwner, 'dataRoot' | 'snapshot' | 'files'>,
  value: unknown
): Promise<AgentToolResult> {
  const args = value as { agentId?: string };
  const hasActiveS2Config = snapshot.committedConfigRefs.size > 0;
  if (!args.agentId) {
    const resolved = await Promise.all(
      snapshot.agentManifests.map(async (manifest) => {
        const source = await findAgentSource(files, manifest.id, dataRoot, hasActiveS2Config);
        return source
          ? {
              configuration: {
                expectedRevision: source.revision,
                ...(source.readSet ? { readSet: source.readSet } : {}),
                fileId: source.fileId,
              },
              displayName: manifest.displayName,
              target: { agentId: manifest.id, kind: 'agent' },
            }
          : null;
      })
    );
    return configurationResult({
      targetFamily: 'agent',
      agents: resolved.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    });
  }
  if (!snapshot.agentManifests.some((candidate) => candidate.id === args.agentId))
    return configurationFailure('configuration_target_not_found');
  const source = await findAgentSource(files, args.agentId, dataRoot, hasActiveS2Config);
  if (!source) return configurationFailure('configuration_target_not_found');
  // Inspection describes authored bytes at this revision, not the last loaded snapshot.
  const manifest = source.manifest;

  return configurationResult({
    targetFamily: 'agent',
    target: { kind: 'agent', agentId: manifest.id },
    configuration: {
      expectedRevision: source.revision,
      ...(source.readSet ? { readSet: source.readSet } : {}),
      fileId: source.fileId,
    },
    runtimeConfig: {
      version: snapshot.version,
      contentHash: snapshot.contentHash,
    },
    agent: {
      id: manifest.id,
      displayName: manifest.displayName,
      defaultProfileId: manifest.defaultProfileId ?? null,
      models: manifest.models,
      runtime: manifest.runtime,
      readiness: manifest.readiness ?? null,
      sandbox: { network: manifest.sandbox?.network ?? [] },
    },
    excludedFields: [
      'credential declarations',
      'extensions',
      'host paths',
      'permissions',
      'raw configuration text',
    ],
  });
}

/** One validated registered source, with revision, readSet, and fields from the same read. */
interface AgentConfigurationSource {
  readonly fileId: string;
  readonly revision: string;
  readonly readSet?: ConfigReadSet | undefined;
  readonly manifest: AuthoredAgentConfig;
}

/** Finds one unambiguous registered Agent identity off Main without accepting caller-selected paths. */
async function findAgentSource(
  files: ConfigurationCandidateOwner['files'],
  agentId: string,
  dataRoot?: string,
  hasActiveS2Config = false
): Promise<AgentConfigurationSource | null> {
  try {
    const source = await findAgentConfiguration(files, agentId, dataRoot, hasActiveS2Config);
    return {
      fileId: source.read.file.id,
      revision: source.read.file.revision!,
      ...(source.s2Target ? { readSet: source.s2Target.readSet } : {}),
      manifest: source.value,
    };
  } catch {
    return null;
  }
}

/** Maps private owner failures without exposing raw validator input or configuration. */
async function catalogResult(operation: () => unknown): Promise<AgentToolResult> {
  try {
    return configurationResult(await operation());
  } catch (error) {
    return configurationError(error);
  }
}
function configurationError(error: unknown): AgentToolResult {
  // These name only what the person proposed.
  const publicRefusal =
    error instanceof Error &&
    (error.message === POLICY_SELF_WIDENING_REFUSAL ||
      (error instanceof RuntimeConfigFileServiceError &&
        (error.code === 'policy_switch_not_offered' ||
          error.code === 'policy_no_administrator_left')))
      ? error.message
      : null;
  return configurationFailure(
    error instanceof RuntimeConfigFileServiceError || error instanceof OperationError
      ? error.code
      : 'configuration_request_rejected',
    publicRefusal
  );
}

function configurationResult(value: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function configurationFailure(code: string, publicRefusal: string | null = null): AgentToolResult {
  const message =
    publicRefusal ??
    (code === 'configuration_delegation_required'
      ? 'No current Policy lets the Assistant apply this candidate. Nothing was changed; a person can confirm it.'
      : code === 'recovery_required' || code === 'configuration_recovery_required'
        ? 'It is not known whether this request changed the configuration. Read the current target before anything else; do not make another request.'
        : code === 'configuration_target_not_found'
          ? 'The requested Server Agent configuration is unavailable.'
          : code === 'configuration_schema_unavailable'
            ? 'The registered Agent schema is unavailable.'
            : code === 'config_read_set_required'
              ? 'The configuration request or candidate does not carry a reviewed readSet. Read the current target and propose again.'
              : code === 'config_read_set_conflict'
                ? 'The reviewed configuration revision, installation generation, or dependencies changed. Read the current target and propose again.'
                : code === 'policy_mcp_tool_unobserved'
                  ? 'An MCP Tool permission that requires an observed name has no admitted schema observation. Restrictive prohibit and require_approval statements may name future Tools with a warning; they grant no access.'
                  : 'Configuration request was rejected. Read the current target and allowed schema before proposing again.');
  return { content: [{ type: 'text', text: JSON.stringify({ code, message }) }], isError: true };
}
