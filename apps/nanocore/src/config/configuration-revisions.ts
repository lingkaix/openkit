import { randomUUID } from 'node:crypto';
import type { ActorRef, CoreOwnerModuleId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { type ParseError, parse, parseTree, printParseErrorCode } from 'jsonc-parser';
import { z } from 'zod';
import { acquireDataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { OperationError } from '../operation-error-core.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type EarlierRequest,
  type SealedStorageOperationBundle,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
  type WorkspaceViewRequest,
} from '../storage/core-write-operation-table.js';
import {
  type RevisionGenerationContext,
  readRevisionGenerationContextInTx,
} from '../storage/installation-audit.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { configReviewMismatch } from './config-spine-sql.js';

export type { RevisionGenerationContext };

/** Closed scopes supported by Configuration revision operations (Server or Workspace). */
export type RevisionScope =
  | { readonly kind: 'server' }
  | { readonly kind: 'workspace'; readonly workspaceId: string };

/** Closed origin discriminator for immutable revisions. */
export type RevisionOrigin =
  | 'shipped-defaults'
  | 'admitted-import'
  | 'publication'
  | 'restore-authority-narrowing';

/** Typed initial provenance (no untyped JSON bag). */
export interface RevisionInitialProvenance {
  readonly sourceIdentity: string;
  readonly sourceFormat: string;
  readonly sourceDigest: string;
  readonly sourceReason: string | null;
  readonly sourceActor: { readonly kind: ActorRef['kind']; readonly id: string } | null;
  readonly sourceDecisionId: string | null;
}

/** Typed publication provenance for an authorized revision write. */
export interface RevisionPublicationProvenance {
  readonly proposer: { readonly kind: 'human' | 'agent'; readonly id: string };
  readonly rationale: string;
  readonly decisionId: string;
  readonly decidingActor: ActorRef;
  readonly requestKey: string;
  readonly originalInputHash: string;
  readonly targetGenerationDigest: string;
  readonly candidate: {
    readonly artifactId: string;
    readonly artifactVersion: number;
    readonly contentDigest: string;
  } | null;
  readonly approvalRequestId: string | null;
  readonly rollbackSourceRevisionId: string | null;
}

/** Complete immutable stored revision record for a registered kind. */
export interface StoredRevisionRecord<TDoc> {
  readonly scope: RevisionScope;
  readonly revisionId: string;
  readonly predecessorRevisionId: string | null;
  readonly origin: RevisionOrigin;
  readonly contentDigest: string;
  readonly documentSchemaVersion: number;
  readonly requiredFormatVersion: number;
  readonly document: TDoc;
  readonly initial: RevisionInitialProvenance | null;
  readonly publication: RevisionPublicationProvenance | null;
  /** A mandatory restore effect is not a discretionary publication. Its Audit links the restore. */
  readonly restore?: {
    readonly decidingActor: {
      readonly kind: 'system';
      readonly id: 'openkit-restore';
      readonly responsibleUserId: string | null;
    };
    readonly requestKey: string;
    readonly originalInputHash: string;
    readonly targetGenerationDigest: string;
  };
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly extensions: { readonly schemaVersion: 1 } | null;
}

/** Pagination window for revision history reads (newest first). */
export interface RevisionHistoryPageInput {
  readonly afterPublishedAt?: string | undefined;
  readonly afterRevisionId?: string | undefined;
  readonly limit?: number | undefined;
}

/** One page of immutable revisions alongside the current head pointer. */
export interface RevisionHistoryPage<TDoc> {
  readonly scope: RevisionScope;
  readonly headRevisionId: string;
  readonly revisions: readonly StoredRevisionRecord<TDoc>[];
  readonly more: boolean;
}

/** Comparison of any two immutable revisions of the same scope. */
export interface RevisionCompareResult<TDoc, TDiff> {
  readonly scope: RevisionScope;
  readonly headRevisionId: string;
  readonly base: StoredRevisionRecord<TDoc>;
  readonly target: StoredRevisionRecord<TDoc>;
  readonly diff: TDiff;
}

/** Editable text export of one immutable revision (revision metadata travels separately). */
export interface RevisionExportResult {
  readonly scope: RevisionScope;
  readonly headRevisionId: string;
  readonly revisionId: string;
  readonly contentDigest: string;
  readonly documentSchemaVersion: number;
  readonly text: string;
}

/** Dry-run preview result binding the exact proposed edit and current generation context. */
export interface RevisionPreviewResult<TDoc, TDiff> {
  readonly scope: RevisionScope;
  readonly baseRevisionId: string;
  readonly baseContentDigest: string;
  readonly proposedDocument: TDoc;
  readonly proposedContentDigest: string;
  readonly diff: TDiff;
  readonly generation: RevisionGenerationContext;
  readonly reviewContextDigest: string;
  readonly valid: true;
}

/** Committed publication result (always active in target scope, never persisted-but-inactive). */
export interface RevisionPublishResult {
  readonly outcome: 'active';
  readonly scope: RevisionScope;
  readonly revisionId: string;
  readonly predecessorRevisionId: string;
  readonly contentDigest: string;
  readonly decisionId: string;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly targetGenerationDigest: string;
  readonly replayed: boolean;
}

/** Committed initial revision result (shipped defaults or admitted import). */
export interface RevisionInitializeResult {
  readonly outcome: 'initialized';
  readonly scope: RevisionScope;
  readonly origin: 'shipped-defaults' | 'admitted-import';
  readonly revisionId: string;
  readonly contentDigest: string;
  readonly auditEventId: string;
  readonly alreadyInitialized: boolean;
}

/** Outcome of inspecting a scoped publication request after a lost reply or retry. */
export type RevisionRequestInspection =
  | { readonly status: 'not-found' }
  | { readonly status: 'active'; readonly result: RevisionPublishResult };

/** Typed contract that a registered configuration kind supplies to the Configuration owner. */
export interface ConfigurationRevisionKind<
  TKind extends string = string,
  TDoc = unknown,
  TDiff = unknown,
  TPreviewInput = unknown,
  TPublishInput = unknown,
  TInitInput = unknown,
  TAuth = unknown,
> {
  readonly kind: TKind;
  readonly ownerModule: CoreOwnerModuleId;
  readonly supportedScopes: readonly RevisionScope['kind'][];
  readonly schemaVersion: number;
  readonly requiredFormatVersion: number;
  readonly maxTextBytes: number;
  readonly codec: {
    readonly parseDocument: (scope: RevisionScope, raw: unknown) => TDoc;
    readonly parseText: (scope: RevisionScope, text: string) => TDoc;
    readonly formatExportText: (scope: RevisionScope, document: TDoc) => string;
    readonly contentDigest: (document: TDoc) => string;
    readonly validateExtensions: (rawJson: string | null) => { readonly schemaVersion: 1 } | null;
  };
  readonly store: {
    readonly readHeadIdInTx: (tx: StorageReadTx, scope: RevisionScope) => string | null;
    readonly readRevisionInTx: (
      tx: StorageReadTx,
      scope: RevisionScope,
      revisionId: string
    ) => StoredRevisionRecord<TDoc> | null;
    readonly listRevisionsInTx: (
      tx: StorageReadTx,
      scope: RevisionScope,
      page: {
        readonly afterPublishedAt?: string;
        readonly afterRevisionId?: string;
        readonly limit: number;
      }
    ) => { readonly items: readonly StoredRevisionRecord<TDoc>[]; readonly more: boolean };
    readonly findByRequestKeyInTx: (
      tx: StorageReadTx,
      scope: RevisionScope,
      requestKey: string
    ) => StoredRevisionRecord<TDoc> | null;
    readonly writeInitialInTx: (
      tx: StorageWriteTx,
      scope: RevisionScope,
      record: StoredRevisionRecord<TDoc>
    ) => void;
    readonly writePublicationInTx: (
      tx: StorageWriteTx,
      scope: RevisionScope,
      expectedHeadRevisionId: string,
      record: StoredRevisionRecord<TDoc>
    ) => void;
  };
  readonly compare: {
    readonly diff: (
      ctx: StorageReadContext,
      scope: RevisionScope,
      base: StoredRevisionRecord<TDoc>,
      proposed: TDoc,
      options?: { readonly rollbackSourceRevisionId?: string | undefined }
    ) => TDiff;
    readonly canonicalPreviewInput: (
      scope: RevisionScope,
      input: TPreviewInput
    ) => {
      readonly proposed: TDoc;
      readonly expectedHeadRevisionId: string;
      readonly canonicalInput: Record<string, unknown>;
      readonly rollbackSourceRevisionId?: string | undefined;
    };
    readonly canonicalPublishInput: (
      scope: RevisionScope,
      input: TPublishInput
    ) => {
      readonly requestId: string;
      readonly requestKey: string;
      readonly expectedHeadRevisionId: string;
      readonly proposed: TDoc;
      readonly canonicalInput: Record<string, unknown>;
      readonly originalInputHash: string;
      readonly semanticInput: Record<string, unknown>;
      readonly rollbackSourceRevisionId?: string | undefined;
      readonly reviewContextDigest?: string | undefined;
      readonly candidate?:
        | {
            readonly artifactId: string;
            readonly artifactVersion: number;
            readonly contentDigest: string;
          }
        | undefined;
      readonly approvalRequestId?: string | undefined;
    };
    readonly derivePublicationRevisionId: (args: {
      readonly scope: RevisionScope;
      readonly targetGenerationDigest: string;
      readonly predecessorRevisionId: string;
      readonly decisionId: string;
      readonly contentDigest: string;
    }) => string;
    readonly deriveInitialRevisionId: (args: {
      readonly origin: 'shipped-defaults' | 'admitted-import';
      readonly scope: RevisionScope;
      readonly sourceIdentity: string;
      readonly documentSchemaVersion: number;
      readonly contentDigest: string;
      readonly auditEventId: string;
    }) => string;
  };
  readonly authority: {
    readonly previewInputSchema: z.ZodType<TPreviewInput>;
    readonly publishInputSchema: z.ZodType<TPublishInput>;
    readonly initInputSchema: z.ZodType<TInitInput>;
    readonly readsWorkspacesForPreview: (
      scope: RevisionScope,
      input: TPreviewInput
    ) => readonly WorkspaceViewRequest[];
    readonly readsWorkspacesForPublish: (
      scope: RevisionScope,
      input: TPublishInput
    ) => readonly WorkspaceViewRequest[];
    readonly predecessorWorkspaceIds?: (scope: RevisionScope, base: TDoc) => readonly string[];
    readonly relevantWorkspaceIdsForPreview: (
      scope: RevisionScope,
      input: TPreviewInput
    ) => readonly string[];
    readonly relevantWorkspaceIdsForPublish: (
      scope: RevisionScope,
      input: TPublishInput
    ) => readonly string[];
    readonly authorizeReadInTx: (
      ctx: StorageReadContext,
      scope: RevisionScope,
      caller: StorageCaller,
      mode: 'head' | 'history' | 'compare' | 'export' | 'preview' | 'inspect',
      publication?: TPublishInput
    ) => void;
    readonly evaluatePublishInTx: (
      ctx: StorageReadContext,
      scope: RevisionScope,
      head: StoredRevisionRecord<TDoc>,
      generation: RevisionGenerationContext,
      reviewContextDigest: string,
      input: TPublishInput,
      nowMs: number
    ) => TAuth;
    readonly recordPublicationEvidenceInTx: (
      ctx: StorageWriteContext,
      scope: RevisionScope,
      auth: TAuth,
      prepared: {
        readonly predecessorRevisionId: string;
        readonly contentDigest: string;
        readonly targetGenerationDigest: string;
        readonly originalInputHash: string;
        readonly requestKey: string;
        readonly proposed: TDoc;
        readonly rollbackSourceRevisionId: string | null;
        readonly candidate: {
          readonly artifactId: string;
          readonly artifactVersion: number;
          readonly contentDigest: string;
        } | null;
        readonly approvalRequestId: string | null;
      },
      nowMs: number
    ) => {
      readonly decisionId: string;
      readonly auditEventId: string;
      readonly decidingActor: ActorRef;
      readonly proposer: { readonly kind: 'human' | 'agent'; readonly id: string };
      readonly rationale: string;
    };
    readonly recheckBeforeCommitInTx: (
      ctx: StorageReadContext,
      scope: RevisionScope,
      input: TPublishInput,
      writtenRevisionId: string,
      nowMs: number
    ) => void;
    readonly inspectPriorRequestOnMissInTx: (
      tx: StorageReadTx,
      scope: RevisionScope,
      requestKey: string,
      expectedInputHash: string
    ) => EarlierRequest;
    readonly prepareInitialInTx: (
      ctx: StorageWriteContext,
      scope: RevisionScope,
      input: TInitInput,
      nowMs: number
    ) => {
      readonly alreadyCommitted?: StoredRevisionRecord<TDoc> | undefined;
      readonly record?: StoredRevisionRecord<TDoc> | undefined;
    };
    readonly withOfflineWorkspaceApproval?: (
      dataRoot: string,
      workspaceId: string,
      input: TPublishInput,
      publish: () => Promise<RevisionPublishResult>
    ) => Promise<RevisionPublishResult>;
    readonly verifyOfflineConfirmation?: (
      dataRoot: string,
      scope: RevisionScope,
      input: TPublishInput,
      confirmation: OfflineApplyConfirmation
    ) => TPublishInput;
  };
}

/** Explicit confirmation required for offline break-glass revision publication while Core is stopped. */
export interface OfflineApplyConfirmation {
  readonly scope: RevisionScope;
  readonly baseRevisionId: string;
  readonly proposedContentDigest: string;
  readonly reason: string;
}

const RevisionScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('server') }),
  z.strictObject({ kind: z.literal('workspace'), workspaceId: z.string().min(1) }),
]);

