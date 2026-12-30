import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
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
  ConnectorConnectionSchema,
  ConnectorDeclarationSchema,
  ConnectorEndpointSchema,
  ConnectorIdSchema,
  type ConnectorSelection,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { type ConfigReadSet, ConfigReadSetSchema } from '@openkit/config-schema/config-identity';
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
import { assertS2ConfigWriteAdmitted } from '../config/boot-config.js';
import { checkConfigReadSet } from '../config/config-spine-sql.js';
import { type EvidenceBundleRow, evidenceBundleFromRow } from '../files/evidence-bundle-records.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { readPolicyHeadIdInTx } from '../policy/policy-head-read.js';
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
  type CatalogTreeFile,
  catalogDocumentPath,
  connectorCatalog,
  createMcpConfig,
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
  selectMcpVersion,
  selectWorkspaceSkillDefault,
  setSharedMcpDisabled,
  setWorkspaceSkillPin,
  skillIdFromDisplayName,
  skillSnapshotPath,
  submitWorkspaceSkillCandidate,
  updateMcpBinding,
  verifySkillSnapshotAt,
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
import {
  checkSkillPayloadPurgeEligibilityInTx,
  convertLegacyCatalogDocumentToSupplyV2,
  markSkillPayloadPurgedInTx,
  promoteSkillCandidateInTx,
  proposeSkillCandidateInTx,
  publishSupplyCatalogDocumentInTx,
  readSkillCandidateInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  rejectSkillCandidateInTx,
  reviewedSupplyHistoryInTx,
  supplyReadSetInTx,
  withdrawSkillCandidateInTx,
} from './supply-catalog-sql.js';
import { type CatalogToolResetProjection, projectSupplyToolResetInTx } from './supply-copy.js';
import {
  extractSupplyAuditInputHash,
  supplyAuditActorMatches,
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
  expectedReadSet: ConfigReadSetSchema,
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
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
  expectedReadSet: ConfigReadSetSchema,
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
  declaration: ConnectorDeclarationSchema,
});

const SupplyWorkspaceConnectorSelectInputSchema = z.strictObject({
  expectedReadSet: ConfigReadSetSchema,
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
  versionDigest: digestSchema,
  connection: ConnectorConnectionSchema,
});

const SupplyWorkspaceConnectorSimpleInputSchema = z.strictObject({
  expectedReadSet: ConfigReadSetSchema,
  catalogScope: WorkspaceCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
});

const SupplyServerConnectorStageInputSchema = z.strictObject({
  expectedReadSet: ConfigReadSetSchema,
  expectedProposalDigest: digestSchema.optional(),
  proposedEndpoint: ConnectorEndpointSchema.optional(),
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
  declaration: ConnectorDeclarationSchema,
});

const SupplyServerConnectorSelectInputSchema = z.strictObject({
  expectedReadSet: ConfigReadSetSchema,
  expectedProposalDigest: digestSchema.optional(),
  confirmedVersionHeaders: z
    .array(z.strictObject({ name: z.string(), value: z.string() }))
    .optional(),
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
  versionDigest: digestSchema,
  connection: ConnectorConnectionSchema,
});

const SupplyServerConnectorSimpleInputSchema = z.strictObject({
  expectedReadSet: ConfigReadSetSchema,
  catalogScope: ServerCatalogScopeSchema,
  entryId: ConnectorIdSchema,
  requestId: RequestIdSchema,
});

const SupplyServerBaseFields = {
  expectedReadSet: ConfigReadSetSchema,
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
  readSet: ConfigReadSetSchema,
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

type ReviewedSupplyCatalog = ResourceCatalogDocument & { readonly readSet: ConfigReadSet };
const CatalogDocumentResultSchema = objectValue<ReviewedSupplyCatalog>();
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

function hasAnyConfigHeadInTx(tx: StorageReadTx): boolean {
  const row = tx.get<{ readonly ok: number }>('SELECT 1 AS ok FROM config_heads LIMIT 1');
  return row?.ok === 1;
}

function assertSupplyRootWriteAdmitted(
  tx: StorageReadTx,
  dataRoot: string,
  check: string,
  stage: 'admit' | 'handler'
): void {
  try {
    assertS2ConfigWriteAdmitted(dataRoot, hasAnyConfigHeadInTx(tx));
  } catch (error) {
    if (
      error instanceof OperationError &&
      (error.code === 'unconverted_mixed_root' ||
        error.code === 'unconverted_root_requires_stopped_conversion')
    ) {
      throw new StorageOperationRefusalError(
        error.code,
        { owner: 'Supply', check, stage },
        { cause: error }
      );
    }
    throw error;
  }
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
    if (error instanceof OperationError) {
      if (
        error.code === 'config_revision_conflict' ||
        error.code === 'binding_revision_conflict' ||
        error.code === 'candidate_base_mismatch' ||
        error.code === 'candidate_conflict'
      ) {
        throw new StorageOperationRefusalError(
          'revision_conflict',
          { owner: 'Supply', check, stage: 'handler' },
          { cause: error }
        );
      }
      if (error.code === 'forbidden') {
        throw new StorageOperationRefusalError(
          'catalog_forbidden',
          { owner: 'Supply', check, stage: 'handler' },
          { cause: error }
        );
      }
      if (error.code === 'not_found') {
        throw new StorageOperationRefusalError(
          'not_found',
          { owner: 'Supply', check, stage: 'handler' },
          { cause: error }
        );
      }
      if (error.code === 'invalid_request') {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check, stage: 'handler' },
          { cause: error }
        );
      }
      if (error.code === 'missing_content_digest' || error.code === 'recovery_required') {
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Supply', check, stage: 'handler' },
          { cause: error }
        );
      }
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
      expectedReadSet: input.expectedReadSet,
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

function parseAnySkillDigestResource(
  resource: string | null
): { readonly entryId: string; readonly digest: string } | null {
  if (!resource || !resource.startsWith('skill:')) return null;
  const atIndex = resource.lastIndexOf('@');
  if (atIndex <= 'skill:'.length) return null;
  const entryId = resource.slice('skill:'.length, atIndex);
  const digest = resource.slice(atIndex + 1);
  if (!ResourceCatalogIdSchema.safeParse(entryId).success) return null;
  if (!digestSchema.safeParse(digest).success) return null;
  return { entryId, digest };
}

interface UnconfirmedSkillPurge {
  readonly requestId: string;
  readonly entryId: string;
  readonly digest: string;
}

function isSkillPayloadConfirmedPurgedInTx(
  tx: StorageReadTx,
  workspaceId: string,
  entryId: string,
  digest: string
): boolean {
  const hasTable =
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'supply_payload_state'`
    )?.ok === 1;
  if (!hasTable) return false;
  const row = tx.get<{
    readonly content_state: string;
    readonly purge_audit_ref: string | null;
  }>(
    `SELECT content_state, purge_audit_ref FROM supply_payload_state WHERE entry_id = ? AND digest = ?`,
    entryId,
    digest
  );
  if (row?.content_state !== 'purged' || !row.purge_audit_ref) {
    return false;
  }
  const completion = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM audit_events
     WHERE audit_event_id = ?
       AND workspace_id = ?
       AND action = 'catalog.skill-purge'
       AND outcome = 'succeeded'
       AND resource = ?`,
    row.purge_audit_ref,
    workspaceId,
    `skill:${entryId}@${digest}`
  );
  return completion?.ok === 1;
}

function findUnconfirmedSkillPurgesInTx(
  tx: StorageReadTx,
  workspaceId: string,
  excludeRequestId?: string
): readonly UnconfirmedSkillPurge[] {
  const rows = tx.all<{
    readonly request_id: string | null;
    readonly resource: string | null;
  }>(
    `SELECT a.request_id, a.resource
     FROM audit_events a
     WHERE a.workspace_id = ?
       AND a.action = 'catalog.skill-purge.admit'
       AND a.outcome = 'succeeded'
       AND NOT EXISTS (
         SELECT 1 FROM audit_events c
         WHERE c.workspace_id = a.workspace_id
           AND c.action = 'catalog.skill-purge'
           AND c.request_id = a.request_id
           AND c.outcome = 'succeeded'
       )`,
    workspaceId
  );
  const pending: UnconfirmedSkillPurge[] = [];
  for (const row of rows) {
    if (!row.request_id) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Supply',
        check: 'unconfirmed-skill-purge-malformed',
        stage: 'load',
      });
    }
    if (excludeRequestId !== undefined && row.request_id === excludeRequestId) {
      continue;
    }
    const parsed = parseAnySkillDigestResource(row.resource);
    if (!parsed) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Supply',
        check: 'unconfirmed-skill-purge-malformed',
        stage: 'load',
      });
    }
    if (!isSkillPayloadConfirmedPurgedInTx(tx, workspaceId, parsed.entryId, parsed.digest)) {
      pending.push({
        requestId: row.request_id,
        entryId: parsed.entryId,
        digest: parsed.digest,
      });
    }
  }
  return pending;
}

