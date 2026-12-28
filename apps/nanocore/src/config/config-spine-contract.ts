import {
  CONFIG_EXTENSION_MAX_BYTES,
  CONFIG_KIND_METADATA,
  type ConfigActivationHorizon,
  type ConfigAuthorityClass,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  type ConfigScopeKind,
} from '@openkit/config-schema';
import type { ActorRef, CoreOwnerModuleId } from '@openkit/protocol';
import { canonicalJsonText } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { type ParseError, parse, parseTree, printParseErrorCode } from 'jsonc-parser';
import { OperationError } from '../operation-error-core.js';
import type { ConfigRevisionOrigin } from '../storage/schema/config-spine.js';

/** Maximum UTF-8 bytes accepted for a single authored configuration document text. */
export const MAX_CONFIG_TEXT_BYTES = 1024 * 1024;

/** Listener-only same-path TLS renewal outcome (S2 §4.6 / `runtime.tls-renew`). */
export interface ListenerTlsRenewalOutcome {
  readonly status: 'unchanged' | 'renewed' | 'restart_required';
  readonly certificateNotAfter: string | null;
}

/** Exact committed S2 standing configuration revision reference carried by one snapshot or Turn. */
export interface CommittedConfigRevisionRef {
  readonly key: ConfigEntityKey;
  readonly revisionId: string;
  readonly documentDigest: string;
}

/** Deterministic map key for one `ConfigEntityKey`. */
export function configEntityRefKey(key: ConfigEntityKey): string {
  return `${key.scopeKind}:${key.ownerId}:${key.kind}:${key.instanceId}`;
}

/** Located warning emitted when authored descriptive input carries an unknown additive member. */
export interface ConfigExtensionWarning {
  readonly path: string;
  readonly key: string;
  readonly message: string;
}

/** One field-level activation horizon report produced by diff or apply. */
export interface ConfigFieldHorizon {
  readonly fieldPath: string;
  readonly horizon: ConfigActivationHorizon;
}

/** Complete immutable stored standing configuration revision (S2 §4.6). */
export interface ConfigStoredRevision<TDoc = unknown> {
  readonly key: ConfigEntityKey;
  readonly revisionId: string;
  readonly predecessorId: string | null;
  readonly documentDigest: string;
  readonly documentVersion: number;
  readonly schemaVersion: number;
  readonly origin: ConfigRevisionOrigin;
  readonly proposer: ActorRef | null;
  readonly reason: string | null;
  readonly decisionId: string | null;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly targetGeneration: string;
  readonly requestKey: string | null;
  readonly inputHash: string | null;
  readonly approvedCandidateId: string | null;
  readonly rollbackSourceRevisionId: string | null;
  readonly removed: boolean;
  readonly document: TDoc | null;
  readonly extensions: Readonly<Record<string, unknown>> | null;
}

/** Semantic diff and safety evaluation produced by a kind descriptor before commit. */
export interface ConfigSemanticDiff {
  readonly changedPaths: readonly string[];
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly widening: boolean;
  readonly nonLockoutOk: boolean;
  readonly unavailableDependents: readonly string[];
  readonly warnings: readonly ConfigExtensionWarning[];
}

/** Policy Kernel authorization request built from pre-change Policy (ENG-NO-CEILING-FILE-1228). */
export interface ConfigAuthorizationContext {
  readonly actor: ActorRef;
  readonly action:
    | 'read'
    | 'export'
    | 'validate'
    | 'create'
    | 'replace'
    | 'remove'
    | 'rollback'
    | 'offline-apply';
  readonly key: ConfigEntityKey;
  readonly widening: boolean;
  readonly removesChannelRefusal?: boolean | undefined;
}

/** Authorization evaluator callback (always evaluated against PRE-CHANGE Policy). */
export type ConfigPolicyAuthorizer = (ctx: ConfigAuthorizationContext) => {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
};

/** Abstract SQLite transaction handle compatible with better-sqlite3 and NanoCore's StorageReadTx/WriteTx. */
export interface ConfigSqlHandle {
  readonly get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => T | undefined;
  readonly all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => T[];
  readonly run: (sql: string, ...params: unknown[]) => { readonly changes: number };
}