/**
 * Strictly parses bounded JSONC text into an object, rejecting syntax errors and duplicate keys at
 * any nesting depth before object decoding. Comments are ignored and never decide authority.
 */
export function parseStrictRevisionJsonc(
  text: string,
  maxBytes: number,
  sourceName = 'revision JSONC'
): Record<string, unknown> {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new OperationError(
      'invalid_request',
      `${sourceName} exceeds the maximum allowed size of ${maxBytes} bytes.`,
      400
    );
  }
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0 || !tree || tree.type !== 'object') {
    const detail = errors
      .map((error) => `${printParseErrorCode(error.error)}@${error.offset}`)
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

/** Computes the canonical review-context digest binding exact scope, base, input, and generation. */
export function computeReviewContextDigest(input: {
  readonly kind: string;
  readonly scope:
    | RevisionScope
    | { readonly kind: 'server' | 'workspace' | 'user'; readonly ownerId: string };
  readonly expectedHeadRevisionId: string | readonly (readonly [string, string | null])[];
  readonly canonicalInput: Record<string, unknown>;
  readonly generationDigest: string;
}): string {
  return policyDigest([
    'openkit.config-revision.review-context.v1',
    input.kind,
    input.scope,
    input.expectedHeadRevisionId,
    input.canonicalInput,
    input.generationDigest,
  ]);
}

function coreTxOf(
  ctx: StorageReadContext | StorageWriteContext,
  scope: RevisionScope
): StorageReadTx {
  if (scope.kind === 'server') {
    return 'readTx' in ctx ? ctx.readTx : ctx.tx;
  }
  if (!ctx.coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'revision-core-view-required',
      stage: 'validate',
    });
  }
  return ctx.coreTx;
}

