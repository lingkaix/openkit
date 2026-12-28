import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { McpBindingMutationResponse, OperationInput } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  CatalogProducerSchema,
  type CatalogTargetKey,
  CatalogTargetKeySchema,
  type CatalogTargetKind,
  CatalogTargetKindSchema,
  digestOpenKitTree,
  type ResourceCatalogDocument,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
  type SkillEntryRecord,
  type SkillVersionRecord,
  type WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import {
  AnyConnectorConnectionSchema,
  ConnectorDeclarationSchema,
  ConnectorIdSchema,
  type ConnectorSelection,
  GeneralConnectorEndpointSchema,
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import {
  MCP_PERSON_ACTION_MAX_TOOLS,
  McpHttpEndpointSchema,
  McpPersonActionEffectSchema,
  McpPersonActionsSchema,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpHttpCredentialSinkSchema,
  WorkspaceMcpSlotIdSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import {
  type ActorRef,
  ActorRefSchema,
  AuditAuthenticationSchema,
  type AuditEvent,
  AuditEventIdSchema,
  allocateEntityId,
  type DelegatedBy,
  DelegatedBySchema,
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
import { type EvidenceBundleRow, evidenceBundleFromRow } from '../files/evidence-bundle-records.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { policyWritesInTx } from '../policy/permission-decisions.js';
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
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { inspectServerConnectorGrantInTx } from '../vault/vault-port.js';
import { connectorGrantCheck } from './connector-grant.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  type CatalogTargetRef,
  type CatalogTreeFile,
  catalogTargetKey,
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
  inspectSharedMcpSetDisabled,
  inspectWorkspacePluginImport,
  inspectWorkspaceSkillCandidateDecision,
  inspectWorkspaceSkillCandidateSubmit,
  inspectWorkspaceSkillDefault,
  inspectWorkspaceSkillImport,
  inspectWorkspaceSkillPin,
  inspectWorkspaceSkillPurge,
  inspectWorkspaceSkillRemove,
  joinMcpServers,
  loadResourceCatalog,
  loadWorkspaceResourceCatalog,
  McpBindingValidationError,
  materializeCatalogTree,
  mcpEntries,
  pluginEntries,
  projectMcpPersonActionsSummary,
  publicSkillCandidate,
  publicSkillVersion,
  purgeWorkspaceSkillVersionSync,
  removeMcpEntry,
  removeWorkspaceSkill,
  requireMcpRestrictions,
  resolvePluginImportTargets,
  resourceCatalogDocumentPath,
  selectMcpVersion,
  selectWorkspaceSkillDefault,
  setSharedMcpDisabled,
  setWorkspaceSkillPin,
  skillIdFromDisplayName,
  submitWorkspaceSkillCandidate,
  updateMcpBinding,
} from './resource-catalog.js';
import {
  mcpRestrictionHold,
  type ReviewSupplyPolicy,
  SupplyPolicyReviewSchema,
} from './restriction-hold.js';
import {
  diffWorkspaceSkillVersions,
  readWorkerSkill,
  readWorkspaceSkillContent,
  readWorkspaceSkillVersion,
} from './skill-inspection.js';
import { SkillSourceInputError } from './skill-source.js';
import { type CatalogToolResetProjection, projectCatalogToolResetInTx } from './supply-copy.js';
import {
  assertCatalogTargetsConfirmed,
  buildSupplyPublicationEvidence,
  extractSupplyAuditInputHash,
  prepareTargetsForPublication,
  supplyAuditActorMatches,
  verifySupplyPublicationReplay,
} from './supply-publication-proof.js';

/** Authenticated command attribution crossing into the Supply storage worker. */
export interface SupplyCommandSender {
  readonly actor: ActorRef;
  readonly delegatedBy?: DelegatedBy | undefined;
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
  delegatedBy: DelegatedBySchema.optional(),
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
  requireConfirmed: z.boolean().optional(),
  confirmedTargetKinds: z.array(CatalogTargetKindSchema).optional(),
  confirmedTargetKeys: z.array(CatalogTargetKeySchema).optional(),
});

const SupplySkillInspectPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('worker'),
    caller: z.unknown(),
    workspaceId: WorkspaceIdSchema,
    entryId: ResourceCatalogIdSchema,
    runDigest: digestSchema.optional(),
    setupDigest: digestSchema.optional(),
  }),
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
  personActions: McpPersonActionsSchema.nullable().optional(),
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

const LookupMcpIdSchema = z.string().min(1);

const SupplySharedMcpSetDisabledInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  mcpId: LookupMcpIdSchema,
  disabled: z.boolean(),
});

const WorkspaceCatalogScopeSchema = z.strictObject({
  kind: z.literal('workspace'),
  workspaceId: WorkspaceIdSchema,
});
const ServerCatalogScopeSchema = z.strictObject({
  kind: z.literal('server'),
});

const SupplyWorkspaceConnectorStageInputSchema = z.strictObject({
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
  declaration: ConnectorDeclarationSchema,
});

const SupplyWorkspaceConnectorSelectInputSchema = z.strictObject({
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
  versionDigest: digestSchema,
  connection: AnyConnectorConnectionSchema,
});

const SupplyWorkspaceConnectorSimpleInputSchema = z.strictObject({
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
});

const SupplyServerConnectorStageInputSchema = z.strictObject({
  expectedProposalDigest: digestSchema.optional(),
  proposedEndpoint: GeneralConnectorEndpointSchema.optional(),
  expectedPolicyWrites: revisionSchema.optional(),
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
  declaration: ConnectorDeclarationSchema,
});

const SupplyServerConnectorSelectInputSchema = z.strictObject({
  expectedProposalDigest: digestSchema.optional(),
  expectedPolicyWrites: revisionSchema.optional(),
  confirmedVersionHeaders: z
    .array(z.strictObject({ name: z.string(), value: z.string() }))
    .optional(),
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
  versionDigest: digestSchema,
  connection: AnyConnectorConnectionSchema,
});

const SupplyServerConnectorSimpleInputSchema = z.strictObject({
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
});

const SupplyServerBaseFields = {
  expectedRevision: revisionSchema,
  requestId: RequestIdSchema,
};

const SupplyServerMcpCreateInputSchema = z.strictObject({
  ...SupplyServerBaseFields,
  id: ResourceCatalogIdSchema.optional(),
  displayName: z.string().min(1),
  allowedTools: z.array(WorkspaceMcpToolNameSchema),
  declaration: McpDeclarationInputSchema,
});

const SupplyServerMcpStageVersionInputSchema = z.strictObject({
  ...SupplyServerBaseFields,
  mcpId: LookupMcpIdSchema,
  id: ResourceCatalogIdSchema.optional(),
  displayName: z.string().min(1),
  allowedTools: z.array(WorkspaceMcpToolNameSchema),
  declaration: McpDeclarationInputSchema,
});

const SupplyServerMcpSelectVersionInputSchema = z.strictObject({
  ...SupplyServerBaseFields,
  mcpId: LookupMcpIdSchema,
  digest: digestSchema,
});

const ServerMcpCredentialBindingInputSchema = WorkspaceMcpCredentialBindingSchema.safeExtend({
  sink: WorkspaceMcpHttpCredentialSinkSchema,
});

const SupplyServerMcpUpdateBindingInputSchema = z.strictObject({
  ...SupplyServerBaseFields,
  mcpId: LookupMcpIdSchema,
  allowedTools: z.array(WorkspaceMcpToolNameSchema).min(1),
  bindingRevision: revisionSchema,
  credentialBindings: z.array(ServerMcpCredentialBindingInputSchema).optional(),
  enabled: z.boolean(),
  personActions: McpPersonActionsSchema.nullable().optional(),
  pinnedSchemaSnapshotId: z.string().min(1).nullable().optional(),
  schemaPolicy: z.enum(['pinned', 'tracking']),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
});

const SupplyServerMcpRemoveInputSchema = z.strictObject({
  ...SupplyServerBaseFields,
  mcpId: LookupMcpIdSchema,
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
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('catalog.shared-mcp-set-disabled'),
    input: SupplySharedMcpSetDisabledInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-stage'),
    input: SupplyWorkspaceConnectorStageInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-select'),
    input: SupplyWorkspaceConnectorSelectInputSchema,
    authorized: z.boolean(),
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-disable'),
    input: SupplyWorkspaceConnectorSimpleInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-remove'),
    input: SupplyWorkspaceConnectorSimpleInputSchema,
  }),
]);

const SupplyServerCommandAdmitPayloadSchema = z.discriminatedUnion('commandName', [
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-stage'),
    input: SupplyServerConnectorStageInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-select'),
    input: SupplyServerConnectorSelectInputSchema,
    authorized: z.boolean(),
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-disable'),
    input: SupplyServerConnectorSimpleInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.connector-remove'),
    input: SupplyServerConnectorSimpleInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.server-mcp-create'),
    input: SupplyServerMcpCreateInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.server-mcp-stage-version'),
    input: SupplyServerMcpStageVersionInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.server-mcp-select-version'),
    input: SupplyServerMcpSelectVersionInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.server-mcp-update-binding'),
    input: SupplyServerMcpUpdateBindingInputSchema,
  }),
  z.strictObject({
    ...SupplyCommandAdmitBase,
    commandName: z.literal('administration.server-mcp-remove'),
    input: SupplyServerMcpRemoveInputSchema,
  }),
]);

const ServerMcpEntryResultSchema = z.strictObject({
  entry: z.custom<ReturnType<typeof mcpEntries>[number]>(
    (value) => value !== null && typeof value === 'object'
  ),
  revision: revisionSchema,
  versionDigest: digestSchema,
});

const ConnectorStageResultSchema = z.strictObject({
  revision: revisionSchema,
  versionDigest: digestSchema,
});

const RevisionResultSchema = z.strictObject({
  revision: revisionSchema,
});

const ServerMcpBindingResultSchema = z.strictObject({
  revision: revisionSchema,
  personActions: z
    .strictObject({
      preserved: z.boolean(),
      tools: z
        .array(
          z.strictObject({
            name: WorkspaceMcpToolNameSchema,
            effect: McpPersonActionEffectSchema,
          })
        )
        .min(1)
        .max(MCP_PERSON_ACTION_MAX_TOOLS),
      credentialSlots: z.array(WorkspaceMcpSlotIdSchema).max(16),
    })
    .optional(),
});

type PublicSkillVersion = ReturnType<typeof publicSkillVersion>;
type PublicSkillCandidate = ReturnType<typeof publicSkillCandidate>;
type PublicMcpEntry = ReturnType<typeof mcpEntries>[number];
type PublicPluginEntry = ReturnType<typeof pluginEntries>[number];

const objectValue = <T>() => z.custom<T>((value) => value !== null && typeof value === 'object');

const CatalogDocumentResultSchema = objectValue<ResourceCatalogDocument>();
const SkillInspectResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('worker'),
    skill: objectValue<ReturnType<typeof readWorkerSkill>>(),
  }),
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
  readonly requireConfirmed?: boolean | undefined;
  readonly confirmedTargetKinds?: readonly CatalogTargetKind[] | undefined;
  readonly confirmedTargetKeys?: readonly CatalogTargetKey[] | undefined;
};

type SkillInspectPayload =
  | {
      readonly kind: 'worker';
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly entryId: string;
      readonly runDigest?: string | undefined;
      readonly setupDigest?: string | undefined;
    }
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
type ServerCommandAdmitPayload = ReplaceCaller<
  z.output<typeof SupplyServerCommandAdmitPayloadSchema>
>;

type SkillImportPayload = Omit<z.output<typeof SupplySkillImportPayloadSchema>, 'caller'> & {
  readonly caller: StorageCaller;
  readonly entryId: string;
};

type SupplyWritePayload<I> = {
  readonly reviewedPolicy?: z.infer<typeof SupplyPolicyReviewSchema> | undefined;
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
      reviewedPolicy: SupplyPolicyReviewSchema.optional(),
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
    reviewedPolicy: envelope.data.reviewedPolicy,
  };
}

function executionIdentity(sender: SupplyCommandSender) {
  return { actor: sender.actor };
}

function serverCommandScope(sender: SupplyCommandSender): {
  readonly coreId: 'server';
  readonly actorId: string;
} {
  const actorId =
    responsibleUserIdForActor(sender.actor) ?? `${sender.actor.kind}:${sender.actor.id}`;
  return { coreId: 'server', actorId };
}

