import {
  AccessTokenIdSchema,
  ArtifactIdSchema,
  ArtifactReviewIdSchema,
  AuthenticationSessionIdSchema,
  compareCodeUnits,
  InvitationIdSchema,
  KnowledgeReviewIdSchema,
  KnowledgeSourceIdSchema,
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  PresentationIdSchema,
  ResourceCandidateIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  WorkerStorageTargetIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';

export const CONNECTOR_COMMANDS = [
  'administration.connector-stage',
  'administration.connector-select',
  'administration.connector-disable',
  'administration.connector-remove',
] as const;

/** Stable command names tracked by the app-local idempotency ledger. */
export type CommandRequestName =
  | 'task.steer'
  | 'knowledge.tell'
  | 'knowledge.maintain'
  | 'knowledge.server.maintain'
  | 'knowledge.server.tell'
  | (typeof CONNECTOR_COMMANDS)[number]
  | 'administration.server-mcp-create'
  | 'administration.server-mcp-stage-version'
  | 'administration.server-mcp-select-version'
  | 'administration.server-mcp-update-binding'
  | 'administration.server-mcp-remove'
  | 'vault.server-mcp-secret-create'
  | 'vault.server-mcp-secret-rotate'
  | 'vault.server-mcp-secret-revoke'
  | 'vault.server-mcp-grant-create'
  | 'vault.server-mcp-grant-revoke'
  | 'vault.server-mcp-grant-narrow'
  | 'catalog.shared-mcp-set-disabled'
  | 'catalog.skill-import'
  | 'catalog.skill-select'
  | 'catalog.skill-pin'
  | 'catalog.skill-remove'
  | 'catalog.skill-purge'
  | 'catalog.skill-candidate-submit'
  | 'catalog.skill-candidate-decide'
  | 'catalog.skill-candidate-withdraw'
  | 'workspace.create'
  | 'workspace.update'
  | 'workspace.invitation.create'
  | 'workspace.invitation.accept'
  | 'workspace.invitation.decline'
  | 'workspace.invitation.revoke'
  | 'workspace.invitation.redeem'
  | 'workspace.member.remove'
  | 'workspace.leave'
  | 'workspace.ownership.transfer'
  | 'workspace.access.recover'
  | 'workspace.delete'
  | 'workspace.retire-quarantined'
  | 'user.disable'
  | 'knowledge.notebook.create'
  | 'knowledge.notebook.delete'
  | 'knowledge.package.import'
  | 'knowledge.notebook.update'
  | 'knowledge.notebook.restore'
  | 'knowledge.schema.apply'
  | 'knowledge.source.register'
  | 'thread.create'
  | 'thread.update'
  | 'thread.archive'
  | 'conversation.submit'
  | 'task.start'
  | 'turn.start'
  | 'turn.input.submit'
  | 'turn.interrupt'
  | 'approval.respond'
  | 'user_input.answer'
  | 'pending_request.withdraw'
  | 'workspace_sync.review.decide'
  | 'workspace_sync.recovery.decide'
  | 'knowledge.proposal.draft'
  | 'knowledge.proposal.decide'
  | 'knowledge.proposal.reverse'
  | 'goal.create'
  | 'goal.card.create'
  | 'goal.card.edit'
  | 'goal.card.cancel'
  | 'goal.plan.propose'
  | 'goal.cancel'
  | 'goal.completion.accept'
  | 'goal.plan.approve'
  | 'goal.intent.revise'
  | 'worker.recovery.retry'
  | 'worker_environment.purge'
  | 'worker_environment.prepare'
  | 'administration.configuration.apply'
  | 'worker_environment.activate'
  | 'artifact.import'
  | 'artifact.version-commit'
  | 'artifact.version-file-commit'
  | 'evaluation.candidate-set-create'
  | 'evaluation.candidate-set-select'
  | 'evaluation.judgement-add'
  | 'material.range-correct'
  | 'artifact.introduce'
  | 'artifact.submit'
  | 'artifact.review.decide'
  | 'artifact.review.select'
  | 'material.create'
  | 'material.save'
  | 'material.bind'
  | 'material.unbind'
  | 'material.exclude'
  | 'material.restore'
  | 'kernel.apps.create'
  | 'kernel.schema.update'
  | 'kernel.snapshots.rollback'
  | 'kernel.format.upgrade'
  | 'catalog.light-app-import'
  | 'catalog.light-app-history-import'
  | 'catalog.light-app-select'
  | 'catalog.light-app-pin'
  | 'kernel.apps.retire'
  | 'kernel.records.create'
  | 'kernel.records.update'
  | 'kernel.records.batch'
  | 'generative-ui.publish';

/** Resource kind returned by an idempotent command. */
export type CommandRequestResponseKind =
  | 'catalog_connector'
  | 'catalog_mcp'
  | 'vault_reference'
  | 'vault_grant'
  | 'light_app_definition'
  | 'light_app_catalog'
  | 'skill_version'
  | 'skill_catalog'
  | 'skill_candidate'
  | 'workspace'
  | 'workspace_invitation'
  | 'workspace_member'
  | 'workspace_recovery'
  | 'workspace_deletion'
  | 'user'
  | 'knowledge'
  | 'knowledge_notebook_revision'
  | 'knowledge_schema_report'
  | 'knowledge_source'
  | 'thread'
  | 'turn'
  | 'approval'
  | 'pending_request'
  | 'git_push_record'
  | 'artifact'
  | 'artifact_review'
  | 'evaluation_candidate_set'
  | 'evaluation_judgement'
  | 'workspace_sync_review'
  | 'knowledge_proposal'
  | 'knowledge_proposal_review'
  | 'goal'
  | 'goal_plan'
  | 'goal_review'
  | 'steering_terminal_outcome'
  | 'material'
  | 'material_revision'
  | 'thread_material_binding'
  | 'light_app'
  | 'light_app_record'
  | 'light_app_batch'
  | 'generative_presentation'
  | 'worker_environment';

/** Non-secret scope identifiers used to isolate idempotency keys. */
export type CommandRequestScope = Readonly<Record<string, string>>;

/** Bounded, non-authoritative metadata retained only by a `conversation.submit` receipt. */
export interface ConversationCommandReceiptMetadata {
  readonly targetRef: string;
  readonly logicalModelId: string | null;
  readonly receivingWorkspaceId: string;
  readonly receivingThreadId: string;
  readonly downstream:
    | { readonly kind: 'task'; readonly turnId: string }
    | { readonly kind: 'goal'; readonly goalId: string; readonly turnId: string }
    | null;
  readonly resultKind:
    | 'knowledge-answer'
    | 'provider-answer'
    | 'clarification'
    | 'task-handoff'
    | 'goal-handoff'
    | 'worker-turn'
    | 'goal-intent'
    | 'goal-steering'
    | 'refused';
  readonly status: 200 | 202;
}

/** Exact original authentication credential, never a replacement principal or secret. */
export const SchedulerCredentialRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('token'), id: AccessTokenIdSchema }).strict(),
  z.object({ kind: z.literal('session'), id: AuthenticationSessionIdSchema }).strict(),
]);

