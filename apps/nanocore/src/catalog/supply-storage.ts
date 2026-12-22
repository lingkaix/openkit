import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { OperationInput } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  CatalogProducerSchema,
  digestOpenKitTree,
  type McpBindingRecord,
  type ResourceCatalogDocument,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
  type SkillEntryRecord,
  type SkillVersionRecord,
} from '@openkit/config-schema';
import {
  type ConnectorConnection,
  ConnectorConnectionSchema,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import {
  McpHttpEndpointSchema,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpHttpCredentialSinkSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import {
  type ActorRef,
  ActorRefSchema,
  AuditAuthenticationSchema,
  type AuditEvent,
  AuditEventIdSchema,
  allocateEntityId,
  RequestIdSchema,
  ResourceCandidateIdSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { createPrivateTreeSync, removePrivateTreeSync } from '@openkit/storage';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  compareWithEarlier,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteOperationToken,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../storage/evidence-bundle-records.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  type CatalogTreeFile,
  connectorCatalog,
  createMcpConfig,
  decideWorkspaceSkillCandidate,
  importWorkspacePlugin,
  importWorkspaceSkill,
  inspectMcpBindingUpdate,
  inspectMcpConfigCreate,
  inspectMcpRemove,
  inspectMcpVersionSelect,
  inspectPluginPackageTree,
  inspectWorkspacePluginImport,
  inspectWorkspaceSkillCandidateDecision,
  inspectWorkspaceSkillCandidateSubmit,
  inspectWorkspaceSkillDefault,
  inspectWorkspaceSkillImport,
  inspectWorkspaceSkillPin,
  inspectWorkspaceSkillPurge,
  inspectWorkspaceSkillRemove,
  loadResourceCatalog,
  loadWorkspaceResourceCatalog,
  McpBindingValidationError,
  materializeCatalogTree,
  mcpEntries,
  pluginEntries,
  publicSkillCandidate,
  publicSkillVersion,
  purgeWorkspaceSkillVersionSync,
  removeMcpEntry,
  removeWorkspaceSkill,
  selectMcpVersion,
  selectWorkspaceSkillDefault,
  setSharedMcpDisabled,
  setWorkspaceSkillPin,
  skillIdFromDisplayName,
  submitWorkspaceSkillCandidate,
  updateMcpBinding,
  validateCatalogTree,
} from './resource-catalog.js';
import {
  diffWorkspaceSkillVersions,
  readWorkspaceSkillContent,
  readWorkspaceSkillVersion,
} from './skill-inspection.js';
import { SkillSourceInputError } from './skill-source.js';

/** Authenticated command attribution crossing into the Supply storage worker. */
export interface SupplyCommandSender {
  readonly actor: ActorRef;
  readonly authentication?: AuditEvent['authentication'] | undefined;
}

/** Prefix encoding one selected Artifact identity in candidate evidence references. */
export const ARTIFACT_EVIDENCE_PREFIX = 'artifact:';

/** Keeps the complete selected Artifact identity in candidate evidence references. */
export function artifactEvidence(selection: {
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly version: number;
  readonly contentDigest: string;
}): string {
  const { workspaceId, artifactId, version, contentDigest } = selection;
  return `${ARTIFACT_EVIDENCE_PREFIX}${JSON.stringify({ workspaceId, artifactId, version, contentDigest })}`;
}

const SupplySenderSchema = z.strictObject({
  actor: ActorRefSchema,
  authentication: AuditAuthenticationSchema.optional(),
});

const dataRootSchema = z.string().min(1).refine(isAbsolute, 'Data root must be absolute.');
const revisionSchema = z.number().int().nonnegative();
const digestSchema = ResourceDigestSchema;
const SupplyTreeFileSchema = z.strictObject({
  contentBase64: z.string().optional(),
  executable: z.boolean().optional(),
  kind: z.enum(['directory', 'file']),
  path: z.string().min(1),
});
const treeSchema = z.array(SupplyTreeFileSchema).min(1);

const SupplyBaseCommandFields = {
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  expectedRevision: revisionSchema,
};

const SupplyCatalogReadPayloadSchema = z.strictObject({
  caller: z.unknown(),
  workspaceId: WorkspaceIdSchema,
});

const SupplySkillInspectPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('version'),
    caller: z.unknown(),
    workspaceId: WorkspaceIdSchema,
    entryId: ResourceCatalogIdSchema,
    digest: digestSchema,
  }),
  z.strictObject({
    kind: z.literal('content'),
    caller: z.unknown(),
    workspaceId: WorkspaceIdSchema,
    entryId: ResourceCatalogIdSchema,
    digest: digestSchema,
    path: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('diff'),
    caller: z.unknown(),
    workspaceId: WorkspaceIdSchema,
    entryId: ResourceCatalogIdSchema,
    baseDigest: digestSchema,
    candidateDigest: digestSchema,
  }),
]);

const SupplySkillImportPublicSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  activate: z.boolean(),
  displayName: z.string().min(1),
  id: ResourceCatalogIdSchema.optional(),
  tree: treeSchema.optional(),
  source: z.string().min(1).max(8192).optional(),
  sourceSubpath: z.string().min(1).max(4096).optional(),
  sourceSkillName: z.string().min(1).max(256).optional(),
});

const SupplySkillImportPayloadSchema = z.strictObject({
  caller: z.unknown(),
  sender: SupplySenderSchema,
  dataRoot: dataRootSchema,
  admissionAuditEventId: AuditEventIdSchema.nullable(),
  publicInput: SupplySkillImportPublicSchema,
  tree: treeSchema.optional(),
  sourceLocator: z.string().min(1).max(8192).optional(),
  sourceCommit: z.string().min(1).nullable().optional(),
  sourceSubpath: z.string().min(1).max(4096).nullable().optional(),
});

const SupplySkillSelectInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  skillId: ResourceCatalogIdSchema,
  digest: digestSchema,
  expectedCurrentDigest: digestSchema.nullable(),
});

const SupplySkillPinInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  skillId: ResourceCatalogIdSchema,
  digest: digestSchema.nullable(),
  expectedPinDigest: digestSchema.nullable(),
});

const SupplySkillRemoveInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  skillId: ResourceCatalogIdSchema,
});

const SupplySkillPurgeInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  skillId: ResourceCatalogIdSchema,
  digest: digestSchema,
});

const SupplySkillCandidateSubmitInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  skillId: ResourceCatalogIdSchema,
  baseDigest: digestSchema.nullable(),
  summary: z.string().min(1).max(4_096),
  artifact: z
    .strictObject({
      artifactId: z.string().min(1),
      version: z.number().int().positive(),
      contentDigest: digestSchema,
    })
    .optional(),
  inlineTree: treeSchema.optional(),
});

const SupplySkillCandidateSubmitPayloadSchema = z.strictObject({
  caller: z.unknown(),
  sender: SupplySenderSchema,
  dataRoot: dataRootSchema,
  admissionAuditEventId: AuditEventIdSchema.nullable(),
  input: SupplySkillCandidateSubmitInputSchema,
  tree: treeSchema.optional(),
  producer: CatalogProducerSchema.optional(),
  uploadedSourceId: z.string().min(1).nullable().optional(),
  evidenceRefs: z.array(z.string().min(1)).optional(),
  auditLineage: z
    .strictObject({
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      agentId: z.string().min(1).nullable(),
    })
    .optional(),
});

const SupplySkillCandidateDecideInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  candidateId: ResourceCandidateIdSchema,
  decision: z.enum(['promoted', 'rejected', 'withdrawn']),
  expectedCurrentDigest: digestSchema.nullable(),
});

const SupplySkillCandidateWithdrawInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  candidateId: ResourceCandidateIdSchema,
  configurationOwner: z.boolean(),
});

const McpDeclarationInputSchema = z.strictObject({
  kind: z.literal('http'),
  endpoint: McpHttpEndpointSchema,
  headers: z.record(z.string(), z.string()).optional(),
});

const SupplyMcpCreateInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  id: ResourceCatalogIdSchema.optional(),
  displayName: z.string().min(1),
  allowedTools: z.array(WorkspaceMcpToolNameSchema),
  declaration: McpDeclarationInputSchema,
});

const SupplyMcpStageVersionInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  mcpId: ResourceCatalogIdSchema,
  displayName: z.string().min(1),
  allowedTools: z.array(WorkspaceMcpToolNameSchema),
  declaration: McpDeclarationInputSchema,
});

const SupplyMcpRemoveInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  mcpId: ResourceCatalogIdSchema,
});

const SupplyMcpSelectInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  mcpId: ResourceCatalogIdSchema,
  digest: digestSchema,
  expectedCurrentDigest: digestSchema.nullable(),
});

const SupplyMcpBindingInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  mcpId: ResourceCatalogIdSchema,
  allowedTools: z.array(WorkspaceMcpToolNameSchema).min(1),
  bindingRevision: revisionSchema,
  credentialBindings: z
    .array(
      WorkspaceMcpCredentialBindingSchema.safeExtend({
        sink: WorkspaceMcpHttpCredentialSinkSchema,
      })
    )
    .optional(),
  enabled: z.boolean(),
  schemaPolicy: z.enum(['pinned', 'tracking']),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
});

const SupplyPluginImportInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  pluginId: ResourceCatalogIdSchema.optional(),
  memberIds: z.record(z.string().min(1), ResourceCatalogIdSchema).optional(),
  install: z.boolean(),
  selectedPackageKeys: z.array(z.string().min(1)).optional(),
  tree: treeSchema,
});

const SupplyCommandAdmitBase = {
  caller: z.unknown(),
  sender: SupplySenderSchema,
  dataRoot: dataRootSchema,
  admissionAuditEventId: AuditEventIdSchema,
};

const SupplyCommandAdmitPayloadSchema = z.discriminatedUnion('commandName', [
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-import'),
    publicInput: SupplySkillImportPublicSchema,
    tree: treeSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-select'),
    input: SupplySkillSelectInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-pin'),
    input: SupplySkillPinInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-remove'),
    input: SupplySkillRemoveInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-purge'),
    input: SupplySkillPurgeInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-candidate-submit'),
    input: SupplySkillCandidateSubmitInputSchema,
    tree: treeSchema,
    producer: CatalogProducerSchema,
    evidenceRefs: z.array(z.string().min(1)),
    auditLineage: z
      .strictObject({
        threadId: ThreadIdSchema,
        turnId: TurnIdSchema,
        agentId: z.string().min(1).nullable(),
      })
      .optional(),
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-candidate-decide'),
    input: SupplySkillCandidateDecideInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.skill-candidate-withdraw'),
    input: SupplySkillCandidateWithdrawInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.mcp-create'),
    input: SupplyMcpCreateInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.mcp-stage-version'),
    input: SupplyMcpStageVersionInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.mcp-remove'),
    input: SupplyMcpRemoveInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.mcp-select'),
    input: SupplyMcpSelectInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.mcp-binding'),
    input: SupplyMcpBindingInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.plugin-import'),
    input: SupplyPluginImportInputSchema,
  }),
]);

type PublicSkillVersion = ReturnType<typeof publicSkillVersion>;
type PublicSkillCandidate = ReturnType<typeof publicSkillCandidate>;
type PublicMcpEntry = ReturnType<typeof mcpEntries>[number];
type PublicPluginEntry = ReturnType<typeof pluginEntries>[number];

const objectValue = <T>() => z.custom<T>((value) => value !== null && typeof value === 'object');

const CatalogDocumentResultSchema = objectValue<ResourceCatalogDocument>();
const SkillInspectResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('version'),
    version: objectValue<SkillVersionRecord>(),
  }),
  z.strictObject({
    kind: z.literal('content'),
    content: objectValue<ReturnType<typeof readWorkspaceSkillContent>>(),
  }),
  z.strictObject({
    kind: z.literal('diff'),
    diff: objectValue<ReturnType<typeof diffWorkspaceSkillVersions>>(),
  }),
]);

const CommandAdmitResultSchema = z.strictObject({
  admissionAuditEventId: AuditEventIdSchema,
  alreadyCompleted: z.boolean(),
});

const SkillImportResultSchema = z.strictObject({
  entry: objectValue<SkillEntryRecord>(),
  version: objectValue<PublicSkillVersion>(),
  revision: revisionSchema,
});