/** Builds the canonical semantic input hashed for `catalog.skill-import` receipts. */
function buildSkillImportSemanticInput(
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
  readonly outcome: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly actorJson: string | null;
  readonly supplyPublicationJson: string | null;
}

function findSupplyAuditEvents(
  tx: StorageReadTx,
  workspaceId: string | null,
  requestId: string,
  action: string,
  actor?: ActorRef
): SupplyAuditRow[] {
  if (workspaceId === null) {
    const rows = tx.all<SupplyAuditRow>(
      `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, outcome,
              summary, created_at AS createdAt, actor_json AS actorJson,
              supply_publication_json AS supplyPublicationJson
       FROM audit_events
       WHERE workspace_id IS NULL AND request_id = ? AND action = ?
       ORDER BY created_at DESC, audit_event_id DESC`,
      requestId,
      action
    );
    return actor ? rows.filter((row) => supplyAuditActorMatches(row.actorJson, actor)) : rows;
  }
  return tx.all<SupplyAuditRow>(
    `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, outcome,
            summary, created_at AS createdAt, actor_json AS actorJson,
            supply_publication_json AS supplyPublicationJson
     FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ?
     ORDER BY created_at DESC, audit_event_id DESC`,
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
    readonly workspaceId: string | null;
    readonly actor?: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly responseId: string;
    readonly expectedInputHash: string;
    readonly admissionAuditEventId: string | null;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
  }
): EarlierRequest {
  const owner: ResourceCatalogOwner =
    input.workspaceId === null
      ? { kind: 'server' }
      : { kind: 'workspace', workspaceId: input.workspaceId };
  const auditActor = input.workspaceId === null ? input.actor : undefined;
  const completions = findSupplyAuditEvents(
    tx,
    input.workspaceId,
    input.requestId,
    input.commandName,
    auditActor
  );
  if (completions.length > 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'duplicate-completion-audit',
      stage: 'load',
    });
  }
  const completion = completions[0];
  if (completion) {
    if (completion.outcome !== 'succeeded') {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Supply',
        check: 'non-succeeded-completion-audit',
        stage: 'load',
      });
    }
    // Distinguish explicit receipt loss inside the 7-day live window from ordinary expiry
    // (A-PRT-106 / A-PRT-109): an absent receipt while the completion Audit is still inside its
    // live window indicates damaged/lost receipt storage, not ordinary expiry — even on changed input.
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
    const recordedHash = extractSupplyAuditInputHash(completion, owner, 'prior-effect');
    if (
      input.expiredReceipt !== null &&
      recordedHash !== null &&
      input.expiredReceipt.inputHash !== recordedHash
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Supply',
        check: 'expired-receipt-hash-mismatch',
        stage: 'load',
      });
    }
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
  const admissions = findSupplyAuditEvents(
    tx,
    input.workspaceId,
    input.requestId,
    `${input.commandName}.admit`,
    auditActor
  );
  if (admissions.length > 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'duplicate-admission-audit',
      stage: 'load',
    });
  }
  const admission = admissions[0];
  if (admission) {
    const recordedHash = parseSupplyAuditInputHash(admission.summary);
    if (
      admission.outcome === 'succeeded' &&
      input.admissionAuditEventId !== null &&
      admission.auditEventId === input.admissionAuditEventId &&
      recordedHash === input.expectedInputHash
    ) {
      return 'never-happened';
    }
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'uncompleted-admission',
      stage: 'load',
    });
  }
  return 'never-happened';
}

