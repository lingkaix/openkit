import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationInput } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  CatalogProducerSchema,
  type ResourceCatalogDocument,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema';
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
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteOperationToken,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../storage/evidence-bundle-records.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  type CatalogTreeFile,
  createMcpConfig,
  decideWorkspaceSkillCandidate,
  importWorkspacePlugin,
  importWorkspaceSkill,
  loadWorkspaceResourceCatalog,
  McpBindingValidationError,
  materializeCatalogTree,
  purgeWorkspaceSkillVersionSync,
  removeMcpEntry,
  removeWorkspaceSkill,
  selectMcpVersion,
  selectWorkspaceSkillDefault,
  setWorkspaceSkillPin,
  skillIdFromDisplayName,
  submitWorkspaceSkillCandidate,
  updateMcpBinding,
} from './resource-catalog.js';
import { SkillSourceInputError } from './skill-source.js';

/** Authenticated command attribution crossing into the Supply storage worker. */
export interface SupplyCommandSender {
  readonly actor: ActorRef;
  readonly authentication?: AuditEvent['authentication'] | undefined;
}

const SupplySenderSchema = z.strictObject({
  actor: ActorRefSchema,
  authentication: AuditAuthenticationSchema.optional(),
});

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
  publicInput: SupplySkillImportPublicSchema,
  tree: treeSchema,
  sourceLocator: z.string().min(1).max(8192).optional(),
  sourceCommit: z.string().min(1).nullable().optional(),
  sourceSubpath: z.string().min(1).max(4096).nullable().optional(),
});

const SupplyCommandReceiptCheckSchema = z.strictObject({
  caller: z.unknown(),
  workspaceId: WorkspaceIdSchema,
  commandName: z.literal('catalog.skill-import'),
  requestId: RequestIdSchema,
  inputHash: z.string().min(1),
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
  input: SupplySkillCandidateSubmitInputSchema,
  tree: treeSchema,
  producer: CatalogProducerSchema,
  uploadedSourceId: z.string().min(1).nullable(),
  evidenceRefs: z.array(z.string().min(1)),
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

const SupplyMcpCreateInputSchema = z.strictObject({
  ...SupplyBaseCommandFields,
  stage: z.boolean(),
  mcpId: ResourceCatalogIdSchema.optional(),
  id: ResourceCatalogIdSchema.optional(),
  displayName: z.string().min(1),
  allowedTools: z.array(WorkspaceMcpToolNameSchema),
  declaration: z.strictObject({
    kind: z.literal('http'),
    endpoint: McpHttpEndpointSchema,
    headers: z.record(z.string(), z.string()).optional(),
  }),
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

const SkillImportResultSchema = z.strictObject({
  entryId: ResourceCatalogIdSchema,
  digest: digestSchema,
  revision: revisionSchema,
});

const SkillCommandResultSchema = z.strictObject({
  skillId: ResourceCatalogIdSchema,
  revision: revisionSchema,
});

const SkillCandidateSubmitResultSchema = z.strictObject({
  skillId: ResourceCatalogIdSchema,
  candidateId: ResourceCandidateIdSchema,
  revision: revisionSchema,
});

const SkillCandidateDecisionResultSchema = z.strictObject({
  candidateId: ResourceCandidateIdSchema,
  revision: revisionSchema,
});

const CommandReceiptCheckResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('miss') }),
  z.strictObject({
    status: z.literal('hit'),
    entryId: ResourceCatalogIdSchema,
    digest: digestSchema,
    revision: revisionSchema,
  }),
]);

const McpCreateResultSchema = z.strictObject({
  entryId: ResourceCatalogIdSchema,
  versionDigest: digestSchema,
  revision: revisionSchema,
  catalog: z.custom<ResourceCatalogDocument>(
    (value) => value !== null && typeof value === 'object'
  ),
});

const McpMutationResultSchema = z.strictObject({
  mcpId: ResourceCatalogIdSchema,
  revision: revisionSchema,
  catalog: z.custom<ResourceCatalogDocument>(
    (value) => value !== null && typeof value === 'object'
  ),
});

const PluginImportResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  entryId: ResourceCatalogIdSchema,
  versionDigest: digestSchema,
  revision: revisionSchema,
  diagnostics: z.array(
    z.strictObject({ packageKey: z.string().min(1), reason: z.string().min(1) })
  ),
  catalog: z.custom<ResourceCatalogDocument>(
    (value) => value !== null && typeof value === 'object'
  ),
});

