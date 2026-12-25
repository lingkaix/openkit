import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import {
  ActorRefSchema,
  AuditEventIdSchema,
  DELEGATED_BY_MAX_ENTRIES,
  DelegatedBySchema,
  ItemIdSchema,
  LaunchIdSchema,
  ReasoningEffortSchema,
  refineDelegatedByEntries,
  ThreadIdSchema,
  TurnIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  type CaptureCoverageBinding as AgentEnvironmentCaptureCoverage,
  CaptureCoverageBindingSchema as AgentEnvironmentCaptureCoverageSchema,
  NativeEnvironmentRecordSchema,
  WORKER_RUNTIME_PROVENANCE_FEATURE,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { ConnectorDigestSchema, ConnectorIdSchema } from './action-declaration.js';
import { SECRET_SHAPED_BUILD_ARGUMENT_PATTERN } from './build-argument-pattern.js';
import { NativeLogMaxBytesSchema } from './server.js';
import { WORKER_RUNTIME_CREDENTIAL_FILE_PATH_SCHEMA } from './worker-credentials.js';

export {
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WorkerCredentialBindingsSchema,
  type WorkerCredentialFileBinding,
  WorkerCredentialFileBindingSchema,
  WorkerCredentialProtectionSchema,
  type WorkerCredentialReceipt,
  WorkerCredentialReceiptSchema,
} from './worker-credentials.js';

const RAW_SECRET_FIELD_NAMES = new Set(['apiKey', 'clientSecret', 'secret', 'token', 'password']);
const BACKEND_PRIVATE_FIELD_NAMES = new Set([
  'backendContainerId',
  'backendSessionId',
  'containerId',
  'processId',
  'vmId',
]);
const WORKER_CREDENTIAL_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORKER_SANDBOX_ACCESS_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const WORKER_SANDBOX_FIXED_READ_ONLY_ROOTS = [
  '/usr',
  '/lib',
  '/proc',
  '/dev/urandom',
  '/app',
  '/etc',
  '/opt',
  '/var/log',
] as const;
const TRUSTED_WORKER_INFERENCE_RELAY_CAPABILITY = 'trusted-worker-inference-relay';
const LOWERCASE_SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const UNPAIRED_SURROGATE_PATTERN =
  /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u;

/** Sole V1 immutable build-context reference. */
export const EMPTY_BUILD_CONTEXT_REF = 'build-context://empty/v1';

/** SHA-256 digest of the V1 zero-length build-context content sequence. */
export const EMPTY_BUILD_CONTEXT_DIGEST =
  'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** Inclusive V1 upper bound for exact UTF-8 Dockerfile input bytes. */
export const DOCKERFILE_INPUT_MAX_BYTES = 268_435_456;

/** Exact independently digested inline Dockerfile build input. */
export const AgentEnvironmentDockerfileInputSchema = z
  .object({
    content: z.string(),
    digest: z.string().regex(LOWERCASE_SHA256_PATTERN),
    kind: z.literal('dockerfile'),
  })
  .strict()
  .superRefine((value, ctx) => {
    const byteLength = Buffer.byteLength(value.content, 'utf8');
    if (
      byteLength < 1 ||
      byteLength > DOCKERFILE_INPUT_MAX_BYTES ||
      UNPAIRED_SURROGATE_PATTERN.test(value.content)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `Dockerfile input must contain 1 through ${DOCKERFILE_INPUT_MAX_BYTES} UTF-8 bytes.`,
        path: ['content'],
      });
      return;
    }
    const digest = `sha256:${createHash('sha256').update(value.content, 'utf8').digest('hex')}`;
    if (value.digest !== digest) {
      ctx.addIssue({
        code: 'custom',
        message: 'Dockerfile input digest must match its exact UTF-8 bytes.',
        path: ['digest'],
      });
    }
  });

/** Exact NanoCore worker-control POST paths available to governed workers. */
export const OPENKIT_WORKER_CONTROL_POST_PATHS = [
  '/api/worker-control/heartbeat',
  '/api/worker-control/artifacts',
  '/api/worker-control/events/append',
  '/api/worker-control/final-status',
  '/api/worker-control/supply-refresh-ack',
  '/api/worker-control/capability-summary',
] as const;

export { WORKER_RUNTIME_PROVENANCE_FEATURE } from '@openkit/worker-protocol';

/**
 * Field classes used by Agent Environment Package schema documentation.
 */
export const AgentEnvironmentFieldClassSchema = z.enum([
  'authored',
  'resolved',
  'materialized',
  'derived',
  'secret',
  'secret-ref',
  'audit',
  'static',
  'dynamic',
  'backend-private',
]);

/**
 * Backend kinds that can materialize an agent environment package.
 */
export const WorkerGovernanceBackendKindSchema = z.enum([
  'openshell',
  'docker',
  'kubernetes',
  'vm',
  'managed-sandbox',
  'custom',
]);

/**
 * Backend capabilities understood by the first package validation slice.
 */
export const WorkerGovernanceBackendCapabilitySchema = z.enum([
  'container',
  'filesystem-policy',
  'network-policy',
  'process-policy',
  'transcript-sink',
  'worker-control',
  'sandbox-local-endpoint',
  'service-forwarding',
  'provider-attachments',
  'credential-placeholder',
  'gateway-header-injection',
  'backend-local-inference',
  'nanocore-inference-upstream',
  TRUSTED_WORKER_INFERENCE_RELAY_CAPABILITY,
  WORKER_RUNTIME_PROVENANCE_FEATURE,
  'audit-export',
  'remote-gateway',
  'backend-service-readiness',
  'file-upload-download',
  'git-materialization',
  'filesystem-materialization',
  'dynamic-network-policy',
  'dynamic-provider-attach',
  'change-set-collection',
]);

/**
 * Capability declaration reported by a worker governance backend.
 */
export const WorkerGovernanceBackendCapabilitiesSchema = z
  .object({
    kind: WorkerGovernanceBackendKindSchema,
    capabilities: z.array(WorkerGovernanceBackendCapabilitySchema).default([]),
    dynamicCapabilities: z.array(WorkerGovernanceBackendCapabilitySchema).default([]),
    version: z.string().min(1).optional(),
  })
  .strict();

/**
 * Lineage scope that binds a package to OpenKit records.
 */
export const AgentEnvironmentScopeSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    itemId: ItemIdSchema.nullable().optional(),
    launchId: LaunchIdSchema,
    triggerActor: ActorRefSchema,
    /** Evidence of who handed on the work; it grants nothing. */
    delegatedBy: DelegatedBySchema.optional(),
    requestId: z.string().min(1).nullable().optional(),
  })
  .strict();

/**
 * Agent instruction file made visible to the worker.
 */
export const AgentEnvironmentInstructionSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['file', 'generated', 'reference']),
    sourceRef: z.string().min(1),
    workerPath: z.string().min(1),
    integrity: z
      .object({
        sha256: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Selected worker agent and profile summary.
 */
export const AgentEnvironmentAgentSchema = z
  .object({
    agentId: z.string().min(1),
    profileId: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    runtimeKind: z.string().min(1),
    runtimeVersion: z.string().min(1),
    profileKind: z.string().min(1).nullable().optional(),
    instructions: z.array(AgentEnvironmentInstructionSchema).default([]),
    capabilityRequests: z.array(z.string().min(1)).default([]),
  })
  .strict();

/**
 * Worker runtime binary declared by the selected manifest.
 */
export const AgentEnvironmentBinarySchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1).startsWith('/'),
  })
  .strict();

/** Exact build destinations shared by authored and resolved image declarations. */
export const AgentEnvironmentBuildEgressSchema = z
  .array(
    z
      .object({
        host: z.union([z.hostname(), z.ipv4(), z.ipv6()]),
        port: z.number().int().min(1).max(65_535),
      })
      .strict()
  )
  .min(1);

/**
 * Worker runtime image declaration.
 */
export const AgentEnvironmentRuntimeImageSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('reference'),
        pullPolicy: z.enum(['always', 'if-not-present', 'never']),
        ref: z.string().min(1),
      })
      .strict(),
    z
      .object({
        arguments: z.record(z.string().min(1), z.string()).default({}),
        argumentsDigest: z.string().min(1),
        contextDigest: z.literal(EMPTY_BUILD_CONTEXT_DIGEST),
        contextRef: z.literal(EMPTY_BUILD_CONTEXT_REF),
        egress: AgentEnvironmentBuildEgressSchema,
        input: AgentEnvironmentDockerfileInputSchema,
        kind: z.literal('build'),
        layerLimit: z.number().int().min(1).max(128),
        outputLimitBytes: z.number().int().min(1).max(21_474_836_480),
        timeLimitSeconds: z.number().int().min(1).max(1800),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
    if (value.kind !== 'build') {
      return;
    }
    for (const [name, argument] of Object.entries(value.arguments)) {
      if (
        SECRET_SHAPED_BUILD_ARGUMENT_PATTERN.test(name) ||
        SECRET_SHAPED_BUILD_ARGUMENT_PATTERN.test(argument)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Build arguments must not contain secret-shaped names or values.',
          path: ['arguments', name],
        });
      }
    }
  });

/**
 * Worker process command declaration.
 */
export const AgentEnvironmentRuntimeCommandSchema = z
  .object({
    argv: z.tuple([z.literal('openkit-worker-shim')]),
    workingDirectory: z.string().min(1),
    stdin: z.enum(['pipe', 'inherit', 'ignore']).optional(),
    stdout: z.enum(['pipe', 'inherit', 'ignore']).optional(),
    stderr: z.enum(['pipe', 'inherit', 'ignore']).optional(),
  })
  .strict();

/**
 * Worker process identity hints.
 */
export const AgentEnvironmentRuntimeProcessSchema = z
  .object({
    user: z.string().min(1).optional(),
    group: z.string().min(1).optional(),
    umask: z.string().min(1).optional(),
  })
  .strict();

/**
 * Worker session reuse policy.
 */
export const AgentEnvironmentRuntimeSessionSchema = z
  .object({
    reuse: z.enum(['never', 'same-thread', 'same-launch']).default('never'),
    resumeHandleRef: z.string().min(1).nullable().default(null),
  })
  .strict();

/**
 * Worker runtime declaration.
 */
export const AgentEnvironmentRuntimeSchema = z
  .object({
    env: z.never().optional(),
    nativeEnvironment: z.never().optional(),
    runtimeEnvironment: z.never().optional(),
    requiredFeatures: z.never().optional(),
    minCoreVersion: z.never().optional(),
    image: AgentEnvironmentRuntimeImageSchema,
    environment: NativeEnvironmentRecordSchema.optional(),
    binaries: z.array(AgentEnvironmentBinarySchema).min(1),
    command: AgentEnvironmentRuntimeCommandSchema,
    process: AgentEnvironmentRuntimeProcessSchema.optional(),
    session: AgentEnvironmentRuntimeSessionSchema.optional(),
  })
  .strip();

/**
 * Workspace input source declaration.
 */
export const AgentEnvironmentWorkspaceInputSourceSchema = z
  .object({
    kind: z.string().min(1),
    pathRef: z.string().min(1).optional(),
    url: z.string().url().optional(),
    ref: z.string().min(1).optional(),
    commit: z.string().min(1).optional(),
    bucket: z.string().min(1).optional(),
    prefix: z.string().optional(),
    region: z.string().min(1).optional(),
    endpointRef: z.string().min(1).nullable().optional(),
    providerInstanceId: z.string().min(1).optional(),
  })
  .passthrough();

/**
 * Workspace input made visible to a worker.
 */
export const AgentEnvironmentWorkspaceInputSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum([
      'directory',
      'file',
      'repository',
      'object-store',
      'artifact',
      'snapshot',
      'generated',
      'attachment',
    ]),
    source: AgentEnvironmentWorkspaceInputSourceSchema,
    target: z.string().min(1),
    access: z.enum(['read-only', 'read-write']),
    materialization: z.record(z.string(), z.unknown()).optional(),
    mount: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * Generated worker-visible file declaration.
 */
export const AgentEnvironmentGeneratedFileSchema = z
  .object({
    id: z.string().min(1),
    target: z.string().min(1),
    contentRef: z.string().min(1),
    access: z.enum(['read-only', 'read-write']).default('read-only'),
  })
  .strict();

/**
 * Declared output path for worker artifacts.
 */
export const AgentEnvironmentWorkspaceOutputSchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1),
    registerAsArtifacts: z.boolean().default(true),
    retention: z.enum(['sync-on-turn-end', 'ephemeral', 'manual']).default('sync-on-turn-end'),
  })
  .strict();

/**
 * Worker-visible workspace manifest.
 */
export const AgentEnvironmentWorkspaceSchema = z
  .object({
    root: z.string().min(1),
    inputs: z.array(AgentEnvironmentWorkspaceInputSchema).default([]),
    generatedFiles: z.array(AgentEnvironmentGeneratedFileSchema).default([]),
    outputs: z.array(AgentEnvironmentWorkspaceOutputSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.inputs, ctx, ['inputs']);
    addDuplicateIdIssues(value.generatedFiles, ctx, ['generatedFiles']);
    addDuplicateIdIssues(value.outputs, ctx, ['outputs']);
  });

/**
 * Digest attached to catalog-resolved worker supply.
 */
export const AgentEnvironmentSupplyIntegritySchema = z
  .object({
    sha256: z.string().min(1).optional(),
  })
  .strict();

/**
 * Worker supply materialization hint resolved by NanoCore.
 */
export const AgentEnvironmentSupplyMaterializationSchema = z
  .object({
    kind: z.enum(['filesystem-copy', 'generated-config', 'archive-extract']),
    targetPath: z.string().min(1),
  })
  .strict();

/**
 * Review status for catalog-resolved worker supply.
 */
export const AgentEnvironmentSupplyReviewStatusSchema = z.enum(['approved', 'pending', 'rejected']);

/**
 * Worker skill supplied as materialized files.
 */
export const AgentEnvironmentSkillSchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1).optional(),
    sourceRef: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
    integrity: AgentEnvironmentSupplyIntegritySchema.optional(),
    materialization: AgentEnvironmentSupplyMaterializationSchema.optional(),
    allowedRuntimeAdapters: z.array(z.string().min(1)).default([]),
    allowedWorkspaceScopes: z.array(z.string().min(1)).default([]),
    policyRefIds: z.array(z.string().min(1)).default([]),
    reviewStatus: AgentEnvironmentSupplyReviewStatusSchema.optional(),
    secretRefIds: z.array(z.string().min(1)).default([]),
    digestFormat: z.literal('openkit-tree-v1').optional(),
    inventory: z
      .array(
        z
          .object({
            executable: z.boolean(),
            kind: z.enum(['directory', 'file']),
            path: z.string().min(1),
            sha256: z.string().min(1).nullable(),
            size: z.number().int().nonnegative(),
          })
          .strict()
      )
      .optional(),
    lineage: z
      .object({
        baseDigest: z.string().min(1).nullable(),
        pluginMemberKey: z.string().min(1).nullable(),
        pluginVersionDigest: z.string().min(1).nullable(),
        /** Winning pin command admission Audit; absent for other selection sources. */
        pinAuditRef: AuditEventIdSchema.optional(),
      })
      .strict()
      .optional(),
    selectionSource: z.enum(['current', 'pin', 'setup', 'run']).optional(),
  })
  .strict();

/** Original Plugin member provenance for one MCP component version. */
export const McpPluginMemberLineageSchema = z
  .object({
    pluginMemberKey: z.string().min(1).nullable(),
    pluginVersionDigest: z.string().regex(LOWERCASE_SHA256_PATTERN).nullable(),
  })
  .strict();

/**
 * Worker MCP server declaration.
 */