/** Exact recorded response core for one `worker_environment.purge` receipt replay (V7/V8). */
export const WorkerEnvironmentPurgeReceiptMetadataSchema = z
  .object({
    outcome: z.enum(['purged', 'retained', 'unknown']),
    state: z.enum(['purge-pending', 'purged', 'unknown']),
    revision: z.number().int().positive(),
    updatedAt: z.string().min(1),
  })
  .strict();

export type WorkerEnvironmentPurgeReceiptMetadata = z.infer<
  typeof WorkerEnvironmentPurgeReceiptMetadataSchema
>;

/** Resource pointer stored for replaying an idempotent command response. */
export interface CommandRequestResponse {
  kind: CommandRequestResponseKind;
  id: string;
  conversationMetadata?: ConversationCommandReceiptMetadata | undefined;
  credentialRef?: z.infer<typeof SchedulerCredentialRefSchema> | null | undefined;
  purgeResult?: WorkerEnvironmentPurgeReceiptMetadata | undefined;
}

/** Persisted idempotency ledger record. */
export interface CommandRequestRecord {
  key: string;
  command: CommandRequestName;
  requestId: string;
  scope: CommandRequestScope;
  inputHash: string;
  response: CommandRequestResponse;
  createdAt: string;
  expiresAt: string | null;
}