function assertScopeSupported(
  kind: ConfigurationRevisionKind<any, any, any, any, any, any, any>,
  scope: RevisionScope
): void {
  if (!kind.supportedScopes.includes(scope.kind)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: kind.ownerModule,
      check: 'revision-scope-unsupported',
      stage: 'validate',
    });
  }
}

function requireHeadRevisionInTx<TDoc>(
  kind: ConfigurationRevisionKind<any, TDoc, any, any, any, any, any>,
  tx: StorageReadTx,
  scope: RevisionScope
): StoredRevisionRecord<TDoc> {
  const headId = kind.store.readHeadIdInTx(tx, scope);
  if (!headId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: kind.ownerModule,
      check: 'revision-head-missing',
      stage: 'validate',
    });
  }
  const head = kind.store.readRevisionInTx(tx, scope, headId);
  if (!head) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: kind.ownerModule,
      check: 'revision-head-dangling',
      stage: 'validate',
    });
  }
  return head;
}

function projectPublishResultFromRevision<TDoc>(
  record: StoredRevisionRecord<TDoc>,
  replayed: boolean
): RevisionPublishResult {
  if (record.origin !== 'publication' || !record.publication || !record.predecessorRevisionId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'revision-publication-record-incomplete',
      stage: 'validate',
    });
  }
  return {
    outcome: 'active',
    scope: record.scope,
    revisionId: record.revisionId,
    predecessorRevisionId: record.predecessorRevisionId,
    contentDigest: record.contentDigest,
    decisionId: record.publication.decisionId,
    auditEventId: record.auditEventId,
    publishedAt: record.publishedAt,
    targetGenerationDigest: record.publication.targetGenerationDigest,
    replayed,
  };
}

/**
 * Builds the single sealed Storage Worker operation bundle for one registered configuration kind.
 * Uses the kind's declared `CoreOwnerModuleId` so Configuration never imports kind internals.
 */
export function createKindRevisionStorageOperations<
  TKind extends string,
  TDoc,
  TDiff,
  TPreviewInput,
  TPublishInput,
  TInitInput,
  TAuth,