const SkillCommandResultSchema = z.strictObject({
  skillId: ResourceCatalogIdSchema,
  revision: revisionSchema,
});

const SkillCandidateSubmitResultSchema = z.strictObject({
  candidate: objectValue<PublicSkillCandidate>(),
  revision: revisionSchema,
});

const SkillCandidateDecisionResultSchema = z.strictObject({
  candidateId: ResourceCandidateIdSchema,
  revision: revisionSchema,
  evidenceRefs: z.array(z.string()),
});

const McpCreateResultSchema = z.strictObject({
  entry: objectValue<PublicMcpEntry>(),
  versionDigest: digestSchema,
  revision: revisionSchema,
  catalog: objectValue<ResourceCatalogDocument>(),
});

const McpMutationResultSchema = z.strictObject({
  mcpId: ResourceCatalogIdSchema,
  revision: revisionSchema,
  catalog: objectValue<ResourceCatalogDocument>(),
});

const PluginImportResultSchema = z.strictObject({
  entry: objectValue<PublicPluginEntry>(),
  versionDigest: digestSchema,
  revision: revisionSchema,
  diagnostics: z.array(
    z.strictObject({ packageKey: z.string().min(1), reason: z.string().min(1) })
  ),
});

type CatalogReadPayload = {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
};

type SkillInspectPayload =
  | {
      readonly kind: 'version';
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly entryId: string;
      readonly digest: string;
    }
  | {
      readonly kind: 'content';
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly entryId: string;
      readonly digest: string;
      readonly path: string;
    }
  | {
      readonly kind: 'diff';
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly entryId: string;
      readonly baseDigest: string;
      readonly candidateDigest: string;
    };

type ReplaceCaller<T> = T extends unknown
  ? Omit<T, 'caller'> & { readonly caller: StorageCaller }
  : never;

type CommandAdmitPayload = ReplaceCaller<z.output<typeof SupplyCommandAdmitPayloadSchema>>;

type SkillImportPayload = Omit<z.output<typeof SupplySkillImportPayloadSchema>, 'caller'> & {
  readonly caller: StorageCaller;
  readonly entryId: string;
};

type SupplyWritePayload<I> = {
  readonly caller: StorageCaller;
  readonly sender: SupplyCommandSender;
  readonly dataRoot: string;
  readonly admissionAuditEventId: string | null;
  readonly input: I;
};

type SkillSelectPayload = SupplyWritePayload<z.output<typeof SupplySkillSelectInputSchema>>;
type SkillPinPayload = SupplyWritePayload<z.output<typeof SupplySkillPinInputSchema>>;
type SkillRemovePayload = SupplyWritePayload<z.output<typeof SupplySkillRemoveInputSchema>>;
type SkillPurgePayload = SupplyWritePayload<z.output<typeof SupplySkillPurgeInputSchema>>;
type SkillCandidateSubmitPayload = Omit<
  z.output<typeof SupplySkillCandidateSubmitPayloadSchema>,
  'caller'
> & {
  readonly caller: StorageCaller;
};
type SkillCandidateDecidePayload = SupplyWritePayload<
  z.output<typeof SupplySkillCandidateDecideInputSchema>
>;
type SkillCandidateWithdrawPayload = SupplyWritePayload<
  z.output<typeof SupplySkillCandidateWithdrawInputSchema>
>;
type McpCreatePayload = SupplyWritePayload<z.output<typeof SupplyMcpCreateInputSchema>> & {
  readonly entryId: string;
};
type McpStageVersionPayload = SupplyWritePayload<z.output<typeof SupplyMcpStageVersionInputSchema>>;
type McpRemovePayload = SupplyWritePayload<z.output<typeof SupplyMcpRemoveInputSchema>>;
type McpSelectPayload = SupplyWritePayload<z.output<typeof SupplyMcpSelectInputSchema>>;
type McpBindingPayload = SupplyWritePayload<z.output<typeof SupplyMcpBindingInputSchema>>;
type PluginImportPayload = SupplyWritePayload<z.output<typeof SupplyPluginImportInputSchema>> & {
  readonly entryId: string;
};

const SUPPLY_AUDIT_INPUT_MARKER = / \[input=([0-9a-f]{64})\]$/;

function withSupplyInputMarker(summary: string, inputHash: string): string {
  return `${summary} [input=${inputHash}]`;
}

function parseSupplyAuditInputHash(summary: string): string | null {
  const match = SUPPLY_AUDIT_INPUT_MARKER.exec(summary);
  return match?.[1] ?? null;
}

function requireDataRoot(ctx: StorageReadContext | StorageWriteContext): string {
  if (!ctx.dataRoot) {
    throw new StorageOperationRefusalError('resource_unavailable', {
      owner: 'Supply',
      check: 'data-root',
      stage: 'load',
    });
  }
  return ctx.dataRoot;
}

function normalizeTree(
  tree: ReadonlyArray<{
    readonly contentBase64?: string | undefined;
    readonly executable?: boolean | undefined;
    readonly kind: 'directory' | 'file';
    readonly path: string;
  }>
): CatalogTreeFile[] {
  return tree.map((entry) => ({
    kind: entry.kind,
    path: entry.path,
    ...(entry.contentBase64 !== undefined ? { contentBase64: entry.contentBase64 } : {}),
    ...(entry.executable !== undefined ? { executable: entry.executable } : {}),
  }));
}

function runSupplyCatalog<T>(check: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    if (error instanceof CatalogConflictError) {
      throw new StorageOperationRefusalError(
        'conflict',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (error instanceof CatalogRetentionError) {
      throw new StorageOperationRefusalError(
        'resource_retained',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (error instanceof CatalogContentUnavailableError) {
      throw new StorageOperationRefusalError(
        'resource_unavailable',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (error instanceof CatalogNotFoundError) {
      throw new StorageOperationRefusalError(
        'catalog_not_found',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (error instanceof CatalogForbiddenError) {
      throw new StorageOperationRefusalError(
        'catalog_forbidden',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (
      error instanceof CatalogInputError ||
      error instanceof SkillSourceInputError ||
      error instanceof McpBindingValidationError ||
      (error instanceof Error && error.message.startsWith('Resource tree'))
    ) {
      throw new StorageOperationRefusalError(
        'invalid_request',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    if (error instanceof CatalogIntegrityError || error instanceof z.ZodError) {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'Supply', check, stage: 'handler' },
        { cause: error }
      );
    }
    throw error;
  }
}

function parseSupplyWrite<I>(
  schema: z.ZodType<I>,
  value: unknown,
  check: string
): SupplyWritePayload<I> {
  const envelope = z
    .strictObject({
      caller: z.unknown(),
      sender: SupplySenderSchema,
      dataRoot: dataRootSchema,
      admissionAuditEventId: AuditEventIdSchema.nullable(),
      input: schema,
    })
    .safeParse(value);
  if (!envelope.success) {
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'Supply', check, stage: 'validate' },
      { cause: envelope.error }
    );
  }
  const caller = parseStorageCaller(envelope.data.caller);
  assertActorIsCaller(envelope.data.sender.actor, caller);
  return {
    caller,
    sender: envelope.data.sender,
    dataRoot: envelope.data.dataRoot,
    admissionAuditEventId: envelope.data.admissionAuditEventId,
    input: envelope.data.input,
  };
}

function executionIdentity(sender: SupplyCommandSender) {
  return { actor: sender.actor };
}

/** Builds the canonical semantic input hashed for `catalog.skill-import` receipts. */
export function buildSkillImportSemanticInput(
  publicInput: z.output<typeof SupplySkillImportPublicSchema>,
  sender: SupplyCommandSender
) {
  return {
    input: publicInput,
    execution: executionIdentity(sender),
  };
}

function skillCandidateWithdrawSemanticInput(
  input: z.output<typeof SupplySkillCandidateWithdrawInputSchema>,
  sender: SupplyCommandSender
) {
  return {
    input: {
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      expectedRevision: input.expectedRevision,
      candidateId: input.candidateId,
    },
    execution: executionIdentity(sender),
  };
}

function standardSemanticInput(input: unknown, sender: SupplyCommandSender) {
  return {
    input,
    execution: executionIdentity(sender),
  };
}

interface SupplyAuditRow {
  readonly auditEventId: string;
  readonly resource: string | null;
  readonly revision: number | null;
  readonly summary: string;
  readonly createdAt: string;
}

function findSupplyAuditEvent(
  tx: StorageReadTx,
  workspaceId: string,
  requestId: string,
  action: string
): SupplyAuditRow | undefined {
  return tx.get<SupplyAuditRow>(
    `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, summary, created_at AS createdAt
     FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ?
     ORDER BY created_at DESC, audit_event_id DESC
     LIMIT 1`,
    workspaceId,
    requestId,
    action
  );
}

function parseScopedDigestResource(
  resource: string | null,
  prefix: string,
  expectedEntryId: string
): { readonly entryId: string; readonly digest: string } | null {
  const fullPrefix = `${prefix}:${expectedEntryId}@`;
  if (!resource || !resource.startsWith(fullPrefix)) return null;
  const digest = resource.slice(fullPrefix.length);
  return digestSchema.safeParse(digest).success ? { entryId: expectedEntryId, digest } : null;
}

function parseSkillCandidateSubmitResource(
  resource: string | null,
  expectedSkillId: string
): string | null {
  const prefix = `skill-candidate:${expectedSkillId}:`;
  if (!resource || !resource.startsWith(prefix)) return null;
  const candidateId = resource.slice(prefix.length);
  return ResourceCandidateIdSchema.safeParse(candidateId).success ? candidateId : null;
}

/**
 * Classifies an absent or expired command receipt from durable Workspace Audit evidence.
 *
 * - Completed command Audit with matching input hash replays its recorded result (`{ repeats }`).
 * - Completed command Audit with different or unprovable input marks the key spent (`'key-used'`).
 * - Expired receipt without completion Audit, or an uncompleted durable admission Audit from
 *   another attempt, refuses fail-closed (`recovery_required`) without another file effect.
 */
function checkSupplyPriorEffectOnMiss(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly responseId: string;
    readonly expectedInputHash: string;
    readonly admissionAuditEventId: string | null;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
  }
): EarlierRequest | undefined {
  const completion = findSupplyAuditEvent(
    tx,
    input.workspaceId,
    input.requestId,
    input.commandName
  );
  if (completion) {
    // Distinguish explicit receipt loss inside the 7-day live window from ordinary expiry
    // (A-PRT-106 / A-PRT-109): an absent receipt while the completion Audit is still inside its
    // live window indicates damaged/lost receipt storage, not ordinary expiry.
    const completionMs = Date.parse(completion.createdAt);
    if (
      input.expiredReceipt === null &&
      (!Number.isFinite(completionMs) || Date.now() - completionMs < DEFAULT_IDEMPOTENCY_TTL_MS)
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Supply',
        check: 'live-receipt-missing',
        stage: 'load',
      });
    }
    const recordedHash = parseSupplyAuditInputHash(completion.summary);
    if (!recordedHash) {
      return 'key-used';
    }
    return compareWithEarlier(
      input.responseId,
      { inputHash: recordedHash },
      { inputHash: input.expectedInputHash }
    );
  }
  if (input.expiredReceipt !== null) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'expired-receipt-audit-missing',
      stage: 'load',
    });
  }
  const admission = findSupplyAuditEvent(
    tx,
    input.workspaceId,
    input.requestId,
    `${input.commandName}.admit`
  );
  if (admission) {
    const recordedHash = parseSupplyAuditInputHash(admission.summary);
    if (
      input.admissionAuditEventId !== null &&
      admission.auditEventId === input.admissionAuditEventId &&
      recordedHash === input.expectedInputHash
    ) {
      return undefined;
    }
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'uncompleted-admission',
      stage: 'load',
    });
  }
  return undefined;
}

/** Requires a durably committed Commit 1 admission Audit before any Commit 2 file effect runs. */
function requireCommittedSupplyAdmission(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly admissionAuditEventId: string | null;
    readonly expectedInputHash: string;
  }
): string {
  if (!input.admissionAuditEventId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'admission-missing',
      stage: 'handler',
    });
  }
  const admission = findSupplyAuditEvent(
    tx,
    input.workspaceId,
    input.requestId,
    `${input.commandName}.admit`
  );
  if (
    !admission ||
    admission.auditEventId !== input.admissionAuditEventId ||
    parseSupplyAuditInputHash(admission.summary) !== input.expectedInputHash
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'admission-mismatch',
      stage: 'handler',
    });
  }
  return admission.auditEventId;
}