/** Exact physical owner selected by one command request scope. */
export type CommandRequestOwner =
  | { readonly scope: 'core' }
  | { readonly scope: 'user'; readonly userId: string }
  | { readonly scope: 'workspace'; readonly workspaceId: string }
  | { readonly scope: 'app'; readonly workspaceId: string; readonly appId: string };

/** Fixed v1 conversation metadata within the closed command-specific receipt families. */
const StoredConversationMetadataV1Schema = z
  .object({
    targetRef: z.string().min(1),
    logicalModelId: z.string().min(1).nullable(),
    receivingWorkspaceId: WorkspaceIdSchema,
    receivingThreadId: ThreadIdSchema,
    downstream: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('task'), turnId: TurnIdSchema }).strict(),
        z
          .object({
            kind: z.literal('goal'),
            goalId: z.string().min(1),
            turnId: TurnIdSchema,
          })
          .strict(),
      ])
      .nullable(),
    resultKind: z.enum([
      'knowledge-answer',
      'provider-answer',
      'clarification',
      'task-handoff',
      'goal-handoff',
      'worker-turn',
      'goal-intent',
      'goal-steering',
      'refused',
    ]),
    status: z.union([z.literal(200), z.literal(202)]),
  })
  .strict();

/** Retained descriptive metadata is normalized without relaxing current receipt emission. */
const StoredConversationMetadataV1ReaderSchema = StoredConversationMetadataV1Schema.extend({
  downstream: z
    .discriminatedUnion('kind', [
      StoredConversationMetadataV1Schema.shape.downstream.unwrap().options[0].strip(),
      StoredConversationMetadataV1Schema.shape.downstream.unwrap().options[1].strip(),
    ])
    .nullable(),
}).strip();

/** The response discriminator selects its declared entity owner; other owners keep opaque keys. */
const COMMAND_RESPONSE_ID_SCHEMAS: Record<CommandRequestResponseKind, z.ZodType<string> | null> = {
  workspace: WorkspaceIdSchema,
  workspace_invitation: InvitationIdSchema,
  workspace_member: null,
  workspace_recovery: WorkspaceIdSchema,
  workspace_deletion: null,
  user: UserIdSchema,
  knowledge: null,
  knowledge_notebook_revision: null,
  knowledge_schema_report: null,
  knowledge_source: KnowledgeSourceIdSchema,
  thread: ThreadIdSchema,
  turn: TurnIdSchema,
  approval: null,
  pending_request: null,
  git_push_record: null,
  artifact: ArtifactIdSchema,
  artifact_review: ArtifactReviewIdSchema,
  evaluation_candidate_set: null,
  evaluation_judgement: null,
  workspace_sync_review: null,
  knowledge_proposal: null,
  knowledge_proposal_review: KnowledgeReviewIdSchema,
  light_app_definition: null,
  light_app_catalog: WorkspaceIdSchema,
  skill_version: null,
  skill_catalog: WorkspaceIdSchema,
  skill_candidate: ResourceCandidateIdSchema,
  goal: null,
  goal_plan: null,
  goal_review: null,
  steering_terminal_outcome: null,
  material: MaterialIdSchema,
  material_revision: MaterialRevisionIdSchema,
  thread_material_binding: MaterialIdSchema,
  light_app: null,
  light_app_record: null,
  light_app_batch: null,
  generative_presentation: PresentationIdSchema,
  worker_environment: WorkerStorageTargetIdSchema,
  catalog_connector: null,
  catalog_mcp: null,
  vault_reference: VaultReferenceIdSchema,
  vault_grant: VaultGrantIdSchema,
};

/** Fixed retained scope payload; resolving the exact database owner remains a separate check. */
const StoredCommandScopeV1Schema = z.record(z.string(), z.string());

/** Parses the one retained command scope representation. */
export function parseStoredCommandScope(input: unknown): CommandRequestScope {
  return StoredCommandScopeV1Schema.parse(input);
}

/** Parses a retained scope with its command's closed event identity, when it has one. */
export function parseCommandScope(
  _command: CommandRequestName,
  input: unknown
): CommandRequestScope {
  return parseStoredCommandScope(input);
}