/** Requires a durably committed Commit 1 admission Audit before any Commit 2 file effect runs. */
function requireCommittedSupplyAdmission(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string | null;
    readonly actor?: ActorRef;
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
  const admissions = findSupplyAuditEvents(
    tx,
    input.workspaceId,
    input.requestId,
    `${input.commandName}.admit`,
    input.workspaceId === null ? input.actor : undefined
  );
  const admission = admissions.length === 1 ? admissions[0] : undefined;
  if (
    !admission ||
    admission.outcome !== 'succeeded' ||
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

function authorizeServerWithDataRoot(
  ctx: StorageReadContext,
  payload: {
    readonly caller: StorageCaller;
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
  return authorizeServerCaller(payload.caller);
}

function authorizeWorkspaceServerWithDataRoot(
  ctx: StorageReadContext,
  payload: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly dataRoot: string;
  }
) {
  const serverDecision = authorizeServerWithDataRoot(ctx, payload);
  if (!serverDecision.allowed) return serverDecision;
  return authorizeWorkspaceWithDataRoot(ctx, payload);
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
    ...(sender.delegatedBy === undefined ? {} : { delegatedBy: sender.delegatedBy }),
    ...(sender.authentication ? { authentication: sender.authentication } : {}),
  };
}

function admitWorkspaceId(payload: CommandAdmitPayload): string {
  if (payload.commandName === 'catalog.skill-import') {
    return payload.publicInput.workspaceId;
  }
  if (
    payload.commandName === 'administration.connector-stage' ||
    payload.commandName === 'administration.connector-select' ||
    payload.commandName === 'administration.connector-disable' ||
    payload.commandName === 'administration.connector-remove'
  ) {
    return payload.input.catalogScope.workspaceId;
  }
  return payload.input.workspaceId;
}

function isWorkspaceConnectorAdmit(payload: CommandAdmitPayload): boolean {
  return (
    payload.commandName === 'administration.connector-stage' ||
    payload.commandName === 'administration.connector-select' ||
    payload.commandName === 'administration.connector-disable' ||
    payload.commandName === 'administration.connector-remove'
  );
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

function admitWorkspaceTargets(
  dataRoot: string,
  payload: CommandAdmitPayload
): readonly CatalogTargetRef[] {
  switch (payload.commandName) {
    case 'catalog.skill-import': {
      const entryId = runSupplyCatalog('skill-import-admit-id', () =>
        ResourceCatalogIdSchema.parse(
          payload.publicInput.id ?? skillIdFromDisplayName(payload.publicInput.displayName)
        )
      );
      return [{ targetKind: 'skill', targetId: entryId }];
    }
    case 'catalog.skill-select':
    case 'catalog.skill-pin':
    case 'catalog.skill-remove':
    case 'catalog.skill-purge':
    case 'catalog.skill-candidate-submit':
      return [{ targetKind: 'skill', targetId: payload.input.skillId }];
    case 'catalog.skill-candidate-decide': {
      const targets: CatalogTargetRef[] = [
        { targetKind: 'skill-candidate', targetId: payload.input.candidateId },
      ];
      if (payload.input.decision === 'promoted') {
        const path = resourceCatalogDocumentPath(dataRoot, {
          kind: 'workspace',
          workspaceId: payload.input.workspaceId,
        });
        if (existsSync(path)) {
          const current = runSupplyCatalog('skill-candidate-decide-admit-read', () =>
            loadWorkspaceResourceCatalog(dataRoot, payload.input.workspaceId)
          );
          const candidate = current.skills.candidates.find(
            (item) => item.id === payload.input.candidateId
          );
          if (candidate) {
            targets.push({ targetKind: 'skill', targetId: candidate.entryId });
          }
        }
      }
      return targets;
    }
    case 'catalog.skill-candidate-withdraw':
      return [{ targetKind: 'skill-candidate', targetId: payload.input.candidateId }];
    case 'catalog.mcp-create': {
      const entryId = runSupplyCatalog('mcp-create-admit-id', () =>
        ResourceCatalogIdSchema.parse(
          payload.input.id ?? skillIdFromDisplayName(payload.input.displayName)
        )
      );
      return [{ targetKind: 'mcp', targetId: entryId }];
    }
    case 'catalog.mcp-stage-version':
    case 'catalog.mcp-remove':
    case 'catalog.mcp-select':
    case 'catalog.mcp-binding':
      return [{ targetKind: 'mcp', targetId: payload.input.mcpId }];
    case 'catalog.plugin-import':
      return runSupplyCatalog('plugin-import-admit-targets', () =>
        resolvePluginImportTargets({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          ...(payload.input.pluginId === undefined ? {} : { pluginId: payload.input.pluginId }),
          ...(payload.input.memberIds === undefined ? {} : { memberIds: payload.input.memberIds }),
          tree: normalizeTree(payload.input.tree),
        })
      );
    case 'catalog.shared-mcp-set-disabled':
      return [{ targetKind: 'shared-mcp-disable', targetId: payload.input.mcpId }];
    case 'administration.connector-stage':
    case 'administration.connector-select':
    case 'administration.connector-disable':
    case 'administration.connector-remove':
      return [{ targetKind: 'connector', targetId: payload.input.entryId }];
  }
}

function admitServerTargets(payload: ServerCommandAdmitPayload): readonly CatalogTargetRef[] {
  switch (payload.commandName) {
    case 'administration.connector-stage':
    case 'administration.connector-select':
    case 'administration.connector-disable':
    case 'administration.connector-remove':
      return [{ targetKind: 'connector', targetId: payload.input.entryId }];
    case 'administration.server-mcp-create': {
      const entryId = runSupplyCatalog('server-mcp-create-admit-id', () =>
        ResourceCatalogIdSchema.parse(
          payload.input.id ?? skillIdFromDisplayName(payload.input.displayName)
        )
      );
      return [{ targetKind: 'mcp', targetId: entryId }];
    }
    case 'administration.server-mcp-stage-version':
    case 'administration.server-mcp-select-version':
    case 'administration.server-mcp-update-binding':
    case 'administration.server-mcp-remove':
      return [{ targetKind: 'mcp', targetId: payload.input.mcpId }];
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
  const workspaceId = admitWorkspaceId(payload);
  const owner = { kind: 'workspace' as const, workspaceId };
  prepareTargetsForPublication(ctx.readTx, {
    dataRoot,
    owner,
    targets: admitWorkspaceTargets(dataRoot, payload),
    check: `${payload.commandName}-admit-continuity`,
    stage: 'load',
  });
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
            ...(payload.input.personActions === undefined
              ? {}
              : { personActions: payload.input.personActions }),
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
      prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets: checked.touchedTargets,
        check: 'plugin-import-admit-members-continuity',
        stage: 'load',
      });
      return { resource: `plugin:${checked.pluginId}@${checked.digest}` };
    }
    case 'catalog.shared-mcp-set-disabled': {
      runSupplyCatalog('shared-mcp-set-disabled-admit', () =>
        inspectSharedMcpSetDisabled({
          dataRoot,
          workspaceId: payload.input.workspaceId,
          expectedRevision: payload.input.expectedRevision,
        })
      );
      return { resource: `catalog_mcp:${payload.input.mcpId}` };
    }
    case 'administration.connector-stage': {
      const checked = runSupplyCatalog('workspace-connector-stage-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'stage',
          declaration: payload.input.declaration,
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}@${checked.versionDigest}` };
    }
    case 'administration.connector-select': {
      runSupplyCatalog('workspace-connector-select-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'select',
          versionDigest: payload.input.versionDigest,
          connection: payload.input.connection,
          authorize: () => payload.authorized,
        })
      );
      return {
        resource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
      };
    }
    case 'administration.connector-disable': {
      runSupplyCatalog('workspace-connector-disable-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'disable',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
    case 'administration.connector-remove': {
      runSupplyCatalog('workspace-connector-remove-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'remove',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
  }
}

function publicationRestrictions(
  ctx: StorageWriteContext,
  payload: SupplyWritePayload<unknown>,
  scope: ResourceCatalogOwner
) {
  const tx = scope.kind === 'workspace' ? ctx.coreTx : ctx.readTx;
  if (!tx || !payload.reviewedPolicy)
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Supply',
      check: 'missing-policy-review',
      stage: 'handler',
    });
  checkReviewedPolicy(tx, payload.reviewedPolicy.writes);
  return payload.reviewedPolicy.restrictions;
}

function serverSelectionGrantsCurrent(tx: StorageReadTx, selection: ConnectorSelection): boolean {
  const { owner, entryId, version, connection } = selection;
  if (owner.kind !== 'server') return false;
  if (!isGeneralConnectorDeclaration(version.declaration))
    return !isGeneralConnectorConnection(connection);
  if (!isGeneralConnectorConnection(connection)) return false;
  const { authentication } = version.declaration;
  if (authentication.kind === 'none') return true;
  // Both audiences must still qualify on this Core transaction at the same instant.
  const nowMs = Date.now();
  for (const audience of ['people', 'workers'] as const) {
    if (!connection.audiences[audience]) continue;
    const check = connectorGrantCheck(
      { key: { scope: owner, entryId }, version: version.digest, connection, authentication },
      audience
    );
    if (!check || !inspectServerConnectorGrantInTx(tx, check, nowMs)) return false;
  }
  return true;
}

function checkReviewedPolicy(tx: StorageReadTx, expected: number | undefined) {
  if (expected !== undefined && expected !== policyWritesInTx(tx))
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Supply',
      check: 'connector-reviewed-policy',
      stage: 'handler',
    });
}

function inspectServerSupplyAdmission(
  ctx: StorageWriteContext,
  dataRoot: string,
  payload: ServerCommandAdmitPayload
): { readonly resource: string } {
  const owner = { kind: 'server' as const };
  prepareTargetsForPublication(ctx.readTx, {
    dataRoot,
    owner,
    targets: admitServerTargets(payload),
    check: `${payload.commandName}-server-admit-continuity`,
    stage: 'load',
  });
  switch (payload.commandName) {
    case 'administration.connector-stage': {
      checkReviewedPolicy(ctx.readTx, payload.input.expectedPolicyWrites);
      const checked = runSupplyCatalog('server-connector-stage-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          expectedProposalDigest: payload.input.expectedProposalDigest,
          proposedEndpoint: payload.input.proposedEndpoint,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'stage',
          declaration: payload.input.declaration,
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}@${checked.versionDigest}` };
    }
    case 'administration.connector-select': {
      checkReviewedPolicy(ctx.readTx, payload.input.expectedPolicyWrites);
      runSupplyCatalog('server-connector-select-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          expectedProposalDigest: payload.input.expectedProposalDigest,
          confirmedVersionHeaders: payload.input.confirmedVersionHeaders,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'select',
          versionDigest: payload.input.versionDigest,
          connection: payload.input.connection,
          authorize: (selection) =>
            payload.authorized && serverSelectionGrantsCurrent(ctx.readTx, selection),
        })
      );
      return {
        resource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
      };
    }
    case 'administration.connector-disable': {
      runSupplyCatalog('server-connector-disable-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'disable',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
    case 'administration.connector-remove': {
      runSupplyCatalog('server-connector-remove-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: payload.input.expectedRevision,
          kind: 'remove',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
    case 'administration.server-mcp-create': {
      const entryId = runSupplyCatalog('server-mcp-create-id', () =>
        ResourceCatalogIdSchema.parse(
          payload.input.id ?? skillIdFromDisplayName(payload.input.displayName)
        )
      );
      const checked = runSupplyCatalog('server-mcp-create-admit', () =>
        inspectMcpConfigCreate({
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: payload.input.expectedRevision,
          id: entryId,
          owner,
          selectCurrent: true,
        })
      );
      return { resource: `catalog_mcp:${checked.id}@${checked.digest}` };
    }
    case 'administration.server-mcp-stage-version': {
      const checked = runSupplyCatalog('server-mcp-stage-admit', () =>
        inspectMcpConfigCreate({
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: payload.input.expectedRevision,
          id: payload.input.mcpId,
          owner,
          requireExistingEntry: true,
          selectCurrent: false,
        })
      );
      return { resource: `catalog_mcp:${checked.id}@${checked.digest}` };
    }
    case 'administration.server-mcp-select-version': {
      runSupplyCatalog('server-mcp-select-admit', () =>
        inspectMcpVersionSelect({
          dataRoot,
          digest: payload.input.digest,
          entryId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
          owner,
        })
      );
      return { resource: `catalog_mcp:${payload.input.mcpId}@${payload.input.digest}` };
    }
    case 'administration.server-mcp-update-binding': {
      runSupplyCatalog('server-mcp-update-binding-admit', () => {
        const current = loadResourceCatalog(dataRoot, owner);
        const existingBinding = current.mcp.bindings.find(
          (item) => item.entryId === payload.input.mcpId
        );
        return inspectMcpBindingUpdate({
          binding: {
            allowedTools: payload.input.allowedTools,
            credentialBindings:
              payload.input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
            enabled: payload.input.enabled,
            ...(payload.input.personActions === undefined
              ? {}
              : { personActions: payload.input.personActions }),
            pinnedSchemaSnapshotId:
              payload.input.pinnedSchemaSnapshotId !== undefined
                ? payload.input.pinnedSchemaSnapshotId
                : (existingBinding?.pinnedSchemaSnapshotId ?? null),
            revision: payload.input.bindingRevision,
            schemaPolicy: payload.input.schemaPolicy,
            timeoutMs: payload.input.timeoutMs,
          },
          dataRoot,
          entryId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
          owner,
        });
      });
      return { resource: `catalog_mcp:${payload.input.mcpId}` };
    }
    case 'administration.server-mcp-remove': {
      runSupplyCatalog('server-mcp-remove-admit', () =>
        inspectMcpRemove({
          dataRoot,
          owner,
          mcpId: payload.input.mcpId,
          expectedRevision: payload.input.expectedRevision,
        })
      );
      return { resource: `catalog_mcp:${payload.input.mcpId}` };
    }
  }
}

interface ServerCatalogReadPayload {
  readonly caller: StorageCaller;
  readonly requireConfirmed?: boolean | undefined;
  readonly confirmedTargetKinds?: readonly CatalogTargetKind[] | undefined;
  readonly confirmedTargetKeys?: readonly CatalogTargetKey[] | undefined;
}

interface VerifyPluginPackageDigestPayload {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly entryId: string;
  readonly packageRootDigest: string;
}

type SharedMcpSetDisabledPayload = SupplyWritePayload<
  z.output<typeof SupplySharedMcpSetDisabledInputSchema>
>;
type WorkspaceConnectorStagePayload = SupplyWritePayload<
  z.output<typeof SupplyWorkspaceConnectorStageInputSchema>
>;
type WorkspaceConnectorSelectPayload = SupplyWritePayload<
  z.output<typeof SupplyWorkspaceConnectorSelectInputSchema>
> & { readonly authorized: boolean };
type WorkspaceConnectorSimplePayload = SupplyWritePayload<
  z.output<typeof SupplyWorkspaceConnectorSimpleInputSchema>
>;
type ServerConnectorStagePayload = SupplyWritePayload<
  z.output<typeof SupplyServerConnectorStageInputSchema>
>;
type ServerConnectorSelectPayload = SupplyWritePayload<
  z.output<typeof SupplyServerConnectorSelectInputSchema>
> & { readonly authorized: boolean };
type ServerConnectorSimplePayload = SupplyWritePayload<
  z.output<typeof SupplyServerConnectorSimpleInputSchema>
>;
type ServerMcpCreatePayload = SupplyWritePayload<
  z.output<typeof SupplyServerMcpCreateInputSchema>
> & { readonly entryId: string };
type ServerMcpStageVersionPayload = SupplyWritePayload<
  z.output<typeof SupplyServerMcpStageVersionInputSchema>
>;
type ServerMcpSelectVersionPayload = SupplyWritePayload<
  z.output<typeof SupplyServerMcpSelectVersionInputSchema>
>;
type ServerMcpUpdateBindingPayload = SupplyWritePayload<
  z.output<typeof SupplyServerMcpUpdateBindingInputSchema>
>;
type ServerMcpRemovePayload = SupplyWritePayload<z.output<typeof SupplyServerMcpRemoveInputSchema>>;

function parseConnectorSelectWrite<I>(
  schema: z.ZodType<I>,
  value: unknown,
  check: string
): SupplyWritePayload<I> & { readonly authorized: boolean } {
  const envelope = z
    .strictObject({
      caller: z.unknown(),
      sender: SupplySenderSchema,
      dataRoot: dataRootSchema,
      admissionAuditEventId: AuditEventIdSchema.nullable(),
      input: schema,
      reviewedPolicy: SupplyPolicyReviewSchema.optional(),
      authorized: z.boolean(),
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
    input: envelope.data.input as I,
    reviewedPolicy: envelope.data.reviewedPolicy,
    authorized: envelope.data.authorized,
  };
}

function projectSupplyRevisionAudit(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedRevision: number;
    readonly expectedInputHash: string;
    readonly expectedResource: string;
    readonly target: CatalogTargetRef;
    readonly check: string;
  }
): { readonly revision: number; readonly catalog: ResourceCatalogDocument } {
  const verified = verifySupplyPublicationReplay(tx, {
    dataRoot: input.dataRoot,
    owner: input.owner,
    actor: input.actor,
    requestId: input.requestId,
    commandName: input.commandName,
    expectedBaseRevision: input.expectedRevision,
    expectedInputHash: input.expectedInputHash,
    expectedResource: input.expectedResource,
    expectedTargetKeys: [catalogTargetKey(input.target)],
    check: input.check,
  });
  return { revision: verified.revision, catalog: verified.catalog };
}

function projectConnectorStageAudit(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly expectedRevision: number;
    readonly expectedInputHash: string;
    readonly entryId: string;
    readonly check: string;
  }
): z.output<typeof ConnectorStageResultSchema> {
  const verified = verifySupplyPublicationReplay(tx, {
    dataRoot: input.dataRoot,
    owner: input.owner,
    actor: input.actor,
    requestId: input.requestId,
    commandName: 'administration.connector-stage',
    expectedBaseRevision: input.expectedRevision,
    expectedInputHash: input.expectedInputHash,
    expectedTargetKeys: [catalogTargetKey({ targetKind: 'connector', targetId: input.entryId })],
    check: input.check,
  });
  const parsed = parseScopedDigestResource(
    verified.audit.resource,
    'catalog_connector',
    input.entryId
  );
  const hasEntry =
    parsed !== null &&
    (verified.catalog.connectors?.entries.some((item) => item.id === parsed.entryId) ?? false);
  const hasVersion =
    parsed !== null &&
    (verified.catalog.connectors?.versions.some(
      (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
    ) ??
      false);
  if (!parsed || !hasEntry || !hasVersion) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-entry-missing`,
      stage: 'project',
    });
  }
  return { revision: verified.revision, versionDigest: parsed.digest };
}

function projectServerMcpEntryAudit(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedRevision: number;
    readonly expectedInputHash: string;
    readonly entryId: string;
    readonly check: string;
  }
): z.output<typeof ServerMcpEntryResultSchema> {
  const verified = verifySupplyPublicationReplay(tx, {
    dataRoot: input.dataRoot,
    owner: { kind: 'server' },
    actor: input.actor,
    requestId: input.requestId,
    commandName: input.commandName,
    expectedBaseRevision: input.expectedRevision,
    expectedInputHash: input.expectedInputHash,
    expectedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: input.entryId })],
    check: input.check,
  });
  const parsed = parseScopedDigestResource(verified.audit.resource, 'catalog_mcp', input.entryId);
  const entry = parsed
    ? mcpEntries(verified.catalog).find((item) => item.id === parsed.entryId)
    : undefined;
  const hasVersion =
    parsed !== null &&
    verified.catalog.mcp.versions.some(
      (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
    );
  if (!parsed || !entry || !hasVersion) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-entry-missing`,
      stage: 'project',
    });
  }
  return {
    entry,
    revision: verified.revision,
    versionDigest: parsed.digest,
  };
}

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
        ...(parsed.data.requireConfirmed === undefined
          ? {}
          : { requireConfirmed: parsed.data.requireConfirmed }),
        ...(parsed.data.confirmedTargetKinds === undefined
          ? {}
          : { confirmedTargetKinds: parsed.data.confirmedTargetKinds }),
        ...(parsed.data.confirmedTargetKeys === undefined
          ? {}
          : { confirmedTargetKeys: parsed.data.confirmedTargetKeys }),
      };
    },
    bindSubject: (payload: CatalogReadPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: CatalogReadPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => CatalogDocumentResultSchema.parse(value),
    handler: (ctx: StorageReadContext, payload: CatalogReadPayload) =>
      runSupplyCatalog('catalog-read', () => {
        const dataRoot = requireDataRoot(ctx);
        const owner = { kind: 'workspace' as const, workspaceId: payload.workspaceId };
        const catalogExists = existsSync(resourceCatalogDocumentPath(dataRoot, owner));
        const catalog = loadWorkspaceResourceCatalog(dataRoot, payload.workspaceId);
        if (payload.requireConfirmed !== false) {
          assertCatalogTargetsConfirmed(ctx.tx, {
            owner,
            catalog,
            catalogExists,
            ...(payload.confirmedTargetKinds
              ? { targetKinds: new Set(payload.confirmedTargetKinds) }
              : {}),
            ...(payload.confirmedTargetKeys
              ? { targetKeys: new Set(payload.confirmedTargetKeys) }
              : {}),
            check: 'catalog-read-confirmed',
          });
        }
        return catalog;
      }),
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.workspaceId };
        const catalogExists = existsSync(resourceCatalogDocumentPath(dataRoot, owner));
        const catalog = loadWorkspaceResourceCatalog(dataRoot, payload.workspaceId);
        assertCatalogTargetsConfirmed(ctx.tx, {
          owner,
          catalog,
          catalogExists,
          targetKeys: new Set([
            catalogTargetKey({ targetKind: 'skill', targetId: payload.entryId }),
          ]),
          check: 'skill-inspect-confirmed',
        });
        switch (payload.kind) {
          case 'worker':
            return { kind: 'worker' as const, skill: readWorkerSkill({ ...payload, dataRoot }) };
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
      if (isWorkspaceConnectorAdmit(payload)) {
        return authorizeWorkspaceServerWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: admitWorkspaceId(payload),
          dataRoot: payload.dataRoot,
        });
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
      const owner = { kind: 'workspace' as const, workspaceId };
      const existingCompletions = findSupplyAuditEvents(
        ctx.readTx,
        workspaceId,
        requestId,
        payload.commandName
      );
      if (existingCompletions.length > 1) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'admit-duplicate-completion',
          stage: 'load',
        });
      }
      const existingReceipt = ctx.readTx.get<{ readonly inputHash: string }>(
        `SELECT input_hash AS inputHash FROM idempotency_requests WHERE request_key = ?`,
        storageIdempotencyKey(payload.commandName, requestId, { workspaceId })
      );
      const existingCompletion = existingCompletions[0];
      if (existingCompletion) {
        if (existingCompletion.outcome !== 'succeeded') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'admit-completion-outcome',
            stage: 'load',
          });
        }
        const completionMs = Date.parse(existingCompletion.createdAt);
        if (
          !existingReceipt &&
          (!Number.isFinite(completionMs) || Date.now() - completionMs < DEFAULT_IDEMPOTENCY_TTL_MS)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'admit-live-receipt-missing',
            stage: 'load',
          });
        }
        const recordedHash = extractSupplyAuditInputHash(
          existingCompletion,
          owner,
          'admit-prior-completion'
        );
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
      if (existingReceipt) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'admit-prior-receipt',
          stage: 'load',
        });
      }
      const existingAdmissions = findSupplyAuditEvents(
        ctx.readTx,
        workspaceId,
        requestId,
        `${payload.commandName}.admit`
      );
      if (existingAdmissions.length > 0) {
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.publicInput.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          buildSkillImportSemanticInput(payload.publicInput, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.publicInput.requestId,
          commandName: 'catalog.skill-import',
          expectedBaseRevision: payload.publicInput.expectedRevision,
          expectedInputHash,
          expectedTargetKeys: [
            catalogTargetKey({ targetKind: 'skill', targetId: payload.entryId }),
          ],
          check: 'skill-import-project',
        });
        const parsed = parseScopedDigestResource(verified.audit.resource, 'skill', payload.entryId);
        const entry = parsed
          ? verified.catalog.skills.entries.find((item) => item.id === parsed.entryId)
          : undefined;
        const version = parsed
          ? verified.catalog.skills.versions.find(
              (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
            )
          : undefined;
        if (!parsed || !entry || !version) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-import-version-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          version: publicSkillVersion(version),
          revision: verified.revision,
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
      const owner = { kind: 'workspace' as const, workspaceId: publicInput.workspaceId };
      const expectedInputHash = sha256CanonicalJson(
        buildSkillImportSemanticInput(publicInput, sender)
      );
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: publicInput.workspaceId,
        requestId: publicInput.requestId,
        commandName: 'catalog.skill-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'skill', targetId: payload.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-import-prewrite',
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
          publicationAuditAdmissionId: admissionAuditId,
          uploadedSourceId: publicInput.requestId,
          ...(payload.sourceLocator === undefined ? {} : { sourceLocator: payload.sourceLocator }),
          ...(payload.sourceCommit === undefined ? {} : { sourceCommit: payload.sourceCommit }),
          ...(payload.sourceSubpath === undefined ? {} : { sourceSubpath: payload.sourceSubpath }),
          tree: normalizeTree(payload.tree!),
          workspaceId: publicInput.workspaceId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: publicInput.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-import-evidence',
      });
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Imported Skill version.',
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-select',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}@${payload.input.digest}`,
          target: { targetKind: 'skill', targetId: payload.input.skillId },
          check: 'skill-select-project',
        });
        return { skillId: payload.input.skillId, revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'skill', targetId: input.skillId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-select-prewrite',
      });
      const publishedCatalog = runSupplyCatalog('skill-select', () =>
        selectWorkspaceSkillDefault({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-select-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-select',
          resource: `skill:${input.skillId}@${input.digest}`,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Selected Skill default.',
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
        const expectedResource = `skill:${payload.input.skillId}${payload.input.digest ? `@${payload.input.digest}` : ''}`;
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-pin',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource,
          target: { targetKind: 'skill', targetId: payload.input.skillId },
          check: 'skill-pin-project',
        });
        return { skillId: payload.input.skillId, revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillPinPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-pin',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'skill', targetId: input.skillId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-pin-prewrite',
      });
      const resource = `skill:${input.skillId}${input.digest ? `@${input.digest}` : ''}`;
      const publishedCatalog = runSupplyCatalog('skill-pin', () =>
        setWorkspaceSkillPin({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          expectedPinDigest: input.expectedPinDigest,
          pinAuditRef: admissionAuditId,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-pin-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-pin',
          resource,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Updated Skill pin.',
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-remove',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}`,
          target: { targetKind: 'skill', targetId: payload.input.skillId },
          check: 'skill-remove-project',
        });
        return { skillId: payload.input.skillId, revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'skill', targetId: input.skillId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-remove-prewrite',
      });
      const publishedCatalog = runSupplyCatalog('skill-remove', () =>
        removeWorkspaceSkill({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-remove-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-remove',
          resource: `skill:${input.skillId}`,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Removed Skill from active selection.',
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-purge',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}@${payload.input.digest}`,
          target: { targetKind: 'skill', targetId: payload.input.skillId },
          check: 'skill-purge-project',
        });
        return { skillId: payload.input.skillId, revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillPurgePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-purge',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'skill', targetId: input.skillId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-purge-prewrite',
      });
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.readTx, {
        workspaceId: input.workspaceId,
        entryId: input.skillId,
        digest: input.digest,
      });
      const publishedCatalog = runSupplyCatalog('skill-purge', () =>
        purgeWorkspaceSkillVersionSync({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
          retainedReferences,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-purge-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-purge',
          resource: `skill:${input.skillId}@${input.digest}`,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Purged Skill bytes.',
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-submit',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedTargetKeys: [
            catalogTargetKey({ targetKind: 'skill', targetId: payload.input.skillId }),
          ],
          check: 'skill-candidate-submit-project',
        });
        const candidateId = parseSkillCandidateSubmitResource(
          verified.audit.resource,
          payload.input.skillId
        );
        const candidate = candidateId
          ? verified.catalog.skills.candidates.find((item) => item.id === candidateId)
          : undefined;
        if (
          !candidateId ||
          !verified.evidence.targets.some(
            (target) => target.targetKind === 'skill-candidate' && target.targetId === candidateId
          ) ||
          !candidate
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-submit-mismatch',
            stage: 'project',
          });
        }
        return {
          candidate: publicSkillCandidate(candidate),
          revision: verified.revision,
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
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-submit',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const candidateId = allocateEntityId('cand');
      const targets: CatalogTargetRef[] = [
        { targetKind: 'skill-candidate', targetId: candidateId },
        { targetKind: 'skill', targetId: input.skillId },
      ];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-candidate-submit-prewrite',
      });
      const result = runSupplyCatalog('skill-candidate-submit', () =>
        submitWorkspaceSkillCandidate({
          baseDigest: input.baseDigest,
          candidateId,
          createdAt: ctx.now,
          dataRoot,
          entryId: input.skillId,
          evidenceRefs: payload.evidenceRefs ?? [],
          expectedRevision: input.expectedRevision,
          producer: payload.producer!,
          publicationAuditAdmissionId: admissionAuditId,
          submitter: { kind: 'user', id: submitterUserId },
          summary: input.summary,
          tree: normalizeTree(payload.tree!),
          uploadedSourceId: payload.uploadedSourceId ?? null,
          workspaceId: input.workspaceId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-candidate-submit-evidence',
      });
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Submitted Skill candidate.',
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
        requireHumanSender(payload.sender, 'skill-candidate-decide-human');
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-decide',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `skill-candidate:${payload.input.candidateId}`,
          expectedTargetKeys: [
            catalogTargetKey({
              targetKind: 'skill-candidate',
              targetId: payload.input.candidateId,
            }),
          ],
          check: 'skill-candidate-decide-project',
        });
        const candidate = verified.catalog.skills.candidates.find(
          (item) => item.id === payload.input.candidateId
        );
        if (
          !candidate ||
          (payload.input.decision === 'promoted' &&
            !verified.evidence.targets.some(
              (target) => target.targetKind === 'skill' && target.targetId === candidate.entryId
            ))
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-decide-mismatch',
            stage: 'project',
          });
        }
        return {
          candidateId: payload.input.candidateId,
          revision: verified.revision,
          evidenceRefs: [...candidate.evidenceRefs],
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateDecidePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-decide-human');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-decide',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const initialTargets: CatalogTargetRef[] = [
        { targetKind: 'skill-candidate', targetId: input.candidateId },
      ];
      const initialPrepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets: initialTargets,
        check: 'skill-candidate-decide-prewrite',
      });
      const existingCandidate = initialPrepared.currentCatalog.skills.candidates.find(
        (item) => item.id === input.candidateId
      );
      const targets: CatalogTargetRef[] =
        input.decision === 'promoted' && existingCandidate
          ? [
              { targetKind: 'skill-candidate', targetId: input.candidateId },
              { targetKind: 'skill', targetId: existingCandidate.entryId },
            ]
          : initialTargets;
      const prepared =
        targets.length > initialTargets.length
          ? prepareTargetsForPublication(ctx.readTx, {
              dataRoot,
              owner,
              targets,
              check: 'skill-candidate-decide-skill-prewrite',
            })
          : initialPrepared;
      const publishedCatalog = runSupplyCatalog('skill-candidate-decide', () =>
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
          publicationAuditAdmissionId: admissionAuditId,
          workspaceId: input.workspaceId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-candidate-decide-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-decide',
          resource: `skill-candidate:${input.candidateId}`,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: `Human Skill candidate decision: ${input.decision}.`,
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
        requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          skillCandidateWithdrawSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-withdraw',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `skill-candidate:${payload.input.candidateId}`,
          expectedTargetKeys: [
            catalogTargetKey({
              targetKind: 'skill-candidate',
              targetId: payload.input.candidateId,
            }),
          ],
          check: 'skill-candidate-withdraw-project',
        });
        const candidate = verified.catalog.skills.candidates.find(
          (item) => item.id === payload.input.candidateId
        );
        if (!candidate) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-withdraw-mismatch',
            stage: 'project',
          });
        }
        return {
          candidateId: payload.input.candidateId,
          revision: verified.revision,
          evidenceRefs: [...candidate.evidenceRefs],
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateWithdrawPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-withdraw-human');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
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
      const targets: CatalogTargetRef[] = [
        { targetKind: 'skill-candidate', targetId: input.candidateId },
      ];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'skill-candidate-withdraw-prewrite',
      });
      const publishedCatalog = runSupplyCatalog('skill-candidate-withdraw', () =>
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
          publicationAuditAdmissionId: admissionAuditId,
          workspaceId: input.workspaceId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'skill-candidate-withdraw-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-withdraw',
          resource: `skill-candidate:${input.candidateId}`,
          resourceRevision: publishedCatalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Human Skill candidate withdrawal.',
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-create',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: payload.entryId })],
          check: 'mcp-create-project',
        });
        const parsed = parseScopedDigestResource(verified.audit.resource, 'mcp', payload.entryId);
        const entry = parsed
          ? mcpEntries(verified.catalog).find((item) => item.id === parsed.entryId)
          : undefined;
        const hasVersion =
          parsed !== null &&
          verified.catalog.mcp.versions.some(
            (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
          );
        if (!parsed || !entry || !hasVersion) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-create-entry-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          versionDigest: parsed.digest,
          revision: verified.revision,
          catalog: verified.catalog,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpCreatePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-create',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: payload.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'mcp-create-prewrite',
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
          publicationAuditAdmissionId: admissionAuditId,
          selectCurrent: true,
          owner,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'mcp-create-evidence',
      });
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-stage-version',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedTargetKeys: [
            catalogTargetKey({ targetKind: 'mcp', targetId: payload.input.mcpId }),
          ],
          check: 'mcp-stage-project',
        });
        const parsed = parseScopedDigestResource(
          verified.audit.resource,
          'mcp',
          payload.input.mcpId
        );
        const entry = parsed
          ? mcpEntries(verified.catalog).find((item) => item.id === parsed.entryId)
          : undefined;
        const hasVersion =
          parsed !== null &&
          verified.catalog.mcp.versions.some(
            (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
          );
        if (!parsed || !entry || !hasVersion) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'mcp-stage-entry-missing',
            stage: 'project',
          });
        }
        return {
          entry,
          versionDigest: parsed.digest,
          revision: verified.revision,
          catalog: verified.catalog,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpStageVersionPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-stage-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'mcp-stage-prewrite',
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
          publicationAuditAdmissionId: admissionAuditId,
          selectCurrent: false,
          owner,
        });
      });
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'mcp-stage-evidence',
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision, catalog } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-remove',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'mcp-remove-project',
        });
        return { mcpId: payload.input.mcpId, revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'mcp-remove-prewrite',
      });
      const catalog = runSupplyCatalog('catalog.mcp-remove', () =>
        removeMcpEntry({
          dataRoot,
          owner,
          mcpId: input.mcpId,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'mcp-remove-evidence',
      });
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpSelect: {
    kind: 'write',
    op: 'supply.mcp-select',
    readsCore: true,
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision, catalog } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-select',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}@${payload.input.digest}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'mcp-select-project',
        });
        return { mcpId: payload.input.mcpId, revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'mcp-select-prewrite',
      });
      const catalog = runSupplyCatalog('catalog.mcp-select', () =>
        selectMcpVersion({
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          dataRoot,
          digest: input.digest,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          owner,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'mcp-select-evidence',
      });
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  mcpBinding: {
    kind: 'write',
    op: 'supply.mcp-binding',
    readsCore: true,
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
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const { revision, catalog } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-binding',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'mcp-binding-project',
        });
        return { mcpId: payload.input.mcpId, revision, catalog };
      },
    },
    handler: (ctx: StorageWriteContext, payload: McpBindingPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-binding',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'mcp-binding-prewrite',
      });
      const { catalog, downgradedWriteTools } = runSupplyCatalog('catalog.mcp-binding', () => {
        const current = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const existingBinding = current.mcp.bindings.find((item) => item.entryId === input.mcpId);
        const bindingInput = {
          allowedTools: input.allowedTools,
          credentialBindings: input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
          enabled: input.enabled,
          ...(input.personActions === undefined ? {} : { personActions: input.personActions }),
          pinnedSchemaSnapshotId: existingBinding?.pinnedSchemaSnapshotId ?? null,
          revision: input.bindingRevision,
          schemaPolicy: input.schemaPolicy,
          timeoutMs: input.timeoutMs,
        };
        const inspected = inspectMcpBindingUpdate({
          binding: bindingInput,
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          owner,
        });
        const restrictions = publicationRestrictions(ctx, payload, owner);
        requireMcpRestrictions(
          dataRoot,
          owner,
          input.mcpId,
          existingBinding,
          inspected.nextBinding,
          restrictions
        );
        const published = updateMcpBinding({
          binding: bindingInput,
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          owner,
          publicationAuditAdmissionId: admissionAuditId,
        });
        return { catalog: published, downgradedWriteTools: inspected.downgradedWriteTools };
      });
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'mcp-binding-evidence',
      });
      for (const toolName of downgradedWriteTools) {
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            ...supplyAuditFields(sender),
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            category: 'command',
            action: 'mcp.person-action.effect-changed',
            resource: `mcp:${input.mcpId}`,
            resourceRevision: catalog.revision,
            outcome: 'succeeded',
            summary: `Person Action tool ${toolName} on Workspace MCP server ${input.mcpId} changed from write to read.`,
            now: new Date(ctx.now),
          })
        );
      }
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
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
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
        const owner = { kind: 'workspace' as const, workspaceId: payload.input.workspaceId };
        const expectedInputHash = sha256CanonicalJson(
          standardSemanticInput(payload.input, payload.sender)
        );
        const verified = verifySupplyPublicationReplay(tx, {
          dataRoot: payload.dataRoot,
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.plugin-import',
          expectedBaseRevision: payload.input.expectedRevision,
          expectedInputHash,
          expectedTargetKeys: [
            catalogTargetKey({ targetKind: 'plugin', targetId: payload.entryId }),
          ],
          check: 'plugin-import-project',
        });
        const parsed = parseScopedDigestResource(
          verified.audit.resource,
          'plugin',
          payload.entryId
        );
        const entry = parsed
          ? pluginEntries(verified.catalog).find((item) => item.id === parsed.entryId)
          : undefined;
        const hasVersion =
          parsed !== null &&
          verified.catalog.plugins.versions.some(
            (item) => item.entryId === parsed.entryId && item.digest === parsed.digest
          );
        if (!parsed || !entry || !hasVersion) {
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
          revision: verified.revision,
          diagnostics,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: PluginImportPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'plugin-import-producer');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.plugin-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets: [{ targetKind: 'plugin', targetId: payload.entryId }],
        check: 'plugin-import-prewrite',
      });
      const checked = runSupplyCatalog('catalog.plugin-import', () =>
        inspectWorkspacePluginImport({
          dataRoot,
          expectedRevision: input.expectedRevision,
          install: input.install,
          ...(input.pluginId ? { pluginId: input.pluginId } : {}),
          ...(input.memberIds ? { memberIds: input.memberIds } : {}),
          ...(input.selectedPackageKeys ? { selectedPackageKeys: input.selectedPackageKeys } : {}),
          tree: normalizeTree(input.tree),
          workspaceId: input.workspaceId,
        })
      );
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets: checked.touchedTargets,
        check: 'plugin-import-members-prewrite',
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
            publicationAuditAdmissionId: admissionAuditId,
            ...(input.selectedPackageKeys
              ? { selectedPackageKeys: input.selectedPackageKeys }
              : {}),
            treeRoot: staging,
            workspaceId: input.workspaceId,
          });
        });
        const supplyPublication = buildSupplyPublicationEvidence({
          owner,
          admissionAuditEventId: admissionAuditId,
          expectedInputHash,
          baseRevision: input.expectedRevision,
          publishedCatalog: result.catalog,
          targets: result.touchedTargets,
          previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
          check: 'plugin-import-evidence',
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
            supplyPublication,
            outcome: 'succeeded',
            summary: 'Catalog mutation completed.',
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
      const parsed = z
        .strictObject({
          caller: z.unknown(),
          requireConfirmed: z.boolean().optional(),
          confirmedTargetKinds: z.array(CatalogTargetKindSchema).optional(),
          confirmedTargetKeys: z.array(CatalogTargetKeySchema).optional(),
        })
        .safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'server-catalog-read-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        caller: parseStorageCaller(parsed.data.caller),
        ...(parsed.data.requireConfirmed === undefined
          ? {}
          : { requireConfirmed: parsed.data.requireConfirmed }),
        ...(parsed.data.confirmedTargetKinds === undefined
          ? {}
          : { confirmedTargetKinds: parsed.data.confirmedTargetKinds }),
        ...(parsed.data.confirmedTargetKeys === undefined
          ? {}
          : { confirmedTargetKeys: parsed.data.confirmedTargetKeys }),
      };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ServerCatalogReadPayload) => ({
      allowed: true as const,
      grant: payload.caller,
    }),
    validateOutput: (value: unknown) => CatalogDocumentResultSchema.parse(value),
    handler: (ctx: StorageReadContext, payload: ServerCatalogReadPayload) =>
      runSupplyCatalog('server-catalog-read', () => {
        const dataRoot = requireDataRoot(ctx);
        const owner = { kind: 'server' as const };
        const catalogExists = existsSync(resourceCatalogDocumentPath(dataRoot, owner));
        const catalog = loadResourceCatalog(dataRoot, owner);
        if (payload.requireConfirmed !== false) {
          assertCatalogTargetsConfirmed(ctx.tx, {
            owner,
            catalog,
            catalogExists,
            ...(payload.confirmedTargetKinds
              ? { targetKinds: new Set(payload.confirmedTargetKinds) }
              : {}),
            ...(payload.confirmedTargetKeys
              ? { targetKeys: new Set(payload.confirmedTargetKeys) }
              : {}),
            check: 'server-catalog-read-confirmed',
          });
        }
        return catalog;
      }),
  },

  serverCatalogToolResetProject: {
    kind: 'read',
    op: 'supply.server-catalog.tool-reset-project',
    families: ['core'],
    validateInput: (value: unknown): { readonly caller: StorageCaller } => {
      const parsed = z.strictObject({ caller: z.unknown() }).safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'server-catalog-tool-reset-project-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return { caller: parseStorageCaller(parsed.data.caller) };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: { readonly caller: StorageCaller }) => ({
      allowed: true as const,
      grant: payload.caller,
    }),
    validateOutput: (value: unknown) => value as CatalogToolResetProjection,
    handler: (ctx: StorageReadContext) =>
      runSupplyCatalog('server-catalog-tool-reset-project', () => {
        const dataRoot = requireDataRoot(ctx);
        const owner = { kind: 'server' as const };
        return projectCatalogToolResetInTx(
          ctx.tx,
          resourceCatalogDocumentPath(dataRoot, owner),
          owner
        );
      }),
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

  serverCommandAdmit: {
    kind: 'write',
    op: 'supply.server-command-admit',
    families: ['core'],
    validateInput: (value: unknown): ServerCommandAdmitPayload => {
      const parsed = SupplyServerCommandAdmitPayloadSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'server-command-admit-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerCommandAdmitPayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => CommandAdmitResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerCommandAdmitPayload) =>
        payload.admissionAuditEventId,
      key: (result: z.output<typeof CommandAdmitResultSchema>) => result.admissionAuditEventId,
    },
    handler: (ctx: StorageWriteContext, payload: ServerCommandAdmitPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const requestId = payload.input.requestId;
      const expectedInputHash = sha256CanonicalJson(
        standardSemanticInput(payload.input, payload.sender)
      );

      const owner = { kind: 'server' as const };
      const existingCompletions = findSupplyAuditEvents(
        ctx.readTx,
        null,
        requestId,
        payload.commandName,
        payload.sender.actor
      );
      if (existingCompletions.length > 1) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'server-admit-duplicate-completion',
          stage: 'load',
        });
      }
      const existingReceipt = ctx.readTx.get<{ readonly inputHash: string }>(
        `SELECT input_hash AS inputHash FROM idempotency_requests WHERE request_key = ?`,
        storageIdempotencyKey(payload.commandName, requestId, serverCommandScope(payload.sender))
      );
      const existingCompletion = existingCompletions[0];
      if (existingCompletion) {
        if (existingCompletion.outcome !== 'succeeded') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'server-admit-completion-outcome',
            stage: 'load',
          });
        }
        const completionMs = Date.parse(existingCompletion.createdAt);
        if (
          !existingReceipt &&
          (!Number.isFinite(completionMs) || Date.now() - completionMs < DEFAULT_IDEMPOTENCY_TTL_MS)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'server-admit-live-receipt-missing',
            stage: 'load',
          });
        }
        const recordedHash = extractSupplyAuditInputHash(
          existingCompletion,
          owner,
          'server-admit-prior-completion'
        );
        if (recordedHash && recordedHash === expectedInputHash) {
          return {
            admissionAuditEventId: payload.admissionAuditEventId,
            alreadyCompleted: true,
          };
        }
        throw new StorageOperationRefusalError('idempotency_key_conflict', {
          owner: 'Supply',
          check: 'server-admit-prior-completion',
          stage: 'load',
        });
      }
      if (existingReceipt) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'server-admit-prior-receipt',
          stage: 'load',
        });
      }
      const existingAdmissions = findSupplyAuditEvents(
        ctx.readTx,
        null,
        requestId,
        `${payload.commandName}.admit`,
        payload.sender.actor
      );
      if (existingAdmissions.length > 0) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'server-admit-prior-admission',
          stage: 'load',
        });
      }

      const preflight = inspectServerSupplyAdmission(ctx, dataRoot, payload);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(payload.sender),
          auditEventId: payload.admissionAuditEventId,
          workspaceId: null,
          requestId,
          category: 'command',
          action: `${payload.commandName}.admit`,
          resource: preflight.resource,
          resourceRevision: payload.input.expectedRevision + 1,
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

  workspaceConnectorStage: {
    kind: 'write',
    op: 'supply.workspace-connector.stage',
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceConnectorStagePayload =>
      parseSupplyWrite(
        SupplyWorkspaceConnectorStageInputSchema,
        value,
        'workspace-connector-stage-input'
      ),
    bindSubject: (payload: WorkspaceConnectorStagePayload) =>
      `workspace:${payload.input.catalogScope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: WorkspaceConnectorStagePayload) =>
      authorizeWorkspaceServerWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.catalogScope.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => ConnectorStageResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-stage',
      keyFromInput: (payload: WorkspaceConnectorStagePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.catalogScope.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: WorkspaceConnectorStagePayload) =>
        authorizeWorkspaceServerWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.catalogScope.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: WorkspaceConnectorStagePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.catalogScope.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-stage',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: WorkspaceConnectorStagePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof ConnectorStageResultSchema>,
        payload: WorkspaceConnectorStagePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: WorkspaceConnectorStagePayload) =>
        projectConnectorStageAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          entryId: payload.input.entryId,
          check: 'workspace-connector-stage-project',
        }),
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorStagePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner: input.catalogScope,
        targets,
        check: 'workspace-connector-stage-prewrite',
      });
      const result = runSupplyCatalog('workspace-connector-stage', () =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'stage',
          declaration: input.declaration,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner: input.catalogScope,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'workspace-connector-stage-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.catalogScope.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-stage',
          resource: `catalog_connector:${input.entryId}@${result.versionDigest}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  workspaceConnectorSelect: {
    kind: 'write',
    op: 'supply.workspace-connector.select',
    readsCore: true,
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceConnectorSelectPayload =>
      parseConnectorSelectWrite(
        SupplyWorkspaceConnectorSelectInputSchema,
        value,
        'workspace-connector-select-input'
      ),
    bindSubject: (payload: WorkspaceConnectorSelectPayload) =>
      `workspace:${payload.input.catalogScope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: WorkspaceConnectorSelectPayload) =>
      authorizeWorkspaceServerWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.catalogScope.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-select',
      keyFromInput: (payload: WorkspaceConnectorSelectPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.catalogScope.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: WorkspaceConnectorSelectPayload) =>
        authorizeWorkspaceServerWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.catalogScope.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: WorkspaceConnectorSelectPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.catalogScope.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: WorkspaceConnectorSelectPayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: WorkspaceConnectorSelectPayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: WorkspaceConnectorSelectPayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'workspace-connector-select-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner: input.catalogScope,
        targets,
        check: 'workspace-connector-select-prewrite',
      });
      const result = runSupplyCatalog('workspace-connector-select', () =>
        connectorCatalog.publishConnector({
          policyRestrictions: publicationRestrictions(ctx, payload, input.catalogScope),
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'select',
          versionDigest: input.versionDigest,
          connection: input.connection,
          authorize: () => payload.authorized,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner: input.catalogScope,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'workspace-connector-select-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.catalogScope.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-select',
          resource: `catalog_connector:${input.entryId}@${input.versionDigest}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  workspaceConnectorDisable: {
    kind: 'write',
    op: 'supply.workspace-connector.disable',
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceConnectorSimplePayload =>
      parseSupplyWrite(
        SupplyWorkspaceConnectorSimpleInputSchema,
        value,
        'workspace-connector-disable-input'
      ),
    bindSubject: (payload: WorkspaceConnectorSimplePayload) =>
      `workspace:${payload.input.catalogScope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
      authorizeWorkspaceServerWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.catalogScope.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-disable',
      keyFromInput: (payload: WorkspaceConnectorSimplePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.catalogScope.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
        authorizeWorkspaceServerWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.catalogScope.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: WorkspaceConnectorSimplePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.catalogScope.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: WorkspaceConnectorSimplePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: WorkspaceConnectorSimplePayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'workspace-connector-disable-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner: input.catalogScope,
        targets,
        check: 'workspace-connector-disable-prewrite',
      });
      const result = runSupplyCatalog('workspace-connector-disable', () =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'disable',
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner: input.catalogScope,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'workspace-connector-disable-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.catalogScope.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-disable',
          resource: `catalog_connector:${input.entryId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  workspaceConnectorRemove: {
    kind: 'write',
    op: 'supply.workspace-connector.remove',
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceConnectorSimplePayload =>
      parseSupplyWrite(
        SupplyWorkspaceConnectorSimpleInputSchema,
        value,
        'workspace-connector-remove-input'
      ),
    bindSubject: (payload: WorkspaceConnectorSimplePayload) =>
      `workspace:${payload.input.catalogScope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
      authorizeWorkspaceServerWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.catalogScope.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-remove',
      keyFromInput: (payload: WorkspaceConnectorSimplePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.catalogScope.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
        authorizeWorkspaceServerWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.catalogScope.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: WorkspaceConnectorSimplePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.catalogScope.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: WorkspaceConnectorSimplePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: WorkspaceConnectorSimplePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: WorkspaceConnectorSimplePayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'workspace-connector-remove-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner: input.catalogScope,
        targets,
        check: 'workspace-connector-remove-prewrite',
      });
      const result = runSupplyCatalog('workspace-connector-remove', () =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'remove',
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner: input.catalogScope,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'workspace-connector-remove-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.catalogScope.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-remove',
          resource: `catalog_connector:${input.entryId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverConnectorStage: {
    kind: 'write',
    op: 'supply.server-connector.stage',
    families: ['core'],
    validateInput: (value: unknown): ServerConnectorStagePayload =>
      parseSupplyWrite(
        SupplyServerConnectorStageInputSchema,
        value,
        'server-connector-stage-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerConnectorStagePayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => ConnectorStageResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-stage',
      keyFromInput: (payload: ServerConnectorStagePayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerConnectorStagePayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerConnectorStagePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-stage',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerConnectorStagePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof ConnectorStageResultSchema>,
        payload: ServerConnectorStagePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: ServerConnectorStagePayload) =>
        projectConnectorStageAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          entryId: payload.input.entryId,
          check: 'server-connector-stage-project',
        }),
    },
    handler: (ctx: StorageWriteContext, payload: ServerConnectorStagePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-connector-stage-prewrite',
      });
      checkReviewedPolicy(ctx.readTx, input.expectedPolicyWrites);
      const result = runSupplyCatalog('server-connector-stage', () =>
        connectorCatalog.publishConnector({
          expectedProposalDigest: input.expectedProposalDigest,
          proposedEndpoint: input.proposedEndpoint,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'stage',
          declaration: input.declaration,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-connector-stage-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-stage',
          resource: `catalog_connector:${input.entryId}@${result.versionDigest}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverConnectorSelect: {
    kind: 'write',
    op: 'supply.server-connector.select',
    families: ['core'],
    validateInput: (value: unknown): ServerConnectorSelectPayload =>
      parseConnectorSelectWrite(
        SupplyServerConnectorSelectInputSchema,
        value,
        'server-connector-select-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerConnectorSelectPayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-select',
      keyFromInput: (payload: ServerConnectorSelectPayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerConnectorSelectPayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerConnectorSelectPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerConnectorSelectPayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: ServerConnectorSelectPayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: ServerConnectorSelectPayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'server-connector-select-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerConnectorSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-connector-select-prewrite',
      });
      checkReviewedPolicy(ctx.readTx, input.expectedPolicyWrites);
      const result = runSupplyCatalog('server-connector-select', () =>
        connectorCatalog.publishConnector({
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          expectedProposalDigest: input.expectedProposalDigest,
          confirmedVersionHeaders: input.confirmedVersionHeaders,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'select',
          versionDigest: input.versionDigest,
          connection: input.connection,
          authorize: (selection) =>
            payload.authorized && serverSelectionGrantsCurrent(ctx.readTx, selection),
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-connector-select-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-select',
          resource: `catalog_connector:${input.entryId}@${input.versionDigest}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverConnectorDisable: {
    kind: 'write',
    op: 'supply.server-connector.disable',
    families: ['core'],
    validateInput: (value: unknown): ServerConnectorSimplePayload =>
      parseSupplyWrite(
        SupplyServerConnectorSimpleInputSchema,
        value,
        'server-connector-disable-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-disable',
      keyFromInput: (payload: ServerConnectorSimplePayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerConnectorSimplePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: ServerConnectorSimplePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: ServerConnectorSimplePayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'server-connector-disable-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-connector-disable-prewrite',
      });
      const result = runSupplyCatalog('server-connector-disable', () =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'disable',
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-connector-disable-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-disable',
          resource: `catalog_connector:${input.entryId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverConnectorRemove: {
    kind: 'write',
    op: 'supply.server-connector.remove',
    families: ['core'],
    validateInput: (value: unknown): ServerConnectorSimplePayload =>
      parseSupplyWrite(
        SupplyServerConnectorSimpleInputSchema,
        value,
        'server-connector-remove-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.connector-remove',
      keyFromInput: (payload: ServerConnectorSimplePayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_connector',
        responseId: payload.input.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerConnectorSimplePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          responseId: payload.input.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerConnectorSimplePayload) =>
        payload.input.entryId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: ServerConnectorSimplePayload
      ) => payload.input.entryId,
      project: (tx: StorageReadTx, payload: ServerConnectorSimplePayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          target: { targetKind: 'connector', targetId: payload.input.entryId },
          check: 'server-connector-remove-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'connector', targetId: input.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-connector-remove-prewrite',
      });
      const result = runSupplyCatalog('server-connector-remove', () =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: input.expectedRevision,
          kind: 'remove',
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-connector-remove-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.connector-remove',
          resource: `catalog_connector:${input.entryId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Connector command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverMcpCreate: {
    kind: 'write',
    op: 'supply.server-mcp.create',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpCreatePayload => {
      const base = parseSupplyWrite(
        SupplyServerMcpCreateInputSchema,
        value,
        'server-mcp-create-input'
      );
      const entryId = runSupplyCatalog('server-mcp-create-id', () =>
        ResourceCatalogIdSchema.parse(
          base.input.id ?? skillIdFromDisplayName(base.input.displayName)
        )
      );
      return { ...base, entryId };
    },
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerMcpCreatePayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => ServerMcpEntryResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.server-mcp-create',
      keyFromInput: (payload: ServerMcpCreatePayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.entryId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerMcpCreatePayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerMcpCreatePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-create',
          responseId: payload.entryId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerMcpCreatePayload) => payload.entryId,
      key: (result: z.output<typeof ServerMcpEntryResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: ServerMcpCreatePayload) =>
        projectServerMcpEntryAudit(tx, {
          dataRoot: payload.dataRoot,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-create',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          entryId: payload.entryId,
          check: 'server-mcp-create-project',
        }),
    },
    handler: (ctx: StorageWriteContext, payload: ServerMcpCreatePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-create',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: payload.entryId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-mcp-create-prewrite',
      });
      const result = runSupplyCatalog('server-mcp-create', () =>
        createMcpConfig({
          allowedTools: input.allowedTools,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: input.expectedRevision,
          id: payload.entryId,
          owner,
          publicationAuditAdmissionId: admissionAuditId,
          selectCurrent: true,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-mcp-create-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.server-mcp-create',
          resource: `catalog_mcp:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverMcpStageVersion: {
    kind: 'write',
    op: 'supply.server-mcp.stage-version',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpStageVersionPayload =>
      parseSupplyWrite(
        SupplyServerMcpStageVersionInputSchema,
        value,
        'server-mcp-stage-version-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerMcpStageVersionPayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => ServerMcpEntryResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.server-mcp-stage-version',
      keyFromInput: (payload: ServerMcpStageVersionPayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerMcpStageVersionPayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerMcpStageVersionPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-stage-version',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerMcpStageVersionPayload) =>
        payload.input.mcpId,
      key: (result: z.output<typeof ServerMcpEntryResultSchema>) => result.entry.id,
      project: (tx: StorageReadTx, payload: ServerMcpStageVersionPayload) =>
        projectServerMcpEntryAudit(tx, {
          dataRoot: payload.dataRoot,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-stage-version',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          entryId: payload.input.mcpId,
          check: 'server-mcp-stage-project',
        }),
    },
    handler: (ctx: StorageWriteContext, payload: ServerMcpStageVersionPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-stage-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-mcp-stage-prewrite',
      });
      const result = runSupplyCatalog('server-mcp-stage', () => {
        if (
          !loadResourceCatalog(dataRoot, owner).mcp.entries.some((item) => item.id === input.mcpId)
        ) {
          throw new CatalogNotFoundError('Server MCP entry not found.');
        }
        return createMcpConfig({
          allowedTools: input.allowedTools,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: input.expectedRevision,
          id: input.mcpId,
          owner,
          publicationAuditAdmissionId: admissionAuditId,
          selectCurrent: false,
        });
      });
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result.catalog,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-mcp-stage-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.server-mcp-stage-version',
          resource: `catalog_mcp:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverMcpSelectVersion: {
    kind: 'write',
    op: 'supply.server-mcp.select-version',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpSelectVersionPayload =>
      parseSupplyWrite(
        SupplyServerMcpSelectVersionInputSchema,
        value,
        'server-mcp-select-version-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerMcpSelectVersionPayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.server-mcp-select-version',
      keyFromInput: (payload: ServerMcpSelectVersionPayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerMcpSelectVersionPayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerMcpSelectVersionPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-select-version',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerMcpSelectVersionPayload) =>
        payload.input.mcpId,
      key: (
        _result: z.output<typeof RevisionResultSchema>,
        payload: ServerMcpSelectVersionPayload
      ) => payload.input.mcpId,
      project: (tx: StorageReadTx, payload: ServerMcpSelectVersionPayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-select-version',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}@${payload.input.digest}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'server-mcp-select-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerMcpSelectVersionPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-select-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-mcp-select-prewrite',
      });
      const result = runSupplyCatalog('server-mcp-select-version', () =>
        selectMcpVersion({
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          dataRoot,
          owner,
          entryId: input.mcpId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-mcp-select-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.server-mcp-select-version',
          resource: `catalog_mcp:${input.mcpId}@${input.digest}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverMcpUpdateBinding: {
    kind: 'write',
    op: 'supply.server-mcp.update-binding',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpUpdateBindingPayload =>
      parseSupplyWrite(
        SupplyServerMcpUpdateBindingInputSchema,
        value,
        'server-mcp-update-binding-input'
      ),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerMcpUpdateBindingPayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown): McpBindingMutationResponse =>
      ServerMcpBindingResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.server-mcp-update-binding',
      keyFromInput: (payload: ServerMcpUpdateBindingPayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerMcpUpdateBindingPayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerMcpUpdateBindingPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-update-binding',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerMcpUpdateBindingPayload) =>
        payload.input.mcpId,
      key: (_result: McpBindingMutationResponse, payload: ServerMcpUpdateBindingPayload) =>
        payload.input.mcpId,
      project: (tx: StorageReadTx, payload: ServerMcpUpdateBindingPayload) => {
        const { revision, catalog } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-update-binding',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'server-mcp-update-binding-project',
        });
        const binding = catalog.mcp.bindings.find((item) => item.entryId === payload.input.mcpId);
        const personActions = projectMcpPersonActionsSummary(
          binding?.personActions,
          payload.input.personActions === undefined
        );
        return { revision, ...(personActions ? { personActions } : {}) };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerMcpUpdateBindingPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-update-binding',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-mcp-update-binding-prewrite',
      });
      const { result, downgradedWriteTools } = runSupplyCatalog('server-mcp-update-binding', () => {
        const current = loadResourceCatalog(dataRoot, owner);
        const existingBinding = current.mcp.bindings.find((item) => item.entryId === input.mcpId);
        const bindingInput = {
          allowedTools: input.allowedTools,
          credentialBindings: input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
          enabled: input.enabled,
          ...(input.personActions === undefined ? {} : { personActions: input.personActions }),
          pinnedSchemaSnapshotId:
            input.pinnedSchemaSnapshotId !== undefined
              ? input.pinnedSchemaSnapshotId
              : (existingBinding?.pinnedSchemaSnapshotId ?? null),
          revision: input.bindingRevision,
          schemaPolicy: input.schemaPolicy,
          timeoutMs: input.timeoutMs,
        };
        const inspected = inspectMcpBindingUpdate({
          binding: bindingInput,
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          owner,
        });
        const restrictions = publicationRestrictions(ctx, payload, owner);
        requireMcpRestrictions(
          dataRoot,
          owner,
          input.mcpId,
          existingBinding,
          inspected.nextBinding,
          restrictions
        );
        const published = updateMcpBinding({
          dataRoot,
          owner,
          entryId: input.mcpId,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
          binding: bindingInput,
        });
        return { result: published, downgradedWriteTools: inspected.downgradedWriteTools };
      });
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-mcp-update-binding-evidence',
      });
      for (const toolName of downgradedWriteTools) {
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            ...supplyAuditFields(sender),
            workspaceId: null,
            requestId: input.requestId,
            category: 'command',
            action: 'mcp.person-action.effect-changed',
            resource: `catalog_mcp:${input.mcpId}`,
            resourceRevision: result.revision,
            outcome: 'succeeded',
            summary: `Person Action tool ${toolName} on Server MCP server ${input.mcpId} changed from write to read.`,
            now: new Date(ctx.now),
          })
        );
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.server-mcp-update-binding',
          resource: `catalog_mcp:${input.mcpId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  serverMcpRemove: {
    kind: 'write',
    op: 'supply.server-mcp.remove',
    families: ['core'],
    validateInput: (value: unknown): ServerMcpRemovePayload =>
      parseSupplyWrite(SupplyServerMcpRemoveInputSchema, value, 'server-mcp-remove-input'),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, payload: ServerMcpRemovePayload) =>
      authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.server-mcp-remove',
      keyFromInput: (payload: ServerMcpRemovePayload) => ({
        requestId: payload.input.requestId,
        scope: serverCommandScope(payload.sender),
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: ServerMcpRemovePayload) =>
        authorizeServerWithDataRoot(ctx, { caller: payload.caller, dataRoot: payload.dataRoot }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ServerMcpRemovePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: null,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-remove',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ServerMcpRemovePayload) => payload.input.mcpId,
      key: (_result: z.output<typeof RevisionResultSchema>, payload: ServerMcpRemovePayload) =>
        payload.input.mcpId,
      project: (tx: StorageReadTx, payload: ServerMcpRemovePayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-remove',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
          target: { targetKind: 'mcp', targetId: payload.input.mcpId },
          check: 'server-mcp-remove-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ServerMcpRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'server' as const };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [{ targetKind: 'mcp', targetId: input.mcpId }];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'server-mcp-remove-prewrite',
      });
      const result = runSupplyCatalog('server-mcp-remove', () =>
        removeMcpEntry({
          dataRoot,
          owner,
          mcpId: input.mcpId,
          expectedRevision: input.expectedRevision,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'server-mcp-remove-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: null,
          requestId: input.requestId,
          category: 'command',
          action: 'administration.server-mcp-remove',
          resource: `catalog_mcp:${input.mcpId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  sharedMcpSetDisabled: {
    kind: 'write',
    op: 'supply.shared-mcp.set-disabled',
    readsCore: true,
    families: ['workspace'],
    validateInput: (value: unknown): SharedMcpSetDisabledPayload =>
      parseSupplyWrite(
        SupplySharedMcpSetDisabledInputSchema,
        value,
        'shared-mcp-set-disabled-input'
      ),
    bindSubject: (payload: SharedMcpSetDisabledPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: SharedMcpSetDisabledPayload) =>
      authorizeWorkspaceWithDataRoot(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
        dataRoot: payload.dataRoot,
      }),
    validateOutput: (value: unknown) => RevisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.shared-mcp-set-disabled',
      keyFromInput: (payload: SharedMcpSetDisabledPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: standardSemanticInput(payload.input, payload.sender),
        responseKind: 'catalog_mcp',
        responseId: payload.input.mcpId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SharedMcpSetDisabledPayload) =>
        authorizeWorkspaceWithDataRoot(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
          dataRoot: payload.dataRoot,
        }),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SharedMcpSetDisabledPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) =>
        checkSupplyPriorEffectOnMiss(tx, {
          workspaceId: payload.input.workspaceId,
          requestId: payload.input.requestId,
          commandName: 'catalog.shared-mcp-set-disabled',
          responseId: payload.input.mcpId,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          admissionAuditEventId: payload.admissionAuditEventId,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SharedMcpSetDisabledPayload) =>
        payload.input.mcpId,
      key: (_result: z.output<typeof RevisionResultSchema>, payload: SharedMcpSetDisabledPayload) =>
        payload.input.mcpId,
      project: (tx: StorageReadTx, payload: SharedMcpSetDisabledPayload) => {
        const { revision } = projectSupplyRevisionAudit(tx, {
          dataRoot: payload.dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.shared-mcp-set-disabled',
          expectedRevision: payload.input.expectedRevision,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
          target: { targetKind: 'shared-mcp-disable', targetId: payload.input.mcpId },
          check: 'shared-mcp-set-disabled-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SharedMcpSetDisabledPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      const admissionAuditId = requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.shared-mcp-set-disabled',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targets: CatalogTargetRef[] = [
        { targetKind: 'shared-mcp-disable', targetId: input.mcpId },
      ];
      const prepared = prepareTargetsForPublication(ctx.readTx, {
        dataRoot,
        owner,
        targets,
        check: 'shared-mcp-set-disabled-prewrite',
      });
      const restrictions = publicationRestrictions(ctx, payload, owner);
      if (!input.disabled) {
        const local = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        if (
          local.mcp.disabledServerIds.includes(input.mcpId) &&
          !local.mcp.entries.some((entry) => entry.id === input.mcpId)
        ) {
          const server = { kind: 'server' } as const;
          const shared = loadResourceCatalog(dataRoot, server);
          assertCatalogTargetsConfirmed(ctx.coreTx!, {
            owner: server,
            catalog: shared,
            catalogExists: existsSync(resourceCatalogDocumentPath(dataRoot, server)),
            targetKeys: new Set([catalogTargetKey({ targetKind: 'mcp', targetId: input.mcpId })]),
            check: 'shared-mcp-enable-confirmed',
          });
          const binding = shared.mcp.bindings.find((b) => b.entryId === input.mcpId);
          if (
            shared.mcp.entries.some(
              (e) => e.id === input.mcpId && e.availability === 'available'
            ) &&
            mcpRestrictionHold(
              server,
              input.mcpId,
              null,
              binding,
              restrictions.filter((r) => r.workspaceId === input.workspaceId)
            ).held
          )
            throw new StorageOperationRefusalError('catalog_forbidden', {
              owner: 'Supply',
              check: 'shared-mcp-restriction',
              stage: 'handler',
            });
        }
      }
      const result = runSupplyCatalog('shared-mcp-set-disabled', () =>
        setSharedMcpDisabled({
          dataRoot,
          workspaceId: input.workspaceId,
          mcpId: input.mcpId,
          expectedRevision: input.expectedRevision,
          disabled: input.disabled,
          publicationAuditAdmissionId: admissionAuditId,
        })
      );
      const supplyPublication = buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admissionAuditId,
        expectedInputHash,
        baseRevision: input.expectedRevision,
        publishedCatalog: result,
        targets,
        previousCompletionByTargetKey: prepared.previousCompletionByTargetKey,
        check: 'shared-mcp-set-disabled-evidence',
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.shared-mcp-set-disabled',
          resource: `catalog_mcp:${input.mcpId}`,
          resourceRevision: result.revision,
          supplyPublication,
          outcome: 'succeeded',
          summary: 'Server MCP command completed.',
          now: new Date(ctx.now),
        })
      );
    },
  },
});

const ops = supplyStorageOperations.ops;

/** Reads the Server resource catalog off Main through the shared storage worker. */
export async function readServerCatalogOffMain(
  dataRoot: string,
  caller: StorageCaller,
  signal?: AbortSignal,
  options?: {
    readonly requireConfirmed?: boolean | undefined;
    readonly confirmedTargetKinds?: readonly CatalogTargetKind[] | undefined;
    readonly confirmedTargetKeys?: readonly CatalogTargetKey[] | undefined;
  }
): Promise<ResourceCatalogDocument> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.serverCatalogRead,
    {
      caller,
      ...(options?.requireConfirmed === undefined
        ? {}
        : { requireConfirmed: options.requireConfirmed }),
      ...(options?.confirmedTargetKinds === undefined
        ? {}
        : { confirmedTargetKinds: options.confirmedTargetKinds }),
      ...(options?.confirmedTargetKeys === undefined
        ? {}
        : { confirmedTargetKeys: options.confirmedTargetKeys }),
    },
    { signal }
  );
}

/** Projects the Server catalog tool/connector reset effect off Main through the storage worker (`M3 -> M1`). */
export async function projectServerCatalogToolResetOffMain(
  dataRoot: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<CatalogToolResetProjection> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.serverCatalogToolResetProject,
    { caller },
    { signal }
  );
}

/** Reads either the Server or Workspace resource catalog off Main through the shared storage worker. */
export async function readResourceCatalogOffMain(
  dataRoot: string,
  owner: ResourceCatalogOwner,
  caller: StorageCaller,
  signal?: AbortSignal,
  options?: {
    readonly requireConfirmed?: boolean | undefined;
    readonly confirmedTargetKinds?: readonly CatalogTargetKind[] | undefined;
    readonly confirmedTargetKeys?: readonly CatalogTargetKey[] | undefined;
  }
): Promise<ResourceCatalogDocument> {
  return owner.kind === 'server'
    ? readServerCatalogOffMain(dataRoot, caller, signal, options)
    : readWorkspaceCatalogOffMain(dataRoot, owner.workspaceId, caller, signal, options);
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

async function reviewedPublication(
  dataRoot: string,
  payload: unknown,
  review?: ReviewSupplyPolicy
) {
  if (!review) return payload;
  return { ...(payload as object), reviewedPolicy: await review(dataRoot) };
}

/**
 * Runs one Server-scoped Supply command through shared replay classification, Commit 1 durable
 * Core admission Audit, optional post-admission authority recheck, and Commit 2 file publication
 * + completion Audit + SQLite receipt.
 */
async function executeAdmittedServerSupplyWrite<TInput, TResult>(
  dataRoot: string,
  options: {
    readonly op: StorageWriteOperationToken<string, 'Supply', 'core', TInput, TResult>;
    readonly reviewPolicy?: ReviewSupplyPolicy;
    readonly replayPayload: unknown;
    readonly buildAdmitPayload: (admissionAuditEventId: string) => unknown;
    readonly buildWritePayload: (admissionAuditEventId: string) => unknown;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: TResult }> {
  const target = coreTarget(dataRoot);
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
      ops.serverCommandAdmit,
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
      (await reviewedPublication(
        dataRoot,
        options.buildWritePayload(admissionAuditEventId),
        admitResult.alreadyCompleted ? undefined : options.reviewPolicy
      )) as TInput,
      { signal: options.signal }
    );
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'commit-unknown') {
      throw error;
    }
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
}

/** Checks for a live or retained-Audit replay of `administration.connector-select` before live grant checks. */
export async function findConnectorSelectReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.connector-select'>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly value: { readonly revision: number } } | null> {
  const payload = {
    caller: input.caller,
    sender: input.sender,
    dataRoot,
    admissionAuditEventId: null,
    input: input.command,
    authorized: false,
  };
  if (input.command.catalogScope.kind === 'server') {
    return getCoreStorageClient(dataRoot).findReplay(
      coreTarget(dataRoot),
      ops.serverConnectorSelect,
      payload as never,
      { signal: input.signal }
    );
  }
  const target = await workspaceTarget(dataRoot, input.command.catalogScope.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).findReplay(
    target,
    ops.workspaceConnectorSelect,
    payload as never,
    { signal: input.signal }
  );
}

/** Stages one Connector version off Main with durable admission Audit and receipt replay. */
export async function stageConnectorOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.connector-stage'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly replayed: boolean;
  readonly value: { readonly revision: number; readonly versionDigest: string };
}> {
  if (input.command.catalogScope.kind === 'server') {
    return executeAdmittedServerSupplyWrite(dataRoot, {
      op: ops.serverConnectorStage,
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
        commandName: 'administration.connector-stage',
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
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.catalogScope.workspaceId,
    op: ops.workspaceConnectorStage,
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
      commandName: 'administration.connector-stage',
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

/** Selects one Connector version and Connection off Main with durable admission Audit and receipt replay. */
export async function selectConnectorOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.connector-select'>;
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly authorized: boolean;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: { readonly revision: number } }> {
  if (input.command.catalogScope.kind === 'server') {
    return executeAdmittedServerSupplyWrite(dataRoot, {
      op: ops.serverConnectorSelect,
      reviewPolicy: input.reviewPolicy,
      replayPayload: {
        caller: input.caller,
        sender: input.sender,
        dataRoot,
        admissionAuditEventId: null,
        input: input.command,
        authorized: input.authorized,
      },
      buildAdmitPayload: (admissionAuditEventId) => ({
        caller: input.caller,
        sender: input.sender,
        dataRoot,
        admissionAuditEventId,
        commandName: 'administration.connector-select',
        input: input.command,
        authorized: input.authorized,
      }),
      buildWritePayload: (admissionAuditEventId) => ({
        caller: input.caller,
        sender: input.sender,
        dataRoot,
        admissionAuditEventId,
        input: input.command,
        authorized: input.authorized,
      }),
      onAfterAdmit: input.onAfterAdmit,
      signal: input.signal,
    });
  }
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.catalogScope.workspaceId,
    op: ops.workspaceConnectorSelect,
    reviewPolicy: input.reviewPolicy,
    replayPayload: {
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId: null,
      input: input.command,
      authorized: input.authorized,
    },
    buildAdmitPayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      commandName: 'administration.connector-select',
      input: input.command,
      authorized: input.authorized,
    }),
    buildWritePayload: (admissionAuditEventId) => ({
      caller: input.caller,
      sender: input.sender,
      dataRoot,
      admissionAuditEventId,
      input: input.command,
      authorized: input.authorized,
    }),
    onAfterAdmit: input.onAfterAdmit,
    signal: input.signal,
  });
}

/** Disables or removes one Connector off Main with durable admission Audit and receipt replay. */
export async function disableOrRemoveConnectorOffMain(
  dataRoot: string,
  input: {
    readonly kind: 'disable' | 'remove';
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.connector-disable'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: { readonly revision: number } }> {
  const commandName =
    input.kind === 'disable'
      ? 'administration.connector-disable'
      : 'administration.connector-remove';
  if (input.command.catalogScope.kind === 'server') {
    return executeAdmittedServerSupplyWrite(dataRoot, {
      op: input.kind === 'disable' ? ops.serverConnectorDisable : ops.serverConnectorRemove,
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
        commandName,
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
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.catalogScope.workspaceId,
    op: input.kind === 'disable' ? ops.workspaceConnectorDisable : ops.workspaceConnectorRemove,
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
      commandName,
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

/** Creates one Server MCP entry off Main with derived ID binding, admission Audit, and receipt replay. */
export async function createServerMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-create'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedServerSupplyWrite(dataRoot, {
    op: ops.serverMcpCreate,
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
      commandName: 'administration.server-mcp-create',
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

/** Stages one Server MCP version off Main with admission Audit and receipt replay. */
export async function stageServerMcpVersionOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-stage-version'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedServerSupplyWrite(dataRoot, {
    op: ops.serverMcpStageVersion,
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
      commandName: 'administration.server-mcp-stage-version',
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

/** Selects one Server MCP version off Main with admission Audit and receipt replay. */
export async function selectServerMcpVersionOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-select-version'>;
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedServerSupplyWrite(dataRoot, {
    op: ops.serverMcpSelectVersion,
    reviewPolicy: input.reviewPolicy,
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
      commandName: 'administration.server-mcp-select-version',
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

/** Checks for a live or retained-Audit replay of `administration.server-mcp-update-binding` before Vault checks. */
export async function findServerMcpUpdateBindingReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-update-binding'>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly value: { readonly revision: number } } | null> {
  return getCoreStorageClient(dataRoot).findReplay(
    coreTarget(dataRoot),
    ops.serverMcpUpdateBinding,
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

/** Updates one Server MCP binding off Main with admission Audit and receipt replay. */
export async function updateServerMcpBindingOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-update-binding'>;
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedServerSupplyWrite(dataRoot, {
    op: ops.serverMcpUpdateBinding,
    reviewPolicy: input.reviewPolicy,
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
      commandName: 'administration.server-mcp-update-binding',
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

/** Removes one Server MCP entry off Main with admission Audit and receipt replay. */
export async function removeServerMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'administration.server-mcp-remove'>;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedServerSupplyWrite(dataRoot, {
    op: ops.serverMcpRemove,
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
      commandName: 'administration.server-mcp-remove',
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

/** Updates one Workspace's disabled Server-shared MCP override off Main with admission Audit and receipt replay. */
export async function setSharedMcpDisabledOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.shared-mcp-set-disabled'>;
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: { readonly revision: number } }> {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.sharedMcpSetDisabled,
    reviewPolicy: input.reviewPolicy,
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
      commandName: 'catalog.shared-mcp-set-disabled',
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

/** Reads the Workspace resource catalog off Main through the shared storage worker. */
export async function readWorkspaceCatalogOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal,
  options?: {
    readonly requireConfirmed?: boolean | undefined;
    readonly confirmedTargetKinds?: readonly CatalogTargetKind[] | undefined;
    readonly confirmedTargetKeys?: readonly CatalogTargetKey[] | undefined;
  }
): Promise<ResourceCatalogDocument> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.catalogRead,
    {
      caller,
      workspaceId,
      ...(options?.requireConfirmed === undefined
        ? {}
        : { requireConfirmed: options.requireConfirmed }),
      ...(options?.confirmedTargetKinds === undefined
        ? {}
        : { confirmedTargetKinds: options.confirmedTargetKinds }),
      ...(options?.confirmedTargetKeys === undefined
        ? {}
        : { confirmedTargetKeys: options.confirmedTargetKeys }),
    },
    { signal }
  );
}

/** Reads the tool servers that a Workspace can use now, refusing unconfirmed or contradicted targets. */
export async function readToolServersOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<WorkspaceMcpServerCatalog> {
  const [local, server] = await Promise.all([
    readWorkspaceCatalogOffMain(dataRoot, workspaceId, caller, signal, {
      requireConfirmed: true,
      confirmedTargetKinds: ['mcp', 'shared-mcp-disable'],
    }),
    readServerCatalogOffMain(dataRoot, caller, signal, {
      requireConfirmed: true,
      confirmedTargetKinds: ['mcp'],
    }),
  ]);
  return joinMcpServers(local, server);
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

/** Chooses the version of one Skill for a Worker and reads its verified files off Main. */
export async function readWorkerSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly runDigest?: string | undefined;
    readonly setupDigest?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const { signal, ...payload } = input;
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    ops.skillInspect,
    { kind: 'worker', ...payload },
    { signal }
  );
  if (result.kind !== 'worker') {
    throw new OperationError('recovery_required', 'Unexpected Skill read result.', 409);
  }
  return result.skill;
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
    readonly reviewPolicy?: ReviewSupplyPolicy;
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
      (await reviewedPublication(
        dataRoot,
        options.buildWritePayload(admissionAuditEventId),
        admitResult.alreadyCompleted ? undefined : options.reviewPolicy
      )) as TInput,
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
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpSelect,
    reviewPolicy: input.reviewPolicy,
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
    readonly reviewPolicy: ReviewSupplyPolicy;
    readonly onAfterAdmit?: (() => Promise<void> | void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return executeAdmittedSupplyWrite(dataRoot, {
    workspaceId: input.command.workspaceId,
    op: ops.mcpBinding,
    reviewPolicy: input.reviewPolicy,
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