function assertSkillPurgeConfirmedInTx(
  tx: StorageReadTx,
  workspaceId: string,
  scope:
    | {
        readonly kind: 'entry';
        readonly entryId: string;
        readonly allowExactPendingDigest?: string | undefined;
        readonly excludeRequestId?: string | undefined;
      }
    | {
        readonly kind: 'entries';
        readonly entryIds: ReadonlySet<string>;
      }
    | { readonly kind: 'all-skills' },
  stage: 'admit' | 'handler' | 'load' = 'load'
): void {
  const pending = findUnconfirmedSkillPurgesInTx(
    tx,
    workspaceId,
    scope.kind === 'entry' ? scope.excludeRequestId : undefined
  );
  if (pending.length === 0) return;
  const blocked =
    scope.kind === 'all-skills'
      ? true
      : scope.kind === 'entries'
        ? pending.some((item) => scope.entryIds.has(item.entryId))
        : pending.some(
            (item) =>
              item.entryId === scope.entryId &&
              (scope.allowExactPendingDigest === undefined ||
                item.digest !== scope.allowExactPendingDigest)
          );
  if (blocked) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: 'unconfirmed-skill-purge',
      stage,
    });
  }
}

function verifySkillPurgeBytesInTx(
  tx: StorageReadTx,
  args: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly current: ResourceCatalogDocument;
    readonly entryId: string;
    readonly digest: string;
    readonly currentRequestId: string;
  }
): void {
  const version = args.current.skills.versions.find(
    (item) => item.entryId === args.entryId && item.digest === args.digest
  );
  if (!version || version.contentState === 'purged') {
    return;
  }
  const snapshotPath = skillSnapshotPath(
    args.dataRoot,
    args.workspaceId,
    args.entryId,
    args.digest
  );
  const priorPendingForExactTarget = findUnconfirmedSkillPurgesInTx(
    tx,
    args.workspaceId,
    args.currentRequestId
  ).some((item) => item.entryId === args.entryId && item.digest === args.digest);

  if (existsSync(snapshotPath) || !priorPendingForExactTarget) {
    verifySkillSnapshotAt(
      dirname(catalogDocumentPath(args.dataRoot, args.workspaceId)),
      version,
      true
    );
  }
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
function readSupplyCompletionInputHash(
  row: {
    readonly summary: string;
    readonly supplyPublicationJson: string | null;
    readonly revision: number | null;
  },
  owner: ResourceCatalogOwner,
  check: string
): string | null {
  const fromSummary = parseSupplyAuditInputHash(row.summary);
  if (fromSummary !== null) {
    return fromSummary;
  }
  if (row.supplyPublicationJson !== null) {
    return extractSupplyAuditInputHash(row, owner, check);
  }
  return null;
}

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
    const recordedHash = readSupplyCompletionInputHash(completion, owner, 'prior-effect');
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

function isOperationalOnlyWorkspaceAdmit(payload: CommandAdmitPayload): boolean {
  return (
    payload.commandName === 'catalog.skill-purge' ||
    payload.commandName === 'catalog.skill-candidate-withdraw' ||
    (payload.commandName === 'catalog.skill-candidate-decide' &&
      payload.input.decision === 'rejected')
  );
}

function readSupplyView(
  ctx: StorageReadContext,
  owner: ResourceCatalogOwner
): ReviewedSupplyCatalog {
  return {
    ...readSupplyCatalogDocumentInTx(ctx.tx, owner),
    readSet: supplyReadSetInTx(ctx, owner),
  };
}

function requireSupplyReview(
  ctx: StorageWriteContext,
  owner: ResourceCatalogOwner,
  expected: ConfigReadSet
) {
  const current = supplyReadSetInTx(ctx, owner);
  checkConfigReadSet(expected, current);
  return readSupplyCatalogHeadStateInTx(ctx.readTx, owner).revisionCount;
}

/** A local mask can only refer to a Server entry. A local or stale name is not supply. */
function sharedMcpForMask(ctx: StorageWriteContext, mcpId: string) {
  return runSupplyCatalog('shared-mcp-server-read', () => {
    const shared = readSupplyCatalogDocumentInTx(ctx.coreTx!, { kind: 'server' });
    if (
      !shared.mcp.entries.some((entry) => entry.id === mcpId && entry.availability === 'available')
    ) {
      throw new CatalogNotFoundError('Shared MCP entry not found.');
    }
    return shared;
  });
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
  const current = runSupplyCatalog(`${payload.commandName}-admit-read`, () =>
    readSupplyCatalogDocumentInTx(ctx.readTx, owner)
  );
  switch (payload.commandName) {
    case 'catalog.skill-import': {
      requireProducerUserId(payload.sender, 'skill-import-producer');
      const checked = runSupplyCatalog('skill-import-admit', () =>
        inspectWorkspaceSkillImport({
          baseCatalog: current,
          dataRoot,
          displayName: payload.publicInput.displayName,
          expectedRevision: current.revision,
          ...(payload.publicInput.id === undefined ? {} : { id: payload.publicInput.id }),
          tree: normalizeTree(payload.tree),
          workspaceId: payload.publicInput.workspaceId,
        })
      );
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        { kind: 'entry', entryId: checked.id },
        'admit'
      );
      return { resource: `skill:${checked.id}@${checked.digest}` };
    }
    case 'catalog.skill-select': {
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        { kind: 'entry', entryId: payload.input.skillId },
        'admit'
      );
      runSupplyCatalog('skill-select-admit', () =>
        inspectWorkspaceSkillDefault({
          baseCatalog: current,
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: current.revision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
          missingAsIntegrity: true,
        })
      );
      return { resource: `skill:${payload.input.skillId}@${payload.input.digest}` };
    }
    case 'catalog.skill-pin': {
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        { kind: 'entry', entryId: payload.input.skillId },
        'admit'
      );
      runSupplyCatalog('skill-pin-admit', () =>
        inspectWorkspaceSkillPin({
          baseCatalog: current,
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: current.revision,
          expectedPinDigest: payload.input.expectedPinDigest,
          missingAsIntegrity: true,
        })
      );
      return {
        resource: `skill:${payload.input.skillId}${payload.input.digest ? `@${payload.input.digest}` : ''}`,
      };
    }
    case 'catalog.skill-remove': {
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        { kind: 'entry', entryId: payload.input.skillId },
        'admit'
      );
      runSupplyCatalog('skill-remove-admit', () =>
        inspectWorkspaceSkillRemove({
          baseCatalog: current,
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          expectedRevision: current.revision,
        })
      );
      return { resource: `skill:${payload.input.skillId}` };
    }
    case 'catalog.skill-purge': {
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        {
          kind: 'entry',
          entryId: payload.input.skillId,
          allowExactPendingDigest: payload.input.digest,
          excludeRequestId: payload.input.requestId,
        },
        'admit'
      );
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.readTx, {
        workspaceId: payload.input.workspaceId,
        entryId: payload.input.skillId,
        digest: payload.input.digest,
      });
      runSupplyCatalog('skill-purge-admit', () => {
        inspectWorkspaceSkillPurge({
          baseCatalog: current,
          dataRoot,
          workspaceId: payload.input.workspaceId,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          expectedRevision: current.revision,
          retainedReferences,
        });
        const eligibility = checkSkillPayloadPurgeEligibilityInTx(ctx.readTx, {
          scope: 'workspace',
          catalog: convertLegacyCatalogDocumentToSupplyV2(current),
          entryId: payload.input.skillId,
          digest: payload.input.digest,
        });
        if (!eligibility.eligible) {
          throw new CatalogRetentionError([eligibility.reason]);
        }
        verifySkillPurgeBytesInTx(ctx.readTx, {
          dataRoot,
          workspaceId: payload.input.workspaceId,
          current,
          entryId: payload.input.skillId,
          digest: payload.input.digest,
          currentRequestId: payload.input.requestId,
        });
      });
      return { resource: `skill:${payload.input.skillId}@${payload.input.digest}` };
    }
    case 'catalog.skill-candidate-submit': {
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        workspaceId,
        { kind: 'entry', entryId: payload.input.skillId },
        'admit'
      );
      const submitterUserId = requireProducerUserId(payload.sender, 'skill-candidate-submitter');
      runSupplyCatalog('skill-candidate-submit-admit', () =>
        inspectWorkspaceSkillCandidateSubmit({
          baseCatalog: current,
          baseDigest: payload.input.baseDigest,
          dataRoot,
          entryId: payload.input.skillId,
          evidenceRefs: payload.evidenceRefs,
          expectedRevision: current.revision,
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
      const targetCandidate = readSkillCandidateInTx(ctx.readTx, payload.input.candidateId);
      if (targetCandidate) {
        assertSkillPurgeConfirmedInTx(
          ctx.readTx,
          workspaceId,
          { kind: 'entry', entryId: targetCandidate.entryId },
          'admit'
        );
      }
      const human = requireHumanSender(payload.sender, 'skill-candidate-decide-human');
      runSupplyCatalog('skill-candidate-decide-admit', () =>
        inspectWorkspaceSkillCandidateDecision({
          actor: { kind: 'user', id: human.id },
          baseCatalog: current,
          candidateId: payload.input.candidateId,
          configurationOwner: true,
          dataRoot,
          decision: payload.input.decision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
          expectedRevision: current.revision,
          missingAsIntegrity: true,
          workspaceId: payload.input.workspaceId,
        })
      );
      return { resource: `skill-candidate:${payload.input.candidateId}` };
    }
    case 'catalog.skill-candidate-withdraw': {
      const targetCandidate = readSkillCandidateInTx(ctx.readTx, payload.input.candidateId);
      if (targetCandidate) {
        assertSkillPurgeConfirmedInTx(
          ctx.readTx,
          workspaceId,
          { kind: 'entry', entryId: targetCandidate.entryId },
          'admit'
        );
      }
      const human = requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
      runSupplyCatalog('skill-candidate-withdraw-admit', () =>
        inspectWorkspaceSkillCandidateDecision({
          actor: { kind: 'user', id: human.id },
          baseCatalog: current,
          candidateId: payload.input.candidateId,
          configurationOwner: payload.input.configurationOwner,
          dataRoot,
          decision: 'withdrawn',
          expectedRevision: current.revision,
          workspaceId: payload.input.workspaceId,
        })
      );
      return { resource: `skill-candidate:${payload.input.candidateId}` };
    }
    case 'catalog.mcp-create': {
      const checked = runSupplyCatalog('mcp-create-admit', () =>
        inspectMcpConfigCreate({
          baseCatalog: current,
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          mcpId: payload.input.mcpId,
          expectedRevision: current.revision,
        })
      );
      return { resource: `mcp:${payload.input.mcpId}` };
    }
    case 'catalog.mcp-select': {
      runSupplyCatalog('mcp-select-admit', () =>
        inspectMcpVersionSelect({
          baseCatalog: current,
          dataRoot,
          digest: payload.input.digest,
          entryId: payload.input.mcpId,
          expectedRevision: current.revision,
          expectedCurrentDigest: payload.input.expectedCurrentDigest,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
        })
      );
      return { resource: `mcp:${payload.input.mcpId}@${payload.input.digest}` };
    }
    case 'catalog.mcp-binding': {
      runSupplyCatalog('mcp-binding-admit', () => {
        const existingBinding = current.mcp.bindings.find(
          (item) => item.entryId === payload.input.mcpId
        );
        return inspectMcpBindingUpdate({
          baseCatalog: current,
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
          expectedRevision: current.revision,
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
        });
      });
      return { resource: `mcp:${payload.input.mcpId}` };
    }
    case 'catalog.plugin-import': {
      requireProducerUserId(payload.sender, 'plugin-import-producer');
      const checked = runSupplyCatalog('plugin-import-admit', () =>
        inspectWorkspacePluginImport({
          baseCatalog: current,
          dataRoot,
          expectedRevision: current.revision,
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
    case 'catalog.shared-mcp-set-disabled': {
      sharedMcpForMask(ctx, payload.input.mcpId);
      runSupplyCatalog('shared-mcp-set-disabled-admit', () =>
        inspectSharedMcpSetDisabled({
          baseCatalog: current,
          dataRoot,
          workspaceId: payload.input.workspaceId,
          expectedRevision: current.revision,
        })
      );
      return { resource: `catalog_mcp:${payload.input.mcpId}` };
    }
    case 'administration.connector-stage': {
      const checked = runSupplyCatalog('workspace-connector-stage-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
          kind: 'stage',
          declaration: payload.input.declaration,
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}@${checked.versionDigest}` };
    }
    case 'administration.connector-select': {
      runSupplyCatalog('workspace-connector-select-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
          kind: 'disable',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
    case 'administration.connector-remove': {
      runSupplyCatalog('workspace-connector-remove-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          dataRoot,
          owner: payload.input.catalogScope,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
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
  if (
    !tx ||
    !payload.reviewedPolicy ||
    payload.reviewedPolicy.revisionId !== readPolicyHeadIdInTx(tx, { kind: 'server' })
  )
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Supply',
      check: 'missing-policy-review',
      stage: 'handler',
    });
  return payload.reviewedPolicy.restrictions;
}

function serverSelectionGrantsCurrent(tx: StorageReadTx, selection: ConnectorSelection): boolean {
  const { owner, entryId, version, connection } = selection;
  if (owner.kind !== 'server') return false;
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

function inspectServerSupplyAdmission(
  ctx: StorageWriteContext,
  dataRoot: string,
  payload: ServerCommandAdmitPayload
): { readonly resource: string } {
  const owner = { kind: 'server' as const };
  const current = runSupplyCatalog(`${payload.commandName}-server-admit-read`, () =>
    readSupplyCatalogDocumentInTx(ctx.readTx, owner)
  );
  switch (payload.commandName) {
    case 'administration.connector-stage': {
      const checked = runSupplyCatalog('server-connector-stage-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          expectedProposalDigest: payload.input.expectedProposalDigest,
          proposedEndpoint: payload.input.proposedEndpoint,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
          kind: 'stage',
          declaration: payload.input.declaration,
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}@${checked.versionDigest}` };
    }
    case 'administration.connector-select': {
      runSupplyCatalog('server-connector-select-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          expectedProposalDigest: payload.input.expectedProposalDigest,
          confirmedVersionHeaders: payload.input.confirmedVersionHeaders,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
          kind: 'disable',
        })
      );
      return { resource: `catalog_connector:${payload.input.entryId}` };
    }
    case 'administration.connector-remove': {
      runSupplyCatalog('server-connector-remove-admit', () =>
        connectorCatalog.inspectConnectorPublish({
          baseCatalog: current,
          dataRoot,
          owner,
          entryId: payload.input.entryId,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          declaration: payload.input.declaration,
          displayName: payload.input.displayName,
          expectedRevision: current.revision,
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
          baseCatalog: current,
          dataRoot,
          digest: payload.input.digest,
          entryId: payload.input.mcpId,
          expectedRevision: current.revision,
          owner,
        })
      );
      return { resource: `catalog_mcp:${payload.input.mcpId}@${payload.input.digest}` };
    }
    case 'administration.server-mcp-update-binding': {
      runSupplyCatalog('server-mcp-update-binding-admit', () => {
        const existingBinding = current.mcp.bindings.find(
          (item) => item.entryId === payload.input.mcpId
        );
        return inspectMcpBindingUpdate({
          baseCatalog: current,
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
          expectedRevision: current.revision,
          owner,
        });
      });
      return { resource: `catalog_mcp:${payload.input.mcpId}` };
    }
    case 'administration.server-mcp-remove': {
      runSupplyCatalog('server-mcp-remove-admit', () =>
        inspectMcpRemove({
          baseCatalog: current,
          dataRoot,
          owner,
          mcpId: payload.input.mcpId,
          expectedRevision: current.revision,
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

function supplyRequestKey(
  commandName: string,
  requestId: string,
  owner: ResourceCatalogOwner,
  actor: ActorRef
): string {
  const scopePart =
    owner.kind === 'workspace' ? owner.workspaceId : `server:${actor.kind}:${actor.id}`;
  return `${commandName}:${requestId}:${scopePart}`;
}

function commitStandingSupplyPublicationInTx(
  ctx: StorageWriteContext,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly expectedReadSet: ConfigReadSet;
    readonly sender: SupplyCommandSender;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedInputHash: string;
    readonly nextCatalog: ResourceCatalogDocument;
    readonly resource: string;
    readonly summary: string;
    readonly auditLineage?: {
      readonly threadId: string;
      readonly turnId: string;
      readonly agentId: string | null;
    };
    readonly retainedSkillDigests?: readonly {
      readonly entryId: string;
      readonly digest: string;
    }[];
    readonly extraAuditEvents?: readonly {
      readonly action: string;
      readonly resource: string;
      readonly summary: string;
    }[];
  }
): {
  readonly catalog: ResourceCatalogDocument;
  readonly revision: number;
  readonly auditEventId: string;
} {
  const dataRoot = requireDataRoot(ctx);
  assertSupplyRootWriteAdmitted(
    ctx.readTx,
    dataRoot,
    `${input.commandName}-root-authority`,
    'handler'
  );
  const workspaceId = input.owner.kind === 'workspace' ? input.owner.workspaceId : null;
  const reviewed = supplyReadSetInTx(ctx, input.owner);
  const completion = prepareAuditEvent({
    ...supplyAuditFields(input.sender),
    ...(input.auditLineage ? input.auditLineage : {}),
    workspaceId,
    requestId: input.requestId,
    category: 'command',
    action: input.commandName,
    resource: input.resource,
    resourceRevision: input.nextCatalog.revision + 1,
    outcome: 'succeeded',
    summary: withSupplyInputMarker(input.summary, input.expectedInputHash),
    now: new Date(ctx.now),
  });
  const published = runSupplyCatalog(input.commandName, () =>
    publishSupplyCatalogDocumentInTx(ctx.tx, {
      owner: input.owner,
      document: input.nextCatalog,
      proposer: input.sender.actor,
      reason: input.commandName,
      decisionId: completion.id,
      auditEventId: completion.id,
      publishedAt: ctx.now,
      expectedReadSet: input.expectedReadSet,
      targetGeneration: reviewed.targetGeneration,
      resolvedDependencies: reviewed.dependencies,
      requestKey: supplyRequestKey(
        input.commandName,
        input.requestId,
        input.owner,
        input.sender.actor
      ),
      inputHash: input.expectedInputHash,
      ...(input.retainedSkillDigests === undefined
        ? {}
        : { retainedSkillDigests: input.retainedSkillDigests }),
    })
  );
  for (const extra of input.extraAuditEvents ?? []) {
    appendAuditEvent(
      ctx.tx,
      prepareAuditEvent({
        ...supplyAuditFields(input.sender),
        workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: extra.action,
        resource: extra.resource,
        resourceRevision: published.revision,
        outcome: 'succeeded',
        summary: extra.summary,
        now: new Date(ctx.now),
      })
    );
  }
  appendAuditEvent(ctx.tx, completion);
  return {
    catalog: published.catalog,
    revision: published.revision,
    auditEventId: completion.id,
  };
}

function verifySupplySqlReplay(
  tx: StorageReadTx,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly operationalOnly?: boolean;
    readonly expectedInputHash: string;
    readonly expectedResource?: string | undefined;
    readonly check: string;
  }
): {
  readonly audit: SupplyAuditRow;
  readonly successorId: string | null;
  readonly catalog: ResourceCatalogDocument;
  readonly revision: number;
} {
  const workspaceId = input.owner.kind === 'workspace' ? input.owner.workspaceId : null;
  const candidates = findSupplyAuditEvents(
    tx,
    workspaceId,
    input.requestId,
    input.commandName,
    workspaceId === null ? input.actor : undefined
  );
  if (candidates.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-completion-count`,
      stage: 'project',
    });
  }
  const audit = candidates[0]!;
  if (audit.outcome !== 'succeeded') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-completion-outcome`,
      stage: 'project',
    });
  }
  if (!supplyAuditActorMatches(audit.actorJson, input.actor)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-completion-actor`,
      stage: 'project',
    });
  }
  if (input.expectedResource !== undefined && audit.resource !== input.expectedResource) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-completion-resource`,
      stage: 'project',
    });
  }
  const { ordinal, successor } = reviewedSupplyHistoryInTx(tx, input.owner, input.expectedReadSet);
  if (
    audit.revision !== (input.operationalOnly ? ordinal : ordinal + 1) ||
    (!input.operationalOnly && successor?.auditEventId !== audit.auditEventId)
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-completion-revision`,
      stage: 'project',
    });
  }
  const recordedHash = readSupplyCompletionInputHash(audit, input.owner, input.check);
  if (recordedHash !== input.expectedInputHash) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-input-hash-mismatch`,
      stage: 'project',
    });
  }
  const catalog = runSupplyCatalog(`${input.check}-read`, () =>
    readSupplyCatalogDocumentInTx(tx, input.owner)
  );
  if (catalog.revision < audit.revision) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Supply',
      check: `${input.check}-catalog-revision-rolled-back`,
      stage: 'project',
    });
  }
  return { audit, catalog, revision: audit.revision, successorId: successor?.revisionId ?? null };
}