/** Selects one exact durable owner from a command request scope. */
export function commandRequestOwner(scope: CommandRequestScope): CommandRequestOwner {
  const coreId = scope.coreId;
  const userId = scope.userId;
  const workspaceId = scope.workspaceId;
  const appId = scope.appId;
  if (
    coreId === 'server' &&
    userId === undefined &&
    workspaceId === undefined &&
    appId === undefined
  )
    return { scope: 'core' };
  if (coreId === undefined && userId && workspaceId === undefined && appId === undefined)
    return { scope: 'user', userId };
  if (coreId === undefined && workspaceId && userId === undefined && appId)
    return { scope: 'app', workspaceId, appId };
  if (coreId === undefined && workspaceId && userId === undefined && appId === undefined)
    return { scope: 'workspace', workspaceId };
  throw new Error(
    'Command request scope must name exactly one Core, User, Workspace, or App owner.'
  );
}

/** Validates one kind-named response pointer and its closed command-specific metadata. */
export function normalizeCommandRequestResponse(
  command: CommandRequestName,
  response: CommandRequestResponse
): CommandRequestResponse {
  if (!Object.hasOwn(COMMAND_RESPONSE_ID_SCHEMAS, response.kind))
    throw new Error('Command receipt response kind is unsupported.');
  COMMAND_RESPONSE_ID_SCHEMAS[response.kind]?.parse(response.id);
  const { kind, id, ...fields } = response;
  if (!Object.keys(fields).length) return { kind, id };
  if (command === 'worker_environment.prepare' && kind !== 'artifact')
    throw new Error('Invalid preparation receipt pointer.');
  return { kind, id, ...commandMetadata(command, fields) };
}

/** Reads only the retained metadata core before exact response-pointer validation. */
export function readConversationMetadata(json: string): ConversationCommandReceiptMetadata {
  const result = StoredConversationMetadataV1ReaderSchema.safeParse(JSON.parse(json));
  if (!result.success) throw new Error('conversation.submit command receipt metadata is invalid.');
  return result.data;
}

/** Selects the closed metadata family from its retained command identity before pointer normalization. */
export function readCommandResponseMetadata(command: CommandRequestName, json: string) {
  return commandMetadata(command, json);
}

/** Only these commands have a closed extension. Conversation's stored shape predates the wrapper. */
function commandMetadata(
  command: CommandRequestName,
  input:
    | string
    | Pick<CommandRequestResponse, 'credentialRef' | 'conversationMetadata' | 'purgeResult'>
) {
  switch (command) {
    case 'conversation.submit': {
      if (typeof input === 'string')
        return { conversationMetadata: readConversationMetadata(input) };
      const parsed = z
        .strictObject({ conversationMetadata: StoredConversationMetadataV1Schema })
        .safeParse(input);
      if (!parsed.success)
        throw new Error('conversation.submit command receipt metadata is invalid.');
      return parsed.data;
    }
    case 'worker_environment.prepare':
      return z
        .strictObject({ credentialRef: SchedulerCredentialRefSchema.nullable() })
        .parse(typeof input === 'string' ? JSON.parse(input) : input);
    case 'worker_environment.purge':
      return z
        .strictObject({ purgeResult: WorkerEnvironmentPurgeReceiptMetadataSchema })
        .parse(typeof input === 'string' ? JSON.parse(input) : input);
    default:
      throw new Error('Unsupported command response metadata.');
  }
}

/** One serialization owner for current scoped writes and native command composition. */
export function commandRequestValues(record: CommandRequestRecord) {
  if (record.expiresAt === null) throw new Error('An ordinary command receipt has no expiry.');
  const scope = parseCommandScope(record.command, record.scope);
  const response = normalizeCommandRequestResponse(record.command, record.response);
  return {
    schema_version: writeRetainedV1({}).schemaVersion,
    request_key: record.key,
    command_name: record.command,
    request_id: record.requestId,
    scope_json: JSON.stringify(scope),
    input_hash: record.inputHash,
    response_kind: response.kind,
    response_id: response.id,
    response_json:
      response.credentialRef !== undefined
        ? JSON.stringify({ credentialRef: response.credentialRef })
        : response.purgeResult !== undefined
          ? JSON.stringify({ purgeResult: response.purgeResult })
          : response.conversationMetadata === undefined
            ? null
            : JSON.stringify(response.conversationMetadata),
    created_at: record.createdAt,
    expires_at: record.expiresAt,
  };
}

