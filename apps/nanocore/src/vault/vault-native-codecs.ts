import {
  AgentEnvironmentCredentialDeclarationSchema,
  AgentEnvironmentPackageSchema,
  ProviderSubscriptionAccountSlotIdSchema,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import {
  type ActorRef,
  ActorRefSchema,
  ExecutionAttemptIdSchema,
  isEntityId,
  KernelAuditEventSchema,
  NanoHostPhysicalEpochSchema,
  RequestIdSchema,
  readRetainedV1,
} from '@openkit/protocol';
import { VAULT_OPERATION_IDS } from '@openkit/protocol/operations';
import {
  InjectionVisibilitySchema,
  OpenKitAccessTokenScopeSchema,
  type VaultCredentialExposureClass,
  VaultCredentialExposureClassSchema,
} from '@openkit/protocol/retained';
import type { CoreDb } from '../storage/db.js';
import type {
  InjectionVisibility,
  VaultGrantLifetime,
  VaultGrantOwnerScope,
  VaultGrantStatus,
  VaultInjectionPlanStatus,
  VaultInjectionReceiptRevocationStatus,
  VaultReferenceOwnerScope,
  VaultReferenceStatus,
  VaultUseOutcome,
  VaultUseOwnerScope,
  VaultUseResolvingPath,
} from '../storage/schema/index.js';
import { type VaultHolderPlace, VaultHolderPlaceSchema } from './program-place.js';
import {
  type VaultOrigin,
  type VaultOwner,
  vaultOrigin,
  vaultRow,
  vaultRows,
} from './vault-homes.js';

/** Explicit metadata on one User-owned harness refresh family; no material or use authority. */
export interface HarnessLoginMetadata {
  /** Harness-own subscription provider; Gateway accounts retain their separate contract. */
  readonly provider: 'codex';
  /** Trusted provider-scoped non-secret equality identity, never a public account hint. */
  readonly accountId: string;
  /** Selection restriction only, independent of lifecycle status and material version. */
  readonly quarantined: boolean;
  /** Bounded native evidence; absent/null is unknown and never a grant. */
  readonly observations?: HarnessLoginObservations | null | undefined;
}

/** Canonical private quota facts, stamped by the existing native reference owner. */
export type HarnessLoginObservations = z.infer<typeof HarnessLoginObservationsSchema>;

/** Exclusive refresh-family writer; a record never authorizes material use by itself. */
export type VaultCredentialWriter = z.infer<typeof VaultCredentialWriterSchema>;

/** Writer implied by an absent retained value: Core, before any delegation generation. */
export const CORE_VAULT_CREDENTIAL_WRITER: VaultCredentialWriter = Object.freeze({
  generation: 0,
  mode: 'core',
  holder: null,
  state: 'active',
});

/** Supported Vault field types in this release (`A-VLT-32`). Unknown types stay readable but cannot be delivered. */
export const KNOWN_VAULT_FIELD_TYPES = [
  'text',
  'concealed',
  'url',
  'totp',
  'private-key',
  'file',
  'json',
] as const;

export type KnownVaultFieldType = (typeof KNOWN_VAULT_FIELD_TYPES)[number];

const KNOWN_FIELD_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_VAULT_FIELD_TYPES);

/** Maximum combined characters across all fields entered by a caller (before JSON/base64 encoding). */
export const MAX_VAULT_FIELDS_TOTAL_CHARS = 65_536;

/** Maximum number of fields on a single Vault item. */
export const MAX_VAULT_FIELDS_COUNT = 64;

/** One field declaration stored in `vault_references.fields_json`. Unknown `type` values stay readable. */
export const VaultFieldDeclarationSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    type: z.string().min(1).max(64),
  })
  .strict();

export type VaultFieldDeclaration = z.infer<typeof VaultFieldDeclarationSchema>;

/** Strict declaration list schema; enforces non-empty unique field IDs. */
export const VaultFieldDeclarationsSchema = z
  .array(VaultFieldDeclarationSchema)
  .min(1)
  .max(MAX_VAULT_FIELDS_COUNT)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < fields.length; i++) {
      const id = fields[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'id'],
          message: `Duplicate Vault field id "${id}".`,
        });
      }
      seen.add(id);
    }
  });

/** Default single-field declaration for legacy and single-value items. */
export const SINGLE_CONCEALED_VALUE_FIELDS: readonly VaultFieldDeclaration[] = Object.freeze([
  Object.freeze({ id: 'value', type: 'concealed' }),
]);

export function isKnownVaultFieldType(type: string): type is KnownVaultFieldType {
  return KNOWN_FIELD_TYPE_SET.has(type);
}

/** Parses `vault_references.fields_json`; preserves unknown field types on read. */
export function parseVaultFieldsDeclarationJson(raw: string): readonly VaultFieldDeclaration[] {
  return VaultFieldDeclarationsSchema.parse(JSON.parse(raw));
}

/** Validates declarations authored by a caller (all field types must be known in this release). */
export function validateAuthoredVaultFieldDeclarations(
  declarations: readonly VaultFieldDeclaration[]
): readonly VaultFieldDeclaration[] {
  const parsed = VaultFieldDeclarationsSchema.parse(declarations);
  for (const field of parsed) {
    if (!isKnownVaultFieldType(field.type)) {
      throw new Error(`Unsupported Vault field type "${field.type}" for field "${field.id}".`);
    }
  }
  return parsed;
}

/**
 * Resolves the target field declaration for a grant or delivery.
 * An omitted field is permitted only when the item has exactly one field (`A-VLT-32`).
 */
export function resolveVaultFieldDeclaration(
  declarations: readonly VaultFieldDeclaration[],
  fieldId?: string | null
): VaultFieldDeclaration {
  if (fieldId === undefined || fieldId === null) {
    if (declarations.length !== 1) {
      throw new Error('Multi-field Vault items require an explicit field identifier.');
    }
    return declarations[0]!;
  }
  const found = declarations.find((field) => field.id === fieldId);
  if (!found) {
    throw new Error(`Vault field "${fieldId}" does not exist on this item.`);
  }
  return found;
}

/** Durable non-secret vault reference record. */
export interface VaultReferenceRecord {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Scope that owns this vault reference metadata. */
  readonly ownerScope: VaultReferenceOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId: string | null;
  /** User id when ownerScope is user. */
  readonly userId: string | null;
  /** Non-secret display label. */
  readonly displayName: string;
  /** Non-secret secret kind. */
  readonly secretKind: string;
  /** Reference lifecycle status. */
  readonly status: VaultReferenceStatus;
  /** Current material version known to metadata. */
  readonly currentVersion: number;
  /** Immutable declared fields on this item (`fields_json`). */
  readonly fields?: readonly VaultFieldDeclaration[] | undefined;
  /** Whether Workers may hold this item's value (`workers_may_hold`). */
  readonly workersMayHold?: boolean | undefined;
  /** Whether people may reveal this item's value (`people_may_see`). */
  readonly peopleMaySee?: boolean | undefined;
  /** Allowed destination origins/hosts (`null` = not stated, `[]` = nowhere). */
  readonly destinations?: readonly string[] | null | undefined;
  /** Optional ISO expiry timestamp for this item (`expires_at`). */
  readonly expiresAt?: string | null | undefined;
  /** Actor who created this item (`created_by_json`; null for upgraded legacy items). */
  readonly createdBy?: ActorRef | null | undefined;
  /** ISO timestamp when this item ended (`ended_at`). */
  readonly endedAt?: string | null | undefined;
  /** Actor who ended this item (`ended_by_json`). */
  readonly endedBy?: ActorRef | null | undefined;
  /** Reason code why this item ended (`ended_reason`; unknown reasons read as ended). */
  readonly endedReason?: string | null | undefined;
  /** Explicit harness Login subtype; ordinary references omit it. */
  readonly login?: HarnessLoginMetadata | undefined;
  /** Retained refresh-family writer; absent means Core is the writer. */
  readonly credentialWriter?: VaultCredentialWriter | undefined;
  /** ISO timestamp for reference creation. */
  readonly createdAt: string;
  /** ISO timestamp for latest metadata update. */
  readonly updatedAt: string;
}