export const AgentEnvironmentMcpServerSchema = z
  .object({
    id: z.string().min(1),
    catalogDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    componentVersionDigest: z.string().regex(LOWERCASE_SHA256_PATTERN).nullable(),
    bindingRevision: z.number().int().nonnegative().nullable(),
    bindingScope: z.enum(['workspace', 'server']).nullable(),
    lineage: McpPluginMemberLineageSchema,
    allowedTools: z.array(z.string().min(1)).default([]),
    schemaPolicy: z.enum(['pinned', 'tracking']),
    pinnedSchemaSnapshotId: z.string().min(1).nullable().default(null),
  })
  .strict()
  .superRefine((server, context) => {
    const facts = [server.componentVersionDigest, server.bindingRevision, server.bindingScope];
    if (facts.some((fact) => fact === null) && facts.some((fact) => fact !== null)) {
      context.addIssue({
        code: 'custom',
        message:
          'MCP component version, binding revision, and binding scope must be all null or all set.',
      });
    }
    if (
      server.componentVersionDigest === null &&
      (server.lineage.pluginMemberKey !== null || server.lineage.pluginVersionDigest !== null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'MCP Plugin-member lineage requires a component version digest.',
      });
    }
  });

/**
 * Worker helper service declaration.
 */
export const AgentEnvironmentServiceSchema = z
  .object({
    id: z.string().min(1),
    kind: z.string().min(1),
    url: z.string().url(),
    exposure: z.enum(['worker-local', 'backend-private', 'operator-only']).default('worker-local'),
  })
  .strict();

/** The package scope identifies the consuming Workspace and owns any Workspace-local entry. */
const connectorVersions = z
  .array(
    z.strictObject({
      scope: z.enum(['workspace', 'server']),
      entryId: ConnectorIdSchema,
      version: ConnectorDigestSchema,
      bindingRevision: z.int().positive(),
    })
  )
  .refine(
    (entries) =>
      new Set(entries.map(({ scope, entryId }) => `${scope}:${entryId}`)).size === entries.length,
    'A scoped connector can select only one version and binding per Turn.'
  );

/**
 * Worker supply manifest for tools, skills, MCP servers, connectors and helper services.
 */
export const AgentEnvironmentSupplySchema = z
  .object({
    skills: z.array(AgentEnvironmentSkillSchema).default([]),
    mcpServers: z.array(AgentEnvironmentMcpServerSchema).default([]),
    connectors: connectorVersions.optional(),
    services: z.array(AgentEnvironmentServiceSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.skills, ctx, ['skills']);
    addDuplicateIdIssues(value.mcpServers, ctx, ['mcpServers']);
    addDuplicateIdIssues(value.services, ctx, ['services']);
  });

/** Bounded runtime-native provenance outputs declared beneath the worker transcript root. */
export const AgentEnvironmentRuntimeProvenanceOutputSchema = z
  .object({
    rawStreamsRoot: z.string().min(1),
    streamManifestPath: z.string().min(1),
    nativeOriginIndexPath: z.string().min(1),
    maxTotalBytes: z.number().int().positive(),
    maxStreamCount: z.number().int().positive(),
  })
  .strict();

/** Worker transcript sinks with closed core values and stripped unknown additive fields. */
export const AgentEnvironmentControlTranscriptSchema = z
  .object({
    root: z.string().min(1),
    eventsPath: z.string().min(1),
    itemsPath: z.string().min(1),
    flush: z.enum(['line', 'turn-end']).default('line'),
    import: z.enum(['turn-end', 'live']).default('turn-end'),
    required: z.boolean().default(true),
    runtimeProvenance: AgentEnvironmentRuntimeProvenanceOutputSchema.optional(),
  })
  .strip();

/**
 * Canonical NanoCore worker-control endpoint.
 */
export const AgentEnvironmentControlBindingSchema = z
  .object({
    pathPrefix: z.string().min(1),
    tokenRef: z.string().min(1).startsWith('runtime://openkit/'),
  })
  .strict();

/**
 * Worker control channel policy.
 */
export const AgentEnvironmentControlChannelsSchema = z
  .object({
    events: z.literal('batch'),
    artifacts: z.literal('batch'),
    heartbeats: z.literal(true),
    logs: z.enum(['none', 'summary-only', 'raw']).default('summary-only'),
  })
  .strict();

/**
 * Runtime adapter that translates native worker events into OpenKit records.
 */
export const AgentEnvironmentControlAdapterSchema = z
  .object({
    kind: z.literal('openkit-worker-shim'),
    targetRuntime: z.string().min(1),
  })
  .strict();

/**
 * OpenKit worker transcript and optional control declaration.
 */
export const AgentEnvironmentControlSchema = z
  .object({
    protocol: z.literal('openkit-worker-control-v1'),
    mode: z.literal('sandbox-integration'),
    bindings: z
      .object({
        capabilities: AgentEnvironmentControlBindingSchema,
        inference: AgentEnvironmentControlBindingSchema,
        workerControl: AgentEnvironmentControlBindingSchema,
      })
      .strict(),
    transcript: AgentEnvironmentControlTranscriptSchema,
    channels: AgentEnvironmentControlChannelsSchema,
    events: z.array(z.string().min(1)).default([]),
    adapter: AgentEnvironmentControlAdapterSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const expectedBindings = {
      capabilities: ['/capabilities/', 'runtime://openkit/capability-token'],
      inference: ['/inference/', 'runtime://openkit/inference-token'],
      workerControl: ['/worker-control/', 'runtime://openkit/worker-control-token'],
    } as const;
    const tokenRefs = new Set<string>();
    for (const [family, expected] of Object.entries(expectedBindings)) {
      const binding = value.bindings[family as keyof typeof value.bindings];
      tokenRefs.add(binding.tokenRef);
      if (binding.pathPrefix !== expected[0] || binding.tokenRef !== expected[1]) {
        ctx.addIssue({
          code: 'custom',
          message: `Sandbox Integration ${family} binding is not canonical.`,
          path: ['bindings', family],
        });
      }
    }
    if (tokenRefs.size !== 3) {
      ctx.addIssue({
        code: 'custom',
        message: 'Sandbox Integration route families require distinct token references.',
        path: ['bindings'],
      });
    }
  });

/**
 * Worker capability plane declaration.
 */
export const AgentEnvironmentCapabilitiesSchema = z.discriminatedUnion('mode', [
  z
    .object({
      protocol: z.literal('openkit-worker-capability-v1'),
      mode: z.literal('disabled'),
      routes: z.tuple([]).default([]),
    })
    .strict(),
  z
    .object({
      protocol: z.literal('openkit-worker-capability-v1'),
      mode: z.literal('enabled'),
      routes: z.tuple([
        z.literal('mcp.list-servers'),
        z.literal('mcp.list-tools'),
        z.literal('mcp.call-tool'),
      ]),
    })
    .strict(),
]);

/**
 * Worker credential declaration visibility classes resolved before launch.
 */
export const AgentEnvironmentCredentialVisibilitySchema = z.enum([
  'sandbox-provider',
  'runtime-file',
  'runtime-env',
  'runtime-token',
  'external-handle',
]);

/** Exact admitted native target; request input never supplies this authority. */
const CREDENTIAL_HELPER_TARGET_SCHEMA = z.discriminatedUnion('protocol', [
  z
    .object({
      protocol: z.literal('git'),
      scheme: z.string().min(1),
      host: z.string().min(1),
      path: z.string().optional(),
    })
    .strict(),
  z.object({ protocol: z.literal('docker'), serverUrl: z.string().min(1) }).strict(),
  z.object({ protocol: z.literal('aws') }).strict(),
  z
    .object({
      protocol: z.literal('kubernetes'),
      apiVersion: z.enum([
        'client.authentication.k8s.io/v1',
        'client.authentication.k8s.io/v1beta1',
      ]),
    })
    .strict(),
  z
    .object({
      protocol: z.literal('google'),
      audience: z.string().min(1),
      subjectTokenType: z.enum([
        'urn:ietf:params:oauth:token-type:id_token',
        'urn:ietf:params:oauth:token-type:jwt',
        'urn:ietf:params:oauth:token-type:saml2',
      ]),
    })
    .strict(),
]);

/**
 * Sandbox provider metadata for one worker credential declaration.
 */
export const AgentEnvironmentCredentialProviderSchema = z
  .object({
    instanceId: z.string().min(1),
    type: z.string().min(1),
    credentialKey: z.string().regex(WORKER_CREDENTIAL_ENV_NAME_PATTERN),
    profileId: z.string().min(1),
  })
  .strict();

