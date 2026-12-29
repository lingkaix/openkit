import {
  CONFIG_KIND_METADATA,
  type ConfigBundleDocumentEntry,
  type ConfigBundleManifestV1,
  ConfigBundleManifestV1Schema,
  type ConfigBundleTargetBindings,
  ConfigBundleTargetBindingsSchema,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  type ConfigScopeKind,
  UnboundCredentialPlaceholderSchema,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { OperationError } from '../operation-error-core.js';
import {
  type AnyConfigKindDescriptor,
  applyTextConfigChangeInTx,
  STANDARD_CONFIG_KIND_DESCRIPTORS,
} from './config-kind-descriptors.js';
import {
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
  type ConfigPolicyAuthorizer,
  type ConfigSqlHandle,
  parseStrictConfigJsonc,
} from './config-spine-contract.js';
import {
  listConfigHeadsInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
} from './config-spine-sql.js';

const RAW_SECRET_PATTERN =
  /(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_-]+|okt_[A-Za-z0-9_-]+)/;

/** Exported in-memory Setup Bundle payload (manifest + UTF-8 member texts + unbound slots). */
export interface ExportedConfigBundle {
  readonly manifest: ConfigBundleManifestV1;
  readonly files: Readonly<Record<string, string>>;
  readonly unboundCredentials: readonly string[];
}

/** Per-member preview or committed result of applying a Setup Bundle v1. */
export interface ConfigBundleMemberResult {
  readonly key: ConfigEntityKey;
  readonly revisionId: string | null;
  readonly documentDigest: string;
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly warnings: readonly ConfigExtensionWarning[];
}

/** Result of dry-run or atomic apply of a Setup Bundle v1 within one target database. */
export interface ConfigBundleApplyResult {
  readonly dryRun: boolean;
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly missingBindings: readonly string[];
  readonly results: readonly ConfigBundleMemberResult[];
}

function assertNoRawSecretsInValue(value: unknown, path: string): void {
  if (typeof value === 'string') {
    if (RAW_SECRET_PATTERN.test(value)) {
      throw new OperationError(
        'invalid_request',
        `Setup Bundle refuses raw-secret-shaped value at ${path}.`,
        400
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [idx, item] of value.entries()) assertNoRawSecretsInValue(item, `${path}[${idx}]`);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoRawSecretsInValue(v, `${path}.${k}`);
  }
}

/** Replaces local Vault references (`secretRef`, `vaultGrantRef`, `vaultGrantId`) with typed placeholders. */
function unbindLocalCredentials(
  value: unknown,
  prefix: string,
  unboundSlots: Set<string>
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      unbindLocalCredentials(item, `${prefix}[${idx}]`, unboundSlots)
    );
  }
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (
      (k === 'secretRef' || k === 'vaultGrantRef' || k === 'vaultGrantId') &&
      typeof v === 'string'
    ) {
      const slot = `${prefix}:${k}`;
      unboundSlots.add(slot);
      out[k] = { unboundCredential: slot };
    } else {
      out[k] = unbindLocalCredentials(v, `${prefix}.${k}`, unboundSlots);
    }
  }
  return out;
}

/** Rebinds `{ unboundCredential: slot }` placeholders from explicit target bindings; records missing ones. */
export function rebindTargetCredentials(
  value: unknown,
  bindings: ConfigBundleTargetBindings,
  missing: Set<string>
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rebindTargetCredentials(item, bindings, missing));
  }
  if (!value || typeof value !== 'object') return value;
  const placeholder = UnboundCredentialPlaceholderSchema.safeParse(value);
  if (placeholder.success) {
    const slot = placeholder.data.unboundCredential;
    const bound = bindings.credentials[slot];
    if (!bound) {
      missing.add(slot);
      return value;
    }
    return bound;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = rebindTargetCredentials(v, bindings, missing);
  }
  return out;
}

/**
 * Exports one scope's selected standing configuration revisions as a portable secret-free Setup
 * Bundle v1 (S2 §4.8). Local Vault references become `{ unboundCredential: slot }` placeholders.
 */