const RetainedAepSnapshotRetentionSchema = z
  .object({
    snapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    launchId: z.string().min(1),
    contentDigest: z.string().min(1),
    snapshot: z.record(z.string(), z.unknown()),
  })
  .strip();

function readRetainedAepSnapshotSkills(
  workspaceId: string,
  path: string,
  launchId: string,
  snapshotId: string
): { readonly snapshotId: string; readonly skills: AgentEnvironmentPackage['supply']['skills'] } {
  if (!lstatSync(path).isFile()) {
    throw new Error(`Agent environment package snapshot is not a regular file: ${snapshotId}`);
  }
  const parsed = readRetainedV1(JSON.parse(readFileSync(path, 'utf8')), (value) =>
    RetainedAepSnapshotRetentionSchema.parse(value)
  );
  if (
    parsed.workspaceId !== workspaceId ||
    parsed.launchId !== launchId ||
    parsed.snapshotId !== snapshotId
  ) {
    throw new Error(`Agent environment package snapshot path mismatch: ${snapshotId}`);
  }
  const actualDigest = sha256Hex(JSON.stringify(parsed.snapshot));
  if (parsed.contentDigest !== actualDigest) {
    throw new Error(`Agent environment package snapshot digest mismatch: ${snapshotId}`);
  }
  const aep = AgentEnvironmentPackageSchema.parse(parsed.snapshot);
  return { snapshotId: parsed.snapshotId, skills: aep.supply.skills };
}

/** Reads retained Skill references inside the owning Workspace storage transaction (fail closed). */
function retainedWorkspaceSkillReferencesInTx(
  dataRoot: string,
  tx: StorageReadTx,
  input: { readonly workspaceId: string; readonly entryId: string; readonly digest: string }
): readonly string[] {
  try {
    const references: string[] = [];
    const launchesRoot = resolveDataRootPath(
      dataRoot,
      'workspaces',
      input.workspaceId,
      'runtime',
      'launches'
    );
    if (existsSync(launchesRoot)) {
      if (!lstatSync(launchesRoot).isDirectory()) {
        throw new Error('Agent environment package session root must be a directory.');
      }
      for (const sessionEntry of readdirSync(launchesRoot, { withFileTypes: true })) {
        if (sessionEntry.isSymbolicLink()) {
          throw new Error(
            `Agent environment package session path is symbolic: ${sessionEntry.name}`
          );
        }
        if (!sessionEntry.isDirectory()) continue;
        const snapshotsRoot = join(launchesRoot, sessionEntry.name, 'aep-snapshots');
        if (!existsSync(snapshotsRoot)) continue;
        if (!lstatSync(snapshotsRoot).isDirectory()) {
          throw new Error(
            `Agent environment package snapshot root must be a directory: ${sessionEntry.name}`
          );
        }
        for (const snapshotEntry of readdirSync(snapshotsRoot, { withFileTypes: true })) {
          if (snapshotEntry.isSymbolicLink()) {
            throw new Error(
              `Agent environment package snapshot path is symbolic: ${snapshotEntry.name}`
            );
          }
          if (!snapshotEntry.isFile() || !snapshotEntry.name.endsWith('.json')) continue;
          const snapshotId = snapshotEntry.name.slice(0, -'.json'.length);
          const record = readRetainedAepSnapshotSkills(
            input.workspaceId,
            join(snapshotsRoot, snapshotEntry.name),
            sessionEntry.name,
            snapshotId
          );
          if (
            record.skills.some(
              (skill) => skill.id === input.entryId && skill.integrity?.sha256 === input.digest
            )
          ) {
            references.push(`aep:${record.snapshotId}`);
          }
        }
      }
    }
    const bundleRows = tx.all<EvidenceBundleRow>(
      `SELECT
        schema_version,
        evidence_bundle_id,
        workspace_id,
        thread_id,
        goal_id,
        turn_id,
        launch_id,
        backend_type,
        source_kind,
        summary,
        raw_evidence_refs_json,
        redacted_evidence_refs_json,
        content_digests_json,
        retention_class,
        sensitivity_class,
        import_status,
        required_features_json,
        created_at
      FROM evidence_bundles
      WHERE workspace_id = ?
      ORDER BY created_at ASC, evidence_bundle_id ASC`,
      input.workspaceId
    );
    for (const row of bundleRows) {
      const record = evidenceBundleFromRow(row);
      if (
        (record.importStatus !== 'expired' || record.retentionClass === 'legal-hold') &&
        record.contentDigests.includes(input.digest)
      ) {
        references.push(`evidence:${record.id}`);
      }
    }
    return references;
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Supply', check: 'skill-retention', stage: 'load' },
      { cause }
    );
  }
}

function authorizeWorkspaceWithDataRoot(
  ctx: StorageReadContext,
  payload: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly dataRoot: string;
  }
) {
  if (ctx.dataRoot && payload.dataRoot !== ctx.dataRoot) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Supply',
      check: 'data-root-match',
      stage: 'authorize',
    });
  }
  return authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller);
}

function requireHumanSender(sender: SupplyCommandSender, check: string): { readonly id: string } {
  if (sender.actor.kind !== 'user') {
    throw new StorageOperationRefusalError('catalog_forbidden', {
      owner: 'Supply',
      check,
      stage: 'authorize',
    });
  }
  return { id: sender.actor.id };
}

function requireProducerUserId(sender: SupplyCommandSender, check: string): string {
  const userId = responsibleUserIdForActor(sender.actor);
  if (!userId) {
    throw new StorageOperationRefusalError('catalog_forbidden', {
      owner: 'Supply',
      check,
      stage: 'authorize',
    });
  }
  return userId;
}

function supplyAuditFields(sender: SupplyCommandSender) {
  return {
    actor: sender.actor,
    ...(sender.authentication ? { authentication: sender.authentication } : {}),
  };
}

function admitWorkspaceId(payload: CommandAdmitPayload): string {
  return payload.commandName === 'catalog.skill-import'
    ? payload.publicInput.workspaceId
    : payload.input.workspaceId;
}

function admitRequestId(payload: CommandAdmitPayload): string {
  return payload.commandName === 'catalog.skill-import'
    ? payload.publicInput.requestId
    : payload.input.requestId;
}

function admitExpectedRevision(payload: CommandAdmitPayload): number {
  return payload.commandName === 'catalog.skill-import'
    ? payload.publicInput.expectedRevision
    : payload.input.expectedRevision;
}

function admitInputHash(payload: CommandAdmitPayload): string {
  switch (payload.commandName) {
    case 'catalog.skill-import':
      return sha256CanonicalJson(
        buildSkillImportSemanticInput(payload.publicInput, payload.sender)
      );
    case 'catalog.skill-candidate-withdraw':
      return sha256CanonicalJson(
        skillCandidateWithdrawSemanticInput(payload.input, payload.sender)
      );
    default:
      return sha256CanonicalJson(standardSemanticInput(payload.input, payload.sender));
  }
}

function inspectSupplyAdmission(
  ctx: StorageWriteContext,
  dataRoot: string,
  payload: CommandAdmitPayload
): {
  readonly resource: string;
  readonly auditLineage?: {
    readonly threadId: string;
    readonly turnId: string;
    readonly agentId: string | null;
  };
} {
  switch (payload.commandName) {
    case 'catalog.skill-import': {
      requireProducerUserId(payload.sender, 'skill-import-producer');
      const checked = runSupplyCatalog('skill-import-admit', () =>
        inspectWorkspaceSkillImport({
          dataRoot,
          displayName: payload.publicInput.displayName,
          expectedRevision: payload.publicInput.expectedRevision,
          ...(payload.publicInput.id === undefined ? {} : { id: payload.publicInput.id }),
          tree: normalizeTree(payload.tree),
          workspaceId: payload.publicInput.workspaceId,
        })
      );
      return { resource: `skill:${checked.id}@${checked.digest}` };
    }
    case 'catalog.skill-select': {
      runSupplyCatalog('skill-select-admit', () =>
        inspectWorkspaceSkillDefault({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: payload.input.expectedRevision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
        })
      );
      return { resource: `skill:${payload.input.skillId}@${payload.input.digest}` };
    }
    case 'catalog.skill-pin': {
      runSupplyCatalog('skill-pin-admit', () =>
        inspectWorkspaceSkillPin({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: payload.input.expectedRevision,
          expectedPinDigest: payload.input.expectedPinDigest,
        })
      );
      return {
        resource: `skill:${payload.input.skillId}${payload.input.digest ? `@${payload.input.digest}` : ''}`,
      };
    }
    case 'catalog.skill-remove': {
      runSupplyCatalog('skill-remove-admit', () =>
        inspectWorkspaceSkillRemove({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          expectedRevision: payload.input.expectedRevision,
        })
      );
      return { resource: `skill:${payload.input.skillId}` };
    }
    case 'catalog.skill-purge': {
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.readTx, {
        workspaceId: payload.input.workspaceId,
        entryId: payload.input.skillId,
        digest: payload.input.digest,
      });
      runSupplyCatalog('skill-purge-admit', () =>
        inspectWorkspaceSkillPurge({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: payload.input.expectedRevision,
          retainedReferences,
        })
      );
      return { resource: `skill:${payload.input.skillId}@${payload.input.digest}` };
    }
    case 'catalog.skill-candidate-submit': {
      const submitterUserId = requireProducerUserId(payload.sender, 'skill-candidate-submitter');
      runSupplyCatalog('skill-candidate-submit-admit', () =>
        inspectWorkspaceSkillCandidateSubmit({
          baseDigest: payload.input.baseDigest,
          dataRoot,
          entryId: payload.input.skillId,
          evidenceRefs: payload.evidenceRefs,
          expectedRevision: payload.input.expectedRevision,
          producer: payload.producer,
          submitter: { kind: 'user', id: submitterUserId },
          summary: payload.input.summary,
          tree: normalizeTree(payload.tree),
          workspaceId: payload.input.workspaceId,
        })
      );
      return {
        resource: `skill-candidate:${payload.input.skillId}`,
        ...(payload.auditLineage ? { auditLineage: payload.auditLineage } : {}),
      };
    }
    case 'catalog.skill-candidate-decide': {
      const human = requireHumanSender(payload.sender, 'skill-candidate-decide-human');
      runSupplyCatalog('skill-candidate-decide-admit', () =>
        inspectWorkspaceSkillCandidateDecision({
          actor: { kind: 'user', id: human.id },
          candidateId: payload.input.candidateId,
          configurationOwner: true,
          dataRoot,
          decision: payload.input.decision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
          expectedRevision: payload.input.expectedRevision,
          workspaceId: payload.input.workspaceId,
        })
      );
      return { resource: `skill-candidate:${payload.input.candidateId}` };
    }
    case 'catalog.skill-candidate-withdraw': {
      const human = requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
      runSupplyCatalog('skill-candidate-withdraw-admit', () =>
        inspectWorkspaceSkillCandidateDecision({
          actor: { kind: 'user', id: human.id },
          candidateId: payload.input.candidateId,
          configurationOwner: payload.input.configurationOwner,
          dataRoot,
          decision: 'withdrawn',
          expectedRevision: payload.input.expectedRevision,
          workspaceId: payload.input.workspaceId,
        })
      );
      return { resource: `skill-candidate:${payload.input.candidateId}` };
    }
    case 'catalog.mcp-create': {
      const checked = runSupplyCatalog('mcp-create-admit', () =>
        inspectMcpConfigCreate({
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: payload.input.expectedRevision,
          ...(payload.input.id === undefined ? {} : { id: payload.input.id }),
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          selectCurrent: true,
        })
      );
      return { resource: `mcp:${checked.id}@${checked.digest}` };
    }
    case 'catalog.mcp-stage-version': {
      const checked = runSupplyCatalog('mcp-stage-admit', () =>
        inspectMcpConfigCreate({
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: payload.input.expectedRevision,
          id: payload.input.mcpId,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          requireExistingEntry: true,
          selectCurrent: false,
        })
      );
      return { resource: `mcp:${checked.id}@${checked.digest}` };
    }
    case 'catalog.mcp-remove': {
      runSupplyCatalog('mcp-remove-admit', () =>
        inspectMcpRemove({
          dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          mcpId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
        })
      );
      return { resource: `mcp:${payload.input.mcpId}` };
    }
    case 'catalog.mcp-select': {
      runSupplyCatalog('mcp-select-admit', () =>
        inspectMcpVersionSelect({
          dataRoot,
          digest: payload.input.digest,
          entryId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
        })
      );
      return { resource: `mcp:${payload.input.mcpId}@${payload.input.digest}` };
    }
    case 'catalog.mcp-binding': {
      runSupplyCatalog('mcp-binding-admit', () => {
        const current = loadWorkspaceResourceCatalog(dataRoot, payload.input.workspaceId);
        const existingBinding = current.mcp.bindings.find(
          (item) => item.entryId === payload.input.mcpId
        );
        return inspectMcpBindingUpdate({
          binding: {
            allowedTools: payload.input.allowedTools,
            credentialBindings:
              payload.input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
            enabled: payload.input.enabled,
            pinnedSchemaSnapshotId: existingBinding?.pinnedSchemaSnapshotId ?? null,
            revision: payload.input.bindingRevision,
            schemaPolicy: payload.input.schemaPolicy,
            timeoutMs: payload.input.timeoutMs,
          },
          dataRoot,
          entryId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
        });
      });
      return { resource: `mcp:${payload.input.mcpId}` };
    }
    case 'catalog.plugin-import': {
      requireProducerUserId(payload.sender, 'plugin-import-producer');
      const checked = runSupplyCatalog('plugin-import-admit', () =>
        inspectWorkspacePluginImport({
          dataRoot,
          expectedRevision: payload.input.expectedRevision,
          install: payload.input.install,
          ...(payload.input.pluginId ? { pluginId: payload.input.pluginId } : {}),
          ...(payload.input.memberIds ? { memberIds: payload.input.memberIds } : {}),
          ...(payload.input.selectedPackageKeys
            ? { selectedPackageKeys: payload.input.selectedPackageKeys }
            : {}),
          tree: normalizeTree(payload.input.tree),
          workspaceId: payload.input.workspaceId,
        })
      );
      return { resource: `plugin:${checked.pluginId}@${checked.digest}` };
    }
  }
}