const RESOLVED_CREDENTIAL_DECLARATION_BASE = {
  id: z.string().min(1),
  requirementId: z.string().min(1).optional(),
  vaultGrantId: VaultGrantIdSchema,
};

const CREDENTIAL_REQUIREMENT_BASE = {
  id: z.string().min(1),
  purpose: z.string().min(1),
  required: z.boolean().default(true),
  requirementId: z.string().min(1),
};

/**
 * Worker credential declaration resolved from vault grants before launch.
 */
export const AgentEnvironmentCredentialDeclarationSchema = z.discriminatedUnion('visibility', [
  z
    .object({
      ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
      visibility: z.literal('sandbox-provider'),
      provider: AgentEnvironmentCredentialProviderSchema,
    })
    .strict(),
  z
    .object({
      ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
      visibility: z.literal('runtime-file'),
      targetPath: WORKER_RUNTIME_CREDENTIAL_FILE_PATH_SCHEMA,
    })
    .strict(),
  z
    .object({
      ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
      visibility: z.literal('runtime-env'),
      targetEnvVarName: z.string().regex(WORKER_CREDENTIAL_ENV_NAME_PATTERN),
    })
    .strict(),
  z.discriminatedUnion('consumer', [
    z
      .object({
        ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
        requirementId: z.string().min(1),
        visibility: z.literal('runtime-token'),
        consumer: z.literal('codex-login'),
      })
      .strict(),
    z
      .object({
        ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
        visibility: z.literal('runtime-token'),
        consumer: z.literal('credential-helper'),
        helper: CREDENTIAL_HELPER_TARGET_SCHEMA,
      })
      .strict(),
  ]),
  z
    .object({
      ...RESOLVED_CREDENTIAL_DECLARATION_BASE,
      visibility: z.literal('external-handle'),
      consumer: z.literal('ssh-agent'),
    })
    .strict(),
]);

/** Reusable authored credential requirement resolved by one Workspace binding. */
export const AgentEnvironmentCredentialRequirementSchema = z.discriminatedUnion('visibility', [
  z
    .object({
      ...CREDENTIAL_REQUIREMENT_BASE,
      visibility: z.literal('sandbox-provider'),
      provider: AgentEnvironmentCredentialProviderSchema,
    })
    .strict(),
  z
    .object({
      ...CREDENTIAL_REQUIREMENT_BASE,
      visibility: z.literal('runtime-file'),
      targetPath: WORKER_RUNTIME_CREDENTIAL_FILE_PATH_SCHEMA,
    })
    .strict(),
  z
    .object({
      ...CREDENTIAL_REQUIREMENT_BASE,
      visibility: z.literal('runtime-env'),
      targetEnvVarName: z.string().regex(WORKER_CREDENTIAL_ENV_NAME_PATTERN),
    })
    .strict(),
  z.discriminatedUnion('consumer', [
    z
      .object({
        ...CREDENTIAL_REQUIREMENT_BASE,
        visibility: z.literal('runtime-token'),
        consumer: z.literal('codex-login'),
      })
      .strict(),
    z
      .object({
        ...CREDENTIAL_REQUIREMENT_BASE,
        visibility: z.literal('runtime-token'),
        consumer: z.literal('credential-helper'),
        helper: CREDENTIAL_HELPER_TARGET_SCHEMA,
      })
      .strict(),
  ]),
  z
    .object({
      ...CREDENTIAL_REQUIREMENT_BASE,
      visibility: z.literal('external-handle'),
      consumer: z.literal('ssh-agent'),
    })
    .strict(),
]);

/**
 * Worker credential declaration section of an agent environment package.
 */
export const AgentEnvironmentCredentialsSchema = z
  .object({
    declarations: z.array(AgentEnvironmentCredentialDeclarationSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.declarations, ctx, ['declarations']);
    addDuplicateCredentialTargets(value.declarations, ctx);
  });

/**
 * User-authored filesystem grant for one worker sandbox launch.
 */
export const WorkerSandboxFilesystemGrantSchema = z
  .object({
    id: z.string().regex(WORKER_SANDBOX_ACCESS_ID_PATTERN),
    targetPath: z.string().min(1).startsWith('/'),
    access: z.enum(['read-only', 'read-write']),
    purpose: z.string().min(1),
    scope: z.enum(['session', 'reusable']).default('session'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!isCanonicalAbsoluteWorkerPath(value.targetPath)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox filesystem grants require a canonical absolute target path.',
        path: ['targetPath'],
      });
      return;
    }
    if (isBlockedWorkerSandboxFilesystemPath(value.targetPath)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox filesystem grants cannot target Core-managed paths.',
        path: ['targetPath'],
      });
    }
    if (
      value.access === 'read-write' &&
      WORKER_SANDBOX_FIXED_READ_ONLY_ROOTS.some((root) =>
        workerSandboxPathsOverlap(value.targetPath, root)
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox read-write grants cannot overlap fixed read-only image paths.',
        path: ['targetPath'],
      });
    }
  });

/**
 * Bounded HTTP rule allowed inside an exact REST network grant.
 */
export const WorkerSandboxRestRuleSchema = z
  .object({
    method: z.enum(['GET', 'POST']),
    path: z.string().min(1).startsWith('/'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (/[\r\n]/.test(value.path)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox REST rule paths cannot contain line breaks.',
        path: ['path'],
      });
    }
  });

const WORKER_SANDBOX_NETWORK_GRANT_BASE_SCHEMA = z
  .object({
    id: z.string().regex(WORKER_SANDBOX_ACCESS_ID_PATTERN),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    purpose: z.string().min(1),
    binaries: z.array(z.string().min(1).startsWith('/')).min(1),
    scope: z.enum(['session', 'reusable']).default('session'),
  })
  .strict();

/** Closed admission-time public endpoint classification; it defines no request inspection. */
const WorkerSandboxPublicAccessSchema = z
  .object({ kind: z.literal('credential-free-non-llm') })
  .strict();

/**
 * User-authored network grant for one worker sandbox launch.
 */
export const WorkerSandboxNetworkGrantSchema = z
  .union([
    WORKER_SANDBOX_NETWORK_GRANT_BASE_SCHEMA.extend({
      access: z.literal('read-only').default('read-only'),
      protocol: z.literal('rest').default('rest'),
      rules: z.never().optional(),
      allowEncodedSlash: z.boolean().optional(),
    }),
    WORKER_SANDBOX_NETWORK_GRANT_BASE_SCHEMA.extend({
      access: z.enum(['read-only', 'read-write']).default('read-only'),
      protocol: z.enum(['rest', 'http', 'https']).default('rest'),
      rules: z.never().optional(),
    }),
    WORKER_SANDBOX_NETWORK_GRANT_BASE_SCHEMA.extend({
      access: z.never().optional(),
      protocol: z.literal('rest').default('rest'),
      rules: z.array(WorkerSandboxRestRuleSchema).min(1),
      publicAccess: WorkerSandboxPublicAccessSchema.optional(),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.host.includes('*')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox network grants cannot use wildcard hosts.',
        path: ['host'],
      });
    }
    if (isPrivateWorkerSandboxNetworkHost(value.host)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Worker sandbox network grants cannot target private network hosts.',
        path: ['host'],
      });
    }
  });

/**
 * User-authored sandbox access declarations normalized before AEP resolution.
 */
export const WorkerSandboxAccessSchema = z
  .object({
    filesystem: z.array(WorkerSandboxFilesystemGrantSchema).default([]),
    network: z
      .array(WorkerSandboxNetworkGrantSchema)
      .superRefine((grants, ctx) => {
        addEncodedSlashConflictIssues(grants, ctx, []);
      })
      .default([]),
    credentialDeclarations: z.array(AgentEnvironmentCredentialDeclarationSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.filesystem, ctx, ['filesystem']);
    addDuplicateIdIssues(value.network, ctx, ['network']);
    addDuplicateIdIssues(value.credentialDeclarations, ctx, ['credentialDeclarations']);
  });

/**
 * Vault reference that can satisfy provider instances.
 */