/** Registered kind descriptor owned by each domain module and plugged into NanoCore `config`. */
export interface ConfigKindDescriptor<TKind extends ConfigKindId = ConfigKindId, TDoc = unknown> {
  readonly kind: TKind;
  readonly ownerModule: CoreOwnerModuleId;
  readonly supportedScopes: readonly ConfigScopeKind[];
  readonly singleton: boolean;
  readonly removable: boolean;
  readonly authorityClass: ConfigAuthorityClass;
  readonly documentVersion: 1 | 2;
  readonly defaultHorizon: ConfigActivationHorizon;
  /** Parses raw decoded input, enforcing closed core and extension rules. */
  readonly parseDocument: (
    raw: unknown,
    key: ConfigEntityKey
  ) => { readonly document: TDoc; readonly warnings: readonly ConfigExtensionWarning[] };
  /** Formats a validated document into canonical editable JSON text. */
  readonly formatExportText: (document: TDoc) => string;
  /** Computes the canonical semantic digest preserving order and absent vs explicit empty. */
  readonly computeDocumentDigest: (document: TDoc) => string;
  /** Computes semantic diff, field activation horizons, widening, and unavailable dependents. */
  readonly diff: (args: {
    readonly key: ConfigEntityKey;
    readonly base: TDoc | null;
    readonly next: TDoc | null;
    readonly remove: boolean;
    readonly existingDependents?: readonly string[] | undefined;
  }) => ConfigSemanticDiff;
  /** Writes the typed relational body rows for one immutable revision. */
  readonly writeBodyInTx: (
    tx: ConfigSqlHandle,
    key: ConfigEntityKey,
    revisionId: string,
    document: TDoc
  ) => void;
  /** Reconstructs the typed document from its relational body rows and verifies completeness. */
  readonly readBodyInTx: (tx: ConfigSqlHandle, key: ConfigEntityKey, revisionId: string) => TDoc;
}

/**
 * Strictly parses bounded UTF-8 JSONC text into a plain object, rejecting syntax errors and
 * duplicate decoded keys at every nesting depth (S2 §4.8).
 */
export function parseStrictConfigJsonc(
  text: string,
  maxBytes = MAX_CONFIG_TEXT_BYTES,
  sourceName = 'configuration JSONC'
): Record<string, unknown> {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new OperationError(
      'invalid_request',
      `${sourceName} exceeds the maximum allowed size of ${maxBytes} bytes.`,
      400
    );
  }
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !tree || tree.type !== 'object') {
    const detail = errors
      .map((err) => `${printParseErrorCode(err.error)}@${err.offset}`)
      .join(', ');
    throw new OperationError(
      'invalid_request',
      `Invalid JSONC in ${sourceName}${detail ? `: ${detail}` : ''}.`,
      400
    );
  }
  const checkDuplicateKeys = (node: NonNullable<typeof tree>): void => {
    if (node.type === 'object' && node.children) {
      const seen = new Set<string>();
      for (const prop of node.children) {
        const keyNode = prop.children?.[0];
        const valueNode = prop.children?.[1];
        if (!keyNode || typeof keyNode.value !== 'string') {
          throw new OperationError('invalid_request', `Malformed property in ${sourceName}.`, 400);
        }
        if (seen.has(keyNode.value)) {
          throw new OperationError(
            'invalid_request',
            `Duplicate JSONC key "${keyNode.value}" in ${sourceName}.`,
            400
          );
        }
        seen.add(keyNode.value);
        if (valueNode) checkDuplicateKeys(valueNode);
      }
    } else if (node.type === 'array' && node.children) {
      for (const child of node.children) checkDuplicateKeys(child);
    }
  };
  checkDuplicateKeys(tree);
  const parsed = parse(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OperationError('invalid_request', `Invalid JSONC object in ${sourceName}.`, 400);
  }
  return parsed as Record<string, unknown>;
}

/** Validates an optional extension object against authority/descriptive rules and 16 KiB cap. */
export function collectExtensionWarnings(
  extensions: Readonly<Record<string, unknown>> | undefined | null,
  authorityClass: ConfigAuthorityClass
): readonly ConfigExtensionWarning[] {
  if (!extensions) return [];
  const encoded = canonicalJsonText(extensions);
  if (Buffer.byteLength(encoded, 'utf8') > CONFIG_EXTENSION_MAX_BYTES) {
    throw new OperationError(
      'invalid_request',
      `Configuration extensions exceed the ${CONFIG_EXTENSION_MAX_BYTES}-byte UTF-8 limit.`,
      400
    );
  }
  if (extensions.schemaVersion !== 1) {
    throw new OperationError(
      'invalid_request',
      'Configuration extensions require schemaVersion: 1.',
      400
    );
  }
  const warnings: ConfigExtensionWarning[] = [];
  for (const key of Object.keys(extensions)) {
    if (key === 'schemaVersion') continue;
    if (authorityClass === 'authority') {
      throw new OperationError(
        'invalid_request',
        `Unknown extension key "extensions.${key}" is refused on authority-bearing configuration.`,
        400
      );
    }
    warnings.push({
      path: `extensions.${key}`,
      key,
      message: `Unknown descriptive extension key "extensions.${key}" preserved unused.`,
    });
  }
  return warnings;
}