>(
  kind: ConfigurationRevisionKind<
    TKind,
    TDoc,
    TDiff,
    TPreviewInput,
    TPublishInput,
    TInitInput,
    TAuth
  >
) {
  const prefix = `config-revision.${kind.kind}`;
  const rawFamilies = (['core', 'workspace'] as const).filter((family) =>
    family === 'core'
      ? kind.supportedScopes.includes('server')
      : kind.supportedScopes.includes('workspace')
  );
  if (rawFamilies.length === 0) {
    throw new Error(`Configuration revision kind "${kind.kind}" must support at least one scope.`);
  }

  const HeadReadInput = z.strictObject({
    scope: RevisionScopeSchema,
    planPublication: z.boolean().optional(),
    caller: z.unknown(),
  });
  const RevisionReadInput = z.strictObject({
    scope: RevisionScopeSchema,
    revisionId: z.string().min(1),
    caller: z.unknown(),
  });
  const HistoryListInput = z.strictObject({
    scope: RevisionScopeSchema,
    afterPublishedAt: z.string().min(1).optional(),
    afterRevisionId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    caller: z.unknown(),
  });
  const CompareReadInput = z.strictObject({
    scope: RevisionScopeSchema,
    baseRevisionId: z.string().min(1),
    targetRevisionId: z.string().min(1),
    caller: z.unknown(),
  });
  const ExportReadInput = z.strictObject({
    scope: RevisionScopeSchema,
    revisionId: z.string().min(1),
    caller: z.unknown(),
  });
  const PreviewReadInput = z.strictObject({
    scope: RevisionScopeSchema,
    input: kind.authority.previewInputSchema,
    caller: z.unknown(),
  });
  const PublishWriteInput = z.strictObject({
    scope: RevisionScopeSchema,
    predecessorViews: z
      .array(
        z.strictObject({
          workspaceId: z.string().min(1),
          expectedGeneration: z.number().int().positive(),
        })
      )
      .optional(),
    input: kind.authority.publishInputSchema,
    caller: z.unknown(),
  });
  const InitializeWriteInput = z.strictObject({
    scope: RevisionScopeSchema,
    input: kind.authority.initInputSchema,
  });
  const InspectRequestInput = z.strictObject({
    scope: RevisionScopeSchema,
    requestKey: z.string().min(1),
    expectedInputHash: z.string().min(1),
    offlineInput: kind.authority.publishInputSchema.optional(),
    caller: z.unknown(),
  });

  type HeadReadPayload = {
    readonly scope: RevisionScope;
    readonly caller: StorageCaller;
    readonly planPublication?: boolean | undefined;
  };
  type RevisionReadPayload = {
    readonly scope: RevisionScope;
    readonly revisionId: string;
    readonly caller: StorageCaller;
  };
  type HistoryListPayload = {
    readonly scope: RevisionScope;
    readonly afterPublishedAt?: string | undefined;
    readonly afterRevisionId?: string | undefined;
    readonly limit?: number | undefined;
    readonly caller: StorageCaller;
  };
  type CompareReadPayload = {
    readonly scope: RevisionScope;
    readonly baseRevisionId: string;
    readonly targetRevisionId: string;
    readonly caller: StorageCaller;
  };
  type ExportReadPayload = {
    readonly scope: RevisionScope;
    readonly revisionId: string;
    readonly caller: StorageCaller;
  };
  type PreviewReadPayload = {
    readonly scope: RevisionScope;
    readonly input: TPreviewInput;
    readonly caller: StorageCaller;
  };
  type PublishWritePayload = {
    readonly scope: RevisionScope;
    readonly predecessorViews?: readonly WorkspaceViewRequest[] | undefined;
    readonly input: TPublishInput;
    readonly caller: StorageCaller;
  };
  type InitializeWritePayload = {
    readonly scope: RevisionScope;
    readonly input: TInitInput;
  };
  type InspectRequestPayload = {
    readonly scope: RevisionScope;
    readonly requestKey: string;
    readonly expectedInputHash: string;
    readonly offlineInput?: TPublishInput | undefined;
    readonly caller: StorageCaller;
  };

  const headReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): HeadReadPayload => {
      const parsed = HeadReadInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        caller: parseStorageCaller(parsed.caller),
        planPublication: parsed.planPublication,
      };
    },
    bindSubject: (payload: HeadReadPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: HeadReadPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'head');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly scope: RevisionScope;
        readonly headRevisionId: string;
        readonly revision: StoredRevisionRecord<TDoc>;
        readonly predecessorViews?: readonly WorkspaceViewRequest[];
      },
    handler: (ctx: StorageReadContext, payload: HeadReadPayload) => {
      const revision = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      // This plans Worker views only. The write re-reads the predecessor and verifies the original review.
      const predecessorViews =
        payload.planPublication &&
        payload.scope.kind === 'server' &&
        kind.authority.predecessorWorkspaceIds
          ? readRevisionGenerationContextInTx(
              ctx.tx,
              [],
              kind.authority.predecessorWorkspaceIds(payload.scope, revision.document)
            ).workspaces.map((row) => ({
              workspaceId: row.workspaceId,
              expectedGeneration: row.activeDbGeneration,
            }))
          : undefined;
      return {
        ...(predecessorViews ? { predecessorViews } : {}),
        scope: payload.scope,
        headRevisionId: revision.revisionId,
        revision,
      };
    },
  };

  const revisionReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): RevisionReadPayload => {
      const parsed = RevisionReadInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        revisionId: parsed.revisionId,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: RevisionReadPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: RevisionReadPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'history');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly scope: RevisionScope;
        readonly headRevisionId: string;
        readonly revision: StoredRevisionRecord<TDoc> | null;
      },
    handler: (ctx: StorageReadContext, payload: RevisionReadPayload) => {
      const head = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      const revision = kind.store.readRevisionInTx(ctx.tx, payload.scope, payload.revisionId);
      return {
        scope: payload.scope,
        headRevisionId: head.revisionId,
        revision,
      };
    },
  };

  const historyListSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): HistoryListPayload => {
      const parsed = HistoryListInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        afterPublishedAt: parsed.afterPublishedAt,
        afterRevisionId: parsed.afterRevisionId,
        limit: parsed.limit ?? 50,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: HistoryListPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: HistoryListPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'history');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as RevisionHistoryPage<TDoc>,
    handler: (ctx: StorageReadContext, payload: HistoryListPayload) => {
      const head = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      const page = kind.store.listRevisionsInTx(ctx.tx, payload.scope, {
        ...(payload.afterPublishedAt ? { afterPublishedAt: payload.afterPublishedAt } : {}),
        ...(payload.afterRevisionId ? { afterRevisionId: payload.afterRevisionId } : {}),
        limit: payload.limit ?? 50,
      });
      return {
        scope: payload.scope,
        headRevisionId: head.revisionId,
        revisions: page.items,
        more: page.more,
      };
    },
  };

  const compareReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): CompareReadPayload => {
      const parsed = CompareReadInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        baseRevisionId: parsed.baseRevisionId,
        targetRevisionId: parsed.targetRevisionId,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: CompareReadPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: CompareReadPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'compare');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as RevisionCompareResult<TDoc, TDiff>,
    handler: (ctx: StorageReadContext, payload: CompareReadPayload) => {
      const head = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      const base = kind.store.readRevisionInTx(ctx.tx, payload.scope, payload.baseRevisionId);
      const target = kind.store.readRevisionInTx(ctx.tx, payload.scope, payload.targetRevisionId);
      if (!base || !target) {
        throw new StorageOperationRefusalError('not_found', {
          owner: kind.ownerModule,
          check: 'revision-compare-missing',
          stage: 'validate',
        });
      }
      const diff = kind.compare.diff(ctx, payload.scope, base, target.document);
      return {
        scope: payload.scope,
        headRevisionId: head.revisionId,
        base,
        target,
        diff,
      };
    },
  };

  const exportReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): ExportReadPayload => {
      const parsed = ExportReadInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        revisionId: parsed.revisionId,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: ExportReadPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: ExportReadPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'export');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as RevisionExportResult,
    handler: (ctx: StorageReadContext, payload: ExportReadPayload) => {
      const head = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      const revision = kind.store.readRevisionInTx(ctx.tx, payload.scope, payload.revisionId);
      if (!revision) {
        throw new StorageOperationRefusalError('not_found', {
          owner: kind.ownerModule,
          check: 'revision-export-missing',
          stage: 'validate',
        });
      }
      const text = kind.codec.formatExportText(payload.scope, revision.document);
      return {
        scope: payload.scope,
        headRevisionId: head.revisionId,
        revisionId: revision.revisionId,
        contentDigest: revision.contentDigest,
        documentSchemaVersion: revision.documentSchemaVersion,
        text,
      };
    },
  };

  const previewReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): PreviewReadPayload => {
      const parsed = PreviewReadInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        input: parsed.input,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: PreviewReadPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: PreviewReadPayload) => {
      kind.authority.authorizeReadInTx(ctx, payload.scope, payload.caller, 'preview');
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as RevisionPreviewResult<TDoc, TDiff>,
    handler: (ctx: StorageReadContext, payload: PreviewReadPayload) => {
      const head = requireHeadRevisionInTx(kind, ctx.tx, payload.scope);
      const canonical = kind.compare.canonicalPreviewInput(payload.scope, payload.input);
      if (canonical.expectedHeadRevisionId !== head.revisionId) {
        throw new StorageOperationRefusalError('conflict', {
          owner: kind.ownerModule,
          check: 'revision-preview-stale-head',
          stage: 'validate',
        });
      }
      const generation = readRevisionGenerationContextInTx(
        coreTxOf(ctx, payload.scope),
        kind.authority.relevantWorkspaceIdsForPreview(payload.scope, payload.input),
        kind.authority.predecessorWorkspaceIds?.(payload.scope, head.document)
      );
      const diff = kind.compare.diff(ctx, payload.scope, head, canonical.proposed, {
        rollbackSourceRevisionId: canonical.rollbackSourceRevisionId,
      });
      const proposedContentDigest = kind.codec.contentDigest(canonical.proposed);
      const reviewContextDigest = computeReviewContextDigest({
        kind: kind.kind,
        scope: payload.scope,
        expectedHeadRevisionId: head.revisionId,
        canonicalInput: canonical.canonicalInput,
        generationDigest: generation.generationDigest,
      });
      return {
        scope: payload.scope,
        baseRevisionId: head.revisionId,
        baseContentDigest: head.contentDigest,
        proposedDocument: canonical.proposed,
        proposedContentDigest,
        diff,
        generation,
        reviewContextDigest,
        valid: true as const,
      };
    },
  };

  const publishWriteSpec = (scopeName: 'server' | 'workspace') => ({
    kind: 'write' as const,
    readsWorkspacesOf: (payload: PublishWritePayload) => [
      ...kind.authority.readsWorkspacesForPublish(payload.scope, payload.input),
      ...(payload.predecessorViews ?? []),
    ],
    validateInput: (payload: unknown): PublishWritePayload => {
      const parsed = PublishWriteInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        predecessorViews: parsed.predecessorViews,
        input: parsed.input,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: PublishWritePayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (_ctx: StorageReadContext, _payload: PublishWritePayload) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as RevisionPublishResult,
    receipt: {
      mode: 'required' as const,
      commandName: `${prefix}.${scopeName}.publish`,
      keyFromInput: (payload: PublishWritePayload) => {
        const canonical = kind.compare.canonicalPublishInput(payload.scope, payload.input);
        return {
          requestId: canonical.requestId,
          scope:
            payload.scope.kind === 'server'
              ? { kind: kind.kind, scope: 'server' }
              : { kind: kind.kind, scope: 'workspace', workspaceId: payload.scope.workspaceId },
          semanticInput: canonical.semanticInput,
          responseKind: `${kind.kind}-revision`,
          responseId: canonical.requestKey,
        };
      },
      authorizeReplay: (ctx: StorageReadContext, payload: PublishWritePayload) => {
        kind.authority.authorizeReadInTx(
          ctx,
          payload.scope,
          payload.caller,
          'inspect',
          payload.input
        );
        const canonical = kind.compare.canonicalPublishInput(payload.scope, payload.input);
        const prior = kind.authority.inspectPriorRequestOnMissInTx(
          ctx.tx,
          payload.scope,
          canonical.requestKey,
          canonical.originalInputHash
        );
        if (prior === 'unknown' || prior === 'never-happened') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: kind.ownerModule,
            check: 'revision-replay-evidence',
            stage: 'validate',
          });
        }
        return { allowed: true as const, grant: undefined };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: PublishWritePayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) => {
        const canonical = kind.compare.canonicalPublishInput(payload.scope, payload.input);
        const prior = kind.authority.inspectPriorRequestOnMissInTx(
          tx,
          payload.scope,
          canonical.requestKey,
          canonical.originalInputHash
        );
        if (prior !== 'never-happened') return prior;
        if (expiredReceipt) return 'unknown';
        return 'never-happened';
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: PublishWritePayload) =>
        kind.compare.canonicalPublishInput(payload.scope, payload.input).requestKey,
      key: (_result: RevisionPublishResult, payload: PublishWritePayload) =>
        kind.compare.canonicalPublishInput(payload.scope, payload.input).requestKey,
      project: (
        tx: StorageReadTx,
        payload: PublishWritePayload,
        source: {
          readonly written?: unknown;
          readonly receipt?: { readonly responseId?: string } | null;
        }
      ) => {
        const canonical = kind.compare.canonicalPublishInput(payload.scope, payload.input);
        const record = kind.store.findByRequestKeyInTx(tx, payload.scope, canonical.requestKey);
        if (!record) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: kind.ownerModule,
            check: 'revision-publish-answer-missing',
            stage: 'validate',
          });
        }
        return projectPublishResultFromRevision(record, source.written === undefined);
      },
    },
    handler: (ctx: StorageWriteContext, payload: PublishWritePayload): RevisionPublishResult => {
      const canonical = kind.compare.canonicalPublishInput(payload.scope, payload.input);
      const head = requireHeadRevisionInTx(kind, ctx.readTx, payload.scope);
      const generation = readRevisionGenerationContextInTx(
        coreTxOf(ctx, payload.scope),
        kind.authority.relevantWorkspaceIdsForPublish(payload.scope, payload.input),
        kind.authority.predecessorWorkspaceIds?.(payload.scope, head.document)
      );
      const reviewContextDigest = computeReviewContextDigest({
        kind: kind.kind,
        scope: payload.scope,
        expectedHeadRevisionId: head.revisionId,
        canonicalInput: canonical.canonicalInput,
        generationDigest: generation.generationDigest,
      });
      const mismatch = configReviewMismatch(
        {
          expectedRevision: canonical.expectedHeadRevisionId,
          reviewContextDigest: canonical.reviewContextDigest,
        },
        { expectedRevision: head.revisionId, reviewContextDigest }
      );
      if (mismatch) {
        throw new StorageOperationRefusalError('conflict', {
          owner: kind.ownerModule,
          check:
            mismatch === 'head' ? 'revision-publish-stale-head' : 'revision-review-context-stale',
          stage: 'apply',
        });
      }
      const nowMs = Date.now();
      const auth = kind.authority.evaluatePublishInTx(
        {
          tx: ctx.readTx,
          dbKey: ctx.dbKey,
          scope: ctx.scope,
          generation: ctx.generation,
          coreTx: ctx.coreTx,
          workspaceViews: ctx.workspaceViews,
          dataRoot: ctx.dataRoot,
        },
        payload.scope,
        head,
        generation,
        reviewContextDigest,
        payload.input,
        nowMs
      );
      const contentDigest = kind.codec.contentDigest(canonical.proposed);
      const evidence = kind.authority.recordPublicationEvidenceInTx(
        ctx,
        payload.scope,
        auth,
        {
          predecessorRevisionId: head.revisionId,
          contentDigest,
          targetGenerationDigest: generation.generationDigest,
          originalInputHash: canonical.originalInputHash,
          requestKey: canonical.requestKey,
          proposed: canonical.proposed,
          rollbackSourceRevisionId: canonical.rollbackSourceRevisionId ?? null,
          candidate: canonical.candidate ?? null,
          approvalRequestId: canonical.approvalRequestId ?? null,
        },
        nowMs
      );
      const revisionId = kind.compare.derivePublicationRevisionId({
        scope: payload.scope,
        targetGenerationDigest: generation.generationDigest,
        predecessorRevisionId: head.revisionId,
        decisionId: evidence.decisionId,
        contentDigest,
      });
      const record: StoredRevisionRecord<TDoc> = {
        scope: payload.scope,
        revisionId,
        predecessorRevisionId: head.revisionId,
        origin: 'publication',
        contentDigest,
        documentSchemaVersion: kind.schemaVersion,
        requiredFormatVersion: kind.requiredFormatVersion,
        document: canonical.proposed,
        initial: null,
        publication: {
          proposer: evidence.proposer,
          rationale: evidence.rationale,
          decisionId: evidence.decisionId,
          decidingActor: evidence.decidingActor,
          requestKey: canonical.requestKey,
          originalInputHash: canonical.originalInputHash,
          targetGenerationDigest: generation.generationDigest,
          candidate: canonical.candidate ?? null,
          approvalRequestId: canonical.approvalRequestId ?? null,
          rollbackSourceRevisionId: canonical.rollbackSourceRevisionId ?? null,
        },
        auditEventId: evidence.auditEventId,
        publishedAt: new Date(nowMs).toISOString(),
        extensions: null,
      };
      kind.store.writePublicationInTx(ctx.tx, payload.scope, head.revisionId, record);
      return projectPublishResultFromRevision(record, false);
    },
    beforeCommit: (ctx: StorageReadContext, payload: PublishWritePayload) => {
      const headId = kind.store.readHeadIdInTx(ctx.tx, payload.scope);
      if (!headId) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: kind.ownerModule,
          check: 'revision-before-commit-head-missing',
          stage: 'commit',
        });
      }
      kind.authority.recheckBeforeCommitInTx(ctx, payload.scope, payload.input, headId, Date.now());
    },
  });

  const initializeWriteSpec = {
    kind: 'write' as const,
    validateInput: (payload: unknown): InitializeWritePayload => {
      const parsed = InitializeWriteInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return parsed;
    },
    bindSubject: (payload: InitializeWritePayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: undefined }),
    validateOutput: (value: unknown) => value as RevisionInitializeResult,
    answer: {
      requested: (_ctx: StorageReadContext, payload: InitializeWritePayload) =>
        payload.scope.kind === 'server' ? 'server' : payload.scope.workspaceId,
      key: (result: RevisionInitializeResult) =>
        result.scope.kind === 'server' ? 'server' : result.scope.workspaceId,
    },
    receipt: { mode: 'none' as const },
    handler: (
      ctx: StorageWriteContext,
      payload: InitializeWritePayload
    ): RevisionInitializeResult => {
      const prepared = kind.authority.prepareInitialInTx(
        ctx,
        payload.scope,
        payload.input,
        Date.now()
      );
      if (prepared.alreadyCommitted) {
        const committed = prepared.alreadyCommitted;
        if (committed.origin !== 'shipped-defaults' && committed.origin !== 'admitted-import') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: kind.ownerModule,
            check: 'revision-init-invalid-origin',
            stage: 'apply',
          });
        }
        return {
          outcome: 'initialized' as const,
          scope: payload.scope,
          origin: committed.origin,
          revisionId: committed.revisionId,
          contentDigest: committed.contentDigest,
          auditEventId: committed.auditEventId,
          alreadyInitialized: true,
        };
      }
      const record = prepared.record;
      if (
        !record ||
        (record.origin !== 'shipped-defaults' && record.origin !== 'admitted-import')
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: kind.ownerModule,
          check: 'revision-init-record-missing',
          stage: 'apply',
        });
      }
      kind.store.writeInitialInTx(ctx.tx, payload.scope, record);
      return {
        outcome: 'initialized' as const,
        scope: payload.scope,
        origin: record.origin,
        revisionId: record.revisionId,
        contentDigest: record.contentDigest,
        auditEventId: record.auditEventId,
        alreadyInitialized: false,
      };
    },
  };

  const requestInspectReadSpec = {
    kind: 'read' as const,
    validateInput: (payload: unknown): InspectRequestPayload => {
      const parsed = InspectRequestInput.parse(payload);
      assertScopeSupported(kind, parsed.scope);
      return {
        scope: parsed.scope,
        requestKey: parsed.requestKey,
        expectedInputHash: parsed.expectedInputHash,
        offlineInput: parsed.offlineInput,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: InspectRequestPayload) =>
      payload.scope.kind === 'server' ? 'core' : `workspace:${payload.scope.workspaceId}`,
    authorize: (ctx: StorageReadContext, payload: InspectRequestPayload) => {
      kind.authority.authorizeReadInTx(
        ctx,
        payload.scope,
        payload.caller,
        'inspect',
        payload.offlineInput
      );
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as RevisionRequestInspection,
    handler: (
      ctx: StorageReadContext,
      payload: InspectRequestPayload
    ): RevisionRequestInspection => {
      const prior = kind.authority.inspectPriorRequestOnMissInTx(
        ctx.tx,
        payload.scope,
        payload.requestKey,
        payload.expectedInputHash
      );
      if (prior === 'unknown') {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: kind.ownerModule,
          check: 'revision-request-unknown',
          stage: 'validate',
        });
      }
      if (prior === 'key-used') {
        throw new StorageOperationRefusalError('idempotency_key_conflict', {
          owner: kind.ownerModule,
          check: 'revision-request-conflict',
          stage: 'validate',
        });
      }
      if (prior === 'never-happened') {
        return { status: 'not-found' as const };
      }
      const record = kind.store.findByRequestKeyInTx(ctx.tx, payload.scope, payload.requestKey);
      if (!record) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: kind.ownerModule,
          check: 'revision-request-record-missing',
          stage: 'validate',
        });
      }
      return {
        status: 'active' as const,
        result: projectPublishResultFromRevision(record, true),
      };
    },
  };

  const bundle = defineOwnerStorageOperations(kind.ownerModule, {
    serverHeadRead: { ...headReadSpec, op: `${prefix}.server.head.read`, families: ['core'] },
    workspaceHeadRead: {
      ...headReadSpec,
      op: `${prefix}.workspace.head.read`,
      families: ['workspace'],
      readsCore: true,
    },
    serverRevisionRead: {
      ...revisionReadSpec,
      op: `${prefix}.server.revision.read`,
      families: ['core'],
    },
    workspaceRevisionRead: {
      ...revisionReadSpec,
      op: `${prefix}.workspace.revision.read`,
      families: ['workspace'],
      readsCore: true,
    },
    serverHistoryList: {
      ...historyListSpec,
      op: `${prefix}.server.history.list`,
      families: ['core'],
    },
    workspaceHistoryList: {
      ...historyListSpec,
      op: `${prefix}.workspace.history.list`,
      families: ['workspace'],
      readsCore: true,
    },
    serverCompareRead: {
      ...compareReadSpec,
      op: `${prefix}.server.compare.read`,
      families: ['core'],
    },
    workspaceCompareRead: {
      ...compareReadSpec,
      op: `${prefix}.workspace.compare.read`,
      families: ['workspace'],
      readsCore: true,
    },
    serverExportRead: {
      ...exportReadSpec,
      op: `${prefix}.server.export.read`,
      families: ['core'],
    },
    workspaceExportRead: {
      ...exportReadSpec,
      op: `${prefix}.workspace.export.read`,
      families: ['workspace'],
      readsCore: true,
    },
    serverPreviewRead: {
      ...previewReadSpec,
      op: `${prefix}.server.preview.read`,
      families: ['core'],
    },
    workspacePreviewRead: {
      ...previewReadSpec,
      op: `${prefix}.workspace.preview.read`,
      families: ['workspace'],
      readsCore: true,
    },
    serverPublishWrite: {
      ...publishWriteSpec('server'),
      op: `${prefix}.server.publish.write`,
      families: ['core'],
    },
    workspacePublishWrite: {
      ...publishWriteSpec('workspace'),
      op: `${prefix}.workspace.publish.write`,
      families: ['workspace'],
      readsCore: true,
    },
    serverInitializeWrite: {
      ...initializeWriteSpec,
      op: `${prefix}.server.initialize.write`,
      families: ['core'],
    },
    workspaceInitializeWrite: {
      ...initializeWriteSpec,
      op: `${prefix}.workspace.initialize.write`,
      families: ['workspace'],
      readsCore: true,
    },
    serverRequestInspectRead: {
      ...requestInspectReadSpec,
      op: `${prefix}.server.request.inspect`,
      families: ['core'],
    },
    workspaceRequestInspectRead: {
      ...requestInspectReadSpec,
      op: `${prefix}.workspace.request.inspect`,
      families: ['workspace'],
      readsCore: true,
    },
  });

  return bundle;
}