/** Raw SQLite row for one command idempotency request. */
export type CommandRequestRow = {
  readonly schemaVersion?: number;
  readonly key: string;
  readonly command: CommandRequestName;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: CommandRequestResponseKind;
  readonly responseId: string;
  readonly responseJson: string | null;
  readonly preparationOpen?: number;
  readonly createdAt: string;
  readonly expiresAt: string | null;
};

/** Structural scoped database handle for command idempotency requests. */
export type CommandRequestDbHandle =
  | { readonly scope: 'core'; readonly sqlite: Database.Database }
  | { readonly scope: 'user'; readonly userId: string; readonly sqlite: Database.Database }
  | {
      readonly scope: 'workspace';
      readonly workspaceId: string;
      readonly sqlite: Database.Database;
    }
  | {
      readonly scope: 'app';
      readonly workspaceId: string;
      readonly appId: string;
      readonly sqlite: Database.Database;
    };

/** Raw row shape stored in `idempotency_requests` for workspace-membership & admission owners. */
export interface StoredIdempotencyReceiptRow {
  readonly request_key: string;
  readonly command_name: string;
  readonly request_id: string;
  readonly scope_json: string;
  readonly input_hash: string;
  readonly response_kind: string;
  readonly response_id: string | null;
  readonly response_json: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

export function assertCommandRequestDbOwner(
  db: CommandRequestDbHandle,
  scope: CommandRequestScope
): void {
  const owner = commandRequestOwner(scope);
  if (db.scope === 'core' && owner.scope === 'core') return;
  if (db.scope === 'user' && owner.scope === 'user' && owner.userId === db.userId) return;
  if (
    db.scope === 'workspace' &&
    owner.scope === 'workspace' &&
    owner.workspaceId === db.workspaceId
  )
    return;
  if (
    db.scope === 'app' &&
    owner.scope === 'app' &&
    owner.workspaceId === db.workspaceId &&
    owner.appId === db.appId
  )
    return;
  throw new Error('Command request scope does not match its owning database.');
}

export function decodeCommandRequestPayloadV1(row: CommandRequestRow): CommandRequestRecord {
  const scope = parseCommandScope(row.command, JSON.parse(row.scopeJson));
  if (row.expiresAt === null) {
    throw new Error('An ordinary command receipt has no expiry.');
  }
  return {
    key: row.key,
    command: row.command,
    requestId: row.requestId,
    scope,
    inputHash: row.inputHash,
    response: normalizeCommandRequestResponse(row.command, {
      kind: row.responseKind,
      id: row.responseId,
      ...(row.responseJson === null
        ? {}
        : readCommandResponseMetadata(row.command, row.responseJson)),
    }),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export function mapCommandRequestRow(row: CommandRequestRow): CommandRequestRecord {
  return readRetainedV1(row, () => decodeCommandRequestPayloadV1(row));
}

const COMMAND_REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function commandRequestKey(
  command: CommandRequestName,
  requestId: string,
  scope: CommandRequestScope
): string {
  const scopeKey = Object.entries(scope)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return `${command}|${requestId}|${scopeKey}`;
}

export function commandRequestExpiresAt(createdAt: string): string {
  return new Date(new Date(createdAt).getTime() + COMMAND_REQUEST_RETENTION_MS).toISOString();
}

/** Native placement retained from reservation before a physical writer can receive material. */
export const VaultEpochPlacementSchema = z.strictObject({
  deploymentId: z.string().min(1).max(128),
  runtimeTargetId: z.string().min(1).max(512),
  physicalEpoch: z.string().min(1).max(512),
  generation: z.string().min(1).max(512),
});

export type VaultEpochPlacement = z.infer<typeof VaultEpochPlacementSchema>;

export const NanoHostEpochInvalidationSchema = z.strictObject({
  deploymentId: VaultEpochPlacementSchema.shape.deploymentId,
  sourceOwner: z.literal('nanohost'),
  verb: z.literal('fence-vault-epoch'),
  occurrenceKey: z.string().min(1).max(4096),
  requestId: z.uuid(),
  expectedGeneration: VaultEpochPlacementSchema.shape.generation,
  inputDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/),
  target: z.strictObject({
    runtimeTargetId: VaultEpochPlacementSchema.shape.runtimeTargetId,
    physicalEpoch: VaultEpochPlacementSchema.shape.physicalEpoch,
    holderReceiptIds: z.array(z.string().min(1).max(4096)).max(4096),
  }),
});