export const AgentEnvironmentVaultReferenceSchema = z
  .object({
    id: VaultReferenceIdSchema,
    providerInstanceId: z.string().min(1).optional(),
    kind: z.enum(['secret-ref', 'runtime-ref', 'grant-ref']),
    secretRef: z.string().min(1).optional(),
    runtimeRef: z.string().min(1).optional(),
  })
  .strict();

/**
 * Vault grant scoped to package materialization.
 */
export const AgentEnvironmentVaultGrantSchema = z
  .object({
    id: VaultGrantIdSchema,
    vaultRefId: VaultReferenceIdSchema,
    scope: z.enum(['launch', 'turn', 'workspace']),
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .strict();

/**
 * Vault section of an agent environment package.
 */
export const AgentEnvironmentVaultSchema = z
  .object({
    references: z.array(AgentEnvironmentVaultReferenceSchema).default([]),
    grants: z.array(AgentEnvironmentVaultGrantSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.references, ctx, ['references']);
    addDuplicateIdIssues(value.grants, ctx, ['grants']);
  });

/**
 * Generic policy rule block used by first-slice package validation.
 */
export const AgentEnvironmentPolicyRuleSetSchema = z
  .object({
    default: z.string().min(1).optional(),
    enforcement: z.string().min(1).optional(),
    rules: z.array(z.unknown()).default([]),
  })
  .passthrough();

/**
 * Policy intent section owned by NanoCore.
 */
export const AgentEnvironmentPolicySchema = z
  .object({
    snapshotId: z.string().min(1),
    filesystem: AgentEnvironmentPolicyRuleSetSchema.optional(),
    network: AgentEnvironmentPolicyRuleSetSchema.optional(),
    process: AgentEnvironmentPolicyRuleSetSchema.optional(),
    inference: z.record(z.string(), z.unknown()).optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    artifacts: z.record(z.string(), z.unknown()).optional(),
    resources: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * Worker-visible LLM route endpoint.
 */
export const AgentEnvironmentLlmEndpointSchema = z
  .object({
    kind: z.literal('openai-compatible'),
    workerBaseUrl: z.string().url().optional(),
    upstream: z
      .object({
        kind: z.literal('nanocore-gateway'),
        baseUrlRef: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Complete effective model parameters projected from admitted logical-model supply. */
export const AgentEnvironmentLlmModelParametersSchema = z
  .object({
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    inputModalities: z.array(z.enum(['audio', 'image', 'pdf', 'text', 'video'])),
    reasoning: z.boolean(),
  })
  .strict();

/** Complete, secret-free native model descriptor inputs; absence grants no defaults. */
export type AgentEnvironmentLlmModelParameters = z.infer<
  typeof AgentEnvironmentLlmModelParametersSchema
>;

/**
 * One worker-visible LLM route.
 */
export const AgentEnvironmentLlmRouteSchema = z
  .object({
    id: z.string().min(1),
    providerInstanceId: z.string().min(1),
    model: z.string().min(1),
    endpoint: AgentEnvironmentLlmEndpointSchema,
    credentialVisibility: z.enum(['placeholder', 'runtime-token']),
    modelParameters: AgentEnvironmentLlmModelParametersSchema.optional(),
    /** Resolver-advertised controls; empty and absent have distinct meaning. */
    reasoningEffortLevels: z.array(ReasoningEffortSchema).optional(),
  })
  .strict();

/**
 * LLM routing section for worker inference.
 */
export const AgentEnvironmentLlmSchema = z
  .object({
    mode: z.enum(['gateway', 'harness']),
    /** Exact admitted Turn preference, never a live Agent default. */
    reasoningEffort: ReasoningEffortSchema.optional(),
    preferredLogicalModelId: z.string().min(1),
    routes: z.array(AgentEnvironmentLlmRouteSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const expected = ['placeholder', 'openai-compatible', 'nanocore-gateway', false] as const;

    for (const [index, route] of value.routes.entries()) {
      if (
        value.mode === 'gateway'
          ? route.credentialVisibility !== expected[0] ||
            route.endpoint.kind !== expected[1] ||
            route.endpoint.upstream?.kind !== expected[2] ||
            Boolean(route.endpoint.workerBaseUrl) !== expected[3]
          : route.credentialVisibility !== 'runtime-token' ||
            route.endpoint.kind !== 'openai-compatible' ||
            route.endpoint.upstream !== undefined ||
            route.endpoint.workerBaseUrl !== 'https://chatgpt.com/backend-api' ||
            route.modelParameters === undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `LLM ${value.mode} mode requires its matching credential, endpoint, upstream, and worker base URL authority.`,
          path: ['routes', index],
        });
      }
    }
    if (
      !value.routes.some(
        (route) =>
          (value.mode === 'harness' ? route.id : route.model) === value.preferredLogicalModelId
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'The preferred logical model must be present in the LLM routes.',
        path: ['preferredLogicalModelId'],
      });
    }
    addDuplicateIdIssues(value.routes, ctx, ['routes']);
  });

/**
 * Resource limits requested for a worker session.
 */
export const AgentEnvironmentResourcesSchema = z
  .object({
    cpu: z.record(z.string(), z.unknown()).optional(),
    memory: z.record(z.string(), z.unknown()).optional(),
    wallClock: z.record(z.string(), z.unknown()).optional(),
    storage: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** Capture binding supplied by Core; workers never resolve current policy from it. */
export type { AgentEnvironmentCaptureCoverage };
/** Immutable projection of the owning Turn's persisted capture admission binding. */
export { AgentEnvironmentCaptureCoverageSchema };

/**
 * Observability and audit sink expectations.
 */
export const AgentEnvironmentObservabilitySchema = z
  .object({
    captureCoverage: AgentEnvironmentCaptureCoverageSchema,
    audit: z
      .object({
        required: z.boolean().default(false),
        formats: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough(),
    evidence: z
      .object({
        nativeLogMaxBytes: NativeLogMaxBytesSchema.optional(),
        // This authority has no required extensions; descriptive additions remain open.
        requiredFeatures: z.array(z.never()).optional(),
      })
      .catchall(z.unknown())
      .optional(),
  })
  .strict();

/**
 * Backend selection and capability requirements.
 */
export const AgentEnvironmentBackendRequirementsSchema = z
  .object({
    preferred: WorkerGovernanceBackendKindSchema,
    allowedKinds: z.array(WorkerGovernanceBackendKindSchema).min(1),
    requiredCapabilities: z.array(WorkerGovernanceBackendCapabilitySchema).default([]),
    degrade: z.record(z.string(), z.unknown()).optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.requiredCapabilities.includes('remote-gateway') ||
      Object.keys(value.extensions ?? {}).some((key) =>
        ['gatewayEndpoint', 'gatewayName', 'gatewayUrlRef', 'placement'].includes(key)
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Agent Environment Packages cannot select a remote Gateway or placement.',
        path: ['extensions'],
      });
    }
  });

/**
 * Canonical NanoCore-owned package passed to worker governance backends.
 */
export const AgentEnvironmentPackageSchema = z
  .object({
    // Known unowned authority cannot become ignorable extension metadata.
    backendContainerId: z.never().optional(),
    providers: z.never().optional(),
    requiredFeatures: z.never().optional(),
    minCoreVersion: z.never().optional(),
    env: z.never().optional(),
    nativeEnvironment: z.never().optional(),
    runtimeEnvironment: z.never().optional(),
    schemaVersion: z.literal(1),
    packageId: z.string().min(1),
    snapshotId: z.string().min(1),
    createdAt: z.string().datetime(),
    scope: AgentEnvironmentScopeSchema,
    agent: AgentEnvironmentAgentSchema,
    runtime: AgentEnvironmentRuntimeSchema,
    workspace: AgentEnvironmentWorkspaceSchema,
    supply: AgentEnvironmentSupplySchema,
    control: AgentEnvironmentControlSchema,
    capabilities: AgentEnvironmentCapabilitiesSchema.default({
      mode: 'disabled',
      protocol: 'openkit-worker-capability-v1',
      routes: [],
    }),
    credentials: AgentEnvironmentCredentialsSchema.default({ declarations: [] }),
    vault: AgentEnvironmentVaultSchema,
    policy: AgentEnvironmentPolicySchema,
    llm: AgentEnvironmentLlmSchema,
    resources: AgentEnvironmentResourcesSchema,
    observability: AgentEnvironmentObservabilitySchema,
    backend: AgentEnvironmentBackendRequirementsSchema,
    extensions: z.record(z.string(), z.unknown()).default({}),
  })
  .strip()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);

    if (value.capabilities.mode === 'enabled' && value.supply.mcpServers.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enabled MCP capabilities require selected MCP server supply.',
        path: ['supply', 'mcpServers'],
      });
    }

    addEncodedSlashConflictIssues(value.policy.network?.rules ?? [], ctx, [
      'policy',
      'network',
      'rules',
    ]);
    const runtimeBinaryPaths = new Set(value.runtime.binaries.map((binary) => binary.path));
    for (const [ruleIndex, rule] of (value.policy.network?.rules ?? []).entries()) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        continue;
      }
      if ('publicAccess' in rule || 'allowEncodedSlash' in rule) {
        const { action, ...grant } = rule as Record<string, unknown>;
        if (action !== 'allow' || !WorkerSandboxNetworkGrantSchema.safeParse(grant).success) {
          ctx.addIssue({
            code: 'custom',
            message: 'Authority-bearing network policy requires a recognized exact REST grant.',
            path: ['policy', 'network', 'rules', ruleIndex],
          });
        }
      }
      const binaries = (rule as { binaries?: unknown }).binaries;
      if (!Array.isArray(binaries)) {
        continue;
      }
      for (const [binaryIndex, binary] of binaries.entries()) {
        if (typeof binary !== 'string' || !runtimeBinaryPaths.has(binary)) {
          ctx.addIssue({
            code: 'custom',
            message: `Policy network binary is not declared by the runtime: ${String(binary)}`,
            path: ['policy', 'network', 'rules', ruleIndex, 'binaries', binaryIndex],
          });
        } else if (binary === '/usr/local/bin/openkit-worker-shim') {
          ctx.addIssue({
            code: 'custom',
            message: 'Worker Shim control and inference must use Sandbox Integration.',
            path: ['policy', 'network', 'rules', ruleIndex, 'binaries', binaryIndex],
          });
        }
      }
    }

    const runtimeProvenanceRequired = value.backend.requiredCapabilities.includes(
      WORKER_RUNTIME_PROVENANCE_FEATURE
    );
    if (runtimeProvenanceRequired && !value.control.transcript?.runtimeProvenance) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime provenance requires bounded transcript output declarations.',
        path: ['control', 'transcript', 'runtimeProvenance'],
      });
    }
    if (
      runtimeProvenanceRequired &&
      !value.backend.requiredCapabilities.includes(TRUSTED_WORKER_INFERENCE_RELAY_CAPABILITY)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime provenance requires the trusted worker inference relay.',
        path: ['backend', 'requiredCapabilities'],
      });
    }
    if (value.control.transcript?.runtimeProvenance && !runtimeProvenanceRequired) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime provenance outputs require the runtime provenance feature.',
        path: ['backend', 'requiredCapabilities'],
      });
    }
    let provenancePathsValid = false;
    try {
      const paths = workerTurnCapturePaths(
        value.scope.threadId,
        value.control.adapter?.targetRuntime ?? '',
        value.scope.turnId
      );
      const transcript = value.control.transcript;
      provenancePathsValid =
        transcript?.root === paths.root &&
        transcript.runtimeProvenance?.rawStreamsRoot === paths.rawStreamsRoot &&
        transcript.runtimeProvenance?.streamManifestPath === paths.streamManifestPath &&
        transcript.runtimeProvenance?.nativeOriginIndexPath === paths.nativeOriginIndexPath;
    } catch {
      /* Invalid identity cannot authorize a filesystem path. */
    }
    if (runtimeProvenanceRequired && !provenancePathsValid) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime provenance requires the canonical transcript root.',
        path: ['control', 'transcript', 'root'],
      });
    }

    const loginDeclarations = value.credentials.declarations.filter(
      (declaration) =>
        declaration.visibility === 'runtime-token' && declaration.consumer === 'codex-login'
    );
    if (value.llm.mode === 'harness') {
      if (value.agent.runtimeKind !== 'codex' || value.control.adapter?.targetRuntime !== 'codex') {
        ctx.addIssue({
          code: 'custom',
          message: 'Harness Login mode requires the Codex runtime and adapter.',
          path: ['control', 'adapter'],
        });
      }
      if (loginDeclarations.length === 0 || !value.scope.workspaceId) {
        ctx.addIssue({
          code: 'custom',
          message: 'Harness Login mode requires a Workspace-bound codex-login declaration.',
          path: ['credentials', 'declarations'],
        });
      }
      for (const declaration of loginDeclarations) {
        if (!value.vault.grants.some((grant) => grant.id === declaration.vaultGrantId)) {
          ctx.addIssue({
            code: 'custom',
            message: 'Harness Login declarations require their exact grant reference.',
            path: ['credentials', 'declarations'],
          });
        }
      }
      // The closed mode is the AEP semantic gate. A supported relay capability
      // does not select Gateway inference or supply its credentials to this mode.
      return;
    }
    if (loginDeclarations.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Codex Login declarations require explicit harness mode.',
        path: ['llm', 'mode'],
      });
    }
    if (!value.backend.requiredCapabilities.includes(TRUSTED_WORKER_INFERENCE_RELAY_CAPABILITY)) {
      return;
    }

    for (const [index, route] of value.llm.routes.entries()) {
      if (route.endpoint.kind !== 'openai-compatible') {
        ctx.addIssue({
          code: 'custom',
          message: 'Trusted worker inference requires an OpenAI-compatible endpoint.',
          path: ['llm', 'routes', index, 'endpoint', 'kind'],
        });
      }
      if (route.credentialVisibility !== 'placeholder') {
        ctx.addIssue({
          code: 'custom',
          message: 'Trusted worker inference requires placeholder credentials.',
          path: ['llm', 'routes', index, 'credentialVisibility'],
        });
      }
      if (route.endpoint.upstream?.kind !== 'nanocore-gateway') {
        ctx.addIssue({
          code: 'custom',
          message: 'Trusted worker inference must route through the NanoCore gateway.',
          path: ['llm', 'routes', index, 'endpoint', 'upstream'],
        });
      }
    }

    for (const [index, route] of value.llm.routes.entries()) {
      if (route.endpoint.workerBaseUrl) {
        ctx.addIssue({
          code: 'custom',
          message: 'Trusted worker inference derives its endpoint from Sandbox Integration.',
          path: ['llm', 'routes', index, 'endpoint', 'workerBaseUrl'],
        });
      }
    }

    if (
      value.policy.network?.default !== 'deny' ||
      value.policy.network?.enforcement !== 'openshell'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Trusted worker inference requires deny-by-default OpenShell network enforcement.',
        path: ['policy', 'network'],
      });
    }

    for (const [index, route] of value.llm.routes.entries()) {
      if (route.providerInstanceId !== 'openkit-gateway') {
        ctx.addIssue({
          code: 'custom',
          message: 'Trusted worker inference requires the logical OpenKit Gateway identity.',
          path: ['llm', 'routes', index, 'providerInstanceId'],
        });
      }
    }
  });