/** Raw SQLite row for one vault reference. */
export interface VaultReferenceRow {
  readonly reference_id: string;
  readonly owner_scope: VaultReferenceOwnerScope;
  readonly workspace_id: string | null;
  readonly user_id: string | null;
  readonly display_name: string;
  readonly secret_kind: string;
  readonly backend_locator: string | null;
  readonly status: VaultReferenceStatus;
  readonly current_version: number;
  readonly fields_json?: string | null;
  readonly workers_may_hold?: number | null;
  readonly people_may_see?: number | null;
  readonly destinations_json?: string | null;
  readonly expires_at?: string | null;
  readonly created_by_json?: string | null;
  readonly ended_at?: string | null;
  readonly ended_by_json?: string | null;
  readonly ended_reason?: string | null;
  readonly login_provider: string | null;
  readonly login_account_id: string | null;
  readonly login_quarantined: number | null;
  readonly login_observations_json: string | null;
  readonly credential_writer_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Returns the declared fields of a Vault reference (falling back to single concealed value). */
export function vaultReferenceFieldsOf(
  reference: Pick<VaultReferenceRecord, 'fields'>
): readonly VaultFieldDeclaration[] {
  return reference.fields ?? SINGLE_CONCEALED_VALUE_FIELDS;
}

/** Returns whether a Vault reference allows Workers to hold its value. */
export function vaultReferenceWorkersMayHold(
  reference: Pick<VaultReferenceRecord, 'ownerScope' | 'workersMayHold'>
): boolean {
  return reference.workersMayHold ?? reference.ownerScope === 'workspace';
}

/** Returns whether a Vault reference allows people to see its value. */
export function vaultReferencePeopleMaySee(
  reference: Pick<VaultReferenceRecord, 'peopleMaySee'>
): boolean {
  return reference.peopleMaySee ?? false;
}

/** Input used to create one non-secret vault reference. */
export interface CreateVaultReferenceInput {
  readonly sealed: StoredMaterial;
  readonly actor?: ActorRef | undefined;
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Scope that owns this reference. */
  readonly ownerScope: VaultReferenceOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId?: string | null;
  /** User id when ownerScope is user. */
  readonly userId?: string | null;
  /** Non-secret display label. */
  readonly displayName: string;
  /** Non-secret secret kind. */
  readonly secretKind: string;
  /** Immutable declared fields on this item; defaults to single concealed `value`. */
  readonly fields?: readonly VaultFieldDeclaration[] | undefined;
  /** Whether Workers may hold this item's value; defaults to true for workspace, false otherwise. */
  readonly workersMayHold?: boolean | undefined;
  /** Whether people may see this item's value; defaults to false. */
  readonly peopleMaySee?: boolean | undefined;
  /** Allowed destinations (`null`/omitted = not stated, `[]` = nowhere). */
  readonly destinations?: readonly string[] | null | undefined;
  /** Optional ISO expiry timestamp. */
  readonly expiresAt?: string | null | undefined;
  /** Trusted explicit User harness subtype; no public metadata setter initializes it. */
  readonly login?: HarnessLoginMetadata;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Result of idempotently creating one non-secret vault reference. */
export interface CreateVaultReferenceResult {
  /** True only when this call inserted the stored reference. */
  readonly inserted: boolean;
  /** Exact stored vault reference record. */
  readonly reference: VaultReferenceRecord;
}

/** Input used to advance one active vault reference's material version. */
export interface AdvanceActiveVaultReferenceVersionInput {
  readonly sealed: StoredMaterial;
  /** Reference whose material version should advance. */
  readonly referenceId: string;
  /** Exact stored or next material version reported by the backend. */
  readonly currentVersion: number;
  /** Writer generation read before the backend rotation; checked again by the native owner. */
  readonly expectedWriterGeneration: number;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Input used to revoke one vault reference and dependent grant state. */
export interface RevokeVaultReferenceInput {
  /** The account record still identifies its slot when the previous value cannot move. */
  readonly providerSubscriptionAccount?: StoredMaterial['providerSubscriptionAccount'];
  readonly actor?: ActorRef | undefined;
  /** Reference to revoke. */
  readonly referenceId: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Create a new item from an imported Workspace reference. */
export interface RebindWorkspaceVaultReferenceInput {
  readonly sourceReferenceId: string;
  readonly actor: ActorRef;
  readonly sealed: StoredMaterial;
  /** Workspace that owns the reference. */
  readonly workspaceId: string;
  /** Fresh ID used when sealing the value. */
  readonly referenceId: string;
  /** Current material version returned by the backend. */
  readonly currentVersion: number;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/**
 * Reads one vault reference by id.
 *
 * @param coreDb Open Core database handle.
 * @param referenceId Vault reference id.
 * @param only Restrict the read to a known owner. Without one, absence requires a complete search.
 * @returns Vault reference record, or null.
 */
export function getVaultReference(
  coreDb: CoreDb,
  referenceId: string,
  only?: VaultOwner
): VaultReferenceRecord | null {
  const row = only
    ? vaultRows(coreDb, referenceById, [referenceId], only)[0]
    : vaultRow(coreDb, referenceById, referenceId);
  return row ? mapVaultReferenceRow(row as unknown as VaultReferenceRow) : null;
}

/**
 * Validates owner-scope identity fields.
 *
 * @param input Vault reference creation input.
 * @throws Error when scope identity fields are inconsistent.
 */
export function assertVaultReferenceScope(
  input: Pick<
    CreateVaultReferenceInput,
    'ownerScope' | 'workspaceId' | 'userId' | 'referenceId' | 'login'
  >
): void {
  if (!isEntityId('vault', input.referenceId))
    throw new Error('Vault reference identity must use the canonical vault kind.');
  if (input.ownerScope === 'server' && (input.workspaceId || input.userId)) {
    throw new Error('Server-scoped vault references cannot include workspaceId or userId.');
  }

  if (input.ownerScope === 'workspace' && !input.workspaceId) {
    throw new Error('Workspace-scoped vault references require workspaceId.');
  }

  if (input.ownerScope === 'workspace' && input.userId) {
    throw new Error('Workspace-scoped vault references cannot include userId.');
  }

  if (input.ownerScope === 'user' && !input.userId) {
    throw new Error('User-scoped vault references require userId.');
  }

  if (input.ownerScope === 'user' && input.workspaceId) {
    throw new Error('User-scoped vault references cannot include workspaceId.');
  }
  if (input.login) {
    HarnessLoginMetadataSchema.parse(input.login);
    if (input.ownerScope !== 'user' || !isEntityId('usr', input.userId))
      throw new Error('Harness Logins require a canonical User-owned reference.');
  }
}

/**
 * Returns the common vault reference SELECT clause.
 *
 * @returns SQL SELECT fragment.
 */
export function vaultReferenceSelectSql(): string {
  return `SELECT
    reference_id,
    display_name,
    secret_kind,
    backend_locator,
    status,
    current_version,
    fields_json,
    workers_may_hold,
    people_may_see,
    destinations_json,
    expires_at,
    created_by_json,
    ended_at,
    ended_by_json,
    ended_reason,
    login_provider,
    login_account_id,
    login_quarantined,
    login_observations_json,
    credential_writer_json,
    created_at,
    updated_at
    FROM vault_references`;
}

/**
 * Maps one storage row into a vault reference record.
 *
 * @param row SQLite vault reference row.
 * @returns Vault reference record.
 */
export function mapVaultReferenceRow(row: VaultReferenceRow): VaultReferenceRecord {
  if (!isEntityId('vault', row.reference_id))
    throw new Error('Invalid canonical Vault reference identity.');
  const ordinary =
    row.login_provider === null && row.login_account_id === null && row.login_quarantined === null;
  if (ordinary && row.login_observations_json != null)
    throw new Error('Ordinary Vault references cannot carry Login observations.');
  if (!ordinary && row.login_quarantined !== 0 && row.login_quarantined !== 1)
    throw new Error('Invalid retained harness Login metadata.');
  const login = ordinary
    ? undefined
    : HarnessLoginMetadataSchema.parse({
        provider: row.login_provider,
        accountId: row.login_account_id,
        quarantined: row.login_quarantined === 1,
        ...(row.login_observations_json == null
          ? {}
          : {
              observations: readRetainedV1(JSON.parse(row.login_observations_json), (record) => {
                const { schemaVersion: _schemaVersion, ...observations } = record as Record<
                  string,
                  unknown
                >;
                return HarnessLoginObservationsSchema.parse(observations);
              }),
            }),
      });
  if (
    login &&
    (row.owner_scope !== 'user' || row.workspace_id !== null || !isEntityId('usr', row.user_id))
  )
    throw new Error('Harness Logins require a canonical User-owned reference.');
  const credentialWriter =
    row.credential_writer_json == null
      ? undefined
      : decodeVaultCredentialWriterJson(row.credential_writer_json);
  const fields =
    row.fields_json == null
      ? SINGLE_CONCEALED_VALUE_FIELDS
      : parseVaultFieldsDeclarationJson(row.fields_json);
  const workersMayHold =
    row.workers_may_hold == null ? row.owner_scope === 'workspace' : row.workers_may_hold === 1;
  const peopleMaySee = row.people_may_see === 1;
  const destinations =
    row.destinations_json == null
      ? null
      : z.array(z.string()).parse(JSON.parse(row.destinations_json));
  const createdBy =
    row.created_by_json == null ? null : ActorRefSchema.parse(JSON.parse(row.created_by_json));
  const endedBy =
    row.ended_by_json == null ? null : ActorRefSchema.parse(JSON.parse(row.ended_by_json));
  return {
    ...(login ? { login } : {}),
    ...(credentialWriter ? { credentialWriter } : {}),
    createdAt: row.created_at,
    createdBy,
    currentVersion: row.current_version,
    destinations,
    displayName: row.display_name,
    endedAt: row.ended_at ?? null,
    endedBy,
    endedReason: row.ended_reason ?? null,
    expiresAt: row.expires_at ?? null,
    fields,
    ownerScope: row.owner_scope,
    peopleMaySee,
    referenceId: row.reference_id,
    secretKind: row.secret_kind,
    status: row.status,
    updatedAt: row.updated_at,
    userId: row.user_id,
    workersMayHold,
    workspaceId: row.workspace_id,
  };
}

/**
 * Decodes one retained writer value. NULL is Core; a non-NULL value is strict schema version 1.
 *
 * @param value Raw `credential_writer_json` column value.
 * @returns Decoded writer, without the retained payload marker.
 * @throws TypeError for a missing or unsupported schemaVersion; Error for any other shape.
 */
export function decodeVaultCredentialWriterJson(value: string | null): VaultCredentialWriter {
  if (value === null) return CORE_VAULT_CREDENTIAL_WRITER;
  return readRetainedV1(JSON.parse(value), (record) => {
    const { schemaVersion: _schemaVersion, ...writer } = record as Record<string, unknown>;
    const parsed = VaultCredentialWriterSchema.safeParse(writer);
    if (!parsed.success) throw new Error('Invalid retained Vault credential writer.');
    return parsed.data;
  });
}

/**
 * Returns the effective writer of one reference's refresh family.
 *
 * @param reference Canonical Vault reference record.
 * @returns The retained writer, or Core when none is retained.
 */
export function vaultCredentialWriterOf(reference: VaultReferenceRecord): VaultCredentialWriter {
  return reference.credentialWriter ?? CORE_VAULT_CREDENTIAL_WRITER;
}

/** Durable non-secret vault grant record. */
export interface VaultGrantRecord {
  /** Stable vault grant id. */
  readonly grantId: string;
  /** Immutable issuance provenance; imported history never authorizes target effects. */
  readonly issuance: 'target' | 'imported-history';
  /** Vault reference authorized by this grant. */
  readonly vaultReferenceId: string;
  /** Scope that owns this grant metadata. */
  readonly ownerScope: VaultGrantOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId: string | null;
  /** User id when ownerScope is user. */
  readonly userId: string | null;
  /** Non-secret subject summary. */
  readonly subjectSummary: string | null;
  /** Target agent id when applicable. */
  readonly targetAgentId: string | null;
  /** Target launch ID when applicable. */
  readonly targetLaunchId: string | null;
  /** Target capability id when applicable. */
  readonly targetCapabilityId: string | null;
  /** Allowed non-secret injection path classes. */
  readonly allowedInjectionPaths: string[];
  /** Grant lifetime. */
  readonly lifetime: VaultGrantLifetime;
  /** Policy decision id that authorized the grant. */
  readonly policyDecisionId: string | null;
  /** Approval id when human approval authorized the grant. */
  readonly approvalId: string | null;
  /** Grant lifecycle status. */
  readonly status: VaultGrantStatus;
  /** ISO timestamp for grant creation. */
  readonly createdAt: string;
  /** ISO timestamp when the grant expires. */
  readonly expiresAt: string | null;
  /** Approved field ID on the referenced item (`null` allowed only for single-field items). */
  readonly field?: string | null | undefined;
  /** Approved exact destination origin or host:port (`A-VLT-33`). */
  readonly destination?: string | null | undefined;
  /** Exact connection ID bound to a `core-connection` grant; null for all other paths. */
  readonly connectionId?: string | null | undefined;
  /** Recorded item owner for a Workspace grant on a personal item. */
  readonly referenceUserId?: string;
  /** Bound User share ID on a Workspace grant targeting a User item. */
  readonly shareId?: string | null | undefined;
  /** ISO timestamp when this grant ended (`ended_at`). */
  readonly endedAt?: string | null | undefined;
  /** Actor who ended this grant (`ended_by_json`). */
  readonly endedBy?: ActorRef | null | undefined;
  /** Reason why this grant ended (`ended_reason`). */
  readonly endedReason?: string | null | undefined;
}

/** Raw SQLite row for one vault grant. */
export interface VaultGrantRow {
  readonly reference_scope: VaultReferenceOwnerScope | null;
  readonly reference_owner_id: string | null;
  readonly reference_generation: number | null;
  readonly schemaVersion: unknown;
  readonly grant_id: string;
  readonly issuance: 'target' | 'imported-history';
  readonly vault_reference_id: string;
  readonly owner_scope: VaultGrantOwnerScope;
  readonly workspace_id: string | null;
  readonly user_id: string | null;
  readonly subject_summary: string | null;
  readonly target_agent_id: string | null;
  readonly target_launch_id: string | null;
  readonly target_capability_id: string | null;
  readonly allowed_injection_paths: string;
  readonly lifetime: VaultGrantLifetime;
  readonly policy_decision_id: string | null;
  readonly approval_id: string | null;
  readonly status: VaultGrantStatus;
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly field?: string | null;
  readonly destination?: string | null;
  readonly connection_id?: string | null;
  readonly share_id?: string | null;
  readonly ended_at?: string | null;
  readonly ended_by_json?: string | null;
  readonly ended_reason?: string | null;
}

/** Input used to create one non-secret vault grant. */
export interface CreateVaultGrantInput {
  /** Stable vault grant id. */
  readonly grantId: string;
  /** Vault reference authorized by this grant. */
  readonly vaultReferenceId: string;
  /** Scope that owns this grant. */
  readonly ownerScope: VaultGrantOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId?: string | null;
  /** User id when ownerScope is user. */
  readonly userId?: string | null;
  /** Non-secret subject summary. */
  readonly subjectSummary?: string | null;
  /** Target agent id when applicable. */
  readonly targetAgentId?: string | null;
  /** Target launch ID when applicable. */
  readonly targetLaunchId?: string | null;
  /** Target capability id when applicable. */
  readonly targetCapabilityId?: string | null;
  /** Allowed non-secret injection path classes. */
  readonly allowedInjectionPaths: readonly string[];
  /** Grant lifetime. */
  readonly lifetime: VaultGrantLifetime;
  /** Policy decision id that authorized the grant. */
  readonly policyDecisionId?: string | null;
  /** Approval id when human approval authorized the grant. */
  readonly approvalId?: string | null;
  /** ISO timestamp when the grant expires. */
  readonly expiresAt?: string | null;
  /** Explicit approved field ID on the referenced item. */
  readonly field?: string | null;
  /** Approved exact destination origin or host:port (`A-VLT-33`). */
  readonly destination?: string | null;
  /** Exact connection ID for `core-connection` grants; must be omitted/null otherwise. */
  readonly connectionId?: string | null;
  /** Bound User share ID on Workspace grants targeting a User item. */
  readonly shareId?: string | null;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Input used to revoke one grant and dependent injection state. */
export interface RevokeVaultGrantInput {
  /** Grant to revoke. */
  readonly grantId: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Constraints that can only reduce an existing grant's authority. */
export interface NarrowVaultGrantConstraints {
  /** Exact Agent restriction, added only when previously unconstrained. */
  readonly targetAgentId?: string | undefined;
  /** Exact AgentSession restriction, added only when previously unconstrained. */
  readonly targetLaunchId?: string | undefined;
  /** Exact capability restriction, added only when previously unconstrained. */
  readonly targetCapabilityId?: string | undefined;
  /** Non-empty subset of the original visibility classes. */
  readonly allowedInjectionPaths?: readonly string[] | undefined;
  /** Canonical future timestamp no later than the original bound. */
  readonly expiresAt?: string | undefined;
}

/** A redacted grant-narrowing refusal that the public owner can classify. */
export class VaultGrantNarrowingError extends Error {
  /** Classifies invalid constraints separately from unavailable current authority. */
  constructor(
    readonly status: 400 | 409,
    options?: ErrorOptions
  ) {
    super(
      status === 400
        ? 'Grant constraints do not strictly reduce authority.'
        : 'Grant authority is not current.',
      options
    );
    this.name = 'VaultGrantNarrowingError';
  }
}

/**
 * Reads one vault grant by id.
 *
 * @param coreDb Open Core database handle.
 * @param grantId Vault grant id.
 * @returns Vault grant record, or null.
 */
export function getVaultGrant(coreDb: CoreDb, grantId: string): VaultGrantRecord | null {
  const row = vaultRow(coreDb, `${vaultGrantSelectSql()} WHERE grant_id = ?`, grantId);
  return row ? linkedVaultGrant(coreDb, row as unknown as VaultGrantRow) : null;
}

const referenceById = `${vaultReferenceSelectSql()} WHERE reference_id = ?`;
type ReferenceReader = {
  origin: VaultOrigin;
  read: (id: string) => Record<string, unknown> | undefined;
};

/** Never follow a reused reference id to a different owner or generation. */
function linkedVaultGrant(
  core: CoreDb,
  row: VaultGrantRow,
  selected?: Map<string, ReferenceReader>
): VaultGrantRecord {
  const grant = mapVaultGrantRow(row);
  if (grant.issuance === 'target') {
    const id = row.reference_owner_id;
    const scope = row.reference_scope;
    if (!id || !scope) throw new Error('Vault grant reference owner unavailable.');
    const reader = selected?.get(id);
    const direct =
      reader?.read(grant.vaultReferenceId) ??
      vaultRows(core, referenceById, [grant.vaultReferenceId], {
        ownerScope: scope,
        workspaceId: scope === 'workspace' ? id : null,
        userId: scope === 'user' ? id : null,
      })[0];
    // A miss on the recorded owner may diagnose a move, never authorize it.
    const ref = direct
      ? mapVaultReferenceRow(direct as unknown as VaultReferenceRow)
      : getVaultReference(core, grant.vaultReferenceId);
    if (!ref) throw new Error('Vault grant reference owner unavailable.');
    const origin = (direct && reader?.origin) || vaultOrigin(core, ref);
    if (
      origin.scope !== row.reference_scope ||
      origin.id !== row.reference_owner_id ||
      origin.generation !== row.reference_generation
    )
      throw new Error('Vault grant reference origin changed.');
  }
  return grant;
}

/**
 * Validates owner-scope identity fields.
 *
 * @param input Vault grant creation input.
 * @throws Error when scope identity fields are inconsistent.
 */
export function assertVaultGrantScope(input: CreateVaultGrantInput): void {
  if (input.ownerScope === 'server' && (input.workspaceId || input.userId)) {
    throw new Error('Server-scoped vault grants cannot include workspaceId or userId.');
  }

  if (input.ownerScope === 'workspace' && !input.workspaceId) {
    throw new Error('Workspace-scoped vault grants require workspaceId.');
  }

  if (input.ownerScope === 'workspace' && input.userId) {
    throw new Error('Workspace-scoped vault grants cannot include userId.');
  }

  if (input.ownerScope === 'user' && !input.userId) {
    throw new Error('User-scoped vault grants require userId.');
  }

  if (input.ownerScope === 'user' && input.workspaceId) {
    throw new Error('User-scoped vault grants cannot include workspaceId.');
  }
}

/**
 * Validates grant injection paths.
 *
 * @param allowedInjectionPaths Injection path classes.
 * @throws Error when no path class is allowed.
 */
export function assertAllowedInjectionPaths(allowedInjectionPaths: readonly string[]): void {
  if (allowedInjectionPaths.length === 0) {
    throw new Error('Vault grants require at least one allowed injection path.');
  }
}

/**
 * Returns the common vault grant SELECT clause.
 *
 * @returns SQL SELECT fragment.
 */
export function vaultGrantSelectSql(): string {
  return `SELECT schema_version AS schemaVersion,
    grant_id,
    issuance,
    vault_reference_id,
    reference_scope,
    reference_owner_id,
    reference_generation,
    subject_summary,
    target_agent_id,
    target_launch_id,
    target_capability_id,
    allowed_injection_paths,
    lifetime,
    policy_decision_id,
    approval_id,
    status,
    created_at,
    expires_at,
    field,
    destination,
    connection_id,
    ended_at,
    ended_by_json,
    ended_reason
    FROM vault_grants`;
}

/**
 * Maps one storage row into a vault grant record.
 *
 * @param row SQLite vault grant row.
 * @returns Vault grant record.
 */
export function mapVaultGrantRow(row: VaultGrantRow): VaultGrantRecord {
  readRetainedV1(row, () => undefined);
  if (!isEntityId('grant', row.grant_id) || !isEntityId('vault', row.vault_reference_id))
    throw new Error('Invalid canonical VaultGrant identity.');
  assertIssuance(row.issuance);
  const endedBy =
    row.ended_by_json == null ? null : ActorRefSchema.parse(JSON.parse(row.ended_by_json));
  return {
    issuance: row.issuance,
    allowedInjectionPaths: parseAllowedInjectionPathsV1(row.allowed_injection_paths),
    approvalId: row.approval_id,
    connectionId: row.connection_id ?? null,
    createdAt: row.created_at,
    destination: row.destination ?? null,
    endedAt: row.ended_at ?? null,
    endedBy,
    endedReason: row.ended_reason ?? null,
    expiresAt: row.expires_at,
    field: row.field ?? null,
    grantId: row.grant_id,
    lifetime: row.lifetime,
    ownerScope: row.owner_scope,
    policyDecisionId: row.policy_decision_id,
    ...(row.owner_scope === 'workspace' && row.reference_scope === 'user' && row.reference_owner_id
      ? { referenceUserId: row.reference_owner_id }
      : {}),
    shareId: row.share_id ?? null,
    status: row.status,
    subjectSummary: row.subject_summary,
    targetAgentId: row.target_agent_id,
    targetLaunchId: row.target_launch_id,
    targetCapabilityId: row.target_capability_id,
    userId: row.user_id,
    vaultReferenceId: row.vault_reference_id,
    workspaceId: row.workspace_id,
  };
}

/**
 * Parses the fixed v1 injection-path payload independently from current request schemas.
 *
 * @param value Stored JSON array.
 * @returns Injection path classes.
 * @throws Error when the stored value is invalid.
 */
export function parseAllowedInjectionPathsV1(value: string): string[] {
  const parsed = JSON.parse(value) as unknown;

  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string' || !entry)) {
    throw new Error('Invalid stored vault grant injection paths.');
  }