export function exportConfigBundleInTx(args: {
  readonly tx: ConfigSqlHandle;
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly keys?:
    | readonly { readonly kind: ConfigKindId; readonly instanceId: string }[]
    | undefined;
  readonly descriptors?: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> | undefined;
  readonly optionalContent?:
    | readonly { readonly path: string; readonly bytes: Uint8Array }[]
    | undefined;
}): ExportedConfigBundle {
  const descriptors = args.descriptors ?? STANDARD_CONFIG_KIND_DESCRIPTORS;
  const targetKeys: ConfigEntityKey[] = args.keys
    ? args.keys.map((k) =>
        ConfigEntityKeySchema.parse({
          scopeKind: args.scopeKind,
          ownerId: args.ownerId,
          kind: k.kind,
          instanceId: k.instanceId,
        })
      )
    : listConfigHeadsInTx(args.tx, {
        scopeKind: args.scopeKind,
        ownerId: args.ownerId,
        includeRemoved: false,
      })
        .filter((row) => descriptors.has(row.kind))
        .map((row) =>
          ConfigEntityKeySchema.parse({
            scopeKind: row.scope_kind,
            ownerId: row.owner_id,
            kind: row.kind,
            instanceId: row.instance_id,
          })
        );

  if (targetKeys.length === 0) {
    throw new OperationError(
      'invalid_request',
      'Setup Bundle export requires at least one standing configuration key.',
      400
    );
  }

  const documents: ConfigBundleDocumentEntry[] = [];
  const files: Record<string, string> = {};
  const unboundSlots = new Set<string>();

  for (const key of targetKeys) {
    const descriptor = descriptors.get(key.kind);
    if (!descriptor) {
      throw new OperationError(
        'invalid_request',
        `Unsupported configuration kind in bundle export: ${key.kind}.`,
        400
      );
    }
    const head = readConfigHeadInTx(args.tx, descriptor, key);
    if (!head || head.removed || !head.document) {
      throw new OperationError(
        'not_found',
        `Standing configuration key ${key.kind}/${key.instanceId} is absent or removed.`,
        404
      );
    }
    const sanitized = unbindLocalCredentials(
      head.document,
      `${key.kind}:${key.instanceId}`,
      unboundSlots
    );
    assertNoRawSecretsInValue(sanitized, `${key.kind}/${key.instanceId}`);
    const text = `${JSON.stringify(sanitized, null, 2)}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    const digest = `sha256:${sha256Hex(text)}`;
    const safeInstance = key.instanceId.replace(/[^A-Za-z0-9._-]/g, '_');
    const path = `documents/${key.kind}/${safeInstance}.json`;
    files[path] = text;
    documents.push({
      kind: key.kind,
      instanceId: key.instanceId,
      path,
      documentVersion: descriptor.documentVersion,
      byteLength,
      digest,
    });
  }

  const contentEntries = (args.optionalContent ?? []).map((item) => ({
    path: item.path,
    byteLength: item.bytes.byteLength,
    digest: `sha256:${sha256Hex(item.bytes)}`,
  }));

  const manifest = ConfigBundleManifestV1Schema.parse({
    schemaVersion: 1,
    requiredFeatures: [],
    scopeKind: args.scopeKind,
    documents,
    ...(contentEntries.length > 0 ? { content: contentEntries } : {}),
  });

  return {
    manifest,
    files,
    unboundCredentials: [...unboundSlots].sort(),
  };
}

/**
 * Validates, previews (`dryRun: true`), or atomically applies (`dryRun: false`) a Setup Bundle v1
 * in ONE target database (S2 §4.8).
 *
 * Enforces:
 * - Strict manifest validation (refuses backups, exports, mixed scopes, duplicate paths/keys).
 * - Exact byte-length and SHA-256 verification for every document and optional content entry.
 * - Explicit target bindings for every `{ unboundCredential }` placeholder (refuses unresolved slots on apply).
 * - Pre-change Policy authorization for EVERY member before committing ANY member (all-or-none).
 * - Expected head revision check per member against one pre-state.
 */
export interface ConfigBundlePreparedCheckMember {
  readonly key: ConfigEntityKey;
  readonly keyString: string;
  readonly action: 'create' | 'replace';
  readonly expectedRevisionId: string | null;
  readonly previousDoc: unknown | null;
  readonly parsedDoc: unknown;
  readonly documentDigest: string;
  readonly widening: boolean;
  readonly removesChannelRefusal: boolean;
  readonly unavailableDependents: readonly string[];
}

export function applyConfigBundleInTx(args: {
  readonly tx: ConfigSqlHandle;
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly targetGeneration: string;
  readonly expectedRevisions: Readonly<Record<string, string | null>>;
  readonly manifest: unknown;
  readonly files: Readonly<Record<string, string>>;
  readonly bindings?: Partial<ConfigBundleTargetBindings> | undefined;
  readonly dryRun: boolean;
  readonly proposer: ActorRef;
  readonly reason: string;
  readonly requestId: string;
  readonly requestKeyPrefix?: string | undefined;
  readonly commandInputHash?: string | undefined;
  readonly decisionIdPrefix: string;
  readonly auditEventIdPrefix: string;
  readonly publishedAt: string;
  readonly authorizer: ConfigPolicyAuthorizer;
  readonly validateResultingSet?:
    | ((allMembers: readonly ConfigBundlePreparedCheckMember[]) => void)
    | undefined;
  readonly checkMember?:
    | ((
        member: ConfigBundlePreparedCheckMember,
        allMembers: readonly ConfigBundlePreparedCheckMember[]
      ) => void)
    | undefined;
  readonly recordMember?:
    | ((
        member: ConfigBundlePreparedCheckMember,
        allMembers: readonly ConfigBundlePreparedCheckMember[]
      ) => {
        readonly decisionId: string;
        readonly auditEventId: string;
      })
    | undefined;
  readonly descriptors?: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> | undefined;
  readonly verifyDestinationContentDigest?: (path: string, expectedDigest: string) => boolean;
}): ConfigBundleApplyResult {
  const descriptors = args.descriptors ?? STANDARD_CONFIG_KIND_DESCRIPTORS;
  const manifestParsed = ConfigBundleManifestV1Schema.safeParse(args.manifest);
  if (!manifestParsed.success) {
    throw new OperationError(
      'invalid_request',
      `Invalid Setup Bundle manifest: ${manifestParsed.error.issues[0]?.message ?? 'schema check failed'}.`,
      400
    );
  }
  const manifest = manifestParsed.data;
  if (manifest.scopeKind !== args.scopeKind) {
    throw new OperationError(
      'invalid_request',
      `Mixed-scope Setup Bundle refused: manifest scopeKind is "${manifest.scopeKind}", target scopeKind is "${args.scopeKind}".`,
      400
    );
  }

  // Verify every included file byte length and digest against manifest inventory.
  const expectedPaths = new Set(manifest.documents.map((d) => d.path));
  for (const actualPath of Object.keys(args.files)) {
    if (!expectedPaths.has(actualPath)) {
      throw new OperationError(
        'invalid_request',
        `Unlisted Setup Bundle member file: ${actualPath}.`,
        400
      );
    }
  }
  for (const contentEntry of manifest.content ?? []) {
    const ok =
      args.verifyDestinationContentDigest?.(contentEntry.path, contentEntry.digest) ?? false;
    if (!ok) {
      throw new OperationError(
        'missing_content_digest',
        `Setup Bundle required content digest missing or mismatched at ${contentEntry.path} (${contentEntry.digest}).`,
        409
      );
    }
  }

  const bindings = ConfigBundleTargetBindingsSchema.parse(args.bindings ?? {});
  const missingBindings = new Set<string>();

  interface PreparedMember {
    readonly key: ConfigEntityKey;
    readonly keyString: string;
    readonly descriptor: AnyConfigKindDescriptor;
    readonly action: 'create' | 'replace';
    readonly expectedRevisionId: string | null;
    readonly previousDoc: unknown | null;
    readonly reboundText: string;
    readonly parsedDoc: unknown;
    readonly documentDigest: string;
    readonly widening: boolean;
    readonly removesChannelRefusal: boolean;
    readonly unavailableDependents: readonly string[];
    readonly horizons: readonly ConfigFieldHorizon[];
    readonly warnings: readonly ConfigExtensionWarning[];
  }

  const prepared: PreparedMember[] = [];
  const seenKeys = new Set<string>();

  for (const entry of manifest.documents) {
    const meta = CONFIG_KIND_METADATA[entry.kind];
    if (!meta || !meta.supportedScopes.includes(args.scopeKind)) {
      throw new OperationError(
        'invalid_request',
        `Bundle member "${entry.kind}/${entry.instanceId}" is not valid in scope "${args.scopeKind}".`,
        400
      );
    }
    const descriptor = descriptors.get(entry.kind);
    if (!descriptor) {
      throw new OperationError(
        'invalid_request',
        `Unregistered descriptor for bundle kind "${entry.kind}".`,
        400
      );
    }
    const rawText = args.files[entry.path];
    if (typeof rawText !== 'string') {
      throw new OperationError(
        'invalid_request',
        `Missing Setup Bundle document bytes at ${entry.path}.`,
        400
      );
    }
    const actualBytes = Buffer.byteLength(rawText, 'utf8');
    const actualDigest = `sha256:${sha256Hex(rawText)}`;
    if (actualBytes !== entry.byteLength || actualDigest !== entry.digest) {
      throw new OperationError(
        'invalid_request',
        `Setup Bundle integrity mismatch for ${entry.path} (expected ${entry.digest}/${entry.byteLength}B, got ${actualDigest}/${actualBytes}B).`,
        400
      );
    }

    const key = ConfigEntityKeySchema.parse({
      scopeKind: args.scopeKind,
      ownerId: args.ownerId,
      kind: entry.kind,
      instanceId: entry.instanceId,
    });
    const keyString = `${key.kind}/${key.instanceId}`;
    if (seenKeys.has(keyString)) {
      throw new OperationError(
        'invalid_request',
        `Duplicate Setup Bundle member key: ${keyString}.`,
        400
      );
    }
    seenKeys.add(keyString);

    const rawObj = parseStrictConfigJsonc(rawText, undefined, entry.path);
    assertNoRawSecretsInValue(rawObj, entry.path);
    const rebound = rebindTargetCredentials(rawObj, bindings, missingBindings);

    if (missingBindings.size > 0 && args.dryRun) {
      // Collect all missing bindings across the bundle during dry-run.
      continue;
    }
    if (missingBindings.size > 0) {
      throw new OperationError(
        'unbound_credentials_required',
        `Setup Bundle has unresolved credential placeholders: ${[...missingBindings].sort().join(', ')}.`,
        400
      );
    }

    const parsed = descriptor.parseDocument(rebound, key);
    const currentHead = readConfigHeadInTx(args.tx, descriptor, key);
    const diff = descriptor.diff({
      key,
      base: currentHead?.document ?? null,
      next: parsed.document,
      remove: false,
    });
    if (!diff.nonLockoutOk) {
      throw new OperationError(
        'policy_no_administrator_left',
        `Bundle member ${keyString} refused: would lock out deployment administrators.`,
        409
      );
    }

    // Check PRE-CHANGE Policy authority for EVERY member before writing anything (ENG-NO-CEILING-FILE-1228).
    const action: 'create' | 'replace' = currentHead === null ? 'create' : 'replace';
    const removesChannelRefusal =
      key.kind === 'workspace.settings' &&
      (currentHead?.document as { channels?: string } | null)?.channels === 'off' &&
      (parsed.document as { channels?: string }).channels !== 'off';
    const auth = args.authorizer({
      actor: args.proposer,
      action,
      key,
      widening: diff.widening,
      removesChannelRefusal,
    });
    if (!auth.allowed) {
      throw new OperationError(
        'forbidden',
        auth.reason ?? `Not authorized to apply bundle member ${keyString}.`,
        403
      );
    }

    if (!Object.hasOwn(args.expectedRevisions, keyString)) {
      throw new OperationError(
        'config_revision_conflict',
        `Bundle apply requires explicit expectedRevisionId (or null for first creation) for ${keyString}.`,
        409
      );
    }
    const expectedRevisionId = args.expectedRevisions[keyString] ?? null;
    const currentId = currentHead?.revisionId ?? null;
    if (currentId !== expectedRevisionId) {
      throw new OperationError(
        'config_revision_conflict',
        `Stale base for bundle member ${keyString}: expected ${expectedRevisionId ?? 'absent'}, current head is ${currentId ?? 'absent'}.`,
        409
      );
    }

    prepared.push({
      key,
      keyString,
      descriptor,
      action,
      expectedRevisionId,
      previousDoc: currentHead?.document ?? null,
      reboundText: `${JSON.stringify(rebound, null, 2)}\n`,
      parsedDoc: parsed.document,
      documentDigest: descriptor.computeDocumentDigest(parsed.document),
      widening: diff.widening,
      removesChannelRefusal,
      unavailableDependents: diff.unavailableDependents,
      horizons: diff.horizons,
      warnings: parsed.warnings,
    });
  }

  if (args.dryRun) {
    return {
      dryRun: true,
      scopeKind: args.scopeKind,
      ownerId: args.ownerId,
      missingBindings: [...missingBindings].sort(),
      results: prepared.map((m) => ({
        key: m.key,
        revisionId: null,
        documentDigest: m.documentDigest,
        horizons: m.horizons,
        warnings: m.warnings,
      })),
    };
  }

  if (missingBindings.size > 0) {
    throw new OperationError(
      'unbound_credentials_required',
      `Setup Bundle has unresolved credential placeholders: ${[...missingBindings].sort().join(', ')}.`,
      400
    );
  }

  const preparedChecks: readonly ConfigBundlePreparedCheckMember[] = prepared.map((member) => ({
    key: member.key,
    keyString: member.keyString,
    action: member.action,
    expectedRevisionId: member.expectedRevisionId,
    previousDoc: member.previousDoc,
    parsedDoc: member.parsedDoc,
    documentDigest: member.documentDigest,
    widening: member.widening,
    removesChannelRefusal: member.removesChannelRefusal,
    unavailableDependents: member.unavailableDependents,
  }));

  // Phase 1b: Validate the complete resulting set and authorize EVERY prepared member BEFORE any
  // evidence or revision is written (all-or-none).
  args.validateResultingSet?.(preparedChecks);
  if (args.checkMember) {
    for (const member of preparedChecks) {
      args.checkMember(member, preparedChecks);
    }
  }

  // Phase 2: All checks passed on the entire bundle — record real evidence and commit every member
  // inside the caller's single transaction.
  const requestKeyPrefix = args.requestKeyPrefix ?? args.requestId;
  const results: ConfigBundleMemberResult[] = [];
  for (const [idx, member] of prepared.entries()) {
    const checkInput = preparedChecks[idx]!;
    const recordedIds = args.recordMember
      ? args.recordMember(checkInput, preparedChecks)
      : {
          decisionId: `${args.decisionIdPrefix}:${idx}`,
          auditEventId: `${args.auditEventIdPrefix}:${idx}`,
        };
    const memberRequestKey = `${requestKeyPrefix}:${member.keyString}`;
    if (args.commandInputHash) {
      const published = publishConfigRevisionInTx(args.tx, member.descriptor, {
        key: member.key,
        expectedRevisionId: member.expectedRevisionId,
        document: member.parsedDoc,
        proposer: args.proposer,
        reason: args.reason,
        decisionId: recordedIds.decisionId,
        auditEventId: recordedIds.auditEventId,
        publishedAt: args.publishedAt,
        targetGeneration: args.targetGeneration,
        requestKey: memberRequestKey,
        inputHash: args.commandInputHash,
      });
      results.push({
        key: member.key,
        revisionId: published.revision.revisionId,
        documentDigest: published.revision.documentDigest,
        horizons: member.horizons,
        warnings: member.warnings,
      });
    } else {
      const applied = applyTextConfigChangeInTx({
        tx: args.tx,
        descriptor: member.descriptor,
        key: member.key,
        expectedRevisionId: member.expectedRevisionId,
        text: member.reboundText,
        remove: false,
        proposer: args.proposer,
        reason: args.reason,
        decisionId: recordedIds.decisionId,
        auditEventId: recordedIds.auditEventId,
        publishedAt: args.publishedAt,
        targetGeneration: args.targetGeneration,
        requestKey: memberRequestKey,
        authorizer: args.authorizer,
      });
      results.push({
        key: member.key,
        revisionId: applied.revision.revisionId,
        documentDigest: applied.revision.documentDigest,
        horizons: applied.diff.horizons,
        warnings: applied.warnings,
      });
    }
  }

  return {
    dryRun: false,
    scopeKind: args.scopeKind,
    ownerId: args.ownerId,
    missingBindings: [],
    results,
  };
}