/** Historical descriptive AEP view; executable declarations, bindings and authority remain exact. */
export const RetainedAgentEnvironmentPackageSchema = z.preprocess(
  (value, ctx) => {
    // Confidentiality applies to original evidence, including fields normalization discards.
    addRawSecretIssues(value, ctx, []);
    return value;
  },
  AgentEnvironmentPackageSchema.safeExtend({
    scope: AgentEnvironmentScopeSchema.safeExtend({
      triggerActor: z.union(ActorRefSchema.options.map((schema) => schema.strip())),
      delegatedBy: z
        .array(z.union(ActorRefSchema.options.map((schema) => schema.strip())))
        .min(1)
        .max(DELEGATED_BY_MAX_ENTRIES)
        .superRefine((entries, context) => refineDelegatedByEntries(entries, context))
        .optional(),
    }).strip(),
    agent: AgentEnvironmentAgentSchema.safeExtend({
      instructions: z
        .array(
          AgentEnvironmentInstructionSchema.safeExtend({
            integrity: AgentEnvironmentInstructionSchema.shape.integrity
              .unwrap()
              .strip()
              .optional(),
          }).strip()
        )
        .default([]),
    }).strip(),
    runtime: AgentEnvironmentRuntimeSchema.safeExtend({
      image: z.union([
        AgentEnvironmentRuntimeImageSchema.options[0].strip(),
        AgentEnvironmentRuntimeImageSchema,
      ]),
    }),
    observability: AgentEnvironmentObservabilitySchema.safeExtend({
      captureCoverage: AgentEnvironmentCaptureCoverageSchema.strip(),
      audit: AgentEnvironmentObservabilitySchema.shape.audit.strip(),
    }).strip(),
  })
);