type ConnectorPublishAction =
  | { readonly kind: 'stage'; readonly declaration: unknown }
  | {
      readonly kind: 'select';
      readonly versionDigest: string;
      readonly connection: ConnectorConnection;
      readonly authorized: boolean;
    }
  | { readonly kind: 'disable' | 'remove' };

interface ServerCatalogReadPayload {
  readonly caller: StorageCaller;
}

interface VerifyPluginPackageDigestPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly entryId: string;
  readonly packageRootDigest: string;
}

interface WorkspaceConnectorPublishPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly action: ConnectorPublishAction;
}

interface ServerConnectorPublishPayload {
  readonly caller: StorageCaller;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly action: ConnectorPublishAction;
}

type ServerMcpMutation =
  | {
      readonly kind: 'create';
      readonly id?: string | undefined;
      readonly displayName: string;
      readonly declaration: unknown;
      readonly allowedTools?: readonly string[] | undefined;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'stage';
      readonly mcpId: string;
      readonly displayName: string;
      readonly declaration: unknown;
      readonly allowedTools?: readonly string[] | undefined;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'select-version';
      readonly mcpId: string;
      readonly digest: string;
      readonly expectedRevision: number;
      readonly expectedCurrentDigest?: string | null | undefined;
    }
  | {
      readonly kind: 'update-binding';
      readonly mcpId: string;
      readonly expectedRevision: number;
      readonly binding: Omit<McpBindingRecord, 'entryId' | 'packageDataKey'> & {
        readonly packageDataKey?: string;
      };
    }
  | {
      readonly kind: 'remove';
      readonly mcpId: string;
      readonly expectedRevision: number;
    };

interface ServerMcpPublishPayload {
  readonly caller: StorageCaller;
  readonly mutation: ServerMcpMutation;
}

type ServerMcpPublishResult =
  | {
      readonly kind: 'entry';
      readonly entry: ReturnType<typeof mcpEntries>[number];
      readonly revision: number;
      readonly versionDigest: string;
    }
  | {
      readonly kind: 'revision';
      readonly revision: number;
    };

interface SharedMcpSetDisabledPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly mcpId: string;
  readonly expectedRevision: number;
  readonly disabled: boolean;
}

const ConnectorPublishActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('stage'), declaration: z.unknown() }),
  z.strictObject({
    kind: z.literal('select'),
    versionDigest: ResourceDigestSchema,
    connection: ConnectorConnectionSchema,
    authorized: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('disable') }),
  z.strictObject({ kind: z.literal('remove') }),
]);