/** Internal typed registry entry pairing a kind contract with its sealed storage operations. */
export interface RegisteredConfigurationRevisionKind<
  TKind extends string = string,
  TDoc = unknown,
  TDiff = unknown,
  TPreviewInput = unknown,
  TPublishInput = unknown,
  TInitInput = unknown,
  TAuth = unknown,
> {
  readonly kind: ConfigurationRevisionKind<
    TKind,
    TDoc,
    TDiff,
    TPreviewInput,
    TPublishInput,
    TInitInput,
    TAuth
  >;
  readonly storage: ReturnType<
    typeof createKindRevisionStorageOperations<
      TKind,
      TDoc,
      TDiff,
      TPreviewInput,
      TPublishInput,
      TInitInput,
      TAuth
    >
  >;
}

/** Creates one typed registration unit combining a kind definition and its storage operations. */
export function defineConfigurationRevisionKind<
  TKind extends string,
  TDoc,
  TDiff,
  TPreviewInput,
  TPublishInput,
  TInitInput,
  TAuth,
>(
  kind: ConfigurationRevisionKind<
    TKind,
    TDoc,
    TDiff,
    TPreviewInput,
    TPublishInput,
    TInitInput,
    TAuth
  >
): RegisteredConfigurationRevisionKind<
  TKind,
  TDoc,
  TDiff,
  TPreviewInput,
  TPublishInput,
  TInitInput,
  TAuth