/**
 * Parsed Agent Environment Package.
 */
export type AgentEnvironmentPackage = z.infer<typeof AgentEnvironmentPackageSchema>;

/** Parsed bounded runtime provenance output declaration. */
export type AgentEnvironmentRuntimeProvenanceOutput = z.infer<
  typeof AgentEnvironmentRuntimeProvenanceOutputSchema
>;

/**
 * Parsed worker credential declaration.
 */
export type AgentEnvironmentCredentialDeclaration = z.infer<
  typeof AgentEnvironmentCredentialDeclarationSchema
>;

/** Parsed reusable worker credential requirement. */
export type AgentEnvironmentCredentialRequirement = z.infer<
  typeof AgentEnvironmentCredentialRequirementSchema
>;

/**
 * Parsed worker sandbox access declarations.
 */
export type WorkerSandboxAccess = z.infer<typeof WorkerSandboxAccessSchema>;

/**
 * Worker governance backend capability declaration.
 */
export type WorkerGovernanceBackendCapabilities = z.infer<
  typeof WorkerGovernanceBackendCapabilitiesSchema
>;

/**
 * Validation diagnostic returned before backend materialization.
 */
export interface AgentEnvironmentValidationDiagnostic {
  /** Stable diagnostic code. */
  code: string;
  /** JSON path related to the diagnostic. */
  path: string;
  /** Human-readable diagnostic message. */
  message: string;
}

/**
 * Returns a package snapshot safe for product diagnostics and audit records.
 *
 * @param value Parsed package to redact.
 * @returns Redacted package snapshot.
 */
export function redactAgentEnvironmentPackageSnapshot(
  value: AgentEnvironmentPackage
): AgentEnvironmentPackage {
  return redactRuntimeReferences(value) as AgentEnvironmentPackage;
}

/**
 * Validates a package against backend capabilities before launch.
 *
 * @param value Secret-free package metadata needed for backend admission.
 * @param backend Backend capability declaration.
 * @returns Validation diagnostics; empty when the backend can attempt materialization.
 */
export function validateAgentEnvironmentPackageForBackend(
  value: Pick<AgentEnvironmentPackage, 'backend' | 'packageId'>,
  backend: WorkerGovernanceBackendCapabilities
): AgentEnvironmentValidationDiagnostic[] {
  const diagnostics: AgentEnvironmentValidationDiagnostic[] = [];
  const capabilities = new Set(backend.capabilities);

  if (!value.backend.allowedKinds.includes(backend.kind)) {
    diagnostics.push({
      code: 'backend_kind_not_allowed',
      path: '$.backend.allowedKinds',
      message: `Backend kind ${backend.kind} is not allowed for package ${value.packageId}.`,
    });
  }

  for (const capability of value.backend.requiredCapabilities) {
    if (!capabilities.has(capability)) {
      diagnostics.push({
        code: 'backend_missing_required_capability',
        path: '$.backend.requiredCapabilities',
        message: `Backend ${backend.kind} does not support required capability ${capability}.`,
      });
    }
  }

  return diagnostics;
}

/**
 * Adds duplicate-id diagnostics for package sections that contain id-bearing entries.
 *
 * @param values Section entries.
 * @param ctx Zod refinement context.
 * @param path JSON path inside the current schema object.
 */
function addDuplicateIdIssues(
  values: Array<{ id: string }>,
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  const ids = new Set<string>();

  for (const [index, value] of values.entries()) {
    if (ids.has(value.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate id: ${value.id}.`,
        path: [...path, index, 'id'],
      });
    }

    ids.add(value.id);
  }
}

/** Refuses mixed parser authority at a canonical destination before package materialization. */
function addEncodedSlashConflictIssues(
  values: unknown[],
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  const settings = new Map<string, boolean>();
  for (const [index, value] of values.entries()) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('host' in value) ||
      !('port' in value) ||
      typeof value.host !== 'string'
    )
      continue;
    const host = value.host.trim().toLowerCase().replace(/\.$/, '');
    let canonical = host;
    try {
      const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
      canonical = new URL(
        `https://${isIP(address) === 6 ? `[${address}]` : host}`
      ).hostname.replace(/\.$/, '');
      const mapped = /^\[::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})\]$/.exec(canonical);
      if (mapped) {
        const high = Number.parseInt(mapped[1]!, 16);
        const low = Number.parseInt(mapped[2]!, 16);
        canonical = [high >> 8, high & 255, low >> 8, low & 255].join('.');
      }
    } catch {
      /* Existing grant validation owns invalid hosts. */
    }
    const destination = `${canonical}:${value.port}`;
    const allowed = 'allowEncodedSlash' in value && value.allowEncodedSlash === true;
    if (settings.has(destination) && settings.get(destination) !== allowed) {
      ctx.addIssue({
        code: 'custom',
        message: 'Composed network grants disagree on encoded-slash authority.',
        path: [...path, index, 'allowEncodedSlash'],
      });
    }
    settings.set(destination, allowed);
  }
}

/**
 * Adds duplicate target diagnostics for worker credential declarations.
 *
 * @param declarations Worker credential declarations.
 * @param ctx Zod refinement context.
 */
function addDuplicateCredentialTargets(
  declarations: AgentEnvironmentCredentialDeclaration[],
  ctx: z.RefinementCtx
): void {
  const providerInstanceIds = new Set<string>();
  const targetPaths = new Set<string>();
  const targetEnvVarNames = new Set<string>();

  for (const [index, declaration] of declarations.entries()) {
    if (declaration.visibility === 'sandbox-provider') {
      addDuplicateValueIssue(providerInstanceIds, declaration.provider.instanceId, ctx, [
        'declarations',
        index,
        'provider',
        'instanceId',
      ]);
      continue;
    }

    if (declaration.visibility === 'runtime-file') {
      addDuplicateValueIssue(targetPaths, declaration.targetPath, ctx, [
        'declarations',
        index,
        'targetPath',
      ]);
      continue;
    }

    if (declaration.visibility === 'runtime-env') {
      addDuplicateValueIssue(targetEnvVarNames, declaration.targetEnvVarName, ctx, [
        'declarations',
        index,
        'targetEnvVarName',
      ]);
    }
  }
}

/**
 * Adds a duplicate-value issue or records the value as seen.
 *
 * @param values Values already seen in the current section.
 * @param value Candidate value.
 * @param ctx Zod refinement context.
 * @param path JSON path for the candidate value.
 */
function addDuplicateValueIssue(
  values: Set<string>,
  value: string,
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  if (values.has(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `Duplicate credential target: ${value}.`,
      path,
    });
  }

  values.add(value);
}

/**
 * Checks whether a sandbox filesystem grant points at Core-owned paths.
 *
 * @param targetPath Worker-visible sandbox path.
 * @returns True when the path is reserved for OpenKit control data.
 */
function isBlockedWorkerSandboxFilesystemPath(targetPath: string): boolean {
  return (
    targetPath === '/openkit/sessions' ||
    targetPath.startsWith('/openkit/sessions/') ||
    targetPath === '/openkit/config' ||
    targetPath.startsWith('/openkit/config/') ||
    targetPath === '/openkit/control' ||
    targetPath.startsWith('/openkit/control/') ||
    targetPath === '/openkit/server' ||
    targetPath.startsWith('/openkit/server/') ||
    targetPath === '/openkit/vault' ||
    targetPath.startsWith('/openkit/vault/')
  );
}