/** Registered off-Main Workspace and Server catalog storage operations owned by Supply. */
export const supplyStorageOperations = defineOwnerStorageOperations('Supply', {
  catalogRead: {
    kind: 'read',
    op: 'supply.catalog.read',
    families: ['workspace'],
    validateInput: (value: unknown): CatalogReadPayload => {
      const parsed = SupplyCatalogReadPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'catalog-read-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        workspaceId: parsed.data.workspaceId,
        caller: parseStorageCaller(parsed.data.caller),
      };
    },
    bindSubject: (payload: CatalogReadPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: CatalogReadPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => CatalogDocumentResultSchema.parse(value),
    handler: (ctx: StorageReadContext, payload: CatalogReadPayload) =>
      runSupplyCatalog('catalog-read', () =>
        loadWorkspaceResourceCatalog(requireDataRoot(ctx), payload.workspaceId)
      ),
  },

  skillInspect: {
    kind: 'read',
    op: 'supply.skill.inspect',
    families: ['workspace'],
    validateInput: (value: unknown): SkillInspectPayload => {
      const parsed = SupplySkillInspectPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'skill-inspect-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      return { ...parsed.data, caller };
    },
    bindSubject: (payload: SkillInspectPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillInspectPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => SkillInspectResultSchema.parse(value),
    handler: (ctx: StorageReadContext, payload: SkillInspectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      return runSupplyCatalog(`skill-inspect-${payload.kind}`, () => {
        switch (payload.kind) {
          case 'version':
            return {
              kind: 'version' as const,
              version: readWorkspaceSkillVersion({
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                digest: payload.digest,
              }),
            };
          case 'content':
            return {
              kind: 'content' as const,
              content: readWorkspaceSkillContent({
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                digest: payload.digest,
                path: payload.path,
              }),
            };
          case 'diff':
            return {
              kind: 'diff' as const,
              diff: diffWorkspaceSkillVersions({
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                baseDigest: payload.baseDigest,
                candidateDigest: payload.candidateDigest,
              }),
            };
        }
      });
    },
  },

  commandAdmit: {
    kind: 'write',
    op: 'supply.command-admit',
    families: ['workspace'],
    validateInput: (value: unknown): CommandAdmitPayload => {
      const parsed = SupplyCommandAdmitPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'command-admit-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: (payload: CommandAdmitPayload) => `workspace:${admitWorkspaceId(payload)}`,
    authorize: (ctx: StorageReadContext, payload: CommandAdmitPayload) => {
      if (
        payload.commandName === 'catalog.skill-candidate-decide' ||
        payload.commandName === 'catalog.skill-candidate-withdraw'
      ) {
        requireHumanSender(payload.sender, `${payload.commandName}-human`);
      }
      return authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: admitWorkspaceId(payload),
        dataRoot: payload.dataRoot,
      });
    },
    validateOutput: (value: unknown) => CommandAdmitResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: CommandAdmitPayload) =>
        payload.admissionAuditEventId,
      key: (result: z.output<typeof CommandAdmitResultSchema>) => result.admissionAuditEventId,
    },
    handler: (ctx: StorageWriteContext, payload: CommandAdmitPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const workspaceId = admitWorkspaceId(payload);
      const requestId = admitRequestId(payload);
      const expectedInputHash = admitInputHash(payload);

      // Guard against concurrent completion or an earlier interrupted admission on the same key.
      const existingCompletion = findSupplyAuditEvent(
        ctx.readTx,
        workspaceId,
        requestId,
        payload.commandName
      );
      if (existingCompletion) {
        const recordedHash = parseSupplyAuditInputHash(existingCompletion.summary);
        if (recordedHash && recordedHash === expectedInputHash) {
          return {
            admissionAuditEventId: payload.admissionAuditEventId,
            alreadyCompleted: true,
          };
        }
        throw new StorageOperationRefusalError('idempotency_key_conflict', {
          owner: 'Supply',
          check: 'admit-prior-completion',
          stage: 'load',
        });
      }
      const existingReceipt = ctx.readTx.get<{ readonly inputHash: string }>(
        `SELECT input_hash AS inputHash FROM idempotency_requests WHERE request_key = ?`,
        storageIdempotencyKey(payload.commandName, requestId, { workspaceId })
      );
      if (existingReceipt) {
        throw new StorageOperationRefusalError(
          existingReceipt.inputHash === expectedInputHash
            ? 'recovery_required'
            : 'idempotency_key_conflict',
          {
            owner: 'Supply',
            check: 'admit-prior-receipt',
            stage: 'load',
          }
        );
      }
      const existingAdmission = findSupplyAuditEvent(
        ctx.readTx,
        workspaceId,
        requestId,
        `${payload.commandName}.admit`
      );
      if (existingAdmission) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'admit-prior-admission',
          stage: 'load',
        });
      }

      const preflight = inspectSupplyAdmission(ctx, dataRoot, payload);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(payload.sender),
          ...(preflight.auditLineage ? preflight.auditLineage : {}),
          auditEventId: payload.admissionAuditEventId,
          workspaceId,
          requestId,
          category: 'command',
          action: `${payload.commandName}.admit`,
          resource: preflight.resource,
          resourceRevision: admitExpectedRevision(payload) + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker(`Admitted ${payload.commandName}.`, expectedInputHash),
          now: new Date(ctx.now),
        })
      );
      return {
        admissionAuditEventId: payload.admissionAuditEventId,
        alreadyCompleted: false,
      };
    },
  },

  skillImport: {
    kind: 'write',
    op: 'supply.skill-import',
    families: ['workspace'],
    bindSubject: (payload: SkillImportPayload) => `workspace:${payload.publicInput.workspaceId}`,
    validateInput: (value: unknown): SkillImportPayload => {
      const parsed = SupplySkillImportPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'skill-import-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      const entryId = runSupplyCatalog('skill-import-id', () =>
        ResourceCatalogIdSchema.parse(
          parsed.data.publicInput.id ?? skillIdFromDisplayName(parsed.data.publicInput.displayName)
        )
      );
      return { ...parsed.data, caller, entryId };
    },
    authorize: (ctx: StorageReadContext, payload: SkillImportPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.publicInput.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillImportResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-import',
      keyFromInput: (payload: SkillImportPayload) => ({
        requestId: payload.publicInput.requestId,
        scope: { workspaceId: payload.publicInput.workspaceId },
        semanticInput: buildSkillImportSemanticInput(payload.publicInput, payload.sender),
        responseKind: 'skill_version',
        responseId: payload.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillImportPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.publicInput.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillImportPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.publicInput.workspaceId,
          requestId: payload.publicInput.requestId,
          commandName: 'catalog.skill-import',
          responseId: payload.entryId,
          expectedInputHash: sha256CanonicalJson(
            buildSkillImportSemanticInput(payload.publicInput, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillImportPayload) => payload.entryId,
      key: (result: z.output<typeof SkillImportResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: SkillImportPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.publicInput.workspaceId,
          payload.publicInput.requestId,
          'catalog.skill-import'
        );
        const parsed = parseScopedDigestResource(audit?.resource ?? null, 'skill', payload.entryId);
        if (!audit || audit.revision !== payload.publicInput.expectedRevision + 1 || !parsed) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-import-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('skill-import-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.publicInput.workspaceId)
        );
        const entry = catalog.skills.entries.find((item) => item.id === parsed.entryId);
        const version = catalog.skills.versions.find(
          (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
        );
        if (!entry || !version) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-import-version-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          version: publicSkillVersion(version),
          revision: audit.revision,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillImportPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { publicInput, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'skill-import-producer');
      if (!payload.tree) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'skill-import-tree',
          stage: 'handler',
        });
      }
      const expectedInputHash = sha256CanonicalJson(
        buildSkillImportSemanticInput(publicInput, sender)
      );
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: publicInput.workspaceId,
        requestId: publicInput.requestId,
        commandName: 'catalog.skill-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const result = runSupplyCatalog('skill-import', () =>
        importWorkspaceSkill({
          activate: publicInput.activate,
          createdAt: ctx.now,
          dataRoot,
          displayName: publicInput.displayName,
          expectedRevision: publicInput.expectedRevision,
          id: payload.entryId,
          producer: { kind: 'user', id: producerUserId },
          uploadedSourceId: publicInput.requestId,
          ...(payload.sourceLocator === undefined ? {} : { sourceLocator: payload.sourceLocator }),
          ...(payload.sourceCommit === undefined ? {} : { sourceCommit: payload.sourceCommit }),
          ...(payload.sourceSubpath === undefined ? {} : { sourceSubpath: payload.sourceSubpath }),
          tree: normalizeTree(payload.tree!),
          workspaceId: publicInput.workspaceId,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: publicInput.workspaceId,
          requestId: publicInput.requestId,
          category: 'command',
          action: 'catalog.skill-import',
          resource: `skill:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Imported Skill version.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillSelect: {
    kind: 'write',
    op: 'supply.skill-select',
    families: ['workspace'],
    validateInput: (value: unknown): SkillSelectPayload =>
      parseSupplyWrite(SupplySkillSelectInputSchema, value, 'skill-select-input'),
    bindSubject: (payload: SkillSelectPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillSelectPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-select',
      keyFromInput: (payload: SkillSelectPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillSelectPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillSelectPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-select',
          responseId: payload.input.skillId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillSelectPayload) => payload.input.skillId,
      key: (result: z.output<typeof SkillCommandResultSchema>) => result.skillId,
      project: (tx: StorageReadTx, payload: SkillSelectPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-select'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `skill:${payload.input.skillId}@${payload.input.digest}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-select-project',
            stage: 'project',
          });
        }
        return { skillId: payload.input.skillId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      runSupplyCatalog('skill-select', () =>
        selectWorkspaceSkillDefault({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          expectedCurrentDigest: input.expectedCurrentDigest,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-select',
          resource: `skill:${input.skillId}@${input.digest}`,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Selected Skill default.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillPin: {
    kind: 'write',
    op: 'supply.skill-pin',
    families: ['workspace'],
    validateInput: (value: unknown): SkillPinPayload =>
      parseSupplyWrite(SupplySkillPinInputSchema, value, 'skill-pin-input'),
    bindSubject: (payload: SkillPinPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillPinPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-pin',
      keyFromInput: (payload: SkillPinPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillPinPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillPinPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-pin',
          responseId: payload.input.skillId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillPinPayload) => payload.input.skillId,
      key: (result: z.output<typeof SkillCommandResultSchema>) => result.skillId,
      project: (tx: StorageReadTx, payload: SkillPinPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-pin'
        );
        const expectedResource = `skill:${payload.input.skillId}${payload.input.digest ? `@${payload.input.digest}` : ''}`;
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== expectedResource
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-pin-project',
            stage: 'project',
          });
        }
        return { skillId: payload.input.skillId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillPinPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-pin',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const resource = `skill:${input.skillId}${input.digest ? `@${input.digest}` : ''}`;
      runSupplyCatalog('skill-pin', () =>
        setWorkspaceSkillPin({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          expectedPinDigest: input.expectedPinDigest,
          pinAuditRef: admissionAuditId,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-pin',
          resource,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Updated Skill pin.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillRemove: {
    kind: 'write',
    op: 'supply.skill-remove',
    families: ['workspace'],
    validateInput: (value: unknown): SkillRemovePayload =>
      parseSupplyWrite(SupplySkillRemoveInputSchema, value, 'skill-remove-input'),
    bindSubject: (payload: SkillRemovePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillRemovePayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-remove',
      keyFromInput: (payload: SkillRemovePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillRemovePayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillRemovePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-remove',
          responseId: payload.input.skillId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillRemovePayload) => payload.input.skillId,
      key: (result: z.output<typeof SkillCommandResultSchema>) => result.skillId,
      project: (tx: StorageReadTx, payload: SkillRemovePayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-remove'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `skill:${payload.input.skillId}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-remove-project',
            stage: 'project',
          });
        }
        return { skillId: payload.input.skillId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      runSupplyCatalog('skill-remove', () =>
        removeWorkspaceSkill({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          expectedRevision: input.expectedRevision,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-remove',
          resource: `skill:${input.skillId}`,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Removed Skill from active selection.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillPurge: {
    kind: 'write',
    op: 'supply.skill-purge',
    families: ['workspace'],
    validateInput: (value: unknown): SkillPurgePayload =>
      parseSupplyWrite(SupplySkillPurgeInputSchema, value, 'skill-purge-input'),
    bindSubject: (payload: SkillPurgePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillPurgePayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-purge',
      keyFromInput: (payload: SkillPurgePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillPurgePayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillPurgePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-purge',
          responseId: payload.input.skillId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillPurgePayload) => payload.input.skillId,
      key: (result: z.output<typeof SkillCommandResultSchema>) => result.skillId,
      project: (tx: StorageReadTx, payload: SkillPurgePayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-purge'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `skill:${payload.input.skillId}@${payload.input.digest}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-purge-project',
            stage: 'project',
          });
        }
        return { skillId: payload.input.skillId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillPurgePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-purge',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.readTx, {
        workspaceId: input.workspaceId,
        entryId: input.skillId,
        digest: input.digest,
      });
      runSupplyCatalog('skill-purge', () =>
        purgeWorkspaceSkillVersionSync({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          retainedReferences,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-purge',
          resource: `skill:${input.skillId}@${input.digest}`,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Purged Skill bytes.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillCandidateSubmit: {
    kind: 'write',
    op: 'supply.skill-candidate-submit',
    families: ['workspace'],
    validateInput: (value: unknown): SkillCandidateSubmitPayload => {
      const parsed = SupplySkillCandidateSubmitPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'skill-candidate-submit-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: (payload: SkillCandidateSubmitPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillCandidateSubmitPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => SkillCandidateSubmitResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-submit',
      keyFromInput: (payload: SkillCandidateSubmitPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_candidate',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateSubmitPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillCandidateSubmitPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-submit',
          responseId: payload.input.skillId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillCandidateSubmitPayload) =>
        payload.input.skillId,
      key: (result: z.output<typeof SkillCandidateSubmitResultSchema>) => result.candidate.entryId,
      project: (tx: StorageReadTx, payload: SkillCandidateSubmitPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-candidate-submit'
        );
        const candidateId = parseSkillCandidateSubmitResource(
          audit?.resource ?? null,
          payload.input.skillId
        );
        if (!audit || audit.revision !== payload.input.expectedRevision + 1 || !candidateId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-submit-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('skill-candidate-submit-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const candidate = catalog.skills.candidates.find((item) => item.id === candidateId);
        const submitterUserId = responsibleUserIdForActor(payload.sender.actor);
        const matchesSource =
          payload.input.artifact !== undefined
            ? candidate?.evidenceRefs.includes(
                artifactEvidence({
                  workspaceId: payload.input.workspaceId,
                  ...payload.input.artifact,
                })
              ) === true
            : payload.input.inlineTree !== undefined &&
              candidate?.candidateDigest ===
                validateCatalogTree(normalizeTree(payload.input.inlineTree)).digest;
        if (
          !candidate ||
          candidate.entryId !== payload.input.skillId ||
          candidate.baseDigest !== payload.input.baseDigest ||
          candidate.summary !== payload.input.summary ||
          !submitterUserId ||
          candidate.submitter?.id !== submitterUserId ||
          !matchesSource
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-submit-mismatch',
            stage: 'project',
          });
        }
        return {
          candidate: publicSkillCandidate(candidate),
          revision: audit.revision,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateSubmitPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const submitterUserId = requireProducerUserId(sender, 'skill-candidate-submitter');
      if (!payload.tree || !payload.producer) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'skill-candidate-submit-tree',
          stage: 'handler',
        });
      }
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-submit',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const result = runSupplyCatalog('skill-candidate-submit', () =>
        submitWorkspaceSkillCandidate({
          baseDigest: input.baseDigest,
          createdAt: ctx.now,
          dataRoot,
          entryId: input.skillId,
          evidenceRefs: payload.evidenceRefs ?? [],
          expectedRevision: input.expectedRevision,
          producer: payload.producer!,
          submitter: { kind: 'user', id: submitterUserId },
          summary: input.summary,
          tree: normalizeTree(payload.tree!),
          uploadedSourceId: payload.uploadedSourceId ?? null,
          workspaceId: input.workspaceId,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          ...(payload.auditLineage
            ? {
                threadId: payload.auditLineage.threadId,
                turnId: payload.auditLineage.turnId,
                agentId: payload.auditLineage.agentId,
              }
            : {}),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-submit',
          resource: `skill-candidate:${input.skillId}:${result.candidate.id}`,
          resourceRevision: result.catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Submitted Skill candidate.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillCandidateDecide: {
    kind: 'write',
    op: 'supply.skill-candidate-decide',
    families: ['workspace'],
    validateInput: (value: unknown): SkillCandidateDecidePayload =>
      parseSupplyWrite(
        SupplySkillCandidateDecideInputSchema,
        value,
        'skill-candidate-decide-input'
      ),
    bindSubject: (payload: SkillCandidateDecidePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillCandidateDecidePayload) => {
      requireHumanSender(payload.sender, 'skill-candidate-decide-human');
      return authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      });
    },
    validateOutput: (value: unknown) => SkillCandidateDecisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-decide',
      keyFromInput: (payload: SkillCandidateDecidePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_candidate',
        responseId: payload.input.candidateId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateDecidePayload) => {
        requireHumanSender(payload.sender, 'skill-candidate-decide-human');
        return authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        });
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillCandidateDecidePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-decide',
          responseId: payload.input.candidateId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillCandidateDecidePayload) =>
        payload.input.candidateId,
      key: (result: z.output<typeof SkillCandidateDecisionResultSchema>) => result.candidateId,
      project: (tx: StorageReadTx, payload: SkillCandidateDecidePayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-candidate-decide'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `skill-candidate:${payload.input.candidateId}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-decide-project',
            stage: 'project',
          });
        }
        const human = requireHumanSender(payload.sender, 'skill-candidate-decide-human');
        const catalog = runSupplyCatalog('skill-candidate-decide-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const candidate = catalog.skills.candidates.find(
          (item) => item.id === payload.input.candidateId
        );
        if (
          !candidate ||
          candidate.disposition !== payload.input.decision ||
          candidate.decision?.actor.kind !== 'user' ||
          candidate.decision?.actor.id !== human.id
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-decide-mismatch',
            stage: 'project',
          });
        }
        return {
          candidateId: payload.input.candidateId,
          revision: audit.revision,
          evidenceRefs: [...candidate.evidenceRefs],
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateDecidePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-decide-human');
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-decide',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      runSupplyCatalog('skill-candidate-decide', () =>
        decideWorkspaceSkillCandidate({
          candidateId: input.candidateId,
          configurationOwner: true,
          dataRoot,
          decision: input.decision,
          decisionContext: {
            actor: { kind: 'user', id: human.id },
            auditRef: admissionAuditId,
            decidedAt: ctx.now,
          },
          expectedCurrentDigest: input.expectedCurrentDigest,
          expectedRevision: input.expectedRevision,
          workspaceId: input.workspaceId,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-decide',
          resource: `skill-candidate:${input.candidateId}`,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker(
            `Human Skill candidate decision: ${input.decision}.`,
            expectedInputHash
          ),
          now: new Date(ctx.now),
        })
      );
    },
  },

  skillCandidateWithdraw: {
    kind: 'write',
    op: 'supply.skill-candidate-withdraw',
    families: ['workspace'],
    validateInput: (value: unknown): SkillCandidateWithdrawPayload =>
      parseSupplyWrite(
        SupplySkillCandidateWithdrawInputSchema,
        value,
        'skill-candidate-withdraw-input'
      ),
    bindSubject: (payload: SkillCandidateWithdrawPayload) =>
      `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SkillCandidateWithdrawPayload) => {
      requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
      return authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      });
    },
    validateOutput: (value: unknown) => SkillCandidateDecisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-withdraw',
      keyFromInput: (payload: SkillCandidateWithdrawPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: skillCandidateWithdrawSemanticInput(payload.input, payload.sender),
        responseKind: 'skill_candidate',
        responseId: payload.input.candidateId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateWithdrawPayload) => {
        requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
        return authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        });
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SkillCandidateWithdrawPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-withdraw',
          responseId: payload.input.candidateId,
          expectedInputHash: sha256CanonicalJson(
            skillCandidateWithdrawSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillCandidateWithdrawPayload) =>
        payload.input.candidateId,
      key: (result: z.output<typeof SkillCandidateDecisionResultSchema>) => result.candidateId,
      project: (tx: StorageReadTx, payload: SkillCandidateWithdrawPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.skill-candidate-withdraw'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `skill-candidate:${payload.input.candidateId}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-withdraw-project',
            stage: 'project',
          });
        }
        const human = requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
        const catalog = runSupplyCatalog('skill-candidate-withdraw-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const candidate = catalog.skills.candidates.find(
          (item) => item.id === payload.input.candidateId
        );
        if (
          !candidate ||
          candidate.disposition !== 'withdrawn' ||
          candidate.decision?.actor.kind !== 'user' ||
          candidate.decision?.actor.id !== human.id
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-withdraw-mismatch',
            stage: 'project',
          });
        }
        return {
          candidateId: payload.input.candidateId,
          revision: audit.revision,
          evidenceRefs: [...candidate.evidenceRefs],
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateWithdrawPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-withdraw-human');
      const expectedInputHash = sha256CanonicalJson(
        skillCandidateWithdrawSemanticInput(input, sender)
      );
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-withdraw',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      runSupplyCatalog('skill-candidate-withdraw', () =>
        decideWorkspaceSkillCandidate({
          candidateId: input.candidateId,
          configurationOwner: input.configurationOwner,
          dataRoot,
          decision: 'withdrawn',
          decisionContext: {
            actor: { kind: 'user', id: human.id },
            auditRef: admissionAuditId,
            decidedAt: ctx.now,
          },
          expectedRevision: input.expectedRevision,
          workspaceId: input.workspaceId,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-withdraw',
          resource: `skill-candidate:${input.candidateId}`,
          resourceRevision: input.expectedRevision + 1,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Human Skill candidate withdrawal.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpCreate: {
    kind: 'write',
    op: 'supply.mcp-create',
    families: ['workspace'],
    validateInput: (value: unknown): McpCreatePayload => {
      const base = parseSupplyWrite(SupplyMcpCreateInputSchema, value, 'mcp-create-input');
      const entryId = runSupplyCatalog('mcp-create-id', () =>
        ResourceCatalogIdSchema.parse(
          base.input.id ?? skillIdFromDisplayName(base.input.displayName)
        )
      );
      return { ...base, entryId };
    },
    bindSubject: (payload: McpCreatePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpCreatePayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => McpCreateResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.mcp-create',
      keyFromInput: (payload: McpCreatePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'mcp_version',
        responseId: payload.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: McpCreatePayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: McpCreatePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-create',
          responseId: payload.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpCreatePayload) => payload.entryId,
      key: (result: z.output<typeof McpCreateResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: McpCreatePayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.mcp-create'
        );
        const parsed = parseScopedDigestResource(audit?.resource ?? null, 'mcp', payload.entryId);
        if (!audit || audit.revision !== payload.input.expectedRevision + 1 || !parsed) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-create-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('mcp-create-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const entry = mcpEntries(catalog).find((item) => item.id === parsed.entryId);
        if (!entry) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-create-entry-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          versionDigest: parsed.digest,
          revision: audit.revision,
          catalog,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpCreatePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-create',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const result = runSupplyCatalog('catalog.mcp-create', () =>
        createMcpConfig({
          allowedTools: input.allowedTools,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: input.expectedRevision,
          id: payload.entryId,
          selectCurrent: true,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.mcp-create',
          resource: `mcp:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpStageVersion: {
    kind: 'write',
    op: 'supply.mcp-stage-version',
    families: ['workspace'],
    validateInput: (value: unknown): McpStageVersionPayload =>
      parseSupplyWrite(SupplyMcpStageVersionInputSchema, value, 'mcp-stage-version-input'),
    bindSubject: (payload: McpStageVersionPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpStageVersionPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => McpCreateResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.mcp-stage-version',
      keyFromInput: (payload: McpStageVersionPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'mcp_version',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: McpStageVersionPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: McpStageVersionPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-stage-version',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpStageVersionPayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpCreateResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: McpStageVersionPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.mcp-stage-version'
        );
        const parsed = parseScopedDigestResource(
          audit?.resource ?? null,
          'mcp',
          payload.input.mcpId
        );
        if (!audit || audit.revision !== payload.input.expectedRevision + 1 || !parsed) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-stage-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('mcp-stage-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const entry = mcpEntries(catalog).find((item) => item.id === parsed.entryId);
        if (!entry) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-stage-entry-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          versionDigest: parsed.digest,
          revision: audit.revision,
          catalog,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpStageVersionPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-stage-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const result = runSupplyCatalog('catalog.mcp-stage-version', () => {
        if (
          !loadWorkspaceResourceCatalog(dataRoot, input.workspaceId).mcp.entries.some(
            (entry) => entry.id === input.mcpId
          )
        ) {
          throw new CatalogNotFoundError('MCP entry not found.');
        }
        return createMcpConfig({
          allowedTools: input.allowedTools,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: input.expectedRevision,
          id: input.mcpId,
          selectCurrent: false,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
        });
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.mcp-stage-version',
          resource: `mcp:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpRemove: {
    kind: 'write',
    op: 'supply.mcp-remove',
    families: ['workspace'],
    validateInput: (value: unknown): McpRemovePayload =>
      parseSupplyWrite(SupplyMcpRemoveInputSchema, value, 'mcp-remove-input'),
    bindSubject: (payload: McpRemovePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpRemovePayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.mcp-remove',
      keyFromInput: (payload: McpRemovePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'mcp_catalog',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: McpRemovePayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: McpRemovePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-remove',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpRemovePayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
      project: (tx: StorageReadTx, payload: McpRemovePayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.mcp-remove'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `mcp:${payload.input.mcpId}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-remove-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('mcp-remove-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        return { mcpId: payload.input.mcpId, revision: audit.revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const catalog = runSupplyCatalog('catalog.mcp-remove', () =>
        removeMcpEntry({
          dataRoot,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
          mcpId: input.mcpId,
          expectedRevision: input.expectedRevision,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.mcp-remove',
          resource: `mcp:${input.mcpId}`,
          resourceRevision: catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpSelect: {
    kind: 'write',
    op: 'supply.mcp-select',
    families: ['workspace'],
    validateInput: (value: unknown): McpSelectPayload =>
      parseSupplyWrite(SupplyMcpSelectInputSchema, value, 'mcp-select-input'),
    bindSubject: (payload: McpSelectPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpSelectPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.mcp-select',
      keyFromInput: (payload: McpSelectPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'mcp_catalog',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: McpSelectPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: McpSelectPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-select',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpSelectPayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
      project: (tx: StorageReadTx, payload: McpSelectPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.mcp-select'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `mcp:${payload.input.mcpId}@${payload.input.digest}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-select-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('mcp-select-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        return { mcpId: payload.input.mcpId, revision: audit.revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const catalog = runSupplyCatalog('catalog.mcp-select', () =>
        selectMcpVersion({
          dataRoot,
          digest: input.digest,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.mcp-select',
          resource: `mcp:${input.mcpId}@${input.digest}`,
          resourceRevision: catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpBinding: {
    kind: 'write',
    op: 'supply.mcp-binding',
    families: ['workspace'],
    validateInput: (value: unknown): McpBindingPayload =>
      parseSupplyWrite(SupplyMcpBindingInputSchema, value, 'mcp-binding-input'),
    bindSubject: (payload: McpBindingPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpBindingPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.mcp-binding',
      keyFromInput: (payload: McpBindingPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'mcp_catalog',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: McpBindingPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: McpBindingPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-binding',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpBindingPayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
      project: (tx: StorageReadTx, payload: McpBindingPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.mcp-binding'
        );
        if (
          !audit ||
          audit.revision !== payload.input.expectedRevision + 1 ||
          audit.resource !== `mcp:${payload.input.mcpId}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-binding-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('mcp-binding-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        return { mcpId: payload.input.mcpId, revision: audit.revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpBindingPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-binding',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const catalog = runSupplyCatalog('catalog.mcp-binding', () => {
        const current = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const existingBinding = current.mcp.bindings.find((item) => item.entryId === input.mcpId);
        return updateMcpBinding({
          binding: {
            allowedTools: input.allowedTools,
            credentialBindings:
              input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
            enabled: input.enabled,
            pinnedSchemaSnapshotId: existingBinding?.pinnedSchemaSnapshotId ?? null,
            revision: input.bindingRevision,
            schemaPolicy: input.schemaPolicy,
            timeoutMs: input.timeoutMs,
          },
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
        });
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.mcp-binding',
          resource: `mcp:${input.mcpId}`,
          resourceRevision: catalog.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
          now: new Date(ctx.now),
        })
      );
    },
  },

  pluginImport: {
    kind: 'write',
    op: 'supply.plugin-import',
    families: ['workspace'],
    validateInput: (value: unknown): PluginImportPayload => {
      const base = parseSupplyWrite(SupplyPluginImportInputSchema, value, 'plugin-import-input');
      const entryId = runSupplyCatalog('plugin-import-id', () => {
        const inspected = inspectPluginPackageTree(normalizeTree(base.input.tree));
        const parsedId = ResourceCatalogIdSchema.safeParse(
          base.input.pluginId ?? inspected.displayName
        );
        if (!parsedId.success) {
          throw new CatalogInputError('Plugin catalog id requires explicit remapping.');
        }
        return parsedId.data;
      });
      return { ...base, entryId };
    },
    bindSubject: (payload: PluginImportPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: PluginImportPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => PluginImportResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.plugin-import',
      keyFromInput: (payload: PluginImportPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'plugin_version',
        responseId: payload.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: PluginImportPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: PluginImportPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.plugin-import',
          responseId: payload.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: PluginImportPayload) => payload.entryId,
      key: (result: z.output<typeof PluginImportResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: PluginImportPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.input.workspaceId,
          payload.input.requestId,
          'catalog.plugin-import'
        );
        const parsed = parseScopedDigestResource(
          audit?.resource ?? null,
          'plugin',
          payload.entryId
        );
        if (!audit || audit.revision !== payload.input.expectedRevision + 1 || !parsed) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'plugin-import-project',
            stage: 'project',
          });
        }
        const catalog = runSupplyCatalog('plugin-import-project', () =>
          loadWorkspaceResourceCatalog(payload.dataRoot, payload.input.workspaceId)
        );
        const entry = pluginEntries(catalog).find((item) => item.id === parsed.entryId);
        if (!entry) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'plugin-import-entry-missing',
            stage: 'project',
          });
        }
        const diagnostics = runSupplyCatalog(
          'plugin-import-diagnostics',
          () => inspectPluginPackageTree(normalizeTree(payload.input.tree)).diagnostics
        );
        return {
          entry,
          versionDigest: parsed.digest,
          revision: audit.revision,
          diagnostics,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: PluginImportPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'plugin-import-producer');
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.plugin-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const staging = createPrivateTreeSync(tmpdir(), 'openkit-plugin-upload-');
      try {
        const result = runSupplyCatalog('catalog.plugin-import', () => {
          materializeCatalogTree(staging, normalizeTree(input.tree), {
            maxBytes: 64 * 1024 * 1024,
            maxEntries: 4_096,
          });
          return importWorkspacePlugin({
            createdAt: ctx.now,
            dataRoot,
            expectedRevision: input.expectedRevision,
            install: input.install,
            ...(input.pluginId ? { pluginId: input.pluginId } : {}),
            ...(input.memberIds ? { memberIds: input.memberIds } : {}),
            producer: { kind: 'user', id: producerUserId },
            ...(input.selectedPackageKeys
              ? { selectedPackageKeys: input.selectedPackageKeys }
              : {}),
            treeRoot: staging,
            workspaceId: input.workspaceId,
          });
        });
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            ...supplyAuditFields(sender),
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            category: 'command',
            action: 'catalog.plugin-import',
            resource: `plugin:${result.version.entryId}@${result.version.digest}`,
            resourceRevision: result.catalog.revision,
            outcome: 'succeeded',
            summary: withSupplyInputMarker('Catalog mutation completed.', expectedInputHash),
            now: new Date(ctx.now),
          })
        );
      } finally {
        removePrivateTreeSync(staging);
      }
    },
  },

  serverCatalogRead: {
    kind: 'read',
    op: 'supply.server-catalog.read',
    families: ['core'],
    validateInput: (value: unknown): ServerCatalogReadPayload => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'server-catalog-read-input',
          stage: 'validate',
        });
      }
      const raw = value as Record<string, unknown>;
      return { caller: parseStorageCaller(raw.caller) };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ServerCatalogReadPayload) => ({
      allowed: true as const,
      grant: payload.caller,
    }),
    validateOutput: (value: unknown) => CatalogDocumentResultSchema.parse(value),
    handler: (ctx: StorageReadContext) =>
      runSupplyCatalog('server-catalog-read', () =>
        loadResourceCatalog(requireDataRoot(ctx), { kind: 'server' })
      ),
  },

  verifyPluginPackageDigest: {
    kind: 'read',
    op: 'supply.plugin-package.verify-digest',
    families: ['workspace'],
    validateInput: (value: unknown): VerifyPluginPackageDigestPayload => {
      const parsed = z
        .strictObject({
          caller: z.unknown(),
          workspaceId: WorkspaceIdSchema,
          entryId: ResourceCatalogIdSchema,
          packageRootDigest: ResourceDigestSchema,
        })
        .safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'verify-plugin-package-digest-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        caller: parseStorageCaller(parsed.data.caller),
        workspaceId: parsed.data.workspaceId,
        entryId: parsed.data.entryId,
        packageRootDigest: parsed.data.packageRootDigest,
      };
    },
    bindSubject: (payload: VerifyPluginPackageDigestPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: VerifyPluginPackageDigestPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown): 'ok' | 'missing' | 'mismatch' =>
      z.enum(['ok', 'missing', 'mismatch']).parse(value),
    handler: (
      ctx: StorageReadContext,
      payload: VerifyPluginPackageDigestPayload
    ): 'ok' | 'missing' | 'mismatch' => {
      const packageRoot = resolveDataRootPath(
        requireDataRoot(ctx),
        'workspaces',
        payload.workspaceId,
        'catalog',
        'plugin-snapshots',
        payload.entryId,
        payload.packageRootDigest.slice('sha256:'.length)
      );
      if (!existsSync(packageRoot)) return 'missing';
      const digest = digestOpenKitTree(packageRoot, {
        maxBytes: 64 * 1024 * 1024,
        maxEntries: 4096,
      }).digest;
      return digest === payload.packageRootDigest ? 'ok' : 'mismatch';
    },
  },

  workspaceConnectorPublish: {
    kind: 'write',
    op: 'supply.workspace-connector.publish',
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceConnectorPublishPayload => {
      const parsed = z
        .strictObject({
          caller: z.unknown(),
          workspaceId: WorkspaceIdSchema,
          entryId: ResourceCatalogIdSchema,
          expectedRevision: z.number().int().nonnegative(),
          action: ConnectorPublishActionSchema,
        })
        .safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'workspace-connector-publish-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        caller: parseStorageCaller(parsed.data.caller),
        workspaceId: parsed.data.workspaceId,
        entryId: parsed.data.entryId,
        expectedRevision: parsed.data.expectedRevision,
        action: parsed.data.action,
      };
    },
    bindSubject: (payload: WorkspaceConnectorPublishPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: WorkspaceConnectorPublishPayload) => {
      const serverDecision = authorizeServerCaller(payload.caller);
      if (!serverDecision.allowed) return serverDecision;
      return authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller);
    },
    validateOutput: (value: unknown): { readonly revision: number } =>
      z.strictObject({ revision: z.number().int().nonnegative() }).parse(value),
    answer: {
      requested: (_ctx, payload: WorkspaceConnectorPublishPayload) => payload.entryId,
      key: (_result, payload: WorkspaceConnectorPublishPayload) => payload.entryId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: WorkspaceConnectorPublishPayload
    ): { readonly revision: number } =>
      runSupplyCatalog('workspace-connector-publish', () => {
        const base = {
          dataRoot: requireDataRoot(ctx),
          owner: { kind: 'workspace' as const, workspaceId: payload.workspaceId },
          entryId: payload.entryId,
          expectedRevision: payload.expectedRevision,
        };
        const result = connectorCatalog.publishConnector(
          payload.action.kind === 'select'
            ? {
                ...base,
                kind: 'select',
                versionDigest: payload.action.versionDigest,
                connection: payload.action.connection,
                authorize: () => payload.action.kind === 'select' && payload.action.authorized,
              }
            : { ...base, ...payload.action }
        );
        return { revision: result.revision };
      }),
  },

  serverConnectorPublish: {
    kind: 'write',
    op: 'supply.server-connector.publish',
    families: ['core'],
    validateInput: (value: unknown): ServerConnectorPublishPayload => {
      const parsed = z
        .strictObject({
          caller: z.unknown(),
          entryId: ResourceCatalogIdSchema,
          expectedRevision: z.number().int().nonnegative(),
          action: ConnectorPublishActionSchema,
        })
        .safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'server-connector-publish-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        caller: parseStorageCaller(parsed.data.caller),
        entryId: parsed.data.entryId,
        expectedRevision: parsed.data.expectedRevision,
        action: parsed.data.action,
      };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ServerConnectorPublishPayload) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): { readonly revision: number } =>
      z.strictObject({ revision: z.number().int().nonnegative() }).parse(value),
    answer: {
      requested: (_ctx, payload: ServerConnectorPublishPayload) => payload.entryId,
      key: (_result, payload: ServerConnectorPublishPayload) => payload.entryId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: ServerConnectorPublishPayload
    ): { readonly revision: number } =>
      runSupplyCatalog('server-connector-publish', () => {
        const base = {
          dataRoot: requireDataRoot(ctx),
          owner: { kind: 'server' as const },
          entryId: payload.entryId,
          expectedRevision: payload.expectedRevision,
        };
        const result = connectorCatalog.publishConnector(
          payload.action.kind === 'select'
            ? {
                ...base,
                kind: 'select',
                versionDigest: payload.action.versionDigest,
                connection: payload.action.connection,
                authorize: () => payload.action.kind === 'select' && payload.action.authorized,
              }
            : { ...base, ...payload.action }
        );
        return { revision: result.revision };
      }),
  },

  serverMcpPublish: {
    kind: 'write',
    op: 'supply.server-mcp.publish',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpPublishPayload => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'server-mcp-publish-input',
          stage: 'validate',
        });
      }
      const raw = value as { caller?: unknown; mutation?: ServerMcpMutation };
      if (!raw.mutation || typeof raw.mutation !== 'object') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'server-mcp-publish-mutation',
          stage: 'validate',
        });
      }
      return {
        caller: parseStorageCaller(raw.caller),
        mutation: raw.mutation,
      };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ServerMcpPublishPayload) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): ServerMcpPublishResult => value as ServerMcpPublishResult,
    answer: {
      requested: (_ctx, payload: ServerMcpPublishPayload) =>
        payload.mutation.kind === 'create'
          ? (payload.mutation.id ?? null)
          : (payload.mutation.mcpId ?? null),
      key: (result: ServerMcpPublishResult, payload: ServerMcpPublishPayload) =>
        result.kind === 'entry'
          ? result.entry.id
          : payload.mutation.kind === 'create'
            ? (payload.mutation.id ?? null)
            : (payload.mutation.mcpId ?? null),
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ServerMcpPublishPayload): ServerMcpPublishResult =>
      runSupplyCatalog(`server-mcp-${payload.mutation.kind}`, () => {
        const dataRoot = requireDataRoot(ctx);
        const owner = { kind: 'server' as const };
        const { mutation } = payload;
        if (mutation.kind === 'create' || mutation.kind === 'stage') {
          const isStage = mutation.kind === 'stage';
          if (
            isStage &&
            !loadResourceCatalog(dataRoot, owner).mcp.entries.some(
              (item) => item.id === mutation.mcpId
            )
          ) {
            throw new CatalogNotFoundError('Server MCP entry not found.');
          }
          const result = createMcpConfig({
            ...(mutation.allowedTools !== undefined ? { allowedTools: mutation.allowedTools } : {}),
            declaration: mutation.declaration,
            displayName: mutation.displayName,
            expectedRevision: mutation.expectedRevision,
            ...(mutation.kind === 'create' && mutation.id !== undefined ? { id: mutation.id } : {}),
            dataRoot,
            owner,
            createdAt: ctx.now,
            selectCurrent: !isStage,
            ...(mutation.kind === 'stage' ? { id: mutation.mcpId } : {}),
          });
          const entry = mcpEntries(result.catalog).find(
            (item) => item.id === result.version.entryId
          );
          if (!entry) throw new CatalogNotFoundError('Server MCP entry not found.');
          return {
            kind: 'entry',
            entry,
            revision: result.catalog.revision,
            versionDigest: result.version.digest,
          };
        }
        if (mutation.kind === 'select-version') {
          const result = selectMcpVersion({
            dataRoot,
            owner,
            entryId: mutation.mcpId,
            digest: mutation.digest,
            expectedRevision: mutation.expectedRevision,
            ...(mutation.expectedCurrentDigest !== undefined
              ? { expectedCurrentDigest: mutation.expectedCurrentDigest }
              : {}),
          });
          return { kind: 'revision', revision: result.revision };
        }
        if (mutation.kind === 'update-binding') {
          const result = updateMcpBinding({
            dataRoot,
            owner,
            entryId: mutation.mcpId,
            expectedRevision: mutation.expectedRevision,
            binding: mutation.binding,
          });
          return { kind: 'revision', revision: result.revision };
        }
        const result = removeMcpEntry({
          dataRoot,
          owner,
          mcpId: mutation.mcpId,
          expectedRevision: mutation.expectedRevision,
        });
        return { kind: 'revision', revision: result.revision };
      }),
  },

  sharedMcpSetDisabled: {
    kind: 'write',
    op: 'supply.shared-mcp.set-disabled',
    families: ['workspace'],
    validateInput: (value: unknown): SharedMcpSetDisabledPayload => {
      const parsed = z
        .strictObject({
          caller: z.unknown(),
          workspaceId: WorkspaceIdSchema,
          mcpId: ResourceCatalogIdSchema,
          expectedRevision: z.number().int().nonnegative(),
          disabled: z.boolean(),
        })
        .safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'shared-mcp-set-disabled-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        caller: parseStorageCaller(parsed.data.caller),
        workspaceId: parsed.data.workspaceId,
        mcpId: parsed.data.mcpId,
        expectedRevision: parsed.data.expectedRevision,
        disabled: parsed.data.disabled,
      };
    },
    bindSubject: (payload: SharedMcpSetDisabledPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SharedMcpSetDisabledPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown): { readonly revision: number } =>
      z.strictObject({ revision: z.number().int().nonnegative() }).parse(value),
    answer: {
      requested: (_ctx, payload: SharedMcpSetDisabledPayload) => payload.mcpId,
      key: (_result, payload: SharedMcpSetDisabledPayload) => payload.mcpId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: SharedMcpSetDisabledPayload
    ): { readonly revision: number } =>
      runSupplyCatalog('shared-mcp-set-disabled', () => {
        const result = setSharedMcpDisabled({
          dataRoot: requireDataRoot(ctx),
          workspaceId: payload.workspaceId,
          mcpId: payload.mcpId,
          expectedRevision: payload.expectedRevision,
          disabled: payload.disabled,
        });
        return { revision: result.revision };
      }),
  },
});

const ops = supplyStorageOperations.ops;

/** Reads the Server resource catalog off Main through the shared storage worker. */
export async function readServerCatalogOffMain(
  dataRoot: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<ResourceCatalogDocument> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.serverCatalogRead,
    { caller },
    { signal }
  );
}

/** Reads either the Server or Workspace resource catalog off Main through the shared storage worker. */
export async function readResourceCatalogOffMain(
  dataRoot: string,
  owner: ResourceCatalogOwner,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<ResourceCatalogDocument> {
  return owner.kind === 'server'
    ? readServerCatalogOffMain(dataRoot, caller, signal)
    : readWorkspaceCatalogOffMain(dataRoot, owner.workspaceId, caller, signal);
}

/** Verifies one Workspace plugin snapshot directory digest off Main through the shared storage worker. */
export async function verifyWorkspacePluginPackageDigestOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly packageRootDigest: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<'ok' | 'missing' | 'mismatch'> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.verifyPluginPackageDigest,
    {
      caller: input.caller,
      workspaceId: input.workspaceId,
      entryId: input.entryId,
      packageRootDigest: input.packageRootDigest,
    },
    { signal: input.signal }
  );
}

/** Publishes one Connector catalog mutation off Main through the shared storage worker. */
export async function publishConnectorOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly owner: ResourceCatalogOwner;
    readonly entryId: string;
    readonly expectedRevision: number;
    readonly action: ConnectorPublishAction;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly revision: number }> {
  if (input.owner.kind === 'server') {
    const { value } = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      ops.serverConnectorPublish,
      {
        caller: input.caller,
        entryId: input.entryId,
        expectedRevision: input.expectedRevision,
        action: input.action,
      },
      { signal: input.signal }
    );
    return value;
  }
  const target = await workspaceTarget(dataRoot, input.owner.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.workspaceConnectorPublish,
    {
      caller: input.caller,
      workspaceId: input.owner.workspaceId,
      entryId: input.entryId,
      expectedRevision: input.expectedRevision,
      action: input.action,
    },
    { signal: input.signal }
  );
  return value;
}

/** Publishes one Server MCP catalog mutation off Main through the shared storage worker. */
export async function publishServerMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly mutation: ServerMcpMutation;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<ServerMcpPublishResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.serverMcpPublish,
    {
      caller: input.caller,
      mutation: input.mutation,
    },
    { signal: input.signal }
  );
  return value;
}

/** Updates one Workspace's disabled Server-shared MCP override off Main through the shared storage worker. */
export async function setSharedMcpDisabledOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly mcpId: string;
    readonly expectedRevision: number;
    readonly disabled: boolean;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly revision: number }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.sharedMcpSetDisabled,
    {
      caller: input.caller,
      workspaceId: input.workspaceId,
      mcpId: input.mcpId,
      expectedRevision: input.expectedRevision,
      disabled: input.disabled,
    },
    { signal: input.signal }
  );
  return value;
}

/** Reads the Workspace resource catalog off Main through the shared storage worker. */
export async function readWorkspaceCatalogOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<ResourceCatalogDocument> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.catalogRead,
    { caller, workspaceId },
    { signal }
  );
}

/** Reads one immutable Skill version record off Main. */
export async function readWorkspaceSkillVersionOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly digest: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<SkillVersionRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    ops.skillInspect,
    {
      kind: 'version',
      caller: input.caller,
      workspaceId: input.workspaceId,
      entryId: input.entryId,
      digest: input.digest,
    },
    { signal: input.signal }
  );
  if (result.kind !== 'version') {
    throw new OperationError('recovery_required', 'Unexpected Skill version read result.', 409);
  }
  return result.version;
}

/** Reads one verified regular file from a retained Skill snapshot off Main. */
export async function readWorkspaceSkillContentOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly digest: string;
    readonly path: string;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    ops.skillInspect,
    {
      kind: 'content',
      caller: input.caller,
      workspaceId: input.workspaceId,
      entryId: input.entryId,
      digest: input.digest,
      path: input.path,
    },
    { signal: input.signal }
  );
  if (result.kind !== 'content') {
    throw new OperationError('recovery_required', 'Unexpected Skill content read result.', 409);
  }
  return result.content;
}

/** Compares two verified Skill snapshot inventories off Main. */
export async function diffWorkspaceSkillVersionsOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly baseDigest: string;
    readonly candidateDigest: string;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    ops.skillInspect,
    {
      kind: 'diff',
      caller: input.caller,
      workspaceId: input.workspaceId,
      entryId: input.entryId,
      baseDigest: input.baseDigest,
      candidateDigest: input.candidateDigest,
    },
    { signal: input.signal }
  );
  if (result.kind !== 'diff') {
    throw new OperationError('recovery_required', 'Unexpected Skill diff read result.', 409);
  }
  return result.diff;
}

/** Checks for a live or retained-Audit replay of `catalog.skill-import` before remote acquisition. */
export async function findSkillImportReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly publicInput: OperationInput<'catalog.skill-import'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.publicInput.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).findReplay(
    target,
    ops.skillImport,
    {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      publicInput: input.publicInput,
    } as never,
    { signal: input.signal }
  );
}

/** Checks for a live or retained-Audit replay of `catalog.skill-candidate-submit` before Artifact read. */
export async function findSkillCandidateSubmitReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-submit'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const { tree: inlineTree, ...rest } = input.command;
  const target = await workspaceTarget(dataRoot, input.command.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).findReplay(
    target,
    ops.skillCandidateSubmit,
    {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: {
        ...rest,
        ...(inlineTree === undefined ? {} : { inlineTree }),
      },
    } as never,
    { signal: input.signal }
  );
}

/** Checks for a live or retained-Audit replay of `catalog.skill-candidate-decide` before target lookup. */
export async function findSkillCandidateDecideReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-decide'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.command.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).findReplay(
    target,
    ops.skillCandidateDecide,
    {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    } as never,
    { signal: input.signal }
  );
}

/** Checks for a live or retained-Audit replay of `catalog.skill-candidate-withdraw` before target lookup. */
export async function findSkillCandidateWithdrawReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-withdraw'>;
    readonly configurationOwner: boolean;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.command.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).findReplay(
    target,
    ops.skillCandidateWithdraw,
    {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: { ...input.command, configurationOwner: input.configurationOwner },
    } as never,
    { signal: input.signal }
  );
}

/**
 * Runs one Supply command through shared replay classification, Commit 1 durable admission Audit,
 * optional post-admission authority recheck, and Commit 2 file publication + completion Audit + receipt.
 */
async function executeAdmittedSupplyWrite<TInput, TResult>(
  dataRoot: string,
  options: {
    readonly workspaceId: string;
    readonly op: StorageWriteOperationToken<string, 'Supply', 'workspace', TInput, TResult>;
    readonly replayPayload: unknown;
    readonly buildAdmitPayload: (admissionAuditEventId: string) => unknown;
    readonly buildWritePayload: (admissionAuditEventId: string) => unknown;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: TResult }> {
  const target = await workspaceTarget(dataRoot, options.workspaceId, {
    access: 'write',
    signal: options.signal,
  });
  const client = getCoreStorageClient(dataRoot);

  const replayed = await client.findReplay(target, options.op, options.replayPayload as TInput, {
    signal: options.signal,
  });
  if (replayed !== null) {
    return { replayed: true, value: replayed.value };
  }

  const admissionAuditEventId = allocateEntityId('aud');
  let admitResult: { readonly admissionAuditEventId: string; readonly alreadyCompleted: boolean };
  try {
    const written = await client.write(
      target,
      ops.commandAdmit,
      options.buildAdmitPayload(admissionAuditEventId) as never,
      { signal: options.signal }
    );
    admitResult = written.value;
  } catch (error) {
    if (error instanceof IdempotencyKeyConflictError || error instanceof OperationError) {
      throw error;
    }
    throw new ControlStoreWorkerError(
      'commit-unknown',
      'unknown',
      undefined,
      undefined,
      undefined,
      { cause: error }
    );
  }

  if (!admitResult.alreadyCompleted) {
    await options.onAfterAdmit?.();
  }

  try {
    return await client.write(
      target,
      options.op,
      options.buildWritePayload(admissionAuditEventId) as TInput,
      { signal: options.signal }
    );
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'commit-unknown') {
      throw error;
    }
    if (error instanceof IdempotencyKeyConflictError || error instanceof OperationError) {
      throw error;
    }
    // Commit 1 durably admitted this command; any unexpected failure in Commit 2 leaves file
    // publication and completion evidence uncertain and must surface recovery_required.
    throw new ControlStoreWorkerError(
      'commit-unknown',
      'unknown',
      undefined,
      undefined,
      undefined,
      { cause: error }
    );
  }
}

export async function importSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly publicInput: OperationInput<'catalog.skill-import'>;
    readonly tree: readonly CatalogTreeFile[];
    readonly sourceLocator?: string | undefined;
    readonly sourceCommit?: string | null | undefined;
    readonly sourceSubpath?: string | null | undefined;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const baseWritePayload = {
    caller: input.caller,
    sender: input.sender,
    dataRoot,
    publicInput: input.publicInput,
    tree: input.tree,
    ...(input.sourceLocator === undefined ? {} : { sourceLocator: input.sourceLocator }),
    ...(input.sourceCommit === undefined ? {} : { sourceCommit: input.sourceCommit }),
    ...(input.sourceSubpath === undefined ? {} : { sourceSubpath: input.sourceSubpath }),
  };
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.publicInput.workspaceId,
    op: ops.skillImport,
    replayPayload: { ...baseWritePayload, admissionAuditEventId: null },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-import',
      publicInput: input.publicInput,
      tree: input.tree,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      ...baseWritePayload,
      admissionAuditEventId,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function selectSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-select'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillSelect,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-select',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function pinSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-pin'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillPin,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-pin',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function removeSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-remove'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillRemove,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-remove',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function purgeSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-purge'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillPurge,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-purge',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function submitSkillCandidateOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-submit'>;
    readonly tree: readonly CatalogTreeFile[];
    readonly producer: z.output<typeof CatalogProducerSchema>;
    readonly uploadedSourceId: string | null;
    readonly evidenceRefs: readonly string[];
    readonly auditLineage?:
      | {
          readonly threadId: string;
          readonly turnId: string;
          readonly agentId: string | null;
        }
      | undefined;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const { tree: inlineTree, ...rest } = input.command;
  const submitInput = {
    ...rest,
    ...(inlineTree === undefined ? {} : { inlineTree }),
  };
  const baseWritePayload = {
    caller: input.caller,
    sender: input.sender,
    dataRoot,
    input: submitInput,
    tree: input.tree,
    producer: input.producer,
    uploadedSourceId: input.uploadedSourceId,
    evidenceRefs: input.evidenceRefs,
    ...(input.auditLineage ? { auditLineage: input.auditLineage } : {}),
  };
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillCandidateSubmit,
    replayPayload: { ...baseWritePayload, admissionAuditEventId: null },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-candidate-submit',
      input: submitInput,
      tree: input.tree,
      producer: input.producer,
      evidenceRefs: input.evidenceRefs,
      ...(input.auditLineage ? { auditLineage: input.auditLineage } : {}),
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      ...baseWritePayload,
      admissionAuditEventId,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function decideSkillCandidateOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-decide'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillCandidateDecide,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-candidate-decide',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function withdrawSkillCandidateOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-withdraw'>;
    readonly configurationOwner: boolean;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const commandInput = { ...input.command, configurationOwner: input.configurationOwner };
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.skillCandidateWithdraw,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: commandInput,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.skill-candidate-withdraw',
      input: commandInput,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: commandInput,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function createMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-create'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpCreate,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.mcp-create',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function stageMcpVersionOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-stage-version'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpStageVersion,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.mcp-stage-version',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function removeMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-remove'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpRemove,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.mcp-remove',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function selectMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-select'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpSelect,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.mcp-select',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function updateMcpBindingOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-binding'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpBinding,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.mcp-binding',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

export async function importPluginOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.plugin-import'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.pluginImport,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'catalog.plugin-import',
      input: input.command,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}
