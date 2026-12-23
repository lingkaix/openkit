import {
  ApplyDelegatedAdministrationConfigurationRequestSchema,
  ProposeAdministrationConfigurationRequestSchema,
  WorkerGitReadConfigurationProposalSchema,
} from '@openkit/app-api-schemas';
import { type AuthoredAgentConfig, getConfigSchemaCatalog } from '@openkit/config-schema';
import { z } from 'zod';

import {
  type CatalogFamily,
  type ConfigurationCandidateOwner,
  catalogChangeSchema,
  findAgentConfiguration,
  type PublishedCandidate,
  proposeConfiguration,
  readCatalogConfiguration,
} from '../config/configuration-candidate.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { RuntimeConfigFileServiceError } from '../config/runtime-config-files.js';
import type { AgentTool, AgentToolResult } from '../internal-agents/internal-agent-loop.js';

/** Exact public Policy refusal that the Administration surface may publish without disclosing private Tool output. */
export const POLICY_SELF_WIDENING_REFUSAL = 'Policy authors cannot widen their own authority.';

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
  /** Stores the text of a candidate as an output of this Turn. */
  readonly publish: (text: string) => Promise<PublishedCandidate>;
}

const CONFIGURATION_FAMILY = z.enum(['agent', 'provider', 'gateway', 'policy']);
const CONFIGURATION_READ_INPUT = z.strictObject({
  targetFamily: CONFIGURATION_FAMILY,
  targetId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
});
const SCHEMA_READ_INPUT = z.strictObject({ targetFamily: CONFIGURATION_FAMILY });

// These JSON Schemas are the published Tool contract. They do not read the Turn snapshot.
const GIT_READ_CORRECTION_SCHEMA = z.toJSONSchema(WorkerGitReadConfigurationProposalSchema);
const PROPOSE_INPUT_SCHEMA = z.toJSONSchema(ProposeAdministrationConfigurationRequestSchema, {
  override: ({ jsonSchema }) => {
    // A string constant already constrains the type. Omit the redundant assertion in the model Tool.
    if (jsonSchema.type === 'string' && typeof jsonSchema.const === 'string')
      delete jsonSchema.type;
  },
});
const DISPATCH_INPUT_SCHEMA = z.toJSONSchema(
  ApplyDelegatedAdministrationConfigurationRequestSchema
);

/** Creates the read, schema, proposal and delegated apply Tools of one Turn, in a fixed order. */
export function createAdministrationConfigurationTools(
  owner: AdministrationConfigurationOwner
): AdministrationConfigurationTools {
  return [
    {
      name: 'administration.configuration.read',
      description:
        'List or read current Agent, Provider, Gateway or Policy configuration. Agent detail includes its current network rules and exact source revision. Provider/Gateway reads return editable catalog fields and the exact revision; Use targetId gateway for Gateway and server for Policy.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targetFamily: { enum: ['agent', 'provider', 'gateway', 'policy'] },
          targetId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
        },
        required: ['targetFamily'],
      },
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
        'Read the registered Agent schema for image preparation and its finite Git-read proposal shape, or allowed Provider/Gateway/Policy change fields. Configuration application excludes credential and endpoint changes.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { targetFamily: { enum: ['agent', 'provider', 'gateway', 'policy'] } },
        required: ['targetFamily'],
      },
      input: SCHEMA_READ_INPUT,
      execute: async (value) => {
        const family = (value as { targetFamily: string }).targetFamily;
        if (family !== 'agent') {
          if (family !== 'gateway' && family !== 'provider' && family !== 'policy')
            return configurationFailure('configuration_schema_unavailable');
          return catalogResult(() => catalogChangeSchema(family));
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
        'Publish an immutable registered Provider, Gateway, Policy or finite Worker Git-read candidate. Include the exact failed Turn for a Worker correction. This Tool never writes configuration.',
      inputSchema: PROPOSE_INPUT_SCHEMA,
      input: ProposeAdministrationConfigurationRequestSchema,
      execute: async (value) =>
        catalogResult(() => proposeConfiguration(owner, value, owner.publish)),
    },
    {
      name: 'administration.configuration.dispatch',
      description:
        'Apply an exact Worker Git-read candidate only under the current finite Server Policy assignment. Provider, Gateway and Policy candidates require human confirmation through their public command. Inspect the receipt and source after an unknown outcome; do not regenerate a request to retry.',
      inputSchema: DISPATCH_INPUT_SCHEMA,
      input: ApplyDelegatedAdministrationConfigurationRequestSchema,
      // The delegated apply is not offered yet, so nothing changes and the model is told that.
      execute: async () => configurationFailure('configuration_apply_unavailable'),
    },
  ];
}

async function readAgentConfiguration(
  { snapshot, files }: Pick<AdministrationConfigurationOwner, 'snapshot' | 'files'>,
  value: unknown
): Promise<AgentToolResult> {
  const args = value as { agentId?: string };
  if (!args.agentId) {
    const resolved = await Promise.all(
      snapshot.agentManifests.map(async (manifest) => {
        const source = await findAgentSource(files, manifest.id);
        return source
          ? {
              configuration: {
                expectedRevision: source.revision,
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
  const source = await findAgentSource(files, args.agentId);
  if (!source) return configurationFailure('configuration_target_not_found');
  // Inspection describes authored bytes at this revision, not the last loaded snapshot.
  const manifest = source.manifest;

  return configurationResult({
    targetFamily: 'agent',
    target: { kind: 'agent', agentId: manifest.id },
    configuration: {
      expectedRevision: source.revision,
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

/** One validated registered source, with revision and fields from the same read. */
interface AgentConfigurationSource {
  readonly fileId: string;
  readonly revision: string;
  readonly manifest: AuthoredAgentConfig;
}

/** Finds one unambiguous registered Agent identity off Main without accepting caller-selected paths. */
async function findAgentSource(
  files: ConfigurationCandidateOwner['files'],
  agentId: string
): Promise<AgentConfigurationSource | null> {
  try {
    const source = await findAgentConfiguration(files, agentId);
    return {
      fileId: source.read.file.id,
      revision: source.read.file.revision!,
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
    const publicRefusal =
      error instanceof Error && error.message === POLICY_SELF_WIDENING_REFUSAL
        ? error.message
        : null;
    return configurationFailure(
      error instanceof RuntimeConfigFileServiceError
        ? error.code
        : 'configuration_request_rejected',
      publicRefusal
    );
  }
}

function configurationResult(value: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function configurationFailure(code: string, publicRefusal: string | null = null): AgentToolResult {
  const message =
    publicRefusal ??
    (code === 'configuration_apply_unavailable'
      ? 'This server cannot apply a candidate from here. Nothing was changed.'
      : code === 'configuration_target_not_found'
        ? 'The requested Server Agent configuration is unavailable.'
        : code === 'configuration_schema_unavailable'
          ? 'The registered Agent schema is unavailable.'
          : code === 'policy_mcp_tool_unobserved'
            ? 'An MCP Tool permission that requires an observed name has no admitted schema observation. Restrictive prohibit and require_approval statements may name future Tools with a warning; they grant no access.'
            : 'Configuration request was rejected. Read the current target and allowed schema before proposing again.');
  return { content: [{ type: 'text', text: JSON.stringify({ code, message }) }], isError: true };
}