> {
  return {
    kind,
    storage: createKindRevisionStorageOperations(kind),
  };
}

/** Frozen typed registry of registered configuration revision kinds; unknown kinds fail closed. */
export interface ConfigurationRevisionRegistry {
  readonly get: <
    TKind extends string = string,
    TDoc = unknown,
    TDiff = unknown,
    TPreviewInput = unknown,
    TPublishInput = unknown,
    TInitInput = unknown,
    TAuth = unknown,
  >(
    kind: TKind
  ) => RegisteredConfigurationRevisionKind<
    TKind,
    TDoc,
    TDiff,
    TPreviewInput,
    TPublishInput,
    TInitInput,
    TAuth
  >;
  readonly has: (kind: string) => boolean;
  readonly kinds: () => readonly string[];
  readonly storageBundles: () => readonly SealedStorageOperationBundle[];
}

/** Builds a frozen registry of configuration revision kinds; refuses duplicates and unknown kinds. */
export function createConfigurationRevisionRegistry(
  entries: readonly RegisteredConfigurationRevisionKind<any, any, any, any, any, any, any>[]
): ConfigurationRevisionRegistry {
  const map = new Map<
    string,
    RegisteredConfigurationRevisionKind<any, any, any, any, any, any, any>
  >();
  for (const entry of entries) {
    if (map.has(entry.kind.kind)) {
      throw new Error(`Configuration revision kind "${entry.kind.kind}" is already registered.`);
    }
    map.set(entry.kind.kind, entry);
  }
  return Object.freeze({
    get(kindName: string) {
      const found = map.get(kindName);
      if (!found) {
        throw new OperationError(
          'configuration_kind_not_supported',
          `Unsupported configuration revision kind "${kindName}".`,
          400
        );
      }
      return found as never;
    },
    has: (kindName: string) => map.has(kindName),
    kinds: () => [...map.keys()],
    storageBundles: () => [...map.values()].map((entry) => entry.storage),
  });
}