type CommandReceiptCheckPayload = Omit<
  z.output<typeof SupplyCommandReceiptCheckSchema>,
  'caller'
> & {
  readonly caller: StorageCaller;
};

type SkillImportPayload = Omit<z.output<typeof SupplySkillImportPayloadSchema>, 'caller'> & {
  readonly caller: StorageCaller;
  readonly entryId: string;
};

type SupplyWritePayload<I> = {
  readonly caller: StorageCaller;
  readonly sender: SupplyCommandSender;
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
type McpRemovePayload = SupplyWritePayload<z.output<typeof SupplyMcpRemoveInputSchema>>;
type McpSelectPayload = SupplyWritePayload<z.output<typeof SupplyMcpSelectInputSchema>>;
type McpBindingPayload = SupplyWritePayload<z.output<typeof SupplyMcpBindingInputSchema>>;
type PluginImportPayload = SupplyWritePayload<z.output<typeof SupplyPluginImportInputSchema>>;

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

function findSupplyAuditEvent(
  tx: StorageReadTx,
  workspaceId: string,
  requestId: string,
  action: string
): { readonly resource: string | null; readonly revision: number | null } | undefined {
  return tx.get<{ readonly resource: string | null; readonly revision: number | null }>(
    `SELECT resource, resource_revision AS revision
     FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ?
     ORDER BY created_at DESC, audit_event_id DESC
     LIMIT 1`,
    workspaceId,
    requestId,
    action
  );
}

function parseSkillImportResource(
  resource: string | null,
  expectedEntryId: string
): { readonly entryId: string; readonly digest: string } | null {
  const prefix = `skill:${expectedEntryId}@`;
  if (!resource || !resource.startsWith(prefix)) return null;
  const digest = resource.slice(prefix.length);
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

function authorizeWorkspacePayload(
  ctx: StorageReadContext,
  payload: { readonly caller: StorageCaller; readonly workspaceId: string }
) {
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

/** Registered off-Main Workspace storage operations owned by Supply. */
export const supplyStorageOperations = defineOwnerStorageOperations('Supply', {
  commandReceiptCheck: {
    kind: 'read',
    op: 'supply.command-receipt.check',
    families: ['workspace'],
    validateInput: (value: unknown): CommandReceiptCheckPayload => {
      const parsed = SupplyCommandReceiptCheckSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Supply', check: 'receipt-check-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return {
        ...parsed.data,
        caller: parseStorageCaller(parsed.data.caller),
      };
    },
    bindSubject: (payload: CommandReceiptCheckPayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: CommandReceiptCheckPayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => CommandReceiptCheckResultSchema.parse(value),
    handler: (ctx: StorageReadContext, payload: CommandReceiptCheckPayload) => {
      const requestKey = storageIdempotencyKey(payload.commandName, payload.requestId, {
        workspaceId: payload.workspaceId,
      });
      const existing = ctx.tx.get<{
        readonly inputHash: string;
        readonly responseId: string;
        readonly expiresAt: string | null;
      }>(
        `SELECT input_hash AS inputHash, response_id AS responseId, expires_at AS expiresAt
         FROM idempotency_requests
         WHERE request_key = ?`,
        requestKey
      );
      if (!existing) return { status: 'miss' as const };
      if (existing.expiresAt !== null && Date.parse(existing.expiresAt) <= Date.now()) {
        return { status: 'miss' as const };
      }
      if (existing.inputHash !== payload.inputHash) {
        throw new StorageOperationRefusalError('idempotency_key_conflict', {
          owner: 'Supply',
          check: 'receipt-input-hash',
          stage: 'replay',
        });
      }
      const audit = findSupplyAuditEvent(
        ctx.tx,
        payload.workspaceId,
        payload.requestId,
        payload.commandName
      );
      const parsed = parseSkillImportResource(audit?.resource ?? null, existing.responseId);
      if (!audit || audit.revision === null || !parsed) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Supply',
          check: 'receipt-audit-missing',
          stage: 'replay',
        });
      }
      return {
        status: 'hit' as const,
        entryId: parsed.entryId,
        digest: parsed.digest,
        revision: audit.revision,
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.publicInput.workspaceId,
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
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.publicInput.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillImportPayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.publicInput.workspaceId,
            payload.publicInput.requestId,
            'catalog.skill-import'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-import-prior-audit',
            stage: 'load',
          });
        }
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillImportPayload) => payload.entryId,
      key: (result: z.output<typeof SkillImportResultSchema>) => result.entryId,
      project: (tx: StorageReadTx, payload: SkillImportPayload) => {
        const audit = findSupplyAuditEvent(
          tx,
          payload.publicInput.workspaceId,
          payload.publicInput.requestId,
          'catalog.skill-import'
        );
        const parsed = parseSkillImportResource(audit?.resource ?? null, payload.entryId);
        if (!audit || audit.revision !== payload.publicInput.expectedRevision + 1 || !parsed) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-import-project',
            stage: 'project',
          });
        }
        return {
          entryId: parsed.entryId,
          digest: parsed.digest,
          revision: audit.revision,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillImportPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { publicInput, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'skill-import-producer');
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
          tree: normalizeTree(payload.tree),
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
          summary: `Imported Skill ${result.version.entryId} at ${result.version.digest}.`,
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-select',
      keyFromInput: (payload: SkillSelectPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillSelectPayload) =>
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillSelectPayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-select'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-select-prior-audit',
            stage: 'load',
          });
        }
      },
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
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-select',
        resource: `skill:${input.skillId}@${input.digest}`,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: `Selected Skill default ${input.digest}.`,
        now: new Date(ctx.now),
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
      appendAuditEvent(ctx.tx, event);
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-pin',
      keyFromInput: (payload: SkillPinPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillPinPayload) =>
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillPinPayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-pin'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-pin-prior-audit',
            stage: 'load',
          });
        }
      },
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
      const resource = `skill:${input.skillId}${input.digest ? `@${input.digest}` : ''}`;
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-pin',
        resource,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: `Updated Skill pin to ${input.digest ?? 'none'}.`,
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-pin', () =>
        setWorkspaceSkillPin({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          expectedRevision: input.expectedRevision,
          expectedPinDigest: input.expectedPinDigest,
          pinAuditRef: event.id,
        })
      );
      appendAuditEvent(ctx.tx, event);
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-remove',
      keyFromInput: (payload: SkillRemovePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillRemovePayload) =>
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillRemovePayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-remove'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-remove-prior-audit',
            stage: 'load',
          });
        }
      },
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
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-remove',
        resource: `skill:${input.skillId}`,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: `Removed Skill ${input.skillId} from active selection.`,
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-remove', () =>
        removeWorkspaceSkill({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          expectedRevision: input.expectedRevision,
        })
      );
      appendAuditEvent(ctx.tx, event);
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => SkillCommandResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-purge',
      keyFromInput: (payload: SkillPurgePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_catalog',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillPurgePayload) =>
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillPurgePayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-purge'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-purge-prior-audit',
            stage: 'load',
          });
        }
      },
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
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-purge',
        resource: `skill:${input.skillId}@${input.digest}`,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: `Purged Skill bytes for ${input.skillId}@${input.digest}.`,
        now: new Date(ctx.now),
      });
      const retainedReferences = retainedWorkspaceSkillReferencesInTx(dataRoot, ctx.tx, {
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
          onAdmitted: () => {
            appendAuditEvent(ctx.tx, event);
          },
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => SkillCandidateSubmitResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-submit',
      keyFromInput: (payload: SkillCandidateSubmitPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_candidate',
        responseId: payload.input.skillId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateSubmitPayload) =>
        authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillCandidateSubmitPayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-candidate-submit'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-submit-prior-audit',
            stage: 'load',
          });
        }
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: SkillCandidateSubmitPayload) =>
        payload.input.skillId,
      key: (result: z.output<typeof SkillCandidateSubmitResultSchema>) => result.skillId,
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
        return {
          skillId: payload.input.skillId,
          candidateId,
          revision: audit.revision,
        };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateSubmitPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const submitterUserId = requireProducerUserId(sender, 'skill-candidate-submitter');
      const result = runSupplyCatalog('skill-candidate-submit', () =>
        submitWorkspaceSkillCandidate({
          baseDigest: input.baseDigest,
          createdAt: ctx.now,
          dataRoot,
          entryId: input.skillId,
          evidenceRefs: payload.evidenceRefs,
          expectedRevision: input.expectedRevision,
          producer: payload.producer,
          submitter: { kind: 'user', id: submitterUserId },
          summary: input.summary,
          tree: normalizeTree(payload.tree),
          uploadedSourceId: payload.uploadedSourceId,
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
          summary: `Submitted Skill candidate ${result.candidate.id} for ${input.skillId}.`,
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
      return authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      });
    },
    validateOutput: (value: unknown) => SkillCandidateDecisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-decide',
      keyFromInput: (payload: SkillCandidateDecidePayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: { input: payload.input, execution: executionIdentity(payload.sender) },
        responseKind: 'skill_candidate',
        responseId: payload.input.candidateId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateDecidePayload) => {
        requireHumanSender(payload.sender, 'skill-candidate-decide-human');
        return authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        });
      },
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillCandidateDecidePayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-candidate-decide'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-decide-prior-audit',
            stage: 'load',
          });
        }
      },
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
        return { candidateId: payload.input.candidateId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateDecidePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-decide-human');
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-candidate-decide',
        resource: `skill-candidate:${input.candidateId}`,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: `Human Skill candidate decision: ${input.decision}.`,
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-candidate-decide', () =>
        decideWorkspaceSkillCandidate({
          candidateId: input.candidateId,
          configurationOwner: true,
          dataRoot,
          decision: input.decision,
          decisionContext: {
            actor: { kind: 'user', id: human.id },
            auditRef: event.id,
            decidedAt: ctx.now,
          },
          expectedCurrentDigest: input.expectedCurrentDigest,
          expectedRevision: input.expectedRevision,
          workspaceId: input.workspaceId,
        })
      );
      appendAuditEvent(ctx.tx, event);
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
      return authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      });
    },
    validateOutput: (value: unknown) => SkillCandidateDecisionResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'catalog.skill-candidate-withdraw',
      keyFromInput: (payload: SkillCandidateWithdrawPayload) => ({
        requestId: payload.input.requestId,
        scope: { workspaceId: payload.input.workspaceId },
        semanticInput: {
          input: {
            workspaceId: payload.input.workspaceId,
            requestId: payload.input.requestId,
            expectedRevision: payload.input.expectedRevision,
            candidateId: payload.input.candidateId,
          },
          execution: executionIdentity(payload.sender),
        },
        responseKind: 'skill_candidate',
        responseId: payload.input.candidateId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SkillCandidateWithdrawPayload) => {
        requireHumanSender(payload.sender, 'skill-candidate-withdraw-human');
        return authorizeWorkspacePayload(ctx, {
          caller: payload.caller,
          workspaceId: payload.input.workspaceId,
        });
      },
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: SkillCandidateWithdrawPayload) => {
        if (
          findSupplyAuditEvent(
            tx,
            payload.input.workspaceId,
            payload.input.requestId,
            'catalog.skill-candidate-withdraw'
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Supply',
            check: 'skill-candidate-withdraw-prior-audit',
            stage: 'load',
          });
        }
      },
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
        return { candidateId: payload.input.candidateId, revision: audit.revision };
      },
    },
    handler: (ctx: StorageWriteContext, payload: SkillCandidateWithdrawPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const human = requireHumanSender(sender, 'skill-candidate-withdraw-human');
      const event = prepareAuditEvent({
        ...supplyAuditFields(sender),
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        category: 'command',
        action: 'catalog.skill-candidate-withdraw',
        resource: `skill-candidate:${input.candidateId}`,
        resourceRevision: input.expectedRevision + 1,
        outcome: 'succeeded',
        summary: 'Human Skill candidate withdrawal.',
        now: new Date(ctx.now),
      });
      runSupplyCatalog('skill-candidate-withdraw', () =>
        decideWorkspaceSkillCandidate({
          candidateId: input.candidateId,
          configurationOwner: input.configurationOwner,
          dataRoot,
          decision: 'withdrawn',
          decisionContext: {
            actor: { kind: 'user', id: human.id },
            auditRef: event.id,
            decidedAt: ctx.now,
          },
          expectedRevision: input.expectedRevision,
          workspaceId: input.workspaceId,
        })
      );
      appendAuditEvent(ctx.tx, event);
    },
  },

  mcpCreate: {
    kind: 'write',
    op: 'supply.mcp-create',
    families: ['workspace'],
    validateInput: (value: unknown): McpCreatePayload => {
      const base = parseSupplyWrite(SupplyMcpCreateInputSchema, value, 'mcp-create-input');
      if (base.input.stage && !base.input.mcpId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Supply',
          check: 'mcp-stage-id',
          stage: 'validate',
        });
      }
      const entryId = runSupplyCatalog('mcp-create-id', () =>
        ResourceCatalogIdSchema.parse(
          base.input.stage
            ? base.input.mcpId
            : (base.input.id ?? skillIdFromDisplayName(base.input.displayName))
        )
      );
      return { ...base, entryId };
    },
    bindSubject: (payload: McpCreatePayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: McpCreatePayload) =>
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => McpCreateResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpCreatePayload) => payload.entryId,
      key: (result: z.output<typeof McpCreateResultSchema>) => result.entryId,
    },
    handler: (ctx: StorageWriteContext, payload: McpCreatePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const action = input.stage ? 'catalog.mcp-stage-version' : 'catalog.mcp-create';
      const result = runSupplyCatalog(action, () => {
        if (
          input.stage &&
          !loadWorkspaceResourceCatalog(dataRoot, input.workspaceId).mcp.entries.some(
            (entry) => entry.id === payload.entryId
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
          id: payload.entryId,
          selectCurrent: !input.stage,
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
          action,
          resource: `mcp:${result.version.entryId}@${result.version.digest}`,
          resourceRevision: result.catalog.revision,
          outcome: 'succeeded',
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
      return {
        entryId: result.version.entryId,
        versionDigest: result.version.digest,
        revision: result.catalog.revision,
        catalog: result.catalog,
      };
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpRemovePayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
    },
    handler: (ctx: StorageWriteContext, payload: McpRemovePayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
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
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
      return { mcpId: input.mcpId, revision: catalog.revision, catalog };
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpSelectPayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
    },
    handler: (ctx: StorageWriteContext, payload: McpSelectPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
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
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
      return { mcpId: input.mcpId, revision: catalog.revision, catalog };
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
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => McpMutationResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: McpBindingPayload) => payload.input.mcpId,
      key: (result: z.output<typeof McpMutationResultSchema>) => result.mcpId,
    },
    handler: (ctx: StorageWriteContext, payload: McpBindingPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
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
          summary: 'Catalog mutation completed.',
          now: new Date(ctx.now),
        })
      );
      return { mcpId: input.mcpId, revision: catalog.revision, catalog };
    },
  },

  pluginImport: {
    kind: 'write',
    op: 'supply.plugin-import',
    families: ['workspace'],
    validateInput: (value: unknown): PluginImportPayload =>
      parseSupplyWrite(SupplyPluginImportInputSchema, value, 'plugin-import-input'),
    bindSubject: (payload: PluginImportPayload) => `workspace:${payload.input.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: PluginImportPayload) =>
      authorizeWorkspacePayload(ctx, {
        caller: payload.caller,
        workspaceId: payload.input.workspaceId,
      }),
    validateOutput: (value: unknown) => PluginImportResultSchema.parse(value),
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx: StorageReadContext, payload: PluginImportPayload) =>
        payload.input.workspaceId,
      key: (result: z.output<typeof PluginImportResultSchema>) => result.workspaceId,
    },
    handler: (ctx: StorageWriteContext, payload: PluginImportPayload) => {
      const dataRoot = requireDataRoot(ctx);
      const { input, sender } = payload;
      const producerUserId = requireProducerUserId(sender, 'plugin-import-producer');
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
            summary: 'Catalog mutation completed.',
            now: new Date(ctx.now),
          })
        );
        return {
          workspaceId: input.workspaceId,
          entryId: result.version.entryId,
          versionDigest: result.version.digest,
          revision: result.catalog.revision,
          diagnostics: result.diagnostics,
          catalog: result.catalog,
        };
      } finally {
        removePrivateTreeSync(staging);
      }
    },
  },
});

const ops = supplyStorageOperations.ops;

/** Checks for a live `catalog.skill-import` receipt before running remote ecosystem acquisition. */
export async function checkSkillImportReceiptOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly publicInput: OperationInput<'catalog.skill-import'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const inputHash = sha256CanonicalJson(
    buildSkillImportSemanticInput(input.publicInput, input.sender)
  );
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.commandReceiptCheck,
    {
      caller: input.caller,
      workspaceId: input.workspaceId,
      commandName: 'catalog.skill-import',
      requestId: input.publicInput.requestId,
      inputHash,
    },
    { signal: input.signal }
  );
}

/** Runs one Supply storage write and surfaces unknown commit outcomes if the catalog already moved. */
async function runSupplyWrite<TInput, TResult>(
  dataRoot: string,
  workspaceId: string,
  expectedRevision: number,
  op: StorageWriteOperationToken<string, 'Supply', 'workspace', TInput, TResult>,
  payload: unknown,
  signal?: AbortSignal
): Promise<{ readonly replayed: boolean; readonly value: TResult }> {
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'write',
    signal,
  });
  let revisionBefore: number | null = null;
  try {
    revisionBefore = loadWorkspaceResourceCatalog(dataRoot, workspaceId).revision;
  } catch {
    revisionBefore = null;
  }
  try {
    return await getCoreStorageClient(dataRoot).write(target, op, payload as TInput, { signal });
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'commit-unknown') {
      throw error;
    }
    if (error instanceof IdempotencyKeyConflictError || error instanceof OperationError) {
      throw error;
    }
    let currentRevision: number | null = null;
    try {
      currentRevision = loadWorkspaceResourceCatalog(dataRoot, workspaceId).revision;
    } catch {
      currentRevision = null;
    }
    // File publication and SQLite commit are separate durability boundaries. If the catalog moved
    // or can no longer be read after an unexpected failure, report unknown instead of retrying.
    if (
      currentRevision === null ||
      (revisionBefore !== null
        ? currentRevision !== revisionBefore
        : currentRevision !== expectedRevision)
    ) {
      throw new ControlStoreWorkerError(
        'commit-unknown',
        'unknown',
        undefined,
        undefined,
        undefined,
        { cause: error }
      );
    }
    throw error;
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
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.publicInput.workspaceId,
    input.publicInput.expectedRevision,
    ops.skillImport,
    {
      caller: input.caller,
      sender: input.sender,
      publicInput: input.publicInput,
      tree: input.tree,
      ...(input.sourceLocator === undefined ? {} : { sourceLocator: input.sourceLocator }),
      ...(input.sourceCommit === undefined ? {} : { sourceCommit: input.sourceCommit }),
      ...(input.sourceSubpath === undefined ? {} : { sourceSubpath: input.sourceSubpath }),
    },
    input.signal
  );
}

export async function selectSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-select'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillSelect,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function pinSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-pin'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillPin,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function removeSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-remove'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillRemove,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function purgeSkillOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-purge'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillPurge,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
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
    readonly signal?: AbortSignal | undefined;
  }
) {
  const { tree: inlineTree, ...rest } = input.command;
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillCandidateSubmit,
    {
      caller: input.caller,
      sender: input.sender,
      input: {
        ...rest,
        ...(inlineTree === undefined ? {} : { inlineTree }),
      },
      tree: input.tree,
      producer: input.producer,
      uploadedSourceId: input.uploadedSourceId,
      evidenceRefs: input.evidenceRefs,
      ...(input.auditLineage ? { auditLineage: input.auditLineage } : {}),
    },
    input.signal
  );
}

export async function decideSkillCandidateOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-decide'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillCandidateDecide,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function withdrawSkillCandidateOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.skill-candidate-withdraw'>;
    readonly configurationOwner: boolean;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.skillCandidateWithdraw,
    {
      caller: input.caller,
      sender: input.sender,
      input: { ...input.command, configurationOwner: input.configurationOwner },
    },
    input.signal
  );
}

export async function createMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command:
      | OperationInput<'catalog.mcp-create'>
      | OperationInput<'catalog.mcp-stage-version'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const stage = 'mcpId' in input.command;
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.mcpCreate,
    {
      caller: input.caller,
      sender: input.sender,
      input: { ...input.command, stage },
    },
    input.signal
  );
}

export async function removeMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-remove'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.mcpRemove,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function selectMcpOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-select'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.mcpSelect,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function updateMcpBindingOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.mcp-binding'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.mcpBinding,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}

export async function importPluginOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: SupplyCommandSender;
    readonly command: OperationInput<'catalog.plugin-import'>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  return runSupplyWrite(
    dataRoot,
    input.command.workspaceId,
    input.command.expectedRevision,
    ops.pluginImport,
    { caller: input.caller, sender: input.sender, input: input.command },
    input.signal
  );
}