/**
 * Closed list of S2 standing configuration effects a restore may force without a discretionary
 * Policy decision (`SUP-RESTORE-NO-DECISION-1228`, decision log 8999).
 */
export type AutomaticRestoreConfigEffect = 'workspace-channel-refusal' | 'supply-deactivation';

/**
 * Computes the canonical automatic-restore narrowing revision ID binding effect, complete key `K`,
 * target generation, non-null predecessor, optional real initiating decision ID, same-transaction
 * system Audit ID, restore request ID, and resulting document digest (`SUP-RESTORE-NO-DECISION-1228`).
 */
export function deriveConfigAutomaticRestoreRevisionId(args: {
  readonly key: ConfigEntityKey;
  readonly restoreEffect: AutomaticRestoreConfigEffect;
  readonly targetGeneration: string;
  readonly predecessorId: string;
  readonly initiatingDecisionId: string | null;
  readonly auditEventId: string;
  readonly restoreRequestId: string;
  readonly documentDigest: string;
}): string {
  const validatedKey = ConfigEntityKeySchema.parse(args.key);
  return policyDigest([
    'openkit.config-revision.automatic-restore.v1',
    args.restoreEffect,
    validatedKey.scopeKind,
    validatedKey.ownerId,
    validatedKey.kind,
    validatedKey.instanceId,
    args.targetGeneration,
    args.predecessorId,
    args.initiatingDecisionId,
    args.auditEventId,
    args.restoreRequestId,
    args.documentDigest,
  ]);
}

/**
 * Computes the canonical publication revision ID binding complete key `K`, target generation,
 * predecessor, fresh decision identity, removed flag, and document digest (S2 §4.6).
 * Preserves Sprint C's Policy domain for `policy`.
 */
export function deriveConfigPublicationRevisionId(args: {
  readonly key: ConfigEntityKey;
  readonly targetGeneration: string;
  readonly predecessorId: string | null;
  readonly decisionId: string;
  readonly documentDigest: string;
  readonly removed: boolean;
}): string {
  const validatedKey = ConfigEntityKeySchema.parse(args.key);
  const domain =
    validatedKey.kind === 'policy'
      ? 'openkit.policy-revision.publication.v1'
      : 'openkit.config-revision.publication.v1';
  return policyDigest([
    domain,
    validatedKey.scopeKind,
    validatedKey.ownerId,
    validatedKey.kind,
    validatedKey.instanceId,
    args.targetGeneration,
    args.predecessorId,
    args.decisionId,
    args.documentDigest,
    args.removed ? 1 : 0,
  ]);
}

/** Computes the canonical initial revision ID for shipped defaults or admitted import. */
export function deriveConfigInitialRevisionId(args: {
  readonly key: ConfigEntityKey;
  readonly origin: 'shipped-defaults' | 'admitted-import';
  readonly targetGeneration: string;
  readonly documentVersion: number;
  readonly documentDigest: string;
  readonly auditEventId: string;
}): string {
  const validatedKey = ConfigEntityKeySchema.parse(args.key);
  const domain =
    validatedKey.kind === 'policy'
      ? 'openkit.policy-revision.initial.v1'
      : 'openkit.config-revision.initial.v1';
  return policyDigest([
    domain,
    args.origin,
    validatedKey.scopeKind,
    validatedKey.ownerId,
    validatedKey.kind,
    validatedKey.instanceId,
    args.targetGeneration,
    args.documentVersion,
    args.documentDigest,
    args.auditEventId,
  ]);
}

/** Canonical sentinel document digest used for `removed = 1` tombstones. */
export function deriveRemovedDocumentDigest(key: ConfigEntityKey): string {
  return policyDigest([
    'openkit.config-revision.removed.v1',
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
  ]);
}

/** Computes a deterministic semantic digest over a validated document. */
export function computeCanonicalDocumentDigest(
  kind: ConfigKindId,
  documentVersion: number,
  document: unknown
): string {
  return policyDigest(['openkit.config-document', kind, documentVersion, document]);
}

/** Helper to format a validated configuration document for text round-trip export. */
export function formatCanonicalConfigExport(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Looks up static metadata for a kind and throws closed on unregistered kinds. */
export function requireConfigKindMeta(kind: ConfigKindId) {
  const meta = CONFIG_KIND_METADATA[kind];
  if (!meta) {
    throw new OperationError(
      'invalid_request',
      `Unregistered configuration kind: ${String(kind)}.`,
      400
    );
  }
  return meta;
}