async function resolveScopeTarget(
  dataRoot: string,
  scope: RevisionScope,
  access: 'read' | 'write'
) {
  return scope.kind === 'server'
    ? coreTarget(dataRoot)
    : await workspaceTarget(dataRoot, scope.workspaceId, { access });
}

function mapRevisionStorageError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof StorageOperationRefusalError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  throw error;
}

/** Common Configuration-owned revision operations dispatched to registered kinds off Main. */
export interface ConfigurationRevisionService {
  readonly registry: ConfigurationRevisionRegistry;
  readonly readHead: <TDoc = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<{
    readonly scope: RevisionScope;
    readonly headRevisionId: string;
    readonly revision: StoredRevisionRecord<TDoc>;
  }>;
  readonly readRevision: <TDoc = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    revisionId: string,
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<{
    readonly scope: RevisionScope;
    readonly headRevisionId: string;
    readonly revision: StoredRevisionRecord<TDoc> | null;
  }>;
  readonly listHistory: <TDoc = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    caller: StorageCaller,
    page?: RevisionHistoryPageInput,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionHistoryPage<TDoc>>;
  readonly compareRevisions: <TDoc = unknown, TDiff = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    pair: { readonly baseRevisionId: string; readonly targetRevisionId: string },
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionCompareResult<TDoc, TDiff>>;
  readonly exportRevision: (
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    revisionId: string,
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionExportResult>;
  readonly preview: <TDoc = unknown, TDiff = unknown, TPreviewInput = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    input: TPreviewInput,
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionPreviewResult<TDoc, TDiff>>;
  readonly publish: <TPublishInput = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    input: TPublishInput,
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionPublishResult>;
  readonly initialize: <TInitInput = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    input: TInitInput,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionInitializeResult>;
  readonly inspectRequest: (
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    input: {
      readonly requestKey: string;
      readonly expectedInputHash: string;
      readonly offlineInput?: unknown;
    },
    caller: StorageCaller,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<RevisionRequestInspection>;
  readonly offlineApply: <TPublishInput = unknown>(
    dataRoot: string,
    kind: string,
    scope: RevisionScope,
    input: TPublishInput,
    confirmation: OfflineApplyConfirmation
  ) => Promise<RevisionPublishResult>;
}

/** Instantiates the single Configuration revision service backed by a frozen kind registry. */
export function createConfigurationRevisionService(
  registry: ConfigurationRevisionRegistry
): ConfigurationRevisionService {
  const service: ConfigurationRevisionService = {
    registry,

    async readHead(dataRoot, kindName, scope, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverHeadRead
            : entry.storage.ops.workspaceHeadRead;
        return (await getCoreStorageClient(dataRoot).read(
          target,
          op,
          { scope, caller },
          { signal: options?.signal }
        )) as never;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async readRevision(dataRoot, kindName, scope, revisionId, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverRevisionRead
            : entry.storage.ops.workspaceRevisionRead;
        return (await getCoreStorageClient(dataRoot).read(
          target,
          op,
          { scope, revisionId, caller },
          { signal: options?.signal }
        )) as never;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async listHistory(dataRoot, kindName, scope, caller, page, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverHistoryList
            : entry.storage.ops.workspaceHistoryList;
        return (await getCoreStorageClient(dataRoot).read(
          target,
          op,
          {
            scope,
            ...(page?.afterPublishedAt ? { afterPublishedAt: page.afterPublishedAt } : {}),
            ...(page?.afterRevisionId ? { afterRevisionId: page.afterRevisionId } : {}),
            ...(page?.limit !== undefined ? { limit: page.limit } : {}),
            caller,
          },
          { signal: options?.signal }
        )) as never;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async compareRevisions(dataRoot, kindName, scope, pair, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverCompareRead
            : entry.storage.ops.workspaceCompareRead;
        return (await getCoreStorageClient(dataRoot).read(
          target,
          op,
          {
            scope,
            baseRevisionId: pair.baseRevisionId,
            targetRevisionId: pair.targetRevisionId,
            caller,
          },
          { signal: options?.signal }
        )) as never;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async exportRevision(dataRoot, kindName, scope, revisionId, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverExportRead
            : entry.storage.ops.workspaceExportRead;
        return await getCoreStorageClient(dataRoot).read(
          target,
          op,
          { scope, revisionId, caller },
          { signal: options?.signal }
        );
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async preview(dataRoot, kindName, scope, input, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverPreviewRead
            : entry.storage.ops.workspacePreviewRead;
        return (await getCoreStorageClient(dataRoot).read(
          target,
          op,
          { scope, input, caller },
          { signal: options?.signal }
        )) as never;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async publish(dataRoot, kindName, scope, input, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'write');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverPublishWrite
            : entry.storage.ops.workspacePublishWrite;
        const client = getCoreStorageClient(dataRoot);
        const predecessorViews =
          scope.kind === 'server' && entry.kind.authority.predecessorWorkspaceIds
            ? (
                await client.read(
                  coreTarget(dataRoot),
                  entry.storage.ops.serverHeadRead,
                  { scope, caller, planPublication: true },
                  { signal: options?.signal }
                )
              ).predecessorViews
            : undefined;
        const written = await client.write(
          target,
          op,
          { scope, input, caller, predecessorViews },
          {
            signal: options?.signal,
            // A user publishing to Core holds no Workspace freeze. Let dispatch wait for dependent views under its original deadline.
            failOnFrozen: scope.kind !== 'server' || caller.kind !== 'user',
          }
        );
        return {
          ...written.value,
          replayed: written.replayed,
        };
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async initialize(dataRoot, kindName, scope, input, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'write');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverInitializeWrite
            : entry.storage.ops.workspaceInitializeWrite;
        const written = await getCoreStorageClient(dataRoot).write(
          target,
          op,
          { scope, input },
          { signal: options?.signal, failOnFrozen: true }
        );
        return written.value;
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async inspectRequest(dataRoot, kindName, scope, input, caller, options) {
      const entry = registry.get(kindName);
      try {
        const target = await resolveScopeTarget(dataRoot, scope, 'read');
        const op =
          scope.kind === 'server'
            ? entry.storage.ops.serverRequestInspectRead
            : entry.storage.ops.workspaceRequestInspectRead;
        return await getCoreStorageClient(dataRoot).read(
          target,
          op,
          {
            scope,
            requestKey: input.requestKey,
            expectedInputHash: input.expectedInputHash,
            offlineInput: input.offlineInput,
            caller,
          },
          { signal: options?.signal }
        );
      } catch (error) {
        mapRevisionStorageError(error);
      }
    },

    async offlineApply(dataRoot, kindName, scope, input, confirmation) {
      const entry = registry.get(kindName);
      const kind = entry.kind;
      const parsedInput = kind.authority.publishInputSchema.parse(input);
      assertScopeSupported(kind, scope);
      const canonical = kind.compare.canonicalPublishInput(scope, parsedInput);
      const proposedDigest = kind.codec.contentDigest(canonical.proposed);
      if (
        JSON.stringify(confirmation.scope) !== JSON.stringify(scope) ||
        confirmation.baseRevisionId !== canonical.expectedHeadRevisionId ||
        confirmation.proposedContentDigest !== proposedDigest ||
        confirmation.reason.trim().length === 0
      ) {
        throw new OperationError(
          'invalid_request',
          'Offline apply confirmation must explicitly match scope, base revision, proposed digest, and reason.',
          400
        );
      }

      let lock: ReturnType<typeof acquireDataRootLock>;
      try {
        lock = acquireDataRootLock(dataRoot, { bootId: `offline-revision-${randomUUID()}` });
      } catch (error) {
        if (error instanceof DataRootLockError) {
          throw new OperationError(
            'data_root_locked',
            'Offline apply requires Core to be stopped and exclusive Data Root ownership.',
            409,
            { cause: error }
          );
        }
        throw error;
      }

      try {
        const verified =
          kind.authority.verifyOfflineConfirmation?.(dataRoot, scope, parsedInput, confirmation) ??
          parsedInput;
        const publish = () => service.publish(dataRoot, kindName, scope, verified, CORE_CALLER);
        if (scope.kind === 'workspace' && kind.authority.withOfflineWorkspaceApproval) {
          const prior = await service.inspectRequest(
            dataRoot,
            kindName,
            scope,
            {
              requestKey: canonical.requestKey,
              expectedInputHash: canonical.originalInputHash,
              offlineInput: verified,
            },
            CORE_CALLER
          );
          if (prior.status === 'active') return prior.result;
          return await kind.authority.withOfflineWorkspaceApproval(
            dataRoot,
            scope.workspaceId,
            verified,
            publish
          );
        }
        return await publish();
      } catch (error) {
        mapRevisionStorageError(error);
      } finally {
        await shutdownCoreStorageClient(dataRoot, { drain: true });
        lock.release();
      }
    },
  };
  return service;
}