  return parsed;
}

/** Fails closed rather than assigning target authority to missing or unknown retained provenance. */
export function assertIssuance(value: unknown): asserts value is VaultGrantRecord['issuance'] {
  if (value !== 'target' && value !== 'imported-history')
    throw new Error('Invalid canonical VaultGrant issuance.');
}

/** Holder kinds recorded on a `vault_use_records` row; null when the value stayed in Core. */
export type VaultUseHolderKind = 'worker' | 'program' | 'unknown';

/** Durable non-secret vault use record. */
export interface VaultUseRecord {
  /** Stable vault use id. */
  readonly useId: string;
  /** Scope that owns this use record. */
  readonly ownerScope: VaultUseOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId: string | null;
  /** User id when ownerScope is user (populated by User-DB reads). */
  readonly userId?: string | null | undefined;
  /** Vault reference used or attempted. */
  readonly vaultReferenceId: string;
  /** Secret material version resolved when known. */
  readonly materialVersion: number | null;
  /** Path that triggered resolution. */
  readonly resolvingPath: VaultUseResolvingPath;
  /** Vault grant id when grant-based. */
  readonly grantId: string | null;
  /** Injection plan id when plan-based (historical; retired in v0.2.0). */
  readonly planId: string | null;
  /** Injection receipt id when receipt-linked (historical; retired in v0.2.0). */
  readonly receiptId: string | null;
  /** launch ID when available. */
  readonly launchId: string | null;
  /** Capability call id when available. */
  readonly capabilityCallId: string | null;
  /** Resolution outcome. */
  readonly outcome: VaultUseOutcome;
  /** Failure code for failed or denied use. */
  readonly failureCode: string | null;
  /** Linked audit event id when available. */
  readonly auditEventId: string | null;
  /** ISO timestamp when use was attempted. */
  readonly usedAt: string;
  /** ISO timestamp when emergency withdrawal requested stopping this holder; preserved after end. */
  readonly stopRequestedAt: string | null;
  /** Consuming Workspace id when a Server or User item was used in a Workspace. */
  readonly consumerWorkspaceId?: string | null | undefined;
  /** User share id when a User item was consumed through a share. */
  readonly shareId?: string | null | undefined;
  /** Item field id resolved by this use. */
  readonly field?: string | null | undefined;
  /** Injection path used for delivery. */
  readonly injectionPath?: string | null | undefined;
  /** Intended non-secret target (file path, env var, origin, host, or capability). */
  readonly target?: string | null | undefined;
  /** Connection id when `injectionPath` is `core-connection`. */
  readonly connectionId?: string | null | undefined;
  /** Holder kind when a value left Core; null when it stayed in Core. */
  readonly holderKind?: VaultUseHolderKind | null | undefined;
  /** Holder identifier (attempt/launch id for worker, session id for program). */
  readonly holderId?: string | null | undefined;
  /** Private place facts for matching end proofs; never exposed in public list APIs. */
  readonly holderPlace?: VaultHolderPlace | null | undefined;
  /** ISO timestamp when arrival to the holder was proved. */
  readonly deliveredAt?: string | null | undefined;
  /** Structured arrival proof (for example Host file delivery proof). */
  readonly deliveryProof?: Readonly<Record<string, unknown>> | null | undefined;
  /** Earliest known expiry time for the handed-out value. */
  readonly valueExpiresAt?: string | null | undefined;
  /** ISO timestamp when the holder's end was proved or declared. */
  readonly holderEndedAt?: string | null | undefined;
  /** Encoded end proof (`release`, `later-epoch`, `exit`, `place`, `not-followed`, or declared JSON). */
  readonly holderEndProof?: string | null | undefined;
}

/** Raw SQLite row for one vault use. */
export interface VaultUseRow {
  readonly use_id: string;
  readonly owner_scope: VaultUseOwnerScope;
  readonly workspace_id: string | null;
  readonly vault_reference_id: string;
  readonly material_version: number | null;
  readonly resolving_path: VaultUseResolvingPath;
  readonly grant_id: string | null;
  readonly plan_id?: string | null;
  readonly receipt_id?: string | null;
  readonly launch_id: string | null;
  readonly capability_call_id: string | null;
  readonly outcome: VaultUseOutcome;
  readonly failure_code: string | null;
  readonly audit_event_id: string | null;
  readonly used_at: string;
  readonly stop_requested_at?: string | null;
  readonly consumer_workspace_id?: string | null;
  readonly share_id?: string | null;
  readonly field?: string | null;
  readonly injection_path?: string | null;
  readonly target?: string | null;
  readonly connection_id?: string | null;
  readonly holder_kind?: VaultUseHolderKind | null;
  readonly holder_id?: string | null;
  readonly holder_place_json?: string | null;
  readonly delivered_at?: string | null;
  readonly delivery_proof_json?: string | null;
  readonly value_expires_at?: string | null;
  readonly holder_ended_at?: string | null;
  readonly holder_end_proof?: string | null;
}

/** Input used to create one non-secret vault use record. */
export interface CreateVaultUseRecordInput {
  /** Stable vault use id. */
  readonly useId: string;
  /** Scope that owns this use record. */
  readonly ownerScope: VaultUseOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId?: string | null;
  /** Vault reference used or attempted. */
  readonly vaultReferenceId: string;
  /** Secret material version resolved when known. */
  readonly materialVersion?: number | null;
  /** Path that triggered resolution. */
  readonly resolvingPath: VaultUseResolvingPath;
  /** Vault grant id when grant-based. */
  readonly grantId?: string | null;
  /** Injection plan id when plan-based. */
  readonly planId?: string | null;
  /** Injection receipt id when receipt-linked. */
  readonly receiptId?: string | null;
  /** launch ID when available. */
  readonly launchId?: string | null;
  /** Capability call id when available. */
  readonly capabilityCallId?: string | null;
  /** Resolution outcome. */
  readonly outcome: VaultUseOutcome;
  /** Failure code for failed or denied use. */
  readonly failureCode?: string | null;
  /** Linked audit event id when available. */
  readonly auditEventId?: string | null;
  /** ISO timestamp when use was attempted. */
  readonly usedAt: string;
  /** ISO timestamp when emergency withdrawal requested stopping this holder; null when none is open. */
  readonly stopRequestedAt?: string | null;
  readonly consumerWorkspaceId?: string | null;
  readonly shareId?: string | null;
  readonly field?: string | null;
  readonly injectionPath?: string | null;
  readonly target?: string | null;
  readonly connectionId?: string | null;
  readonly holderKind?: VaultUseHolderKind | null;
  readonly holderId?: string | null;
  readonly holderPlace?: VaultHolderPlace | null;
  readonly deliveredAt?: string | null;
  readonly deliveryProof?: Readonly<Record<string, unknown>> | null;
  readonly valueExpiresAt?: string | null;
  readonly holderEndedAt?: string | null;
  readonly holderEndProof?: string | null;
}

/**
 * Validates vault use resolution fields.
 *
 * @param input Vault use creation input.
 * @throws Error when resolution fields are inconsistent.
 */
export function assertVaultUseResolution(input: CreateVaultUseRecordInput): void {
  if (input.outcome === 'succeeded' && input.materialVersion == null) {
    throw new Error('Successful vault use records require materialVersion.');
  }

  if (input.outcome !== 'succeeded' && !input.failureCode) {
    throw new Error('Failed or denied vault use records require failureCode.');
  }

  if (input.resolvingPath === 'grant' && !input.grantId) {
    throw new Error('Grant-based vault use records require grantId.');
  }

  if (input.resolvingPath === 'plan' && !input.planId) {
    throw new Error('Plan-based vault use records require planId.');
  }
}

/**
 * Returns the common vault use SELECT clause.
 *
 * @returns SQL SELECT fragment.
 */
export function vaultUseSelectSql(): string {
  return `SELECT
    use_id,
    owner_scope,
    workspace_id,
    vault_reference_id,
    material_version,
    resolving_path,
    grant_id,
    plan_id,
    receipt_id,
    launch_id,
    capability_call_id,
    outcome,
    failure_code,
    audit_event_id,
    used_at,
    stop_requested_at,
    consumer_workspace_id,
    share_id,
    field,
    injection_path,
    target,
    connection_id,
    holder_kind,
    holder_id,
    holder_place_json,
    delivered_at,
    delivery_proof_json,
    value_expires_at,
    holder_ended_at,
    holder_end_proof
    FROM vault_use_records`;
}

/**
 * Maps one storage row into a vault use record.
 *
 * @param row SQLite vault use row.
 * @returns Vault use record.
 */
export function mapVaultUseRow(row: VaultUseRow): VaultUseRecord {
  const holderPlace =
    row.holder_place_json == null
      ? null
      : VaultHolderPlaceSchema.parse(JSON.parse(row.holder_place_json));
  const deliveryProof =
    row.delivery_proof_json == null
      ? null
      : z.record(z.string(), z.unknown()).parse(JSON.parse(row.delivery_proof_json));
  const record: VaultUseRecord = {
    launchId: row.launch_id,
    auditEventId: row.audit_event_id,
    capabilityCallId: row.capability_call_id,
    connectionId: row.connection_id ?? null,
    consumerWorkspaceId: row.consumer_workspace_id ?? null,
    deliveredAt: row.delivered_at ?? null,
    deliveryProof,
    failureCode: row.failure_code,
    field: row.field ?? null,
    grantId: row.grant_id,
    holderEndedAt: row.holder_ended_at ?? null,
    holderEndProof: row.holder_end_proof ?? null,
    holderId: row.holder_id ?? null,
    holderKind: row.holder_kind ?? null,
    holderPlace,
    injectionPath: row.injection_path ?? null,
    materialVersion: row.material_version,
    outcome: row.outcome,
    ownerScope: row.owner_scope,
    planId: row.plan_id ?? null,
    receiptId: row.receipt_id ?? null,
    resolvingPath: row.resolving_path,
    shareId: row.share_id ?? null,
    stopRequestedAt: row.stop_requested_at ?? null,
    target: row.target ?? null,
    usedAt: row.used_at,
    useId: row.use_id,
    valueExpiresAt: row.value_expires_at ?? null,
    vaultReferenceId: row.vault_reference_id,
    workspaceId: row.workspace_id,
  };
  assertVaultUseIdentifiers(record);
  return record;
}

/** Checks only the named entity links; plan and receipt selectors retain their owners. */
export function assertVaultUseIdentifiers(
  record: CreateVaultUseRecordInput | VaultUseRecord
): void {
  if (
    !isEntityId('vu', record.useId) ||
    !isEntityId('vault', record.vaultReferenceId) ||
    (
      [
        ['ws', record.workspaceId],
        ['grant', record.grantId],
        ['launch', record.launchId],
        ['cap', record.capabilityCallId],
        ['aud', record.auditEventId],
      ] as const
    ).some(([kind, id]) => id != null && !isEntityId(kind, id))
  ) {
    throw new Error('VaultUse identifiers are not canonical.');
  }
}

/** Durable non-secret injection plan record. */
export interface VaultInjectionPlanRecord {
  /** Stable injection plan id. */
  readonly planId: string;
  /** Vault grant authorized by this plan. */
  readonly grantId: string;
  /** Agent Environment Package snapshot id when applicable. */
  readonly packageSnapshotId: string | null;
  /** Capability id when applicable. */
  readonly capabilityId: string | null;
  /** Non-secret injection visibility class. */
  readonly injectionVisibility: InjectionVisibility;
  /** Runtime target path when visible as a file. */
  readonly targetPath: string | null;
  /** Runtime environment variable name when visible as env. */
  readonly targetEnvVarName: string | null;
  /** Expiration behavior summary. */
  readonly expirationBehavior: string;
  /** Revocation behavior summary. */
  readonly revocationBehavior: string;
  /** Redaction rule summary. */
  readonly redactionRule: string;
  /** Backend capability requirement summary. */
  readonly backendCapabilityRequirement: string;
  /** Injection plan lifecycle status. */
  readonly status: VaultInjectionPlanStatus;
  /** ISO timestamp for plan creation. */
  readonly createdAt: string;
}

/** Raw SQLite row for one injection plan. */
export interface VaultInjectionPlanRow {
  readonly plan_id: string;
  readonly grant_id: string;
  readonly package_snapshot_id: string | null;
  readonly capability_id: string | null;
  readonly injection_visibility: InjectionVisibility;
  readonly target_path: string | null;
  readonly target_env_var_name: string | null;
  readonly expiration_behavior: string;
  readonly revocation_behavior: string;
  readonly redaction_rule: string;
  readonly backend_capability_requirement: string;
  readonly status: VaultInjectionPlanStatus;
  readonly created_at: string;
}

/** Input used to create one non-secret injection plan. */
export interface CreateVaultInjectionPlanInput {
  /** Hash-only native Identity issuance proof, never retained in the plan. */
  readonly identityMaterial?: { readonly tokenHash: string; readonly materialVersion: number };
  /** Stable injection plan id. */
  readonly planId: string;
  /** Vault grant authorized by this plan. */
  readonly grantId: string;
  /** Agent Environment Package snapshot id when applicable. */
  readonly packageSnapshotId?: string | null;
  /** Capability id when applicable. */
  readonly capabilityId?: string | null;
  /** Non-secret injection visibility class. */
  readonly injectionVisibility: InjectionVisibility;
  /** Runtime target path when visible as a file. */
  readonly targetPath?: string | null;
  /** Runtime environment variable name when visible as env. */
  readonly targetEnvVarName?: string | null;
  /** Expiration behavior summary. */
  readonly expirationBehavior: string;
  /** Revocation behavior summary. */
  readonly revocationBehavior: string;
  /** Redaction rule summary. */
  readonly redactionRule: string;
  /** Backend capability requirement summary. */
  readonly backendCapabilityRequirement: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/**
 * Validates injection visibility target fields.
 *
 * @param input Injection plan creation input.
 * @throws Error when target fields are inconsistent.
 */
export function assertVaultInjectionPlanTargets(input: CreateVaultInjectionPlanInput): void {
  if (input.injectionVisibility === 'runtime-file' && !input.targetPath) {
    throw new Error('Runtime-file injection plans require targetPath.');
  }

  if (input.injectionVisibility === 'runtime-env' && !input.targetEnvVarName) {
    throw new Error('Runtime-env injection plans require targetEnvVarName.');
  }

  if (
    input.injectionVisibility === 'gateway-only' &&
    (input.targetPath || input.targetEnvVarName)
  ) {
    throw new Error('Gateway-only injection plans cannot include runtime targets.');
  }
}

/**
 * Maps one storage row into an injection plan record.
 *
 * @param row SQLite injection plan row.
 * @returns Injection plan record.
 */
export function mapVaultInjectionPlanRow(row: VaultInjectionPlanRow): VaultInjectionPlanRecord {
  return {
    backendCapabilityRequirement: row.backend_capability_requirement,
    capabilityId: row.capability_id,
    createdAt: row.created_at,
    expirationBehavior: row.expiration_behavior,
    grantId: row.grant_id,
    injectionVisibility: row.injection_visibility,
    packageSnapshotId: row.package_snapshot_id,
    planId: row.plan_id,
    redactionRule: row.redaction_rule,
    revocationBehavior: row.revocation_behavior,
    status: row.status,
    targetEnvVarName: row.target_env_var_name,
    targetPath: row.target_path,
  };
}

/** Durable non-secret injection receipt record. */
export interface VaultInjectionReceiptRecord {
  /** Stable injection receipt id. */
  readonly receiptId: string;
  /** Injection plan used by this receipt. */
  readonly planId: string;
  /** Vault grant used by this receipt. */
  readonly grantId: string;
  /** launch ID when the receipt belongs to an AgentSession. */
  readonly launchId: string | null;
  /** Capability call id when the receipt belongs to one capability call. */
  readonly capabilityCallId: string | null;
  /** Redacted backend summary. */
  readonly backendSummary: string;
  /** ISO timestamp when injection happened. */
  readonly injectedAt: string;
  /** ISO timestamp when injected material expires. */
  readonly expiresAt: string | null;
  /** Attempt that received the authority, if recorded at delivery. */
  readonly attemptId: string | null;
  /** Authority transferred by the delivery, if classified at delivery. */
  readonly exposureClass: VaultCredentialExposureClass | null;
  /** Actual local exposure end time, not the issuer's expiry time. */
  readonly exposureEndedAt: string | null;
  /** Revocation status projection. */
  readonly revocationStatus: VaultInjectionReceiptRevocationStatus;
  /** Linked audit event id when available. */
  readonly auditEventId: string | null;
}

/** Raw SQLite row for one injection receipt. */
export interface VaultInjectionReceiptRow {
  readonly receipt_id: string;
  readonly plan_id: string;
  readonly grant_id: string;
  readonly launch_id: string | null;
  readonly capability_call_id: string | null;
  readonly backend_summary: string;
  readonly injected_at: string;
  readonly expires_at: string | null;
  readonly attempt_id: string | null;
  readonly exposure_class: VaultCredentialExposureClass | null;
  readonly exposure_ended_at: string | null;
  readonly revocation_status: VaultInjectionReceiptRevocationStatus;
  readonly audit_event_id: string | null;
}

/** Input used to create one non-secret injection receipt. */
export interface CreateVaultInjectionReceiptInput {
  /** Stable injection receipt id. */
  readonly receiptId: string;
  /** Injection plan used by this receipt. */
  readonly planId: string;
  /** Vault grant used by this receipt. */
  readonly grantId: string;
  /** launch ID when the receipt belongs to an AgentSession. */
  readonly launchId?: string | null;
  /** Capability call id when the receipt belongs to one capability call. */
  readonly capabilityCallId?: string | null;
  /** Redacted backend summary. */
  readonly backendSummary: string;
  /** ISO timestamp when injection happened. */
  readonly injectedAt: string;
  /** ISO timestamp when injected material expires. */
  readonly expiresAt?: string | null;
  /** Original attempt selected by the consuming authority. */
  readonly attemptId?: string | null;
  /** Class observed by the delivery owner. */
  readonly exposureClass?: VaultCredentialExposureClass | null;
  /** Revocation status projection. */
  readonly revocationStatus: VaultInjectionReceiptRevocationStatus;
  /** Linked audit event id when available. */
  readonly auditEventId?: string | null;
}

/**
 * Maps one storage row into an injection receipt record.
 *
 * @param row SQLite injection receipt row.
 * @returns Injection receipt record.
 */
export function mapVaultInjectionReceiptRow(
  row: VaultInjectionReceiptRow
): VaultInjectionReceiptRecord {
  return {
    launchId: row.launch_id,
    auditEventId: row.audit_event_id,
    backendSummary: row.backend_summary,
    capabilityCallId: row.capability_call_id,
    expiresAt: row.expires_at,
    attemptId: row.attempt_id,
    exposureClass: VaultCredentialExposureClassSchema.nullable().parse(row.exposure_class),
    exposureEndedAt: row.exposure_ended_at,
    grantId: row.grant_id,
    injectedAt: row.injected_at,
    planId: row.plan_id,
    receiptId: row.receipt_id,
    revocationStatus: row.revocation_status,
  };
}

import { z } from 'zod';

export const nullableString = z.string().nullable();
export const optionalString = nullableString.optional();
export const clock = z.string().optional();
export const ownerScope = z.enum(['server', 'workspace', 'user']);
const canonicalLoginTime = z.iso
  .datetime({ precision: 3 })
  .refine(
    (value) =>
      value.length === 24 &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value
  );
const boundedLoginIdentity = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n'));

/** Exact non-material quota fields; no provider payload, account duplicate or notification authority. */
export const HarnessLoginObservationsSchema = z
  .object({
    state: z.enum(['unknown', 'available', 'exhausted']),
    windows: z
      .array(
        z
          .object({
            kind: z.enum(['primary', 'secondary']),
            usedPercent: z.number().int().min(0).max(2_147_483_647),
            durationMinutes: z.number().int().min(1).max(525_600).nullable(),
            resetsAt: canonicalLoginTime.nullable(),
          })
          .strict()
      )
      .max(2)
      .refine((windows) => new Set(windows.map((window) => window.kind)).size === windows.length),
    source: z.literal('native-read'),
    observedAt: canonicalLoginTime,
    bindingId: boundedLoginIdentity(512),
    materialGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const VaultEpochPlacementSchema = z.strictObject({
  deploymentId: z.string().min(1).max(128),
  runtimeTargetId: z.string().min(1).max(512),
  physicalEpoch: z.string().min(1).max(512),
  generation: z.string().min(1).max(512),
});

const writerGeneration = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/**
 * Closed retained writer forms. Core holds no placement; a Gateway holder is the exact
 * Core-allocated binding receipt id. Generation 0 exists only as the absent value.
 */
export const VaultCredentialWriterSchema = z.union([
  z
    .object({
      generation: writerGeneration,
      mode: z.literal('core'),
      holder: z.null(),
      state: z.literal('active'),
    })
    .strict(),
  z
    .object({
      generation: writerGeneration,
      mode: z.literal('gateway'),
      holder: boundedLoginIdentity(4096),
      placement: VaultEpochPlacementSchema.optional(),
      state: z.enum(['active', 'pending', 'fenced']),
    })
    .strict(),
]);

/** Creation admits identity only; neither creation nor public quarantine authors quota evidence. */
export const HarnessLoginIdentitySchema = z
  .object({
    provider: z.literal('codex'),
    accountId: boundedLoginIdentity(256),
    quarantined: z.boolean(),
  })
  .strict();

/** Canonical retained Login metadata; public mutations may carry it only as exact previous evidence. */
export const HarnessLoginMetadataSchema = HarnessLoginIdentitySchema.extend({
  observations: HarnessLoginObservationsSchema.nullable().optional(),
}).strict();
export const SealedValueSchema = z
  .object({
    formatVersion: z.literal(1),
    nonce: z.instanceof(Uint8Array).refine((bytes) => bytes.length === 12),
    ciphertext: z.instanceof(Uint8Array).refine((bytes) => bytes.length >= 16),
  })
  .strict();

export type SealedValue = z.infer<typeof SealedValueSchema>;

export const SubscriptionPairSchema = z.strictObject({
  subscriptionProviderId: SubscriptionProviderIdSchema,
  accountSlotId: ProviderSubscriptionAccountSlotIdSchema,
});

export const StoredMaterialSchema = SealedValueSchema.extend({
  providerSubscriptionAccount: SubscriptionPairSchema.optional(),
});
export type StoredMaterial = z.infer<typeof StoredMaterialSchema>;

export const referenceFields = {
  referenceId: z.string(),
  ownerScope,
  workspaceId: optionalString,
  userId: optionalString,
  displayName: z.string(),
  secretKind: z.string(),
  login: HarnessLoginIdentitySchema.optional(),
  now: clock,
};
export const grantFields = {
  grantId: z.string(),
  vaultReferenceId: z.string(),
  ownerScope,
  workspaceId: optionalString,
  userId: optionalString,
  subjectSummary: optionalString,
  targetAgentId: optionalString,
  targetLaunchId: optionalString,
  targetCapabilityId: optionalString,
  allowedInjectionPaths: z.array(z.string()),
  lifetime: z.enum(['capability-call', 'turn', 'launch', 'workspace', 'server']),
  policyDecisionId: optionalString,
  approvalId: optionalString,
  expiresAt: optionalString,
  now: clock,
};
export const narrowingFields = {
  grantId: z.string(),
  replacementGrantId: z.string(),
  now: clock,
  constraints: z
    .object({
      targetAgentId: z.string().optional(),
      targetLaunchId: z.string().optional(),
      targetCapabilityId: z.string().optional(),
      allowedInjectionPaths: z.array(z.string()).optional(),
      expiresAt: z.string().optional(),
    })
    .strict(),
};
export const planFields = {
  planId: z.string(),
  grantId: z.string(),
  packageSnapshotId: optionalString,
  capabilityId: optionalString,
  injectionVisibility: InjectionVisibilitySchema,
  targetPath: optionalString,
  targetEnvVarName: optionalString,
  expirationBehavior: z.string(),
  revocationBehavior: z.string(),
  redactionRule: z.string(),
  backendCapabilityRequirement: z.string(),
  now: clock,
};
export const receiptFields = {
  receiptId: z.string(),
  planId: z.string(),
  grantId: z.string(),
  launchId: optionalString,
  capabilityCallId: optionalString,
  backendSummary: z.string(),
  injectedAt: z.string(),
  expiresAt: optionalString,
  attemptId: ExecutionAttemptIdSchema.nullish(),
  exposureClass: VaultCredentialExposureClassSchema.nullish(),
  revocationStatus: z.enum(['active', 'revoked', 'expired', 'stale-session']),
  auditEventId: optionalString,
};
export const useFields = {
  useId: z.string(),
  ownerScope: z.enum(['server', 'workspace', 'user']),
  workspaceId: optionalString,
  vaultReferenceId: z.string(),
  materialVersion: z.number().nullable().optional(),
  resolvingPath: z.enum(['grant', 'plan', 'admin', 'provider', 'person']),
  grantId: optionalString,
  planId: optionalString,
  receiptId: optionalString,
  launchId: optionalString,
  capabilityCallId: optionalString,
  outcome: z.enum(['succeeded', 'failed', 'denied']),
  failureCode: optionalString,
  auditEventId: optionalString,
  usedAt: z.string(),
  stopRequestedAt: optionalString,
};

/** The original complete reference row, with no material or backend lookup. */
export const VaultReferenceRecordSchema = z
  .object({
    ...referenceFields,
    fields: VaultFieldDeclarationsSchema.optional(),
    workersMayHold: z.boolean().optional(),
    peopleMaySee: z.boolean().optional(),
    destinations: z.array(z.string()).nullable().optional(),
    expiresAt: optionalString,
    createdBy: ActorRefSchema.nullable().optional(),
    endedAt: optionalString,
    endedBy: ActorRefSchema.nullable().optional(),
    endedReason: optionalString,
    login: HarnessLoginMetadataSchema.optional(),
    credentialWriter: VaultCredentialWriterSchema.optional(),
    workspaceId: nullableString,
    userId: nullableString,
    status: z.enum(['active', 'revoked', 'unbound']),
    currentVersion: z.number(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .omit({ now: true })
  .superRefine((value, ctx) => {
    if (
      value.login &&
      (value.ownerScope !== 'user' ||
        value.workspaceId !== null ||
        !isEntityId('usr', value.userId))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Harness Logins require a canonical User-owned reference.',
      });
  }) satisfies z.ZodType<VaultReferenceRecord>;
/** Complete retained plan, preserving the original lifecycle and clock on replay. */
export const VaultInjectionPlanRecordSchema = z
  .object({
    ...planFields,
    packageSnapshotId: nullableString,
    capabilityId: nullableString,
    targetPath: nullableString,
    targetEnvVarName: nullableString,
    status: z.enum(['active', 'revoked', 'expired']),
    createdAt: z.string(),
  })
  .omit({ now: true }) satisfies z.ZodType<VaultInjectionPlanRecord>;

/** Existing administrator action names; neither arbitrary Audit nor a new operation family. */
export const VAULT_ADMIN_ACTIONS = [
  'vault.workspace_create',
  'vault.workspace_rotate',
  'vault.workspace_revoke',
  'vault.workspace_grant',
  'vault.workspace_revoke-grant',
  'vault.workspace_narrow-grant',
  'vault.grant-issue',
  'vault.unlock',
  'vault.lock',
  'vault.bootstrap_codex_auth_json',
  'vault.set_provider_api_key',
  'vault.rebind_workspace_reference',
] as const;
/** Existing six Server-MCP mutations whose original receipt remains a separate final stage. */
export const VAULT_SERVER_MCP_COMMANDS = [
  'vault.server-mcp-secret-create',
  'vault.server-mcp-secret-rotate',
  'vault.server-mcp-secret-revoke',
  'vault.server-mcp-grant-create',
  'vault.server-mcp-grant-revoke',
  'vault.server-mcp-grant-narrow',
] as const;
const vaultAuditActions = new Set<string>([
  ...VAULT_OPERATION_IDS,
  ...VAULT_ADMIN_ACTIONS,
  ...VAULT_SERVER_MCP_COMMANDS,
  'vault.holders-stopped',
  'vault.resolve',
  'administration.mcp-discovery-preview',
  'administration.mcp-discovery-preview.delivery',
  // These existing Server Audit actions retire the provider-subscription Main writer.
  'provider_subscription.account.create',
  'provider_subscription.account.update',
  'provider_subscription.account.delete',
  'provider_subscription.credential.store',
  'provider_subscription.credential.rotate',
  'provider_subscription.credential.revoke',
  'provider_subscription.reconcile',
  'provider_subscription.reset.manual',
  'provider_subscription.reset.weekly',
  'provider_subscription.reset.expiring',
]);
const vaultAdminActions = new Set<string>(VAULT_ADMIN_ACTIONS);

/** One original prepared Audit, admitted only for existing Vault and subscription producers. */
export const VaultAuditEventSchema = KernelAuditEventSchema.safeExtend({
  createdAt: z.string().datetime(),
  occurredAt: z.string().datetime(),
}).refine((event) => {
  if (!vaultAuditActions.has(event.action)) return false;
  if (event.kernelEvidence === undefined)
    return (
      !vaultAdminActions.has(event.action) ||
      (event.action === 'vault.grant-issue' &&
        event.outcome === 'failed' &&
        event.vaultGrantId === null)
    );
  return (
    vaultAdminActions.has(event.action) &&
    event.kernelEvidence.kind === 'vault.admin' &&
    event.category === 'system' &&
    ['succeeded', 'failed', 'denied'].includes(event.outcome) &&
    (event.actor === null
      ? event.authentication === undefined
      : event.authentication !== undefined &&
        (event.actor.kind === 'user' ||
          (event.actor.kind === 'integration' &&
            event.authentication.credentialKind === 'token' &&
            event.actor.id === event.authentication.credentialId &&
            !!event.actor.responsibleUserId)))
  );
});
/** Complete original general Audit with prepared clocks and identity. */
export type VaultAuditEvent = z.infer<typeof VaultAuditEventSchema>;

/** Original authentication projection only, never a Token value or replacement administrator selection. */
const vaultActor = z
  .object({
    kind: z.enum(['local', 'session', 'token']),
    userId: z.string(),
    sessionId: z.string().optional(),
    tokenId: z.string().optional(),
    tokenScope: OpenKitAccessTokenScopeSchema.optional(),
    tokenWorkspaceIds: z.array(z.string()).optional(),
    adminTokenId: z.string().optional(),
  })
  .strict();
/** Existing requester facts whose Core authority can change ahead of this request in the FIFO. */
const vaultRequester = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('public'), actor: vaultActor }).strict(),
  z
    .object({
      kind: z.literal('worker'),
      actor: z
        .object({
          kind: z.enum(['user', 'agent', 'system']),
          id: z.string(),
          responsibleUserId: z.string().nullable().optional(),
        })
        .strict(),
      lineage: z
        .object({
          workspaceId: z.string(),
          threadId: z.string(),
          turnId: z.string(),
          launchId: z.string(),
          packageSnapshotId: z.string(),
        })
        .strict(),
    })
    .strict(),
]);
/** Only existing deciding facts; cross-database and material checks remain with the Main operation. */
const reviewedGrantAuthority = z
  .object({
    workspaceId: z.string(),
    issuer: vaultActor,
    decider: vaultActor,
    requester: vaultRequester,
    reference: VaultReferenceRecordSchema,
  })
  .strict();

/** Server-MCP effect authority is re-evaluated after queued predecessors, without material or saved allow decisions. */
const serverMcpAuthority = z
  .object({ actor: vaultActor, reference: VaultReferenceRecordSchema.optional() })
  .strict();
type ServerMcpAuthorityInput = { readonly serverMcp?: z.infer<typeof serverMcpAuthority> };
/** Actual public mutation requester and selected Core facts, never an earlier allow decision. */
const publicMutationAuthority = z
  .object({
    actor: vaultActor,
    workspaceId: z.string().optional(),
    reference: VaultReferenceRecordSchema.optional(),
  })
  .strict();
type PublicMutationAuthorityInput = {
  readonly publicMutation?: z.infer<typeof publicMutationAuthority>;
};
/** Original separate Core command receipt, after the effect and its successful Audit. */
const serverMcpReceipt = z
  .object({
    key: z.string(),
    command: z.enum(VAULT_SERVER_MCP_COMMANDS),
    requestId: RequestIdSchema,
    scope: z.object({ actorId: z.string(), coreId: z.literal('server') }).strict(),
    inputHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    response: z
      .object({ kind: z.enum(['vault_reference', 'vault_grant']), id: z.string() })
      .strict(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();

/** Exact consumer facts used by the shared current predicate; unrelated AEP bytes stay off the wire. */
const credentialConsumer = z
  .object({
    scope: AgentEnvironmentPackageSchema.shape.scope,
    snapshotId: AgentEnvironmentPackageSchema.shape.snapshotId,
    agent: AgentEnvironmentPackageSchema.shape.agent.pick({ agentId: true }),
  })
  .strict();
const bindingAuthority = z
  .object({
    consumer: credentialConsumer,
    declaration: AgentEnvironmentCredentialDeclarationSchema,
    materialVersion: z.number(),
  })
  .strict();
/** Actual invocation facts, never a carried permission decision. */
export const VaultBindingRequesterSchema = z.discriminatedUnion('kind', [
  vaultRequester.options[0].extend({ actorRef: ActorRefSchema }),
  vaultRequester.options[1].extend({ actor: ActorRefSchema }),
]);
export const VaultBindingCoreAuthoritySchema = z
  .object({ workspaceId: z.string(), requester: VaultBindingRequesterSchema, revision: z.string() })
  .strict();
/** Original canonical execution coordinates; no header, token, material or carried allow decision. */
export const HarnessLoginContextSchema = z
  .object({
    workspaceId: z.string().min(1).max(512),
    threadId: z.string().min(1).max(512),
    launchId: z.string().min(1).max(512),
    harnessHandleId: z.string().min(1).max(512),
    packageSnapshotId: z.string().min(1).max(512),
    turnId: z.string().min(1).max(512),
    leaseId: z.string().min(1).max(512),
    turnSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    runtimeTargetId: z.string().min(1).max(512),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    connectionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
/** Exact original access delivery lineage, repeated by the deciding native owner. */
export const HarnessLoginNativeEffectSchema = z
  .object({
    context: HarnessLoginContextSchema,
    referenceId: z.string().refine((value) => isEntityId('vault', value)),
    grantId: z.string().min(1).max(512),
    planId: z.string().min(1).max(512),
    receiptId: z.string().min(1).max(512),
    materialGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    accountId: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => !/[\0\r\n]/.test(value)),
    now: z.iso
      .datetime({ precision: 3 })
      .refine((value) => value.length === 24 && new Date(value).toISOString() === value),
  })
  .strict();
/** Original consumed native close coordinates and the Core close-ACK clock captured by that lifecycle callback. */
export const HarnessLoginRemovalSchema = z
  .object({
    workspaceId: z.string().min(1).max(512),
    threadId: z.string().min(1).max(512),
    launchId: z.string().min(1).max(512),
    harnessHandleId: z.string().min(1).max(512),
    harnessInstanceId: z.string().min(1).max(512),
    runtimeTargetId: z.string().min(1).max(512),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    connectionGeneration: z.number().int().positive().safe(),
    deadline: z.iso.datetime({ precision: 3 }),
    operationId: z.string().regex(/^[0-9a-f]{64}$/),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    completedAt: z.iso
      .datetime({ precision: 3 })
      .refine((value) => value.length === 24 && new Date(value).toISOString() === value),
    expectedReferenceId: z
      .string()
      .refine((value) => isEntityId('vault', value))
      .nullable(),
  })
  .strict();
/** Closed original Vault stages. Clock callbacks and material never cross this private wire. */
export const ControlVaultInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('thread-login-remove'), record: HarnessLoginRemovalSchema }).strict(),
  z
    .object({
      kind: z.literal('reference-login-observe'),
      record: HarnessLoginNativeEffectSchema.extend({
        observations: HarnessLoginObservationsSchema,
      }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('mcp-receipts-complete'),
      record: z.object({ receipts: z.array(z.object(receiptFields).strict()) }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('binding-revoke-withdraw'),
      record: z
        .object({
          receiptId: z.string(),
          planId: z.string(),
          launchId: z.string(),
          plan: VaultInjectionPlanRecordSchema,
          coreAuthority: VaultBindingCoreAuthoritySchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('binding-revoke-receipts-complete'),
      record: z
        .object({
          planId: z.string(),
          receiptId: z.string().min(1).optional(),
          expectedVersion: z.number().int().positive().safe().optional(),
          expectedWriterGeneration: z.number().int().nonnegative().safe().optional(),
          removal: z.enum(['proven', 'fenced']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('binding-revoke-plan-complete'),
      record: z.object({ planId: z.string() }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('binding-replace-complete'),
      record: z
        .object({
          previousReceiptId: z.string(),
          receipt: z.object(receiptFields).strict(),
          authority: bindingAuthority,
          coreAuthority: VaultBindingCoreAuthoritySchema,
        })
        .strict(),
    })
    .strict(),
  z.object({ kind: z.literal('server-mcp-command-receipt'), record: serverMcpReceipt }).strict(),
  z
    .object({
      kind: z.literal('preview-receipt-create'),
      record: z
        .object({
          referenceId: z.string(),
          receipt: z.object(receiptFields).omit({ revocationStatus: true }).strict(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reviewed-grant-issue'),
      record: z
        .object({
          grant: z.object(grantFields).strict(),
          audit: VaultAuditEventSchema,
          authority: reviewedGrantAuthority,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('workspace-grant-narrow'),
      record: z
        .object({
          grant: z.object(narrowingFields).strict(),
          publicMutation: publicMutationAuthority,
          audit: VaultAuditEventSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('server-mcp-grant-narrow'),
      record: z
        .object({
          grant: z.object(narrowingFields).strict(),
          audit: VaultAuditEventSchema,
          serverMcp: serverMcpAuthority,
        })
        .strict(),
    })
    .strict(),

  z.object({ kind: z.literal('audit-insert'), record: VaultAuditEventSchema }).strict(),
  z
    .object({
      kind: z.literal('reference-create'),
      record: z
        .object({
          ...referenceFields,
          sealed: StoredMaterialSchema,
          serverMcp: serverMcpAuthority.optional(),
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reference-writer'),
      record: z
        .object({
          action: z.enum(['delegate', 'abandon']),
          referenceId: z.string().min(1),
          receiptId: z.string().min(1),
          expectedVersion: z.number().int().positive().safe(),
          expectedGeneration: z.number().int().nonnegative().safe(),
          placement: VaultEpochPlacementSchema.optional(),
          // Core supplies this only for the same delivery refused before dispatch.
          neverSent: z
            .object({ receiptId: z.string().min(1) })
            .strict()
            .optional(),
          now: clock,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reference-advance'),
      record: z
        .object({
          referenceId: z.string(),
          currentVersion: z.number(),
          expectedWriterGeneration: z.number().int().nonnegative().safe(),
          sealed: StoredMaterialSchema,
          now: clock,
          serverMcp: serverMcpAuthority.optional(),
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reference-revoke'),
      record: z
        .object({
          referenceId: z.string(),
          now: clock,
          serverMcp: serverMcpAuthority.optional(),
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reference-login-state'),
      record: z
        .object({
          referenceId: z.string(),
          quarantined: z.boolean(),
          now: clock,
          publicMutation: publicMutationAuthority.extend({
            reference: VaultReferenceRecordSchema,
            workspaceId: z.never().optional(),
          }),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reference-rebind'),
      record: z
        .object({
          workspaceId: z.string(),
          referenceId: z.string(),
          sealed: StoredMaterialSchema,
          currentVersion: z.number(),
          now: clock,
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('grant-create'),
      record: z
        .object({
          ...grantFields,
          serverMcp: serverMcpAuthority.optional(),
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z.strictObject({
    kind: z.literal('supply-repair'),
    record: z.strictObject({ excludedWorkspaceIds: z.array(z.string()).optional() }),
  }),
  z
    .object({
      kind: z.literal('grant-revoke'),
      record: z
        .object({
          grantId: z.string(),
          now: clock,
          serverMcp: serverMcpAuthority.optional(),
          publicMutation: publicMutationAuthority.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({ kind: z.literal('grant-narrow'), record: z.object(narrowingFields).strict() })
    .strict(),
  z.object({ kind: z.literal('use-create'), record: z.object(useFields).strict() }).strict(),
  z
    .object({
      kind: z.literal('plan-create'),
      record: z
        .object({
          ...planFields,
          identityMaterial: z
            .object({
              tokenHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
              materialVersion: z.number().int().positive(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('receipt-create'),
      record: z
        .object({
          ...receiptFields,
          expectedVersion: z.number().int().positive().safe().optional(),
          expectedWriterGeneration: z.number().int().nonnegative().safe().optional(),
          workerAuthority: z
            .object({
              consumer: credentialConsumer,
              declarations: z.array(AgentEnvironmentCredentialDeclarationSchema),
              materialVersion: z.number().int().positive().safe().optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
]);
/** One existing stage's closed typed facts; no SQL, callbacks or material. */
export type ControlVaultInput = z.infer<typeof ControlVaultInputSchema>;

/** Replaces optional clock callbacks with plain ISO strings on the worker-client boundary (W1 ruling 1). */
type PlainVaultClock<Record> = Record extends unknown
  ? Omit<Record, 'now'> & { readonly now?: string }
  : never;

/** Main call inputs admitted to `ControlStoreWorkerClient.vault`; strictly plain data (no clock functions). */
export interface ControlVaultMainInputMap {
  'thread-login-remove': Extract<ControlVaultInput, { kind: 'thread-login-remove' }>['record'];
  'reference-login-observe': Extract<
    ControlVaultInput,
    { kind: 'reference-login-observe' }
  >['record'];
  'mcp-receipts-complete': Extract<ControlVaultInput, { kind: 'mcp-receipts-complete' }>['record'];
  'binding-revoke-withdraw': Extract<
    ControlVaultInput,
    { kind: 'binding-revoke-withdraw' }
  >['record'];
  'binding-revoke-receipts-complete': Extract<
    ControlVaultInput,
    { kind: 'binding-revoke-receipts-complete' }
  >['record'];
  'binding-revoke-plan-complete': Extract<
    ControlVaultInput,
    { kind: 'binding-revoke-plan-complete' }
  >['record'];
  'binding-replace-complete': Extract<
    ControlVaultInput,
    { kind: 'binding-replace-complete' }
  >['record'];
  'server-mcp-command-receipt': z.infer<typeof serverMcpReceipt>;
  'preview-receipt-create': Extract<
    ControlVaultInput,
    { kind: 'preview-receipt-create' }
  >['record'];
  'reviewed-grant-issue': Extract<ControlVaultInput, { kind: 'reviewed-grant-issue' }>['record'];
  'workspace-grant-narrow': Extract<
    ControlVaultInput,
    { kind: 'workspace-grant-narrow' }
  >['record'];
  'server-mcp-grant-narrow': Extract<
    ControlVaultInput,
    { kind: 'server-mcp-grant-narrow' }
  >['record'];
  'audit-insert': VaultAuditEvent;
  'reference-create': PlainVaultClock<
    CreateVaultReferenceInput & ServerMcpAuthorityInput & PublicMutationAuthorityInput
  >;
  'reference-writer': PlainVaultClock<
    Extract<ControlVaultInput, { kind: 'reference-writer' }>['record']
  >;
  'reference-advance': PlainVaultClock<
    AdvanceActiveVaultReferenceVersionInput & ServerMcpAuthorityInput & PublicMutationAuthorityInput
  >;
  'reference-revoke': PlainVaultClock<
    RevokeVaultReferenceInput & ServerMcpAuthorityInput & PublicMutationAuthorityInput
  >;
  'reference-login-state': PlainVaultClock<
    Extract<ControlVaultInput, { kind: 'reference-login-state' }>['record']
  >;
  'reference-rebind': PlainVaultClock<
    RebindWorkspaceVaultReferenceInput & PublicMutationAuthorityInput
  >;
  'grant-create': PlainVaultClock<
    CreateVaultGrantInput & ServerMcpAuthorityInput & PublicMutationAuthorityInput
  >;
  'supply-repair': { readonly excludedWorkspaceIds?: readonly string[] };
  'grant-revoke': PlainVaultClock<
    RevokeVaultGrantInput & ServerMcpAuthorityInput & PublicMutationAuthorityInput
  >;
  'grant-narrow': {
    readonly grantId: string;
    readonly replacementGrantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly now?: string;
  };
  'use-create': PlainVaultClock<CreateVaultUseRecordInput>;
  'plan-create': PlainVaultClock<CreateVaultInjectionPlanInput>;
  'receipt-create': PlainVaultClock<
    CreateVaultInjectionReceiptInput & {
      readonly expectedVersion?: number;
      readonly expectedWriterGeneration?: number;
      readonly workerAuthority?: {
        readonly materialVersion?: number;
        readonly consumer: z.infer<typeof credentialConsumer>;
        readonly declarations: readonly import('@openkit/config-schema').AgentEnvironmentCredentialDeclaration[];
      };
    }
  >;
}