function projectSupplyRevisionAudit(
  tx: StorageReadTx,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly operationalOnly?: boolean;
    readonly expectedInputHash: string;
    readonly expectedResource: string;
    readonly check: string;
  }
): { readonly revision: number; readonly catalog: ResourceCatalogDocument } {
  const verified = verifySupplySqlReplay(tx, {
    owner: input.owner,
    actor: input.actor,
    requestId: input.requestId,
    commandName: input.commandName,
    expectedReadSet: input.expectedReadSet,
    operationalOnly: input.operationalOnly ?? false,
    expectedInputHash: input.expectedInputHash,
    expectedResource: input.expectedResource,
    check: input.check,
  });
  return { revision: verified.revision, catalog: verified.catalog };
}

function projectConnectorStageAudit(
  tx: StorageReadTx,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly expectedInputHash: string;
    readonly entryId: string;
    readonly check: string;
  }
): z.output<typeof ConnectorStageResultSchema> {
  const verified = verifySupplySqlReplay(tx, {
    owner: input.owner,
    actor: input.actor,
    requestId: input.requestId,
    commandName: 'administration.connector-stage',
    expectedReadSet: input.expectedReadSet,
    expectedInputHash: input.expectedInputHash,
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
  return {
    revision: verified.revision,
    readSet: { ...input.expectedReadSet, expectedRevision: verified.successorId },
    versionDigest: parsed.digest,
  };
}

function projectServerMcpEntryAudit(
  tx: StorageReadTx,
  input: {
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly expectedInputHash: string;
    readonly entryId: string;
    readonly check: string;
  }
): z.output<typeof ServerMcpEntryResultSchema> {
  const verified = verifySupplySqlReplay(tx, {
    owner: { kind: 'server' },
    actor: input.actor,
    requestId: input.requestId,
    commandName: input.commandName,
    expectedReadSet: input.expectedReadSet,
    expectedInputHash: input.expectedInputHash,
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
    readsCore: true,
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
    handler: (ctx: StorageReadContext, payload: CatalogReadPayload) => {
      if (payload.requireConfirmed !== false) {
        if (payload.confirmedTargetKeys !== undefined) {
          const entryIds = new Set<string>();
          for (const targetKey of payload.confirmedTargetKeys) {
            if (targetKey.startsWith('skill:')) {
              entryIds.add(targetKey.slice('skill:'.length));
            } else if (targetKey.startsWith('skill-candidate:')) {
              const candidate = readSkillCandidateInTx(
                ctx.tx,
                targetKey.slice('skill-candidate:'.length)
              );
              if (candidate) entryIds.add(candidate.entryId);
            }
          }
          if (entryIds.size > 0) {
            assertSkillPurgeConfirmedInTx(
              ctx.tx,
              payload.workspaceId,
              { kind: 'entries', entryIds },
              'load'
            );
          }
        } else if (payload.confirmedTargetKinds !== undefined) {
          if (payload.confirmedTargetKinds.includes('skill')) {
            assertSkillPurgeConfirmedInTx(
              ctx.tx,
              payload.workspaceId,
              { kind: 'all-skills' },
              'load'
            );
          }
        } else {
          assertSkillPurgeConfirmedInTx(
            ctx.tx,
            payload.workspaceId,
            { kind: 'all-skills' },
            'load'
          );
        }
      }
      return runSupplyCatalog('catalog-read', () =>
        readSupplyView(ctx, { kind: 'workspace', workspaceId: payload.workspaceId })
      );
    },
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
      assertSkillPurgeConfirmedInTx(
        ctx.tx,
        payload.workspaceId,
        { kind: 'entry', entryId: payload.entryId },
        'load'
      );
      return runSupplyCatalog(`skill-inspect-${payload.kind}`, () => {
        const owner = { kind: 'workspace' as const, workspaceId: payload.workspaceId };
        const catalog = readSupplyCatalogDocumentInTx(ctx.tx, owner);
        switch (payload.kind) {
          case 'worker':
            return {
              kind: 'worker' as const,
              skill: readWorkerSkill({ ...payload, catalog, dataRoot, missingAsIntegrity: true }),
            };
          case 'version':
            return {
              kind: 'version' as const,
              version: readWorkspaceSkillVersion({
                catalog,
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                digest: payload.digest,
                missingAsIntegrity: true,
              }),
            };
          case 'content':
            return {
              kind: 'content' as const,
              content: readWorkspaceSkillContent({
                catalog,
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                digest: payload.digest,
                missingAsIntegrity: true,
                path: payload.path,
              }),
            };
          case 'diff':
            return {
              kind: 'diff' as const,
              diff: diffWorkspaceSkillVersions({
                catalog,
                dataRoot,
                workspaceId: payload.workspaceId,
                entryId: payload.entryId,
                baseDigest: payload.baseDigest,
                candidateDigest: payload.candidateDigest,
                missingAsIntegrity: true,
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
    readsCore: true,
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
        const recordedHash = readSupplyCompletionInputHash(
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

      assertSupplyRootWriteAdmitted(ctx.readTx, dataRoot, 'command-admit-root-authority', 'admit');
      const ordinal = requireSupplyReview(
        ctx,
        owner,
        payload.commandName === 'catalog.skill-import'
          ? payload.publicInput.expectedReadSet
          : payload.input.expectedReadSet
      );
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
          resourceRevision: isOperationalOnlyWorkspaceAdmit(payload) ? ordinal : ordinal + 1,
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
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.publicInput.requestId,
          commandName: 'catalog.skill-import',
          expectedReadSet: payload.publicInput.expectedReadSet,
          expectedInputHash,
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
      assertSupplyRootWriteAdmitted(ctx.readTx, dataRoot, 'skill-import-root-authority', 'handler');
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: publicInput.workspaceId,
        requestId: publicInput.requestId,
        commandName: 'catalog.skill-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        publicInput.workspaceId,
        { kind: 'entry', entryId: payload.entryId },
        'handler'
      );
      const current = runSupplyCatalog('skill-import-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('skill-import', () =>
        importWorkspaceSkill({
          activate: publicInput.activate,
          baseCatalog: current,
          createdAt: ctx.now,
          dataRoot,
          displayName: publicInput.displayName,
          expectedRevision: current.revision,
          id: payload.entryId,
          persist: false,
          producer: { kind: 'user', id: producerUserId },
          uploadedSourceId: publicInput.requestId,
          ...(payload.sourceLocator === undefined ? {} : { sourceLocator: payload.sourceLocator }),
          ...(payload.sourceCommit === undefined ? {} : { sourceCommit: payload.sourceCommit }),
          ...(payload.sourceSubpath === undefined ? {} : { sourceSubpath: payload.sourceSubpath }),
          tree: normalizeTree(payload.tree!),
          workspaceId: publicInput.workspaceId,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: publicInput.requestId,
        commandName: 'catalog.skill-import',
        expectedReadSet: publicInput.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `skill:${result.version.entryId}@${result.version.digest}`,
        summary: 'Imported Skill version.',
        retainedSkillDigests: [{ entryId: result.version.entryId, digest: result.version.digest }],
      });
    },
  },

  skillSelect: {
    kind: 'write',
    op: 'supply.skill-select',
    families: ['workspace'],
    readsCore: true,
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-select',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}@${payload.input.digest}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        input.workspaceId,
        { kind: 'entry', entryId: input.skillId },
        'handler'
      );
      const current = runSupplyCatalog('skill-select-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const nextCatalog = runSupplyCatalog('skill-select', () =>
        selectWorkspaceSkillDefault({
          baseCatalog: current,
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: current.revision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          missingAsIntegrity: true,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.skill-select',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `skill:${input.skillId}@${input.digest}`,
        summary: 'Selected Skill default.',
      });
    },
  },

  skillPin: {
    kind: 'write',
    op: 'supply.skill-pin',
    families: ['workspace'],
    readsCore: true,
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-pin',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource,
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
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        input.workspaceId,
        { kind: 'entry', entryId: input.skillId },
        'handler'
      );
      const current = runSupplyCatalog('skill-pin-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const resource = `skill:${input.skillId}${input.digest ? `@${input.digest}` : ''}`;
      const nextCatalog = runSupplyCatalog('skill-pin', () =>
        setWorkspaceSkillPin({
          baseCatalog: current,
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: current.revision,
          expectedPinDigest: input.expectedPinDigest,
          missingAsIntegrity: true,
          persist: false,
          pinAuditRef: admissionAuditId,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.skill-pin',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource,
        summary: 'Updated Skill pin.',
      });
    },
  },

  skillRemove: {
    kind: 'write',
    op: 'supply.skill-remove',
    families: ['workspace'],
    readsCore: true,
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-remove',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        input.workspaceId,
        { kind: 'entry', entryId: input.skillId },
        'handler'
      );
      const current = runSupplyCatalog('skill-remove-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const nextCatalog = runSupplyCatalog('skill-remove', () =>
        removeWorkspaceSkill({
          baseCatalog: current,
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          expectedRevision: current.revision,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.skill-remove',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `skill:${input.skillId}`,
        summary: 'Removed Skill from active selection.',
      });
    },
  },

  skillPurge: {
    kind: 'write',
    op: 'supply.skill-purge',
    families: ['workspace'],
    readsCore: true,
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-purge',
          expectedReadSet: payload.input.expectedReadSet,
          operationalOnly: true,
          expectedInputHash,
          expectedResource: `skill:${payload.input.skillId}@${payload.input.digest}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-purge',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        input.workspaceId,
        {
          kind: 'entry',
          entryId: input.skillId,
          allowExactPendingDigest: input.digest,
          excludeRequestId: input.requestId,
        },
        'handler'
      );
      requireSupplyReview(ctx, owner, input.expectedReadSet);
      const current = runSupplyCatalog('skill-purge-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.readTx, {
        workspaceId: input.workspaceId,
        entryId: input.skillId,
        digest: input.digest,
      });
      runSupplyCatalog('skill-purge', () => {
        const eligibility = checkSkillPayloadPurgeEligibilityInTx(ctx.readTx, {
          scope: 'workspace',
          catalog: convertLegacyCatalogDocumentToSupplyV2(current),
          entryId: input.skillId,
          digest: input.digest,
        });
        if (!eligibility.eligible) {
          throw new CatalogRetentionError([eligibility.reason]);
        }
        verifySkillPurgeBytesInTx(ctx.readTx, {
          dataRoot,
          workspaceId: input.workspaceId,
          current,
          entryId: input.skillId,
          digest: input.digest,
          currentRequestId: input.requestId,
        });
        purgeWorkspaceSkillVersionSync({
          baseCatalog: current,
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: current.revision,
          persist: false,
          retainedReferences,
        });
      });
      // Operational-only purge: updates supply_payload_state without creating a new config_revisions row.
      const completion = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-purge',
        resource: `skill:${input.skillId}@${input.digest}`,
        resourceRevision: current.revision,
        outcome: 'succeeded',
        summary: withSupplyInputMarker('Purged Skill bytes.', expectedInputHash),
        now: new Date(ctx.now),
      });
      markSkillPayloadPurgedInTx(ctx.tx, {
        entryId: input.skillId,
        digest: input.digest,
        purgedAt: ctx.now,
        purgeAuditRef: completion.id,
      });
      appendAuditEvent(ctx.tx, completion);
    },
  },

  skillCandidateSubmit: {
    kind: 'write',
    op: 'supply.skill-candidate-submit',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-submit',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          check: 'skill-candidate-submit-project',
        });
        const candidateId = parseSkillCandidateSubmitResource(
          verified.audit.resource,
          payload.input.skillId
        );
        const candidate = candidateId
          ? verified.catalog.skills.candidates.find((item) => item.id === candidateId)
          : undefined;
        if (!candidateId || !candidate) {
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
      assertSupplyRootWriteAdmitted(
        ctx.readTx,
        dataRoot,
        'skill-candidate-submit-root-authority',
        'handler'
      );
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-submit',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      assertSkillPurgeConfirmedInTx(
        ctx.readTx,
        input.workspaceId,
        { kind: 'entry', entryId: input.skillId },
        'handler'
      );
      const current = runSupplyCatalog('skill-candidate-submit-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const candidateId = allocateEntityId('cand');
      const result = runSupplyCatalog('skill-candidate-submit', () =>
        submitWorkspaceSkillCandidate({
          baseCatalog: current,
          baseDigest: input.baseDigest,
          candidateId,
          createdAt: ctx.now,
          dataRoot,
          entryId: input.skillId,
          evidenceRefs: payload.evidenceRefs ?? [],
          expectedRevision: current.revision,
          persist: false,
          producer: payload.producer!,
          submitter: { kind: 'user', id: submitterUserId },
          summary: input.summary,
          tree: normalizeTree(payload.tree!),
          uploadedSourceId: payload.uploadedSourceId ?? null,
          workspaceId: input.workspaceId,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-submit',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `skill-candidate:${input.skillId}:${result.candidate.id}`,
        summary: 'Submitted Skill candidate.',
        ...(payload.auditLineage ? { auditLineage: payload.auditLineage } : {}),
        retainedSkillDigests: [
          { entryId: input.skillId, digest: result.candidate.candidateDigest },
        ],
      });
      proposeSkillCandidateInTx(ctx.tx, {
        id: result.candidate.id,
        entryId: result.candidate.entryId,
        producer: result.candidate.producer,
        submitter: result.candidate.submitter,
        summary: result.candidate.summary,
        createdAt: result.candidate.createdAt,
        baseDigest: result.candidate.baseDigest,
        candidateDigest: result.candidate.candidateDigest,
        evidenceRefs: result.candidate.evidenceRefs,
      });
    },
  },

  skillCandidateDecide: {
    kind: 'write',
    op: 'supply.skill-candidate-decide',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-decide',
          expectedReadSet: payload.input.expectedReadSet,
          operationalOnly: payload.input.decision !== 'promoted',
          expectedInputHash,
          expectedResource: `skill-candidate:${payload.input.candidateId}`,
          check: 'skill-candidate-decide-project',
        });
        const candidate = readSkillCandidateInTx(tx, payload.input.candidateId);
        if (!candidate) {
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
      assertSupplyRootWriteAdmitted(
        ctx.readTx,
        dataRoot,
        'skill-candidate-decide-root-authority',
        'handler'
      );
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-decide-human');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-decide',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targetCandidate = readSkillCandidateInTx(ctx.readTx, input.candidateId);
      if (targetCandidate) {
        assertSkillPurgeConfirmedInTx(
          ctx.readTx,
          input.workspaceId,
          { kind: 'entry', entryId: targetCandidate.entryId },
          'handler'
        );
      }
      if (input.decision !== 'promoted') requireSupplyReview(ctx, owner, input.expectedReadSet);
      const current = runSupplyCatalog('skill-candidate-decide-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const { candidate } = runSupplyCatalog('skill-candidate-decide-inspect', () =>
        inspectWorkspaceSkillCandidateDecision({
          actor: { kind: 'user', id: human.id },
          baseCatalog: current,
          candidateId: input.candidateId,
          configurationOwner: true,
          dataRoot,
          decision: input.decision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          expectedRevision: current.revision,
          missingAsIntegrity: true,
          workspaceId: input.workspaceId,
        })
      );
      if (input.decision === 'rejected') {
        // Operational-only rejection: updates skill_candidates without creating a new config_revisions row.
        const completion = prepareAuditEvent({
          ...supplyAuditFields(sender),
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: 'catalog.skill-candidate-decide',
          resource: `skill-candidate:${input.candidateId}`,
          resourceRevision: current.revision,
          outcome: 'succeeded',
          summary: withSupplyInputMarker(
            'Human Skill candidate decision: rejected.',
            expectedInputHash
          ),
          now: new Date(ctx.now),
        });
        runSupplyCatalog('skill-candidate-reject', () =>
          rejectSkillCandidateInTx(ctx.tx, {
            candidateId: input.candidateId,
            actor: { kind: 'user', id: human.id },
            hasConfigurationAuthority: true,
            decisionAuditRef: completion.id,
            decidedAt: ctx.now,
          })
        );
        appendAuditEvent(ctx.tx, completion);
        return;
      }
      // Atomic promotion: advances supply.catalog/default head AND marks skill_candidates promoted in ONE W tx.
      const reviewed = supplyReadSetInTx(ctx, owner);
      const headState = readSupplyCatalogHeadStateInTx(ctx.readTx, owner);
      if (!headState.revisionId) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'skill-candidate-promote-head-missing',
          stage: 'handler',
        });
      }
      const completion = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-candidate-decide',
        resource: `skill-candidate:${input.candidateId}`,
        resourceRevision: current.revision + 1,
        outcome: 'succeeded',
        summary: withSupplyInputMarker(
          'Human Skill candidate decision: promoted.',
          expectedInputHash
        ),
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-candidate-promote', () =>
        promoteSkillCandidateInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          candidateId: input.candidateId,
          expectedBaseDigest: candidate.baseDigest,
          candidatePayloadVerified: true,
          actor: sender.actor,
          hasConfigurationAuthority: true,
          decisionId: completion.id,
          decisionAuditRef: completion.id,
          publishedAt: ctx.now,
          expectedReadSet: input.expectedReadSet,
          targetGeneration: reviewed.targetGeneration,
          resolvedDependencies: reviewed.dependencies,
          requestKey: supplyRequestKey(
            'catalog.skill-candidate-decide',
            input.requestId,
            owner,
            sender.actor
          ),
        })
      );
      appendAuditEvent(ctx.tx, completion);
    },
  },

  skillCandidateWithdraw: {
    kind: 'write',
    op: 'supply.skill-candidate-withdraw',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.skill-candidate-withdraw',
          expectedReadSet: payload.input.expectedReadSet,
          operationalOnly: true,
          expectedInputHash,
          expectedResource: `skill-candidate:${payload.input.candidateId}`,
          check: 'skill-candidate-withdraw-project',
        });
        const candidate = readSkillCandidateInTx(tx, payload.input.candidateId);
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
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-withdraw-human');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(
        skillCandidateWithdrawSemanticInput(input, sender)
      );
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.skill-candidate-withdraw',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const targetCandidate = readSkillCandidateInTx(ctx.readTx, input.candidateId);
      if (targetCandidate) {
        assertSkillPurgeConfirmedInTx(
          ctx.readTx,
          input.workspaceId,
          { kind: 'entry', entryId: targetCandidate.entryId },
          'handler'
        );
      }
      requireSupplyReview(ctx, owner, input.expectedReadSet);
      const current = runSupplyCatalog('skill-candidate-withdraw-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      // Operational-only withdrawal: updates skill_candidates without creating a new config_revisions row.
      const completion = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-candidate-withdraw',
        resource: `skill-candidate:${input.candidateId}`,
        resourceRevision: current.revision,
        outcome: 'succeeded',
        summary: withSupplyInputMarker('Human Skill candidate withdrawal.', expectedInputHash),
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-candidate-withdraw', () =>
        withdrawSkillCandidateInTx(ctx.tx, {
          candidateId: input.candidateId,
          actor: { kind: 'user', id: human.id },
          hasWriteAuthority: true,
          isConfigurationOwner: input.configurationOwner,
          decisionAuditRef: completion.id,
          decidedAt: ctx.now,
        })
      );
      appendAuditEvent(ctx.tx, completion);
    },
  },

  mcpCreate: {
    kind: 'write',
    op: 'supply.mcp-create',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-create',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-create',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('mcp-create-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('catalog.mcp-create', () =>
        createMcpConfig({
          allowedTools: input.allowedTools,
          baseCatalog: current,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: current.revision,
          id: payload.entryId,
          persist: false,
          selectCurrent: true,
          owner,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.mcp-create',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `mcp:${result.version.entryId}@${result.version.digest}`,
        summary: 'Catalog mutation completed.',
      });
    },
  },

  mcpStageVersion: {
    kind: 'write',
    op: 'supply.mcp-stage-version',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-stage-version',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-stage-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('mcp-stage-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('catalog.mcp-stage-version', () => {
        if (!current.mcp.entries.some((entry) => entry.id === input.mcpId)) {
          throw new CatalogNotFoundError('MCP entry not found.');
        }
        return createMcpConfig({
          allowedTools: input.allowedTools,
          baseCatalog: current,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: current.revision,
          id: input.mcpId,
          persist: false,
          selectCurrent: false,
          owner,
        });
      });
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.mcp-stage-version',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `mcp:${result.version.entryId}@${result.version.digest}`,
        summary: 'Catalog mutation completed.',
      });
    },
  },

  mcpRemove: {
    kind: 'write',
    op: 'supply.mcp-remove',
    families: ['workspace'],
    readsCore: true,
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-remove',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('mcp-remove-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const nextCatalog = runSupplyCatalog('catalog.mcp-remove', () =>
        removeMcpEntry({
          baseCatalog: current,
          dataRoot,
          owner,
          mcpId: input.mcpId,
          expectedRevision: current.revision,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.mcp-remove',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `mcp:${input.mcpId}`,
        summary: 'Catalog mutation completed.',
      });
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-select',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}@${payload.input.digest}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('mcp-select-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const nextCatalog = runSupplyCatalog('catalog.mcp-select', () =>
        selectMcpVersion({
          baseCatalog: current,
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          dataRoot,
          digest: input.digest,
          entryId: input.mcpId,
          expectedRevision: current.revision,
          expectedCurrentDigest: input.expectedCurrentDigest,
          owner,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.mcp-select',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `mcp:${input.mcpId}@${input.digest}`,
        summary: 'Catalog mutation completed.',
      });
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.mcp-binding',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
          expectedResource: `mcp:${payload.input.mcpId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.mcp-binding',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const { nextCatalog, downgradedWriteTools } = runSupplyCatalog('catalog.mcp-binding', () => {
        const current = readSupplyCatalogDocumentInTx(ctx.readTx, owner);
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
          baseCatalog: current,
          binding: bindingInput,
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: current.revision,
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
        const updated = updateMcpBinding({
          baseCatalog: current,
          binding: bindingInput,
          dataRoot,
          entryId: input.mcpId,
          expectedRevision: current.revision,
          owner,
          persist: false,
        });
        return { nextCatalog: updated, downgradedWriteTools: inspected.downgradedWriteTools };
      });
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.mcp-binding',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `mcp:${input.mcpId}`,
        summary: 'Catalog mutation completed.',
        extraAuditEvents: downgradedWriteTools.map((toolName) => ({
          action: 'mcp.person-action.effect-changed',
          resource: `mcp:${input.mcpId}`,
          summary: `Person Action tool ${toolName} on Workspace MCP server ${input.mcpId} changed from write to read.`,
        })),
      });
    },
  },

  pluginImport: {
    kind: 'write',
    op: 'supply.plugin-import',
    families: ['workspace'],
    readsCore: true,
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
        const verified = verifySupplySqlReplay(tx, {
          owner,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.plugin-import',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash,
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
      assertSupplyRootWriteAdmitted(
        ctx.readTx,
        dataRoot,
        'plugin-import-root-authority',
        'handler'
      );
      const { input, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'plugin-import-producer');
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.plugin-import',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('plugin-import-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      runSupplyCatalog('catalog.plugin-import', () =>
        inspectWorkspacePluginImport({
          baseCatalog: current,
          dataRoot,
          expectedRevision: current.revision,
          install: input.install,
          ...(input.pluginId ? { pluginId: input.pluginId } : {}),
          ...(input.memberIds ? { memberIds: input.memberIds } : {}),
          ...(input.selectedPackageKeys ? { selectedPackageKeys: input.selectedPackageKeys } : {}),
          tree: normalizeTree(input.tree),
          workspaceId: input.workspaceId,
        })
      );
      const staging = createPrivateTreeSync(tmpdir(), 'openkit-plugin-upload-');
      try {
        const result = runSupplyCatalog('catalog.plugin-import', () => {
          materializeCatalogTree(staging, normalizeTree(input.tree), {
            maxBytes: 64 * 1024 * 1024,
            maxEntries: 4_096,
          });
          return importWorkspacePlugin({
            baseCatalog: current,
            createdAt: ctx.now,
            dataRoot,
            expectedRevision: current.revision,
            install: input.install,
            ...(input.pluginId ? { pluginId: input.pluginId } : {}),
            ...(input.memberIds ? { memberIds: input.memberIds } : {}),
            persist: false,
            producer: { kind: 'user', id: producerUserId },
            ...(input.selectedPackageKeys
              ? { selectedPackageKeys: input.selectedPackageKeys }
              : {}),
            treeRoot: staging,
            workspaceId: input.workspaceId,
          });
        });
        const retainedSkillDigests = result.version.members
          .filter((member) => member.kind === 'skill')
          .map((member) => ({ entryId: member.catalogId, digest: member.versionDigest }));
        commitStandingSupplyPublicationInTx(ctx, {
          owner,
          sender,
          requestId: input.requestId,
          commandName: 'catalog.plugin-import',
          expectedReadSet: input.expectedReadSet,
          expectedInputHash,
          nextCatalog: result.catalog,
          resource: `plugin:${result.version.entryId}@${result.version.digest}`,
          summary: 'Catalog mutation completed.',
          retainedSkillDigests,
        });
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
    handler: (ctx: StorageReadContext) =>
      runSupplyCatalog('server-catalog-read', () => readSupplyView(ctx, { kind: 'server' })),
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
      runSupplyCatalog('server-catalog-tool-reset-project', () =>
        projectSupplyToolResetInTx(ctx.tx, { kind: 'server' })
      ),
  },

  verifyPluginPackageDigest: {
    kind: 'read',
    op: 'supply.plugin-package.verify-digest',
    families: ['workspace'],
    readsCore: true,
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
        const recordedHash = readSupplyCompletionInputHash(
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

      assertSupplyRootWriteAdmitted(
        ctx.readTx,
        dataRoot,
        'server-command-admit-root-authority',
        'admit'
      );
      const ordinal = requireSupplyReview(ctx, owner, payload.input.expectedReadSet);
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
          resourceRevision: ordinal + 1,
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
    readsCore: true,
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
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          expectedReadSet: payload.input.expectedReadSet,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('workspace-connector-stage-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, input.catalogScope)
      );
      const result = runSupplyCatalog('workspace-connector-stage', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'stage',
          declaration: input.declaration,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner: input.catalogScope,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}@${result.versionDigest}`,
        summary: 'Connector command completed.',
      });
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
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
          check: 'workspace-connector-select-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('workspace-connector-select-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, input.catalogScope)
      );
      const result = runSupplyCatalog('workspace-connector-select', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          policyRestrictions: publicationRestrictions(ctx, payload, input.catalogScope),
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'select',
          versionDigest: input.versionDigest,
          connection: input.connection,
          authorize: () => payload.authorized,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner: input.catalogScope,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}@${input.versionDigest}`,
        summary: 'Connector command completed.',
      });
    },
  },

  workspaceConnectorDisable: {
    kind: 'write',
    op: 'supply.workspace-connector.disable',
    families: ['workspace'],
    readsCore: true,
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
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          check: 'workspace-connector-disable-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('workspace-connector-disable-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, input.catalogScope)
      );
      const result = runSupplyCatalog('workspace-connector-disable', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'disable',
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner: input.catalogScope,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}`,
        summary: 'Connector command completed.',
      });
    },
  },

  workspaceConnectorRemove: {
    kind: 'write',
    op: 'supply.workspace-connector.remove',
    families: ['workspace'],
    readsCore: true,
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
          owner: payload.input.catalogScope,
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
          check: 'workspace-connector-remove-project',
        });
        return { revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: WorkspaceConnectorSimplePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const expectedInputHash = sha256CanonicalJson(standardSemanticInput(input, sender));
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.catalogScope.workspaceId,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('workspace-connector-remove-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, input.catalogScope)
      );
      const result = runSupplyCatalog('workspace-connector-remove', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          dataRoot,
          owner: input.catalogScope,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'remove',
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner: input.catalogScope,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}`,
        summary: 'Connector command completed.',
      });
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          expectedReadSet: payload.input.expectedReadSet,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-connector-stage-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-connector-stage', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          expectedProposalDigest: input.expectedProposalDigest,
          proposedEndpoint: input.proposedEndpoint,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'stage',
          declaration: input.declaration,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-stage',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}@${result.versionDigest}`,
        summary: 'Connector command completed.',
      });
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-select',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}@${payload.input.versionDigest}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-connector-select-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-connector-select', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          expectedProposalDigest: input.expectedProposalDigest,
          confirmedVersionHeaders: input.confirmedVersionHeaders,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'select',
          versionDigest: input.versionDigest,
          connection: input.connection,
          authorize: (selection) =>
            payload.authorized && serverSelectionGrantsCurrent(ctx.readTx, selection),
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-select',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}@${input.versionDigest}`,
        summary: 'Connector command completed.',
      });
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-disable',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-connector-disable-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-connector-disable', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'disable',
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-disable',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}`,
        summary: 'Connector command completed.',
      });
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.connector-remove',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_connector:${payload.input.entryId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-connector-remove-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-connector-remove', () =>
        connectorCatalog.publishConnector({
          baseCatalog: current,
          dataRoot,
          owner,
          entryId: input.entryId,
          expectedRevision: current.revision,
          kind: 'remove',
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.connector-remove',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_connector:${input.entryId}`,
        summary: 'Connector command completed.',
      });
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
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-create',
          expectedReadSet: payload.input.expectedReadSet,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-create',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-mcp-create-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-mcp-create', () =>
        createMcpConfig({
          allowedTools: input.allowedTools,
          baseCatalog: current,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: current.revision,
          id: payload.entryId,
          owner,
          persist: false,
          selectCurrent: true,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-create',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `catalog_mcp:${result.version.entryId}@${result.version.digest}`,
        summary: 'Server MCP command completed.',
      });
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
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-stage-version',
          expectedReadSet: payload.input.expectedReadSet,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-stage-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-mcp-stage-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-mcp-stage', () => {
        if (!current.mcp.entries.some((item) => item.id === input.mcpId)) {
          throw new CatalogNotFoundError('Server MCP entry not found.');
        }
        return createMcpConfig({
          allowedTools: input.allowedTools,
          baseCatalog: current,
          createdAt: ctx.now,
          dataRoot,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: current.revision,
          id: input.mcpId,
          owner,
          persist: false,
          selectCurrent: false,
        });
      });
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-stage-version',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result.catalog,
        resource: `catalog_mcp:${result.version.entryId}@${result.version.digest}`,
        summary: 'Server MCP command completed.',
      });
    },
  },

  serverMcpSelectVersion: {
    kind: 'write',
    op: 'supply.server-mcp.select-version',
    families: ['core'],
    readsWorkspacesOf: (payload: ServerMcpSelectVersionPayload) =>
      [
        ...new Set((payload.reviewedPolicy?.restrictions ?? []).map((rule) => rule.workspaceId)),
      ].map((workspaceId) => ({ workspaceId })),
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-select-version',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}@${payload.input.digest}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-select-version',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-mcp-select-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const workspaceCatalogReader = (workspaceId: string) => {
        const wsTx = ctx.workspaceViews?.get(workspaceId);
        if (!wsTx) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'server-mcp-select-workspace-view',
            stage: 'handler',
          });
        }
        return readSupplyCatalogDocumentInTx(wsTx, { kind: 'workspace', workspaceId });
      };
      const result = runSupplyCatalog('server-mcp-select-version', () =>
        selectMcpVersion({
          baseCatalog: current,
          policyRestrictions: publicationRestrictions(ctx, payload, owner),
          workspaceCatalogReader,
          dataRoot,
          owner,
          entryId: input.mcpId,
          digest: input.digest,
          expectedRevision: current.revision,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-select-version',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_mcp:${input.mcpId}@${input.digest}`,
        summary: 'Server MCP command completed.',
      });
    },
  },

  serverMcpUpdateBinding: {
    kind: 'write',
    op: 'supply.server-mcp.update-binding',
    families: ['core'],
    readsWorkspacesOf: (payload: ServerMcpUpdateBindingPayload) =>
      [
        ...new Set((payload.reviewedPolicy?.restrictions ?? []).map((rule) => rule.workspaceId)),
      ].map((workspaceId) => ({ workspaceId })),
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-update-binding',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-update-binding',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const workspaceCatalogReader = (workspaceId: string) => {
        const wsTx = ctx.workspaceViews?.get(workspaceId);
        if (!wsTx) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'server-mcp-binding-workspace-view',
            stage: 'handler',
          });
        }
        return readSupplyCatalogDocumentInTx(wsTx, { kind: 'workspace', workspaceId });
      };
      const { nextCatalog, downgradedWriteTools } = runSupplyCatalog(
        'server-mcp-update-binding',
        () => {
          const current = readSupplyCatalogDocumentInTx(ctx.readTx, owner);
          const existingBinding = current.mcp.bindings.find((item) => item.entryId === input.mcpId);
          const bindingInput = {
            allowedTools: input.allowedTools,
            credentialBindings:
              input.credentialBindings ?? existingBinding?.credentialBindings ?? [],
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
            baseCatalog: current,
            binding: bindingInput,
            dataRoot,
            entryId: input.mcpId,
            expectedRevision: current.revision,
            owner,
          });
          const restrictions = publicationRestrictions(ctx, payload, owner);
          requireMcpRestrictions(
            dataRoot,
            owner,
            input.mcpId,
            existingBinding,
            inspected.nextBinding,
            restrictions,
            workspaceCatalogReader
          );
          const updated = updateMcpBinding({
            baseCatalog: current,
            dataRoot,
            owner,
            entryId: input.mcpId,
            expectedRevision: current.revision,
            persist: false,
            binding: bindingInput,
          });
          return { nextCatalog: updated, downgradedWriteTools: inspected.downgradedWriteTools };
        }
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-update-binding',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog,
        resource: `catalog_mcp:${input.mcpId}`,
        summary: 'Server MCP command completed.',
        extraAuditEvents: downgradedWriteTools.map((toolName) => ({
          action: 'mcp.person-action.effect-changed',
          resource: `catalog_mcp:${input.mcpId}`,
          summary: `Person Action tool ${toolName} on Server MCP server ${input.mcpId} changed from write to read.`,
        })),
      });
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
          owner: { kind: 'server' },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'administration.server-mcp-remove',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: null,
        actor: sender.actor,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-remove',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const current = runSupplyCatalog('server-mcp-remove-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const result = runSupplyCatalog('server-mcp-remove', () =>
        removeMcpEntry({
          baseCatalog: current,
          dataRoot,
          owner,
          mcpId: input.mcpId,
          expectedRevision: current.revision,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'administration.server-mcp-remove',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_mcp:${input.mcpId}`,
        summary: 'Server MCP command completed.',
      });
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
          owner: { kind: 'workspace', workspaceId: payload.input.workspaceId },
          actor: payload.sender.actor,
          requestId: payload.input.requestId,
          commandName: 'catalog.shared-mcp-set-disabled',
          expectedReadSet: payload.input.expectedReadSet,
          expectedInputHash: sha256CanonicalJson(
            standardSemanticInput(payload.input, payload.sender)
          ),
          expectedResource: `catalog_mcp:${payload.input.mcpId}`,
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
      requireCommittedSupplyAdmission(ctx.readTx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: 'catalog.shared-mcp-set-disabled',
        admissionAuditEventId: payload.admissionAuditEventId,
        expectedInputHash,
      });
      const restrictions = publicationRestrictions(ctx, payload, owner);
      const local = runSupplyCatalog('shared-mcp-set-disabled-read', () =>
        readSupplyCatalogDocumentInTx(ctx.readTx, owner)
      );
      const shared = sharedMcpForMask(ctx, input.mcpId);
      if (
        !input.disabled &&
        local.mcp.disabledServerIds.includes(input.mcpId) &&
        !local.mcp.entries.some((entry) => entry.id === input.mcpId) &&
        mcpRestrictionHold(
          { kind: 'server' },
          input.mcpId,
          null,
          shared.mcp.bindings.find((binding) => binding.entryId === input.mcpId),
          restrictions.filter((r) => r.workspaceId === input.workspaceId)
        ).held
      ) {
        throw new StorageOperationRefusalError('catalog_forbidden', {
          owner: 'Supply',
          check: 'shared-mcp-restriction',
          stage: 'handler',
        });
      }
      const result = runSupplyCatalog('shared-mcp-set-disabled', () =>
        setSharedMcpDisabled({
          baseCatalog: local,
          dataRoot,
          workspaceId: input.workspaceId,
          mcpId: input.mcpId,
          expectedRevision: local.revision,
          disabled: input.disabled,
          persist: false,
        })
      );
      commitStandingSupplyPublicationInTx(ctx, {
        owner,
        sender,
        requestId: input.requestId,
        commandName: 'catalog.shared-mcp-set-disabled',
        expectedReadSet: input.expectedReadSet,
        expectedInputHash,
        nextCatalog: result,
        resource: `catalog_mcp:${input.mcpId}`,
        summary: 'Server MCP command completed.',
      });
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
): Promise<ReviewedSupplyCatalog> {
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
): Promise<ReviewedSupplyCatalog> {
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
  readonly value: z.output<typeof ConnectorStageResultSchema>;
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
): Promise<ReviewedSupplyCatalog> {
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