/** Returns whether a worker path is absolute without aliases or redundant separators. */
function isCanonicalAbsoluteWorkerPath(targetPath: string): boolean {
  if (!targetPath.startsWith('/') || (targetPath.length > 1 && targetPath.endsWith('/'))) {
    return false;
  }
  return (
    targetPath === '/' ||
    targetPath
      .slice(1)
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** Returns whether either canonical worker path contains the other at a path boundary. */
function workerSandboxPathsOverlap(left: string, right: string): boolean {
  return (
    left === '/' ||
    right === '/' ||
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
}

const NON_PUBLIC_SANDBOX_HOST_ALIASES = new Set([
  'localhost',
  'host.openshell.internal',
  'host.containers.internal',
  'host.docker.internal',
  'metadata.google.internal',
]);

function isDisallowedIpv4Octets(first: number, second: number, third: number): boolean {
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0 && third === 0) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19))
  );
}

function parseIpv4Octets(text: string): [number, number, number, number] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Segments(text: string): number[] | null {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === '') return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes('.')) {
        const octets = parseIpv4Octets(part);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        out.push(Number.parseInt(part, 16));
      }
    }
    return out;
  };
  const left = parseSide(halves[0]!, halves.length === 1);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]!, true);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6Segments(segs: number[]): boolean {
  const allZeroPrefix6 =
    segs[0] === 0 &&
    segs[1] === 0 &&
    segs[2] === 0 &&
    segs[3] === 0 &&
    segs[4] === 0 &&
    segs[5] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix6 && segs[6] === 0 && (segs[7] === 0 || segs[7] === 1)) return true;
  // ff00::/8 multicast, fe80::/10 link-local, fc00::/7 ULA
  if (
    (segs[0]! & 0xff00) === 0xff00 ||
    (segs[0]! & 0xffc0) === 0xfe80 ||
    (segs[0]! & 0xfe00) === 0xfc00
  ) {
    return true;
  }
  // 64:ff9b:1::/48 local-use NAT64 translation prefix (RFC 8215)
  if (segs[0] === 0x0064 && segs[1] === 0xff9b && segs[2] === 0x0001) return true;
  // ::ffff:0:0/96 IPv4-mapped, ::/96 IPv4-compatible, and 64:ff9b::/96 NAT64 well-known
  const embedsIpv4 =
    (segs[0] === 0 &&
      segs[1] === 0 &&
      segs[2] === 0 &&
      segs[3] === 0 &&
      segs[4] === 0 &&
      segs[5] === 0xffff) ||
    allZeroPrefix6 ||
    (segs[0] === 0x0064 &&
      segs[1] === 0xff9b &&
      segs[2] === 0 &&
      segs[3] === 0 &&
      segs[4] === 0 &&
      segs[5] === 0);
  if (embedsIpv4) {
    const first = (segs[6]! >> 8) & 0xff;
    const second = segs[6]! & 0xff;
    const third = (segs[7]! >> 8) & 0xff;
    if (isDisallowedIpv4Octets(first, second, third)) return true;
  }
  return false;
}

/**
 * Checks whether a network host is non-public or local-only for sandbox access.
 *
 * Enforced at Turn policy admission, new/edited config writes, and NanoHost rendering.
 *
 * @param host Hostname or IP literal.
 * @returns True when the host must not be used for public-only Sandbox network grants.
 */
export function isNonPublicWorkerSandboxNetworkHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!trimmed) return true;
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const withoutZone = unbracketed.split('%')[0] ?? unbracketed;

  const candidates = new Set<string>([withoutZone]);
  try {
    const authority = withoutZone.includes(':') ? `[${withoutZone}]` : withoutZone;
    const parsedHost = new URL(`https://${authority}`).hostname.toLowerCase().replace(/\.+$/, '');
    const parsedUnbracketed =
      parsedHost.startsWith('[') && parsedHost.endsWith(']') ? parsedHost.slice(1, -1) : parsedHost;
    candidates.add(parsedUnbracketed);
  } catch {
    // Non-URL candidate falls through to direct literal/alias checks below.
  }

  for (const candidate of candidates) {
    if (NON_PUBLIC_SANDBOX_HOST_ALIASES.has(candidate) || candidate.endsWith('.localhost')) {
      return true;
    }
    const v4 = parseIpv4Octets(candidate);
    if (v4 && isDisallowedIpv4Octets(v4[0], v4[1], v4[2])) {
      return true;
    }
    if (candidate.includes(':')) {
      const v6 = parseIpv6Segments(candidate);
      if (v6 && isDisallowedIpv6Segments(v6)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Retained stored-file check for `WorkerSandboxNetworkGrantSchema` (DA-1).
 *
 * Keeps previously readable authored files parseable so existing Agents and Workspaces stay
 * listed; stricter non-public host enforcement runs at write time, Turn admission, and Host render.
 */
function isPrivateWorkerSandboxNetworkHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  const normalized = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;

  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }

  if (
    normalized.includes(':') &&
    (normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80:'))
  ) {
    return true;
  }

  const octets = normalized.split('.').map((part) => Number(part));

  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part))) {
    return false;
  }

  const [first = 0, second = 0] = octets;

  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254)
  );
}

/**
 * Recursively rejects raw secret-bearing field names while allowing explicit references.
 *
 * @param value Candidate value.
 * @param ctx Zod refinement context.
 * @param path Current JSON path.
 */
function addRawSecretIssues(
  value: unknown,
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  // These exact validated entries are public settings, not credential field declarations.
  if (
    path.length === 3 &&
    path[0] === 'runtime' &&
    path[1] === 'environment' &&
    path[2] === 'values'
  )
    return;

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      addRawSecretIssues(item, ctx, [...path, index]);
    }
    return;
  }

  if (!value || typeof value !== 'object') {
    return;
  }

  for (const [key, nested] of Object.entries(value)) {
    if (RAW_SECRET_FIELD_NAMES.has(key) || BACKEND_PRIVATE_FIELD_NAMES.has(key)) {
      ctx.addIssue({
        code: 'custom',
        message: `${key} is not allowed in agent environment packages.`,
        path: [...path, key],
      });
    }

    addRawSecretIssues(nested, ctx, [...path, key]);
  }
}

/**
 * Recursively redacts runtime references from package snapshots.
 *
 * @param value Candidate value.
 * @returns Redacted clone.
 */
function redactRuntimeReferences(value: unknown, path: string[] = []): unknown {
  // Preserve admitted literal bytes and names; paths and runtime-looking strings are public here.
  if (
    path.length === 3 &&
    path[0] === 'runtime' &&
    path[1] === 'environment' &&
    path[2] === 'values'
  )
    return Object.fromEntries(Object.entries(value as Record<string, string>));
  if (Array.isArray(value)) {
    return value.map((item, index) => redactRuntimeReferences(item, [...path, String(index)]));
  }

  if (!value || typeof value !== 'object') {
    if (
      value === 'runtime://openkit/worker-control-token' ||
      value === 'runtime://openkit/inference-token' ||
      value === 'runtime://openkit/capability-token'
    ) {
      return value;
    }

    if (typeof value === 'string' && value.startsWith('runtime://')) {
      return '[redacted:runtime-ref]';
    }

    if (typeof value === 'string' && isLocalHostPath(value)) {
      return '[redacted:host-path]';
    }

    return value;
  }

  // Define own JSON keys, including __proto__, without invoking inherited setters.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !BACKEND_PRIVATE_FIELD_NAMES.has(key))
      .map(([key, nested]) => [key, redactRuntimeReferences(nested, [...path, key])])
  );
}

/**
 * Checks whether a string is an obvious local host filesystem path.
 *
 * @param value Candidate string.
 * @returns True when the value should not appear in package snapshots.
 */
function isLocalHostPath(value: string): boolean {
  return (
    value.startsWith('/Users/') ||
    value.startsWith('/private/') ||
    value.startsWith('/tmp/') ||
    value.startsWith('/var/')
  );
}
