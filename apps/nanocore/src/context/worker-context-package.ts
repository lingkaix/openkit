import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  realpath as realpathAsync,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  type ActorRef,
  ArtifactReferenceSchema,
  canonicalJsonText,
  compareCodeUnits,
  ItemIdSchema,
  KnowledgeBaseIdSchema,
  LaunchIdSchema,
  MaterialIdSchema,
  MaterialReferenceSchema,
  MaterialRevisionIdSchema,
  parseReferenceScope,
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
  ThreadIdSchema,
  TurnIdSchema,
  TurnInputReferenceSchema,
  type WorkOwner,
  WorkspaceIdSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import {
  KnowledgeProposalPageIdSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
} from '@openkit/protocol/retained';
import {
  assertCanonicalDirectoryAsync,
  assertContextPackageFileProof,
  assertContextPackageFileProofAsync,
  createDirectoryExclusive,
  createDirectoryExclusiveAsync,
  publishContextPackageMemberAsync,
  readCanonicalFileAsync,
  readCanonicalTextFileAsync,
  removePrivateTreeStrict,
  syncCanonicalDirectoryAsync,
  syncCanonicalTreeAsync,
} from '@openkit/storage';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { z } from 'zod';
import type { WorkerReportingMetadata } from '../agent-reporting.js';
import { ArtifactReviewFollowUpRequestSchema } from '../artifact-review-follow-up.js';
import {
  STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS,
  StructuredWorkerDelegationRequestSchema,
} from '../internal-agents/delegation.js';
import {
  conversationTaskThreadId,
  conversationTaskTurnId,
} from '../runtime/conversation-identity.js';
import { OUTCOME_DELIVERY_BOUND } from '../runtime/pending-request-codecs.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import {
  assertCanonicalDirectory,
  assertSafeWorkspacePathSegment,
  readCanonicalFile,
  readCanonicalTextFile,
  syncCanonicalDirectory,
  syncCanonicalTree,
} from '../storage/workspace-file-records.js';
import { PdfTextLayerEvidenceSchema } from './pdf-text-layer.js';
import type { LlmProjectionExclusionReason } from './projection-policy.js';

/** Stable policy version for the first accepted worker Context Package trace. */
export const WORKER_CONTEXT_PACKAGE_POLICY_VERSION = 'worker-context-v1' as const;

const EXCLUSION_REASONS = [
  'explicit_scope_excluded',
  'policy_excluded',
  'sensitive_content',
  'freshness_expired',
  'confidence_too_low',
  'relevance_too_low',
  'duplicate_or_covered',
  'budget_exceeded',
  'source_unavailable',
  'unsupported_type',
  'lower_conformance',
] as const;

/** Stable exclusion reasons accepted by the shared worker Context Package trace. */
export type WorkerContextPackageExclusionReason = (typeof EXCLUSION_REASONS)[number];

/** Projection or durable token that publication maps onto the retained exclusion enum. */
type WorkerContextPackageExclusionInput =
  | WorkerContextPackageExclusionReason
  | LlmProjectionExclusionReason;

/**
 * Maps one Item exclusion onto the retained trace vocabulary.
 *
 * Sensitive content stays exact. An unsupported item becomes `unsupported_type`. Every other
 * projection category becomes `policy_excluded`. Durable tokens pass through unchanged.
 *
 * @param reason Projection exclusion or an already durable trace exclusion.
 * @returns One token from the retained exclusion enum.
 */
function workerContextPackageExclusionReason(
  reason: WorkerContextPackageExclusionInput
): WorkerContextPackageExclusionReason {
  switch (reason) {
    case 'sensitive_content':
      return 'sensitive_content';
    case 'unsupported_item_type':
      return 'unsupported_type';
    case 'policy_excluded':
    case 'ui_only':
    case 'diagnostic_noise':
    case 'artifact_pointer':
    case 'approval_gate':
    case 'goal_state_not_needed':
    case 'review_context_not_needed':
    case 'empty_content':
      return 'policy_excluded';
    case 'explicit_scope_excluded':
    case 'freshness_expired':
    case 'confidence_too_low':
    case 'relevance_too_low':
    case 'duplicate_or_covered':
    case 'budget_exceeded':
    case 'source_unavailable':
    case 'unsupported_type':
    case 'lower_conformance':
      return reason;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

const IdSchema = z.string().min(1);
// S59 owns these frozen values; S39 identifies their envelope and retains every original byte.
// The Notebook import path cycles through S59; read its bound after module initialization.
const PendingOutcomeInputSchema = z.lazy(() =>
  z.object({
    triggerInput: z.string(),
    pendingOutcomes: z
      .array(
        z.object({
          requestId: IdSchema,
          requestItemId: ItemIdSchema,
          publicationTurnId: TurnIdSchema,
          kind: z.enum(['approval', 'user-input']),
          resolution: z.enum(['granted', 'denied', 'answered']).nullable(),
          ending: z.enum(['withdrawn', 'invalidated']).nullable(),
        })
      )
      .min(1)
      .max(OUTCOME_DELIVERY_BOUND),
  })
);
const Sha256Schema = IdSchema.regex(/^sha256:[a-f0-9]{64}$/);
const ContextPackageDigestSchema = z.string().regex(/^ctxpkg_sha256_[a-f0-9]{64}$/);
const IMPORTED_HISTORY_REQUEST_ID_PATTERN = /^import-lineage:sha256:[a-f0-9]{64}$/;
const ExclusionReasonSchema = z.enum(EXCLUSION_REASONS);
const RetainedRetrievalTraceReferenceSchema = RetrievalTraceReferenceSchema.strip();
const FileInventoryEntrySchema = z.strictObject({
  byteLength: z.number().int().nonnegative().safe(),
  contentDigest: Sha256Schema,
  path: IdSchema,
});
/** Bounded delivered text proof; source and complete representation bytes remain distinct. */
export const WorkerContextPackageProjectionSchema = z.object({
  kind: z.enum(['body', 'excerpt', 'descriptor']),
  sourceRevision: IdSchema.max(1024),
  representationId: IdSchema.max(1024),
  representationDigest: Sha256Schema,
  representationByteLength: z.number().int().nonnegative().safe(),
  deliveredDigest: Sha256Schema,
  ranges: z
    .array(
      z.strictObject({
        start: z.number().int().nonnegative().safe(),
        end: z.number().int().nonnegative().safe(),
      })
    )
    .max(2000),
  byteLength: z.number().int().nonnegative().max(51_200),
  truncated: z.boolean(),
  availability: z.enum(['available', 'incomplete', 'unavailable']),
  pdfTextLayer: PdfTextLayerEvidenceSchema.optional(),
});
/** Exact text projection admitted by the existing package owner. */
export type WorkerContextPackageProjection = z.infer<typeof WorkerContextPackageProjectionSchema>;
const SourceIdentitySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('artifact'),
    reference: ArtifactReferenceSchema,
    artifactVersion: z.number().int().positive().safe(),
  }),
  z.strictObject({
    kind: z.literal('material'),
    reference: MaterialReferenceSchema,
    revisionId: IdSchema,
  }),
  z.strictObject({ kind: z.literal('turn-input'), reference: TurnInputReferenceSchema }),
]);
const SourceFileSchema = z.object({
  source: SourceIdentitySchema,
  originalDigest: Sha256Schema,
  byteLength: z.number().int().nonnegative().safe(),
  mediaType: IdSchema.max(255),
  packagePath: IdSchema,
  projection: WorkerContextPackageProjectionSchema,
});
/** Digest-bound existing owner references; only delivered projections enter the retained file inventory. */
export type WorkerContextPackageSourceFile = z.infer<typeof SourceFileSchema>;
/** Private pinned source supplier; callbacks and host paths never enter retained metadata. */
export interface WorkerContextPackageSourceFileInput extends WorkerContextPackageSourceFile {
  /** Bounded worker-visible UTF-8 bytes. */
  readonly deliveredBytes: Uint8Array;
  /** Reads the complete current derived representation in at most 64 KiB chunks, when selected. */
  readonly openRepresentation?: ((signal: AbortSignal) => AsyncIterable<Uint8Array>) | undefined;
  /** Reads the held immutable original in chunks no larger than 64 KiB. */
  readonly open: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /** Proves that the pinned original has not changed. */
  readonly assertUnchanged: (signal?: AbortSignal) => void | Promise<void>;
}
const MaterialSelectionSchema = z.object({
  projection: WorkerContextPackageProjectionSchema.optional(),
  bindingMutationRequestId: IdSchema.nullable(),
  contentDigest: Sha256Schema,
  inclusionReason: z.enum(['thread_binding', 'goal_steering']),
  materialId: MaterialIdSchema,
  mediaType: z.enum(['text/markdown', 'text/plain']),
  packagePath: IdSchema,
  parentRevisionId: MaterialRevisionIdSchema.nullable(),
  revisionId: MaterialRevisionIdSchema,
  sensitivity: z.enum(['public', 'internal']),
  sensitivityDecision: z.literal('included'),
});
const MaterialExclusionSchema = z.object({
  materialId: MaterialIdSchema,
  reason: z.enum([
    'explicit_scope_excluded',
    'policy_excluded',
    'sensitive_content',
    'budget_exceeded',
  ]),
  revisionId: MaterialRevisionIdSchema,
  sensitivity: z.enum(['public', 'internal', 'restricted']),
});
const KnowledgeSelectionInputSchema = z.object({
  retrievalTraceRef: RetainedRetrievalTraceReferenceSchema,
});
const KnowledgeSelectionSchema = z.object({
  knowledgeBaseId: KnowledgeBaseIdSchema,
  notebookRevision: IdSchema.optional(),
  projection: WorkerContextPackageProjectionSchema.optional(),
  contentDigest: Sha256Schema,
  knowledgePageId: IdSchema,
  packagePath: IdSchema,
  sourceRefs: z.array(IdSchema),
});
const KnowledgeExclusionSchema = z.object({
  knowledgeBaseId: KnowledgeBaseIdSchema,
  notebookRevision: IdSchema.optional(),
  contentDigest: Sha256Schema,
  knowledgePageId: IdSchema,
  reason: z.literal('budget_exceeded'),
});
/** Known descriptive package facts with exact file-inventory admission. */
export const WorkerContextPackageManifestSchema = z.object({
  contextBudgetTokens: z.number().int().positive().safe(),
  reporting: z
    .object({ version: z.string().min(1).max(64), contentDigest: Sha256Schema })
    .optional(),
  contextPackageId: IdSchema,
  fileInventory: z.array(FileInventoryEntrySchema),
  sourceFiles: z.array(SourceFileSchema).max(100_000).optional(),
  includedItemIds: z.array(ItemIdSchema).min(1),
  knowledgeSelections: z.array(KnowledgeSelectionSchema),
  materialSelections: z.array(MaterialSelectionSchema),
  policyVersion: z.literal(WORKER_CONTEXT_PACKAGE_POLICY_VERSION),
  schemaVersion: z.literal(1),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  workerRequestDigest: Sha256Schema,
  workerRequestItemId: ItemIdSchema,
  workspaceId: WorkspaceIdSchema,
});
const WorkerContextPackageTraceSchema = WorkerContextPackageManifestSchema.omit({
  contextBudgetTokens: true,
}).extend({
  launchId: LaunchIdSchema,
  contextPackageDigest: ContextPackageDigestSchema,
  excludedItems: z.array(z.object({ itemId: ItemIdSchema, reason: ExclusionReasonSchema })),
  goalId: IdSchema.nullable(),
  knowledgeExclusions: z.array(KnowledgeExclusionSchema),
  knowledgeSelectionInput: KnowledgeSelectionInputSchema.nullable(),
  materialExclusions: z.array(MaterialExclusionSchema),
  packageSnapshotId: IdSchema,
  requestId: IdSchema,
  taskId: IdSchema.nullable(),
  workspaceInputSnapshotId: IdSchema,
  workspaceMaterializationRecordId: IdSchema,
});

/** Payload facts belong only to the canonical Worker-visible manifest. */
const traceManifestFields = [
  'fileInventory',
  'includedItemIds',
  'knowledgeSelections',
  'materialSelections',
  'policyVersion',
  'sourceFiles',
  'reporting',
  'workerRequestDigest',
  'workerRequestItemId',
] as const;

/** Exact file inventory entry used by the package root and immutable trace. */
export interface WorkerContextPackageFileInventoryEntry {
  /** Package-relative POSIX path. */
  readonly path: string;
  /** Exact byte length, including binary originals. */
  readonly byteLength: number;
  /** SHA-256 digest of the exact bytes. */
  readonly contentDigest: string;
}

/** Material revision accepted into the worker-visible package. */
export interface WorkerContextPackageMaterialSelection {
  /** Exact bounded delivery proof; absent only for retained whole-body selections. */
  readonly projection?: WorkerContextPackageProjection | undefined;
  /** Workspace Material identity. */
  readonly materialId: string;
  /** Exact immutable revision identity. */
  readonly revisionId: string;
  /** Previous revision identity, or null for the first revision. */
  readonly parentRevisionId: string | null;
  /** Exact supported text media type. */
  readonly mediaType: 'text/markdown' | 'text/plain';
  /** Digest of the canonical revision bytes. */
  readonly contentDigest: string;
  /** Worker-visible package-relative path. */
  readonly packagePath: string;
  /** Existing owner that selected the revision. */
  readonly inclusionReason: 'thread_binding' | 'goal_steering';
  /** Exact binding mutation proof when the binding owns this selection. */
  readonly bindingMutationRequestId: string | null;
  /** Non-restricted sensitivity retained for inspection. */
  readonly sensitivity: 'public' | 'internal';
  /** Closed accepted sensitivity decision. */
  readonly sensitivityDecision: 'included';
}

/** Material selection input carrying private bytes only while the package is built. */
export interface WorkerContextPackageMaterialSelectionInput {
  /** Explicit bounded text delivery, distinct from canonical content. */
  readonly deliveredContent?: string;
  /** Required when deliveredContent differs from the original. */
  readonly projection?: WorkerContextPackageProjection | undefined;
  /** Workspace Material identity. */
  readonly materialId: string;
  /** Exact immutable revision identity. */
  readonly revisionId: string;
  /** Previous revision identity, or null for the first revision. */
  readonly parentRevisionId: string | null;
  /** Exact supported text media type. */
  readonly mediaType: 'text/markdown' | 'text/plain';
  /** Digest of the canonical revision bytes. */
  readonly contentDigest: string;
  /** Canonical UTF-8 revision content. */
  readonly content: string;
  /** Existing owner that selected the revision. */
  readonly inclusionReason: 'thread_binding' | 'goal_steering';
  /** Exact binding mutation proof when present. */
  readonly bindingMutationRequestId: string | null;
  /** Candidate sensitivity before package admission. */
  readonly sensitivity: 'public' | 'internal' | 'restricted';
}

/** Limited metadata retained for one addressed Material excluded from worker bytes. */
export interface WorkerContextPackageMaterialExclusion {
  /** Workspace Material identity. */
  readonly materialId: string;
  /** Exact immutable revision identity. */
  readonly revisionId: string;
  /** Candidate sensitivity. */
  readonly sensitivity: 'public' | 'internal' | 'restricted';
  /** Closed reason for exclusion. */
  readonly reason:
    | 'explicit_scope_excluded'
    | 'sensitive_content'
    | 'policy_excluded'
    | 'budget_exceeded';
}

/** Governed Knowledge page bytes accepted for package construction. */
export interface WorkerContextPackageKnowledgeSelectionInput {
  /** Exact immutable Notebook commit supplied by the Knowledge owner. */
  readonly notebookRevision?: string | undefined;
  /** Explicit bounded text delivery, distinct from canonical content. */
  readonly deliveredContent?: string;
  /** Required when deliveredContent differs from the original. */
  readonly projection?: WorkerContextPackageProjection | undefined;
  /** Exact supplying default Knowledge Base; a page path alone is not an identity. */
  readonly knowledgeBaseId: string;
  /** Workspace Knowledge page identity. */
  readonly knowledgePageId: string;
  /** Digest of the exact canonical UTF-8 page bytes. */
  readonly contentDigest: string;
  /** Complete source references retained by the page. */
  readonly sourceRefs: readonly string[];
  /** Exact canonical UTF-8 page content. */
  readonly content: string;
}

/** Governed Knowledge page delivered through the worker-visible package. */
export interface WorkerContextPackageKnowledgeSelection {
  /** Exact immutable Notebook commit supplied by the Knowledge owner. */
  readonly notebookRevision?: string | undefined;
  /** Exact bounded delivery proof; absent only for retained whole-body selections. */
  readonly projection?: WorkerContextPackageProjection | undefined;
  /** Exact supplying default Knowledge Base; a page path alone is not an identity. */
  readonly knowledgeBaseId: string;
  /** Workspace Knowledge page identity. */
  readonly knowledgePageId: string;
  /** Digest of the exact original canonical page bytes. */
  readonly contentDigest: string;
  /** Complete duplicate-free source references in bytewise order. */
  readonly sourceRefs: readonly string[];
  /** Canonical worker-visible package-relative path. */
  readonly packagePath: string;
}

/** Existing S61 retrieval trace consumed as the Task selection input. */
export interface WorkerContextPackageKnowledgeSelectionReference {
  /** Exact scope-qualified governed-retrieval trace identity. */
  readonly retrievalTraceRef: RetrievalTraceReference;
}

/** S61-selected Knowledge page omitted only by the later package budget. */
export interface WorkerContextPackageKnowledgeExclusion {
  /** Exact selected Notebook commit; absent only in older retained exclusions. */
  readonly notebookRevision?: string | undefined;
  /** Exact supplying default Knowledge Base; a page path alone is not an identity. */
  readonly knowledgeBaseId: string;
  /** Workspace Knowledge page identity. */
  readonly knowledgePageId: string;
  /** Digest selected by the governed retrieval row. */
  readonly contentDigest: string;
  /** The only exclusion reason owned by S39. */
  readonly reason: 'budget_exceeded';
}

/** One worker-visible file and its exact bytes. */
export interface WorkerContextPackageFile {
  /** Package-relative path. */
  readonly path: string;
  /** Exact file bytes. */
  readonly bytes: Uint8Array;
}

/** Deterministic package files prepared before AEP resolution. */
export interface WorkerContextPackageFiles {
  /** Digest of advisory reporting text delivered inside the exact request, absent in retained earlier packages. */
  readonly reporting?: WorkerReportingMetadata | undefined;
  /** Private stream suppliers retained through live materialization; never serialized. */
  readonly sourceFileInputs?: readonly WorkerContextPackageSourceFileInput[];
  /** Qualified exact original sources, separate from delivered representation files. */
  readonly sourceFiles?: readonly WorkerContextPackageSourceFile[] | undefined;
  /** Stable package id derived from the Turn. */
  readonly contextPackageId: string;
  /** Owning Workspace. */
  readonly workspaceId: string;
  /** Owning Thread. */
  readonly threadId: string;
  /** Owning worker Turn. */
  readonly turnId: string;
  /** Immutable worker-request Item. */
  readonly workerRequestItemId: string;
  /** Digest of the exact worker-request bytes. */
  readonly workerRequestDigest: string;
  /** Ordered Item ids actually selected. */
  readonly includedItemIds: readonly string[];
  /** Included Knowledge pages without duplicate content bytes. */
  readonly knowledgeSelections: readonly WorkerContextPackageKnowledgeSelection[];
  /** Included Material metadata without duplicate content bytes. */
  readonly materialSelections: readonly WorkerContextPackageMaterialSelection[];
  /** Sorted inline deliveries and manifest; original streams use sourceFileInputs. */
  readonly files: readonly WorkerContextPackageFile[];
  /** Retained delivered projections and package.json; live originals remain owner references. */
  readonly fileInventory: readonly WorkerContextPackageFileInventoryEntry[];
  /** Digest over retained files plus disposable live original imports. */
  readonly packageRootDigest: string;
}

/** Immutable accepted worker Context Package delivery trace. */
export interface WorkerContextPackageTrace {
  /** Descriptive reporting version and digest verified against original immutable instructions. */
  readonly reporting?: WorkerReportingMetadata | undefined;
  /** Qualified exact original sources, separate from delivered representation files. */
  readonly sourceFiles?: readonly WorkerContextPackageSourceFile[] | undefined;
  /** Trace schema version. */
  readonly schemaVersion: 1;
  /** Stable package id derived from the Turn. */
  readonly contextPackageId: string;
  /** Owning Workspace. */
  readonly workspaceId: string;
  /** Owning Thread. */
  readonly threadId: string;
  /** Owning worker Turn. */
  readonly turnId: string;
  /** Immutable mode-command request identity. */
  readonly requestId: string;
  /** Goal identity for Goal workers, otherwise null. */
  readonly goalId: string | null;
  /** Goal Task identity for Goal workers, otherwise null. */
  readonly taskId: string | null;
  /** Exact accepted AgentSession. */
  readonly launchId: string;
  /** Exact accepted AEP snapshot. */
  readonly packageSnapshotId: string;
  /** Same-Turn immutable request Item. */
  readonly workerRequestItemId: string;
  /** Digest of the exact compact request bytes. */
  readonly workerRequestDigest: string;
  /** Existing Workspace Input Snapshot owner. */
  readonly workspaceInputSnapshotId: string;
  /** Existing Workspace Materialization Record owner. */
  readonly workspaceMaterializationRecordId: string;
  /** Closed context policy version. */
  readonly policyVersion: typeof WORKER_CONTEXT_PACKAGE_POLICY_VERSION;
  /** Ordered Item ids actually selected. */
  readonly includedItemIds: readonly string[];
  /** Item exclusions retained without content. */
  readonly excludedItems: readonly {
    readonly itemId: string;
    readonly reason: WorkerContextPackageExclusionReason;
  }[];
  /** Existing S61 retrieval trace used for this direct Task, or null. */
  readonly knowledgeSelectionInput: WorkerContextPackageKnowledgeSelectionReference | null;
  /** Exact Knowledge pages delivered through this package. */
  readonly knowledgeSelections: readonly WorkerContextPackageKnowledgeSelection[];
  /** Exact selected Knowledge pages omitted by the package budget. */
  readonly knowledgeExclusions: readonly WorkerContextPackageKnowledgeExclusion[];
  /** Exact included Material revisions. */
  readonly materialSelections: readonly WorkerContextPackageMaterialSelection[];
  /** Exact addressed Material exclusions with limited metadata. */
  readonly materialExclusions: readonly WorkerContextPackageMaterialExclusion[];
  /** Exact retained delivered-file inventory; live originals derive from captured source metadata. */
  readonly fileInventory: readonly WorkerContextPackageFileInventoryEntry[];
  /** Digest over every other trace field. */
  readonly contextPackageDigest: string;
}

/** Minimal durable authorities consumed by the shared trace verifier. */
export interface WorkerContextPackageAuthorityReader {
  /** Checks a fresh pinned original against its existing canonical owner; historical package bytes remain independent. */
  readonly readSourceFile?: (source: WorkerContextPackageSourceFile) => {
    readonly originalDigest: string;
    readonly byteLength: number;
    readonly mediaType: string;
  } | null;

  /** Reads the existing confirmed Assistant source proof; absence never grants a null-selection exception. */
  readonly readAssistantTaskHandoffSource?: (input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string;
    readonly workerRequest: string;
  }) => { readonly sourceInputHash: string; readonly sourceTurnId: string } | null;
  /** Reads canonical causal Thread lineage without granting access through it. */
  readonly readThreadParent: (workspaceId: string, threadId: string) => string | null;
  /** Reads the accepted scheduler admission for one Turn. */
  readonly readAdmission: (
    workspaceId: string,
    threadId: string,
    turnId: string
  ) => {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string | null;
    readonly status: string;
  } | null;
  /** Reads one durable redacted AEP snapshot. */
  readonly readAgentEnvironmentPackage: (
    workspaceId: string,
    packageSnapshotId: string,
    launchId: string
  ) => AgentEnvironmentPackage | null;
  /**
   * Reads durable Workspace import lineage.
   *
   * @param workspaceId Workspace whose import provenance is requested.
   * @returns Import lineage for an imported Workspace, or null for target-local authority.
   */
  readonly readWorkspaceImportedFrom: (workspaceId: string) => Record<string, unknown> | null;
  /** Reads the completed backend and workspace handoff tuple. */
  readonly readBackendHandoff: (
    workspaceId: string,
    packageSnapshotId: string,
    launchId: string
  ) => {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly backendKind: string;
    readonly backendSessionId: string;
    readonly workspaceHandoffState: string;
    readonly readinessEvidence: readonly { readonly kind: string; readonly ref: string }[];
  } | null;
  /** Reads one exact immutable Material revision. */
  readonly readMaterialRevision: (
    workspaceId: string,
    materialId: string,
    revisionId: string
  ) => {
    readonly workspaceId: string;
    readonly materialId: string;
    readonly revisionId: string;
    readonly parentRevisionId: string | null;
    readonly mediaType: string;
    readonly contentDigest: string;
    readonly content: string;
    readonly sensitivity: 'public' | 'internal' | 'restricted';
  } | null;
  /** Reads canonical Thread Items. */
  readonly readThreadItems: (
    workspaceId: string,
    threadId: string
  ) => readonly {
    readonly id: string;
    readonly owner: WorkOwner;
    readonly threadId: string;
    readonly turnId: string;
    readonly type: string;
    readonly status: string;
    readonly text?: string | null;
  }[];
  /** Reads the accepted worker Turn. */
  readonly readTurn: (
    workspaceId: string,
    threadId: string,
    turnId: string
  ) => {
    readonly id: string;
    readonly owner: WorkOwner;
    readonly threadId: string;
    readonly startedAt: string | null;
    readonly triggerActor: ActorRef;
  } | null;
  /** Reads one existing Workspace Input Snapshot. */
  readonly readWorkspaceInputSnapshot: (
    workspaceId: string,
    snapshotId: string
  ) => Record<string, unknown> | null;
  /** Reads one existing Workspace Materialization Record. */
  readonly readWorkspaceMaterializationRecord: (
    workspaceId: string,
    recordId: string
  ) => Record<string, unknown> | null;
}

/** Portable verification never reopens live original-source owners. */
type PortableWorkerContextPackageAuthorityReader = Omit<
  WorkerContextPackageAuthorityReader,
  'readSourceFile'
>;

/** Wraps one original callback's argument/result tuple in its operational contribution form. */
type PortableAuthorityReadSteps<Read> =
  NonNullable<Read> extends (...args: infer Args) => infer Result
    ? (...args: Args) => Generator<void, Result, void>
    : never;

/** The same readonly portable callback tuples, retaining lazy lookup of the sole optional callback. */
export type WorkerContextPackageAuthorityStepReader = {
  readonly [Key in Exclude<
    keyof PortableWorkerContextPackageAuthorityReader,
    'readAssistantTaskHandoffSource'
  >]: PortableAuthorityReadSteps<PortableWorkerContextPackageAuthorityReader[Key]>;
} & {
  // A lazy accessor must be able to report the original callback's absence at lookup time.
  readonly readAssistantTaskHandoffSource?:
    | PortableAuthorityReadSteps<
        WorkerContextPackageAuthorityReader['readAssistantTaskHandoffSource']
      >
    | undefined;
};

/** Adapts live callbacks lazily, retaining their original receiver and optional absence. */
function portableAuthoritySteps(
  authorities: WorkerContextPackageAuthorityReader
): WorkerContextPackageAuthorityStepReader {
  return {
    get readAssistantTaskHandoffSource() {
      const read = authorities.readAssistantTaskHandoffSource;
      if (read == null) return undefined;
      return (
        // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original live call.
        function* (
          ...args: Parameters<
            NonNullable<WorkerContextPackageAuthorityReader['readAssistantTaskHandoffSource']>
          >
        ) {
          return read.apply(authorities, args);
        }
      );
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readThreadParent(...args) {
      return authorities.readThreadParent(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readWorkspaceImportedFrom(...args) {
      return authorities.readWorkspaceImportedFrom(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readAdmission(...args) {
      return authorities.readAdmission(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readAgentEnvironmentPackage(...args) {
      return authorities.readAgentEnvironmentPackage(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readBackendHandoff(...args) {
      return authorities.readBackendHandoff(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readMaterialRevision(...args) {
      return authorities.readMaterialRevision(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readThreadItems(...args) {
      return authorities.readThreadItems(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readTurn(...args) {
      return authorities.readTurn(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readWorkspaceInputSnapshot(...args) {
      return authorities.readWorkspaceInputSnapshot(...args);
    },
    // biome-ignore lint/correctness/useYield: This synchronous callback adapter preserves the original point read.
    *readWorkspaceMaterializationRecord(...args) {
      return authorities.readWorkspaceMaterializationRecord(...args);
    },
  };
}

/** Defers input access and callback adaptation until each original verification read site. */
function portableVerificationStepInput(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): {
  readonly authorities: WorkerContextPackageAuthorityStepReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
} {
  return {
    get authorities() {
      return portableAuthoritySteps(input.authorities);
    },
    get trace() {
      return input.trace;
    },
    get workspaceRoot() {
      return input.workspaceRoot;
    },
  };
}

/** Completes shared verification synchronously and closes an interrupted delegated generator. */
function completeWorkerContextSteps<T>(steps: Generator<void, T, void>): T {
  let complete = false;
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) {
        complete = true;
        return step.value;
      }
    }
  } finally {
    if (!complete) steps.return(undefined as never);
  }
}

/** Input for creating deterministic package files. */
export interface CreateWorkerContextPackageFilesInput {
  /** Caller-admitted serialized manifest ceiling, including JSON escapes; at most the 16 MiB metadata reader ceiling. */
  readonly maxMetadataBytes?: number;
  /** Currently authorized pinned originals selected by the existing input owner. */
  readonly sourceFiles?: readonly WorkerContextPackageSourceFileInput[] | undefined;
  /** Owning Workspace. */
  readonly workspaceId: string;
  /** Owning Thread. */
  readonly threadId: string;
  /** Owning worker Turn. */
  readonly turnId: string;
  /** Immutable request Item identity. */
  readonly workerRequestItemId: string;
  /** Exact compact worker-request bytes. */
  readonly workerRequestBytes: string;
  /** Ordered Item ids selected into context. */
  readonly includedItemIds: readonly string[];
  /** Explicit maximum worker context budget. */
  readonly contextBudgetTokens: number;
  /** Bounded scope indexes with pinned revisions, already admitted by the Knowledge reader. */
  readonly knowledgeOverview?: string | undefined;
  /** Exact governed Knowledge page bytes selected for delivery. */
  readonly knowledgeSelections?: readonly WorkerContextPackageKnowledgeSelectionInput[];
  /** Exact included Material revision candidates. */
  readonly materialSelections: readonly WorkerContextPackageMaterialSelectionInput[];
}

/** Input for creating one immutable trace. */
export interface CreateWorkerContextPackageTraceInput {
  /** Accepted AgentSession. */
  readonly launchId: string;
  /** Accepted AEP snapshot. */
  readonly packageSnapshotId: string;
  /** Owning mode-command request. */
  readonly requestId: string;
  /** Goal identity, or null for direct Task. */
  readonly goalId: string | null;
  /** Goal Task identity, or null for direct Task. */
  readonly taskId: string | null;
  /** Prepared immutable package files. */
  readonly packageFiles: WorkerContextPackageFiles;
  /** Selected Item exclusions. Projection tokens are mapped onto the retained enum. */
  readonly excludedItems: readonly {
    readonly itemId: string;
    readonly reason: WorkerContextPackageExclusionInput;
  }[];
  /** Existing governed-retrieval trace used by a direct Task, or null. */
  readonly knowledgeSelectionInput?: WorkerContextPackageKnowledgeSelectionReference | null;
  /** S61 selections omitted only by the later package budget. */
  readonly knowledgeExclusions?: readonly WorkerContextPackageKnowledgeExclusion[];
  /** Addressed Material exclusions. */
  readonly materialExclusions?: readonly WorkerContextPackageMaterialExclusion[];
}

/**
 * Tests whether one persisted user Turn is the exact Chat-subordinate Task identity.
 *
 * @param input Persisted Turn authority and its owning outer Chat request id.
 * @returns Whether the Turn is subordinate to that exact Chat command tuple.
 */
export function isChatSubordinateTaskTurn(input: {
  readonly originatingThreadId: string | null;
  readonly requestId: string;
  readonly turn: {
    readonly id: string;
    readonly owner: WorkOwner;
    readonly threadId: string;
    readonly triggerActor: ActorRef;
  };
}): boolean {
  const { turn, originatingThreadId } = input;
  return (
    originatingThreadId !== null &&
    originatingThreadId !== turn.threadId &&
    turn.threadId ===
      conversationTaskThreadId(
        turn.triggerActor,
        workspaceIdForOwner(turn.owner),
        originatingThreadId,
        input.requestId
      ) &&
    turn.id ===
      conversationTaskTurnId(
        turn.triggerActor,
        workspaceIdForOwner(turn.owner),
        originatingThreadId,
        turn.threadId,
        input.requestId
      )
  );
}

/** Derives advisory reporting identity from original request bytes without replacing retained absence. */
function workerRequestReporting(text: string): WorkerReportingMetadata | undefined {
  try {
    const request = StructuredWorkerDelegationRequestSchema.safeParse(JSON.parse(text));
    if (!request.success || !request.data.reporting) return undefined;
    return {
      version: request.data.reporting.version,
      contentDigest: sha256(Buffer.from(request.data.reporting.text, 'utf8')),
    };
  } catch {
    return undefined;
  }
}

/** Creates deterministic worker-visible Context Package files. */
export function createWorkerContextPackageFiles(
  input: CreateWorkerContextPackageFilesInput
): WorkerContextPackageFiles {
  const maxMetadataBytes = input.maxMetadataBytes ?? 16_777_216;
  if (
    !Number.isSafeInteger(maxMetadataBytes) ||
    maxMetadataBytes <= 0 ||
    maxMetadataBytes > 16_777_216
  )
    throw new Error('Worker Context Package metadata budget is invalid.');
  assertSafeWorkspacePathSegment(input.workspaceId, 'Workspace id');
  assertSafeWorkspacePathSegment(input.threadId, 'Thread id');
  assertSafeWorkspacePathSegment(input.turnId, 'Turn id');
  assertSafeWorkspacePathSegment(input.workerRequestItemId, 'Worker request Item id');
  if (!Number.isSafeInteger(input.contextBudgetTokens) || input.contextBudgetTokens <= 0) {
    throw new Error('Worker Context Package requires a positive integer context budget.');
  }
  if (input.includedItemIds[0] !== input.workerRequestItemId) {
    throw new Error('Worker request Item must be the first included Context Package Item.');
  }
  assertUnique(input.includedItemIds, 'included Item');

  const knowledgeInputs = [...(input.knowledgeSelections ?? [])].sort(compareKnowledgeIdentity);
  assertUnique(knowledgeInputs.map(knowledgeIdentity), 'Knowledge selection');
  const knowledgeSelections: WorkerContextPackageKnowledgeSelection[] = [];
  const materialInputs = [...input.materialSelections].sort(compareMaterialIdentity);
  assertUnique(
    materialInputs.map((selection) => selection.materialId),
    'Material selection'
  );
  const materialSelections: WorkerContextPackageMaterialSelection[] = [];
  const ordinaryFiles: WorkerContextPackageFile[] = [
    { path: 'instructions.md', bytes: Buffer.from(input.workerRequestBytes, 'utf8') },
  ];
  if (input.knowledgeOverview) {
    ordinaryFiles.push({
      path: 'knowledge-overview.md',
      bytes: Buffer.from(input.knowledgeOverview, 'utf8'),
    });
  }
  for (const selection of knowledgeInputs) {
    KnowledgeBaseIdSchema.parse(selection.knowledgeBaseId);
    assertKnowledgePageId(selection.knowledgePageId, 'Knowledge page id');
    const sourceRefs = [...new Set(selection.sourceRefs)].sort(compareBytewise);
    if (sourceRefs.some((sourceRef) => sourceRef.length === 0)) {
      throw new Error(`Knowledge page source reference is invalid: ${selection.knowledgePageId}.`);
    }
    const originalBytes = Buffer.from(selection.content, 'utf8');
    const bytes = deliveredSelectionBytes(selection);
    if (sha256(originalBytes) !== selection.contentDigest) {
      throw new Error(`Knowledge page digest mismatch: ${selection.knowledgePageId}.`);
    }
    if (selection.projection && selection.projection.sourceRevision !== selection.notebookRevision)
      throw new Error('Worker Context Package Knowledge notebook revision mismatch.');
    const packagePath = `knowledge/pages/${selection.knowledgePageId}.md`;
    ordinaryFiles.push({ path: packagePath, bytes });
    knowledgeSelections.push({
      knowledgeBaseId: selection.knowledgeBaseId,
      contentDigest: selection.contentDigest,
      knowledgePageId: selection.knowledgePageId,
      ...(selection.notebookRevision ? { notebookRevision: selection.notebookRevision } : {}),
      ...(selection.projection ? { projection: selection.projection } : {}),
      packagePath,
      sourceRefs,
    });
  }
  for (const selection of materialInputs) {
    assertSafeWorkspacePathSegment(selection.materialId, 'Material id');
    assertSafeWorkspacePathSegment(selection.revisionId, 'Material revision id');
    if (selection.sensitivity === 'restricted') {
      throw new Error('Restricted Material cannot enter worker Context Package bytes.');
    }
    const originalBytes = Buffer.from(selection.content, 'utf8');
    const bytes = deliveredSelectionBytes(selection);
    if (sha256(originalBytes) !== selection.contentDigest) {
      throw new Error(`Material revision digest mismatch: ${selection.materialId}.`);
    }
    if (selection.projection && selection.projection.sourceRevision !== selection.revisionId)
      throw new Error('Worker Context Package Material source revision mismatch.');
    const extension = selection.mediaType === 'text/markdown' ? 'md' : 'txt';
    const packagePath = `workspace/materials/${selection.materialId}/${selection.revisionId}.${extension}`;
    ordinaryFiles.push({ path: packagePath, bytes });
    materialSelections.push({
      bindingMutationRequestId: selection.bindingMutationRequestId,
      contentDigest: selection.contentDigest,
      inclusionReason: selection.inclusionReason,
      materialId: selection.materialId,
      mediaType: selection.mediaType,
      packagePath,
      parentRevisionId: selection.parentRevisionId,
      ...(selection.projection ? { projection: selection.projection } : {}),
      revisionId: selection.revisionId,
      sensitivity: selection.sensitivity,
      sensitivityDecision: 'included',
    });
  }

  if ((input.sourceFiles?.length ?? 0) > 100_000)
    throw new Error('Worker Context Package source inventory exceeds its entry bound.');
  const sourceFileInputs: WorkerContextPackageSourceFileInput[] = [];
  const sourceFiles = [...(input.sourceFiles ?? [])]
    .sort((a, b) => compareCodeUnits(a.packagePath, b.packagePath))
    .map((entry) => {
      const metadata = SourceFileSchema.parse(entry);
      assertSourceFile(metadata, input.workspaceId, materialSelections);
      assertProjection(metadata.projection, entry.deliveredBytes);
      const bytes = Buffer.from(entry.deliveredBytes);
      const existing = ordinaryFiles.find((file) => file.path === metadata.packagePath);
      if (metadata.packagePath.startsWith('workspace/materials/')) {
        if (!existing || !Buffer.from(existing.bytes).equals(bytes))
          throw new Error('Worker Context Package shared Material bytes mismatch.');
        const selected = materialInputs.find(
          (selection) =>
            metadata.source.kind === 'material' &&
            selection.materialId === metadata.source.reference.objectId &&
            selection.revisionId === metadata.source.revisionId
        );
        if (!selected || Buffer.byteLength(selected.content, 'utf8') !== metadata.byteLength)
          throw new Error('Worker Context Package shared Material original size mismatch.');
      } else {
        if (existing) throw new Error('Worker Context Package duplicate delivered source path.');
        ordinaryFiles.push({ path: metadata.packagePath, bytes });
      }
      sourceFileInputs.push({
        ...metadata,
        deliveredBytes: bytes,
        open: entry.open.bind(entry),
        ...(entry.openRepresentation
          ? { openRepresentation: entry.openRepresentation.bind(entry) }
          : {}),
        assertUnchanged: entry.assertUnchanged.bind(entry),
      });
      return metadata;
    });
  assertUnique(
    sourceFiles.map((entry) => canonicalJsonText(entry.source)),
    'original source identity'
  );
  assertUnique(
    ordinaryFiles.map((file) => file.path),
    'package path'
  );
  ordinaryFiles.sort((left, right) => compareCodeUnits(left.path, right.path));
  const ordinaryInventory = ordinaryFiles.map(inventoryEntry);
  const reporting = workerRequestReporting(input.workerRequestBytes);
  const contextPackageId = `ctxpkg_${input.turnId}`;
  const manifest = {
    contextBudgetTokens: input.contextBudgetTokens,
    ...(reporting ? { reporting } : {}),
    contextPackageId,
    fileInventory: ordinaryInventory,
    includedItemIds: [...input.includedItemIds],
    knowledgeSelections,
    materialSelections,
    ...(sourceFiles.length ? { sourceFiles } : {}),
    policyVersion: WORKER_CONTEXT_PACKAGE_POLICY_VERSION,
    schemaVersion: 1,
    threadId: input.threadId,
    turnId: input.turnId,
    workerRequestDigest: sha256(Buffer.from(input.workerRequestBytes, 'utf8')),
    workerRequestItemId: input.workerRequestItemId,
    workspaceId: input.workspaceId,
  };
  const packageFile: WorkerContextPackageFile = {
    path: 'package.json',
    bytes: Buffer.from(canonicalJsonText(manifest), 'utf8'),
  };
  if (packageFile.bytes.byteLength > maxMetadataBytes)
    throw new Error('Worker Context Package metadata exceeds its byte bound.');
  const files = [...ordinaryFiles, packageFile].sort((left, right) =>
    compareCodeUnits(left.path, right.path)
  );
  const fileInventory = [...ordinaryInventory, inventoryEntry(packageFile)].sort((a, b) =>
    compareCodeUnits(a.path, b.path)
  );
  return {
    ...(reporting ? { reporting } : {}),
    contextPackageId,
    fileInventory,
    files,
    includedItemIds: [...input.includedItemIds],
    knowledgeSelections,
    materialSelections,
    ...(sourceFiles.length ? { sourceFiles, sourceFileInputs } : {}),
    packageRootDigest: sha256(
      Buffer.from(
        canonicalJsonText(workerContextPackageDeliveryInventory(fileInventory, sourceFiles)),
        'utf8'
      )
    ),
    threadId: input.threadId,
    turnId: input.turnId,
    workerRequestDigest: manifest.workerRequestDigest,
    workerRequestItemId: input.workerRequestItemId,
    workspaceId: input.workspaceId,
  };
}

const contextPackageRootOwners = new Map<string, Promise<void>>();

/** Waits for an active owner slot or rejects immediately on caller abort without releasing the active owner. */
async function waitForOwnerOrAbort(active: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await active;
    return;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      active,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Exclusive per-packageRoot physical owner (Form 4) held through unmarked cleanup, creation, member writes, marker rename, and parent syncs. */
async function withContextPackageRootOwner<T>(
  canonicalPackageRoot: string,
  signal: AbortSignal | undefined,
  work: () => Promise<T>
): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    const active = contextPackageRootOwners.get(canonicalPackageRoot);
    if (!active) break;
    await waitForOwnerOrAbort(active, signal);
  }
  signal?.throwIfAborted();
  let release!: () => void;
  const slot = new Promise<void>((resolveSlot) => {
    release = resolveSlot;
  });
  contextPackageRootOwners.set(canonicalPackageRoot, slot);
  try {
    return await work();
  } finally {
    if (contextPackageRootOwners.get(canonicalPackageRoot) === slot) {
      contextPackageRootOwners.delete(canonicalPackageRoot);
    }
    release();
  }
}

/** Verifies current source identities and retains exact delivered projections through shared capacity admission. */
export async function writeWorkerContextPackageFiles(
  workspaceRoot: string,
  packageFiles: WorkerContextPackageFiles,
  options: {
    readonly admission: FileStorageAdmission;
    readonly signal?: AbortSignal;
    /** Rechecks caller authority after asynchronous preparation and before each file publication. */
    readonly assertCurrent?: () => void;
  }
): Promise<void> {
  options.signal?.throwIfAborted();
  await assertCanonicalDirectoryAsync(workspaceRoot);
  const rootParts = [
    'threads',
    packageFiles.threadId,
    'turns',
    packageFiles.turnId,
    'context-package',
  ];
  for (const value of rootParts) assertSafeWorkspacePathSegment(value, 'Context Package directory');
  const canonicalPackageRoot = resolve(await realpathAsync(workspaceRoot), ...rootParts);
  await withContextPackageRootOwner(canonicalPackageRoot, options.signal, async () => {
    options.signal?.throwIfAborted();
    const tracePath = join(workspaceRoot, ...rootParts.slice(0, -1), 'context-package.json');
    if (await lstatOrNullAsync(tracePath)) {
      // A retained trace fences every historical byte: verify it, never rebuild it from current inputs.
      const existingRoot = await workerContextPackageRootAsync(
        workspaceRoot,
        packageFiles.threadId,
        packageFiles.turnId
      );
      const trace = parseWorkerContextPackageTrace(
        JSON.parse(await readCanonicalTextFileAsync(tracePath, options.signal)),
        await readCanonicalPackageFileAsync(
          existingRoot,
          'package.json',
          16_777_216,
          options.signal
        )
      );
      if (
        trace.workspaceId !== packageFiles.workspaceId ||
        trace.threadId !== packageFiles.threadId ||
        trace.turnId !== packageFiles.turnId ||
        !isDeepStrictEqual(trace.fileInventory, packageFiles.fileInventory) ||
        (await verifyPackageFilesAsync(workspaceRoot, trace, options.signal)) !==
          packageFiles.packageRootDigest
      )
        throw new Error('Worker Context Package retained publication conflict.');
      return;
    }
    const packageRoot = join(workspaceRoot, ...rootParts);
    if (await lstatOrNullAsync(packageRoot)) {
      await canonicalWorkspaceDirectoryAsync(workspaceRoot, rootParts, false);
      if (!(await lstatOrNullAsync(join(packageRoot, 'package.json')))) {
        // No commit marker exists. These are unfinished derived files, not retained delivery history.
        options.signal?.throwIfAborted();
        options.assertCurrent?.();
        await removePrivateTreeStrict(packageRoot);
        await syncCanonicalDirectoryAsync(dirname(packageRoot));
      }
    }
    options.signal?.throwIfAborted();
    const directories = new Set<string>();
    for (const entry of packageFiles.fileInventory) {
      const parts = [...rootParts, ...safeRelativePathSegments(entry.path).slice(0, -1)];
      for (let index = 1; index <= parts.length; index++)
        directories.add(join(workspaceRoot, ...parts.slice(0, index)));
    }
    const missingDirectories: string[] = [];
    for (const directory of directories) {
      if (await lstatOrNullAsync(directory)) await assertCanonicalDirectoryAsync(directory);
      else missingDirectories.push(directory);
    }
    // Reserve directory overhead before any mkdir; replay with no new directory needs no directory capacity.
    const directoryReservation = missingDirectories.length
      ? await options.admission.reserveAsync(
          {
            stagingBytes: 0n,
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: BigInt(missingDirectories.length) * 65_536n,
          },
          options.signal ? { signal: options.signal } : 'ordinary'
        )
      : undefined;
    try {
      await directoryReservation?.assertAvailableAsync();
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      const root = await workerContextPackageRootAsync(
        workspaceRoot,
        packageFiles.threadId,
        packageFiles.turnId,
        true
      );
      const pathForAsync = async (relative: string): Promise<string> => {
        const parts = safeRelativePathSegments(relative);
        return join(
          await canonicalWorkspaceDirectoryAsync(root, parts.slice(0, -1), true),
          parts.at(-1)!
        );
      };
      // First admission verifies current original and representation identities without retaining extra copies.
      // Exact replay verifies only the accepted delivered files and never repairs history from current sources.
      for (const source of packageFiles.sourceFileInputs ?? []) {
        if (
          source.projection.kind !== 'descriptor' &&
          source.projection.representationId !== 'original-utf8' &&
          !source.openRepresentation
        )
          throw new Error('Worker Context Package representation supplier is unavailable.');
        await verifySourceStream(
          source,
          source.open,
          source.originalDigest,
          source.byteLength,
          options.signal,
          source.projection.representationId === 'original-utf8'
        );
        if (source.openRepresentation) {
          await verifySourceStream(
            source,
            source.openRepresentation,
            source.projection.representationDigest,
            source.projection.representationByteLength,
            options.signal,
            true
          );
        }
      }
      for (const file of [...packageFiles.files].sort(
        (a, b) => Number(a.path === 'package.json') - Number(b.path === 'package.json')
      )) {
        const startedAt = performance.now();
        try {
          if (file.path === 'package.json') {
            // Persist every directory entry in the chain (deepest to shallowest) before opening the readiness marker.
            const parentsToSync = [...new Set([...directories].map((dir) => dirname(dir)))].sort(
              (a, b) => b.length - a.length
            );
            for (const parent of parentsToSync) {
              options.signal?.throwIfAborted();
              await syncCanonicalDirectoryAsync(parent);
            }
          }
          options.signal?.throwIfAborted();
          options.assertCurrent?.();
          const path = await pathForAsync(file.path);
          if (await lstatOrNullAsync(path)) {
            await assertContextPackageFileProofAsync(path, inventoryEntry(file), options.signal);
            await syncCanonicalTreeAsync(path);
            await syncCanonicalDirectoryAsync(dirname(path));
            continue;
          }
          const reservation = await options.admission.reserveAsync(
            {
              stagingBytes: 0n,
              extractionBytes: 0n,
              derivativeBytes: 0n,
              publicationBytes: BigInt(file.bytes.byteLength) + 65_536n,
            },
            options.signal ? { signal: options.signal } : 'ordinary'
          );
          await publishContextPackageMemberAsync(
            path,
            file,
            reservation,
            options.signal,
            options.assertCurrent
          );
        } finally {
          try {
            const durationMs = performance.now() - startedAt;
            if (durationMs >= 100) {
              console.error(
                JSON.stringify({
                  stage: 'context-member-publish',
                  durationMs: Math.round(durationMs),
                  timestamp: new Date().toISOString(),
                  workspaceId: packageFiles.workspaceId,
                  threadId: packageFiles.threadId,
                  turnId: packageFiles.turnId,
                })
              );
            }
          } catch {
            // Diagnostics must not change the owning operation.
          }
        }
        await yieldToIo(undefined, { signal: options.signal });
      }
    } finally {
      // This forecast has no private staged bytes; created directories remain occupied in filesystem capacity.
      directoryReservation?.release();
    }
  });
}

/** Verifies a bounded current source stream without creating a historical retention copy. */
async function verifySourceStream(
  source: WorkerContextPackageSourceFileInput,
  open: (signal: AbortSignal) => AsyncIterable<Uint8Array>,
  digest: string,
  byteLength: number,
  suppliedSignal?: AbortSignal,
  verifyProjection = false
): Promise<void> {
  const signal = suppliedSignal ?? new AbortController().signal;
  signal.throwIfAborted();
  await source.assertUnchanged(signal);
  const hash = createHash('sha256');
  const selected: Buffer[] = [];
  let length = 0;
  for await (const chunk of open(signal)) {
    signal.throwIfAborted();
    if (
      !(chunk instanceof Uint8Array) ||
      chunk.byteLength > 65_536 ||
      chunk.byteLength > byteLength - length
    )
      throw new Error('Worker Context Package source exceeds its admitted size or chunk bound.');
    if (verifyProjection && source.projection.kind !== 'descriptor') {
      for (const range of source.projection.ranges) {
        const start = Math.max(length, range.start);
        const end = Math.min(length + chunk.byteLength, range.end);
        if (end > start) selected.push(Buffer.from(chunk.subarray(start - length, end - length)));
      }
    }
    length += chunk.byteLength;
    hash.update(chunk);
    await yieldToIo(undefined, { signal });
  }
  if (length !== byteLength || `sha256:${hash.digest('hex')}` !== digest)
    throw new Error('Worker Context Package source digest mismatch.');
  if (
    verifyProjection &&
    source.projection.kind !== 'descriptor' &&
    !Buffer.concat(selected).equals(Buffer.from(source.deliveredBytes))
  )
    throw new Error('Worker Context Package delivered bytes differ from selected source ranges.');
  await source.assertUnchanged(signal);
  signal.throwIfAborted();
}

/** Returns the disposable Worker-relative original path from its existing content identity. */
export function workerContextPackageOriginalPath(contentDigest: string): string {
  assertSha256(contentDigest, 'Context Package original digest');
  return `originals/${contentDigest.slice('sha256:'.length)}`;
}

/**
 * Derives the complete live input inventory from retained files and existing source identities.
 * Originals stream directly from their canonical owners; this inventory adds no retained file or record.
 * @param retained Exact retained preview, descriptor, instruction and manifest inventory.
 * @param sources Selected originals whose disposable Worker copies share the existing read-only slot.
 * @returns Sorted live inventory, with identical originals shared by content identity.
 */
export function workerContextPackageDeliveryInventory(
  retained: readonly WorkerContextPackageFileInventoryEntry[],
  sources: readonly Pick<WorkerContextPackageSourceFile, 'originalDigest' | 'byteLength'>[] = []
): WorkerContextPackageFileInventoryEntry[] {
  const retainedPaths = new Set(retained.map((entry) => entry.path));
  const files = new Map(
    retained.map(({ byteLength, contentDigest, path }) => [
      path,
      { byteLength, contentDigest, path },
    ])
  );
  for (const source of sources) {
    const path = workerContextPackageOriginalPath(source.originalDigest);
    if (retainedPaths.has(path))
      throw new Error('Worker Context Package retained path overlaps a live original.');
    const previous = files.get(path);
    if (previous && previous.byteLength !== source.byteLength)
      throw new Error('Worker Context Package original size conflicts with its digest.');
    files.set(path, {
      byteLength: source.byteLength,
      contentDigest: source.originalDigest,
      path,
    });
  }
  return [...files.values()].sort((left, right) => compareCodeUnits(left.path, right.path));
}

/** Builds the exact generated AEP input for one prepared complete live Context input. */
export function buildWorkerContextPackageWorkspaceInput(input: {
  readonly launchId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly packageRootDigest: string;
}): AgentEnvironmentPackage['workspace']['inputs'][number] {
  assertSafeWorkspacePathSegment(input.threadId, 'Thread id');
  assertSafeWorkspacePathSegment(input.turnId, 'Turn id');
  assertSha256(input.packageRootDigest, 'Context Package root digest');
  return {
    access: 'read-only',
    id: `context_${input.turnId}`,
    kind: 'generated',
    materialization: {
      contentDigest: input.packageRootDigest,
      slotId: 'context',
      strategy: 'filesystem',
    },
    source: {
      kind: 'generated',
      pathRef: `threads/${input.threadId}/turns/${input.turnId}/context-package`,
    },
    target: workerSessionInputPaths(input.launchId).contextRoot,
  };
}

/** Creates one deterministic immutable accepted trace. */
export function createWorkerContextPackageTrace(
  input: CreateWorkerContextPackageTraceInput
): WorkerContextPackageTrace {
  if ((input.goalId === null) !== (input.taskId === null)) {
    throw new Error('Worker Context Package Goal and Task lineage must both be null or non-null.');
  }
  const packageFiles = input.packageFiles;
  const knowledgeSelectionInput = input.knowledgeSelectionInput ?? null;
  const knowledgeExclusions = [...(input.knowledgeExclusions ?? [])].sort(compareKnowledgeIdentity);
  const hasKnowledge =
    knowledgeSelectionInput !== null ||
    packageFiles.knowledgeSelections.length > 0 ||
    knowledgeExclusions.length > 0;
  if (input.goalId !== null && hasKnowledge) {
    throw new Error('Goal worker Context Packages cannot carry Knowledge selection.');
  }
  if (
    knowledgeSelectionInput === null &&
    (packageFiles.knowledgeSelections.length > 0 || knowledgeExclusions.length > 0)
  ) {
    throw new Error('Worker Context Package Knowledge delivery lacks its selection input.');
  }
  const instructions = packageFiles.files.find((file) => file.path === 'instructions.md');
  let requestKind: ReturnType<typeof projectWorkerContextRequest>['requestKind'] | null = null;
  try {
    requestKind = instructions
      ? projectWorkerContextRequest(Buffer.from(instructions.bytes).toString('utf8')).requestKind
      : null;
  } catch {
    requestKind = null;
  }
  if (hasKnowledge && requestKind !== 'structured-delegation') {
    throw new Error('Worker Context Package Knowledge requires structured delegation.');
  }
  const traceWithoutDigest = {
    ...(packageFiles.reporting ? { reporting: packageFiles.reporting } : {}),
    launchId: input.launchId,
    contextPackageId: packageFiles.contextPackageId,
    excludedItems: input.excludedItems
      .map((item) => ({
        itemId: item.itemId,
        reason: workerContextPackageExclusionReason(item.reason),
      }))
      .sort((left, right) => compareCodeUnits(left.itemId, right.itemId)),
    fileInventory: [...packageFiles.fileInventory],
    goalId: input.goalId,
    includedItemIds: [...packageFiles.includedItemIds],
    knowledgeExclusions,
    knowledgeSelectionInput,
    knowledgeSelections: [...packageFiles.knowledgeSelections],
    materialExclusions: [...(input.materialExclusions ?? [])].sort(compareMaterialIdentity),
    materialSelections: [...packageFiles.materialSelections],
    ...(packageFiles.sourceFiles?.length ? { sourceFiles: [...packageFiles.sourceFiles] } : {}),
    packageSnapshotId: input.packageSnapshotId,
    policyVersion: WORKER_CONTEXT_PACKAGE_POLICY_VERSION,
    requestId: input.requestId,
    schemaVersion: 1 as const,
    taskId: input.taskId,
    threadId: packageFiles.threadId,
    turnId: packageFiles.turnId,
    workerRequestDigest: packageFiles.workerRequestDigest,
    workerRequestItemId: packageFiles.workerRequestItemId,
    workspaceId: packageFiles.workspaceId,
    workspaceInputSnapshotId: `wis_${input.packageSnapshotId}_context_${packageFiles.turnId}`,
    workspaceMaterializationRecordId: `wmr_${input.packageSnapshotId}_context_${packageFiles.turnId}`,
  };
  return {
    ...traceWithoutDigest,
    contextPackageDigest: `ctxpkg_sha256_${sha256Hex(
      Buffer.from(canonicalJsonText(traceWithoutDigest), 'utf8')
    )}`,
  };
}

/** Computes the exact existing WMR policy digest for the S39 generated input. */
export function createWorkerContextPackagePolicyDigest(input: {
  readonly backendKind: string;
  readonly packageSnapshotId: string;
  readonly requiredCapabilities: readonly string[];
}): string {
  return sha256(
    Buffer.from(
      canonicalJsonText({
        backendKind: input.backendKind,
        packageSnapshotId: input.packageSnapshotId,
        requiredCapabilities: [...input.requiredCapabilities],
      }),
      'utf8'
    )
  );
}

/** Writes an identical trace once and rejects immutable-id conflicts. */
export function writeWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): WorkerContextPackageTrace {
  return persistVerifiedContextTrace(input, verifyWorkerContextPackageTrace(input));
}

/** Wait for the exact Native owner before verifying first-delivery sources and publishing. */
export function* writeWorkerContextPackageTraceSteps(
  input: Parameters<typeof verifyWorkerContextPackageTraceSteps>[0] &
    Pick<WorkerContextPackageAuthorityReader, 'readSourceFile'>
): Generator<void, WorkerContextPackageTrace, void> {
  const trace = yield* verifyWorkerContextPackageTraceSteps(input);
  return persistVerifiedContextTrace(
    { workspaceRoot: input.workspaceRoot, authorities: input },
    trace
  );
}

function persistVerifiedContextTrace(
  input: {
    workspaceRoot: string;
    authorities: Pick<WorkerContextPackageAuthorityReader, 'readSourceFile'>;
  },
  trace: WorkerContextPackageTrace
) {
  const path = workerContextPackageTracePath(input.workspaceRoot, trace.threadId, trace.turnId);
  if (!existsSync(path)) {
    for (const source of trace.sourceFiles ?? []) {
      const owner = input.authorities.readSourceFile?.(source);
      if (
        !owner ||
        owner.originalDigest !== source.originalDigest ||
        owner.byteLength !== source.byteLength ||
        owner.mediaType !== source.mediaType
      )
        throw new Error('Worker Context Package original source authority mismatch.');
    }
  }
  writeImmutableFile(
    path,
    Buffer.from(serializeWorkerContextPackageTrace(trace), 'utf8'),
    'Worker Context Package trace conflict.'
  );
  return trace;
}

/** Reads and fully verifies one immutable trace without consulting a checkpoint. */
export function readWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceRoot: string;
}): WorkerContextPackageTrace {
  const verified = readPortableWorkerContextPackageTrace(input);
  if (verified.verification !== 'strict') {
    throw new Error('Worker Context Package strict delivery rejects reserved import lineage.');
  }
  return verified.trace;
}

/**
 * Reads one immutable trace through the exact strict-or-imported-history authority branch.
 *
 * @param input Existing authority reader plus exact Workspace, Thread, Turn, and root lineage.
 * @returns The fully verified trace and the authority branch that accepted it.
 * @throws Error when the trace is absent, path lineage is contradictory, or authority fails.
 */
export function readPortableWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceRoot: string;
}): {
  readonly trace: WorkerContextPackageTrace;
  readonly verification: 'strict' | 'imported-history';
} {
  return completeWorkerContextSteps(
    readPortableWorkerContextPackageTraceSteps({
      get authorities() {
        return portableAuthoritySteps(input.authorities);
      },
      get workspaceId() {
        return input.workspaceId;
      },
      get threadId() {
        return input.threadId;
      },
      get turnId() {
        return input.turnId;
      },
      get workspaceRoot() {
        return input.workspaceRoot;
      },
    })
  );
}

/**
 * Reads the original portable branch lazily without an enclosing SQL cut.
 *
 * @param input Step authorities and exact Workspace, Thread, Turn and root lineage.
 * @returns The fully verified trace and original strict/imported branch as the completion value.
 * @throws Error at the same original path, trace, owner or exact-byte verification boundary.
 */
export function* readPortableWorkerContextPackageTraceSteps(input: {
  readonly authorities: WorkerContextPackageAuthorityStepReader;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceRoot: string;
}): Generator<
  void,
  {
    readonly trace: WorkerContextPackageTrace;
    readonly verification: 'strict' | 'imported-history';
  },
  void
> {
  const path = workerContextPackageTracePath(input.workspaceRoot, input.threadId, input.turnId);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error('Worker Context Package trace is unavailable.');
  }
  const trace = parseWorkerContextPackageTrace(
    JSON.parse(readCanonicalTextFile(path)),
    readCanonicalPackageFile(
      workerContextPackageRoot(input.workspaceRoot, input.threadId, input.turnId),
      'package.json',
      16_777_216
    )
  );
  if (
    trace.workspaceId !== input.workspaceId ||
    trace.threadId !== input.threadId ||
    trace.turnId !== input.turnId
  ) {
    throw new Error('Worker Context Package trace path lineage mismatch.');
  }
  yield;
  return yield* verifyPortableWorkerContextPackageTraceSteps({
    authorities: input.authorities,
    trace,
    workspaceRoot: input.workspaceRoot,
  });
}

/**
 * Verifies the original trace digest and parses known descriptive fields while retaining original JSON.
 *
 * @param value Native trace view, or compact retained trace when manifest bytes are supplied.
 * @param manifestBytes Exact canonical manifest bytes required to reopen retained trace metadata.
 * @returns Normalized trace with its original representation available only to integrity and serialization.
 * @throws Error when the trace shape, paths, ordering, closed selections, original digest or retained core agreement are invalid.
 */
export function parseWorkerContextPackageTrace(
  value: unknown,
  manifestBytes?: Uint8Array
): WorkerContextPackageTrace {
  if (manifestBytes !== undefined) {
    const metadata = value as Record<string, unknown> | null;
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      traceManifestFields.some((field) => Object.hasOwn(metadata, field))
    ) {
      throw new Error('Worker Context Package retained trace must use its manifest payload.');
    }
    const text = Buffer.from(manifestBytes).toString('utf8');
    const manifest = JSON.parse(text);
    if (
      !WorkerContextPackageManifestSchema.safeParse(manifest).success ||
      text !== canonicalJsonText(manifest)
    ) {
      throw new Error('Worker Context Package manifest is malformed.');
    }
    value = {
      ...metadata,
      ...Object.fromEntries(
        traceManifestFields
          .filter((field) => Object.hasOwn(manifest, field))
          .map((field) => [field, manifest[field]])
      ),
      fileInventory: [
        ...manifest.fileInventory,
        {
          path: 'package.json',
          byteLength: manifestBytes.byteLength,
          contentDigest: sha256(manifestBytes),
        },
      ].sort((left, right) => compareCodeUnits(left.path, right.path)),
    };
  }
  const original = value as WorkerContextPackageTrace & { readonly retainedTrace?: unknown };
  const retained =
    original &&
    typeof original === 'object' &&
    Object.getOwnPropertyDescriptor(original, 'retainedTrace')?.enumerable === false
      ? original.retainedTrace
      : value;
  assertTraceShape(retained);
  const { contextPackageDigest, ...traceWithoutDigest } = retained;
  if (
    contextPackageDigest !==
    `ctxpkg_sha256_${sha256Hex(Buffer.from(canonicalJsonText(traceWithoutDigest), 'utf8'))}`
  ) {
    throw new Error('Worker Context Package trace digest mismatch.');
  }
  const normalized = WorkerContextPackageTraceSchema.parse(retained);
  if (
    retained !== value &&
    !isDeepStrictEqual(normalized, WorkerContextPackageTraceSchema.parse(value))
  ) {
    throw new Error('Worker Context Package trace retained core mismatch.');
  }
  return Object.defineProperty(normalized, 'retainedTrace', {
    value: retained,
  });
}

/**
 * Serializes one digest-valid trace with the canonical S39 JSON ordering.
 *
 * @param trace Worker Context Package trace to serialize.
 * @returns Compact canonical UTF-8 metadata; payload facts remain in the exact manifest.
 * @throws Error when the trace shape, paths, ordering, closed selections, original digest or retained core agreement are invalid.
 */
export function serializeWorkerContextPackageTrace(trace: WorkerContextPackageTrace): string {
  const parsed = parseWorkerContextPackageTrace(trace);
  const retained = (
    parsed as WorkerContextPackageTrace & {
      readonly retainedTrace: Record<string, unknown>;
    }
  ).retainedTrace;
  return canonicalJsonText(
    Object.fromEntries(
      Object.entries(retained).filter(
        ([key]) => !traceManifestFields.some((field) => field === key)
      )
    )
  );
}

/**
 * Projects the bounded selection inputs shared by accepted worker request families.
 *
 * @param text Exact worker request JSON retained by the request Item.
 * @returns Context budget and explicitly requested prior Item ids and Artifact selectors.
 * @throws Error when the request is not a supported closed worker request.
 */
export function projectWorkerContextRequest(text: string): {
  readonly contextBudgetTokens: number;
  readonly requestKind: 'artifact-review' | 'structured-delegation' | 'pending-outcomes';
  readonly requestedItemIds: readonly string[];
  readonly requestedArtifactRefs: readonly {
    readonly artifactId: string;
    readonly artifactVersion?: number;
  }[];
} {
  const value = JSON.parse(text) as unknown;
  if (PendingOutcomeInputSchema.safeParse(value).success) {
    return {
      contextBudgetTokens: STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS,
      requestKind: 'pending-outcomes',
      requestedItemIds: [],
      requestedArtifactRefs: [],
    };
  }
  const structured = StructuredWorkerDelegationRequestSchema.safeParse(value);
  if (structured.success) {
    return {
      contextBudgetTokens: structured.data.constraints.maxContextTokens,
      requestKind: 'structured-delegation',
      requestedItemIds: structured.data.contextRefs
        .filter((reference) => reference.kind === 'item')
        .map((reference) => reference.id),
      requestedArtifactRefs: structured.data.contextRefs
        .filter((reference) => reference.kind === 'artifact')
        .map((reference) => ({
          artifactId: reference.id,
          ...(reference.artifactVersion === undefined
            ? {}
            : { artifactVersion: reference.artifactVersion }),
        })),
    };
  }
  const review = ArtifactReviewFollowUpRequestSchema.parse(value);
  return {
    contextBudgetTokens: STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS,
    requestKind: 'artifact-review',
    requestedItemIds: [],
    requestedArtifactRefs: [
      { artifactId: review.artifactId, artifactVersion: review.artifactVersion },
    ],
  };
}

/**
 * Verifies one strict delivery trace against every runtime and portable owner and exact package byte.
 *
 * @param input Authority reader, trace, and published Workspace root.
 * @returns The known-field trace retaining its original representation after complete strict verification.
 * @throws Error when reserved history lineage or any required owner or package byte is inconsistent.
 */
export function verifyWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): WorkerContextPackageTrace {
  return completeWorkerContextSteps(
    verifyWorkerContextPackageTraceSteps(portableVerificationStepInput(input))
  );
}

/** Runs the original verifyWorkerContextPackageTrace branch through its shared owner steps. */
function* verifyWorkerContextPackageTraceSteps(input: {
  readonly authorities: WorkerContextPackageAuthorityStepReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): Generator<void, WorkerContextPackageTrace, void> {
  assertTraceShape(input.trace);
  if (input.trace.requestId.startsWith('import-lineage:')) {
    throw new Error('Worker Context Package strict delivery rejects reserved import lineage.');
  }
  return yield* verifyWorkerContextPackagePortableOwnersSteps(input, false);
}

/**
 * Verifies one reminted imported-history trace against portable owners and exact package bytes.
 *
 * @param input Portable authority reader, reminted trace, and staged or published Workspace root.
 * @returns The unchanged trace after complete bounded history verification.
 * @throws Error for non-history lineage or any missing, malformed, or contradictory portable owner.
 */
export function verifyImportedWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): WorkerContextPackageTrace {
  return completeWorkerContextSteps(
    verifyImportedWorkerContextPackageTraceSteps(portableVerificationStepInput(input))
  );
}

/** Runs the original verifyImportedWorkerContextPackageTrace branch through its shared owner steps. */
function* verifyImportedWorkerContextPackageTraceSteps(input: {
  readonly authorities: WorkerContextPackageAuthorityStepReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): Generator<void, WorkerContextPackageTrace, void> {
  assertTraceShape(input.trace);
  if (!IMPORTED_HISTORY_REQUEST_ID_PATTERN.test(input.trace.requestId)) {
    throw new Error('Worker Context Package imported history requires exact import lineage.');
  }
  return yield* verifyWorkerContextPackagePortableOwnersSteps(input, true);
}

/**
 * Verifies one portable trace through the only valid strict-or-imported-history branch.
 *
 * @param input Authority reader, trace, and source, staged, or published Workspace root.
 * @returns The unchanged verified trace and exact verification branch used.
 * @throws Error when the trace or any required owner or package byte is inconsistent.
 */
export function verifyPortableWorkerContextPackageTrace(input: {
  readonly authorities: WorkerContextPackageAuthorityReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): {
  readonly trace: WorkerContextPackageTrace;
  readonly verification: 'strict' | 'imported-history';
} {
  return completeWorkerContextSteps(
    verifyPortableWorkerContextPackageTraceSteps(portableVerificationStepInput(input))
  );
}

/** Runs the original verifyPortableWorkerContextPackageTrace branch through its shared owner steps. */
export function* verifyPortableWorkerContextPackageTraceSteps(input: {
  readonly authorities: WorkerContextPackageAuthorityStepReader;
  readonly trace: WorkerContextPackageTrace;
  readonly workspaceRoot: string;
}): Generator<
  void,
  {
    readonly trace: WorkerContextPackageTrace;
    readonly verification: 'strict' | 'imported-history';
  },
  void
> {
  const verification = IMPORTED_HISTORY_REQUEST_ID_PATTERN.test(input.trace.requestId)
    ? 'imported-history'
    : 'strict';
  const trace =
    verification === 'imported-history'
      ? yield* verifyImportedWorkerContextPackageTraceSteps(input)
      : yield* verifyWorkerContextPackageTraceSteps(input);
  return { trace, verification };
}

/**
 * Verifies the portable owner graph shared by strict delivery and imported history.
 *
 * @param input Authority reader, trace, and source or target Workspace root.
 * @param importedHistory Whether runtime-only owners must be excluded under the imported-history predicate.
 * @returns The unchanged trace after the selected portable-owner verification.
 * @throws Error when lineage, an authority owner, or an exact package byte is inconsistent.
 */
function* verifyWorkerContextPackagePortableOwnersSteps(
  input: {
    readonly authorities: WorkerContextPackageAuthorityStepReader;
    readonly trace: WorkerContextPackageTrace;
    readonly workspaceRoot: string;
  },
  importedHistory: boolean
): Generator<void, WorkerContextPackageTrace, void> {
  const { authorities } = input;
  const trace = parseWorkerContextPackageTrace(input.trace);
  if ((trace.goalId === null) !== (trace.taskId === null)) {
    throw new Error('Worker Context Package Goal and Task lineage is incomplete.');
  }
  if (trace.contextPackageId !== `ctxpkg_${trace.turnId}`) {
    throw new Error('Worker Context Package id mismatch.');
  }
  if (
    trace.workspaceInputSnapshotId !== `wis_${trace.packageSnapshotId}_context_${trace.turnId}` ||
    trace.workspaceMaterializationRecordId !==
      `wmr_${trace.packageSnapshotId}_context_${trace.turnId}`
  ) {
    throw new Error('Worker Context Package handoff owner id mismatch.');
  }
  if (trace.workerRequestItemId !== trace.includedItemIds[0]) {
    throw new Error('Worker Context Package request Item ordering mismatch.');
  }
  if (importedHistory && !(yield* authorities.readWorkspaceImportedFrom(trace.workspaceId))) {
    throw new Error('Worker Context Package imported history lacks Workspace import lineage.');
  }

  const turn = yield* authorities.readTurn(trace.workspaceId, trace.threadId, trace.turnId);
  if (
    !turn ||
    turn.id !== trace.turnId ||
    turn.owner.kind !== 'workspace' ||
    turn.owner.workspaceId !== trace.workspaceId ||
    turn.threadId !== trace.threadId ||
    !turn.startedAt
  ) {
    throw new Error('Worker Context Package Turn authority mismatch.');
  }
  if (!importedHistory) {
    const admission = yield* authorities.readAdmission(
      trace.workspaceId,
      trace.threadId,
      trace.turnId
    );
    if (
      !admission ||
      admission.status !== 'admitted' ||
      admission.workspaceId !== trace.workspaceId ||
      admission.threadId !== trace.threadId ||
      admission.turnId !== trace.turnId ||
      admission.requestId !== trace.requestId
    ) {
      throw new Error('Worker Context Package scheduler admission mismatch.');
    }
  }
  // Retained Goal/Task ids are historical lineage and require no deleted owner.
  const gateContextItemIds: readonly string[] = [];

  const items = yield* authorities.readThreadItems(trace.workspaceId, trace.threadId);
  assertUnique(
    items.map((item) => item.id),
    'Thread Item authority'
  );
  const itemsById = new Map(items.map((item) => [item.id, item] as const));
  const requestItem = itemsById.get(trace.workerRequestItemId);
  if (
    !requestItem ||
    requestItem.owner.kind !== 'workspace' ||
    requestItem.owner.workspaceId !== trace.workspaceId ||
    requestItem.threadId !== trace.threadId ||
    requestItem.turnId !== trace.turnId ||
    requestItem.type !== 'user-message' ||
    requestItem.status !== 'completed' ||
    typeof requestItem.text !== 'string' ||
    sha256(Buffer.from(requestItem.text, 'utf8')) !== trace.workerRequestDigest
  ) {
    throw new Error('Worker Context Package request Item mismatch.');
  }
  let workerRequest: ReturnType<typeof projectWorkerContextRequest>;
  try {
    workerRequest = projectWorkerContextRequest(requestItem.text);
  } catch (cause) {
    throw new Error('Worker Context Package request Item is not an accepted worker request.', {
      cause,
    });
  }
  if (!isDeepStrictEqual(workerRequestReporting(requestItem.text), trace.reporting))
    throw new Error('Worker Context Package reporting guidance mismatch.');
  const isDirectTask =
    workerRequest.requestKind === 'structured-delegation' && trace.goalId === null;
  const isChatSubordinateTask =
    !importedHistory && isDirectTask
      ? isChatSubordinateTaskTurn({
          originatingThreadId: yield* authorities.readThreadParent(
            trace.workspaceId,
            trace.threadId
          ),
          requestId: trace.requestId,
          turn,
        })
      : false;
  let isConfirmedAssistantTask = false;
  if (
    !importedHistory &&
    isDirectTask &&
    !isChatSubordinateTask &&
    trace.knowledgeSelectionInput === null
  ) {
    const readAssistantSource = authorities.readAssistantTaskHandoffSource;
    isConfirmedAssistantTask = Boolean(
      readAssistantSource == null
        ? undefined
        : yield* readAssistantSource.call(authorities, {
            workspaceId: trace.workspaceId,
            threadId: trace.threadId,
            turnId: trace.turnId,
            requestId: trace.requestId,
            workerRequest: requestItem.text,
          })
    );
  }
  if (
    (!importedHistory &&
      isDirectTask &&
      !isChatSubordinateTask &&
      !isConfirmedAssistantTask &&
      trace.knowledgeSelectionInput === null) ||
    (!isDirectTask && trace.knowledgeSelectionInput !== null)
  ) {
    throw new Error('Worker Context Package Task Knowledge selection authority is contradictory.');
  }
  for (const itemId of [
    ...trace.includedItemIds,
    ...trace.excludedItems.map((item) => item.itemId),
  ]) {
    const item = itemsById.get(itemId);
    if (
      !item ||
      item.owner.kind !== 'workspace' ||
      item.owner.workspaceId !== trace.workspaceId ||
      item.threadId !== trace.threadId
    ) {
      throw new Error(`Worker Context Package Item authority mismatch: ${itemId}.`);
    }
    yield;
  }
  const includedPriorItemIds = trace.includedItemIds.slice(1);
  const canonicalIncludedPriorItemIds = items
    .filter((item) => includedPriorItemIds.includes(item.id))
    .map((item) => item.id);
  const requestedItemIds = workerRequest.requestedItemIds;
  assertUnique(requestedItemIds, 'worker request Item context');
  if (
    !isDeepStrictEqual(includedPriorItemIds, canonicalIncludedPriorItemIds) ||
    !isDeepStrictEqual([...includedPriorItemIds].sort(), [...requestedItemIds].sort()) ||
    !appearsInOrder(includedPriorItemIds, gateContextItemIds) ||
    !appearsInOrder(requestedItemIds, gateContextItemIds)
  ) {
    throw new Error('Worker Context Package included Item selection mismatch.');
  }

  const environmentPackage = yield* authorities.readAgentEnvironmentPackage(
    trace.workspaceId,
    trace.packageSnapshotId,
    trace.launchId
  );
  const packageRootDigest = yield* verifyPackageFilesSteps(input.workspaceRoot, trace);
  const expectedInput = buildWorkerContextPackageWorkspaceInput({
    launchId: trace.launchId,
    packageRootDigest,
    threadId: trace.threadId,
    turnId: trace.turnId,
  });
  const contextInputs = environmentPackage?.workspace.inputs.filter(
    (candidate) =>
      candidate.id === expectedInput.id ||
      candidate.target === expectedInput.target ||
      candidate.materialization?.slotId === 'context'
  );
  if (
    !environmentPackage ||
    environmentPackage.snapshotId !== trace.packageSnapshotId ||
    environmentPackage.scope.workspaceId !== trace.workspaceId ||
    environmentPackage.scope.threadId !== trace.threadId ||
    environmentPackage.scope.turnId !== trace.turnId ||
    environmentPackage.scope.launchId !== trace.launchId ||
    environmentPackage.scope.requestId !== trace.requestId ||
    environmentPackage.scope.itemId !== trace.workerRequestItemId ||
    contextInputs?.length !== 1 ||
    !isDeepStrictEqual(contextInputs[0], expectedInput)
  ) {
    throw new Error('Worker Context Package AEP mismatch.');
  }

  const inputSnapshot = yield* authorities.readWorkspaceInputSnapshot(
    trace.workspaceId,
    trace.workspaceInputSnapshotId
  );
  let materialization: Record<string, unknown> | null = null;
  let backendKind: string;
  let readinessEvidence: readonly { readonly kind: string; readonly ref: string }[];
  let workerSessionId: string;
  if (importedHistory) {
    materialization = yield* authorities.readWorkspaceMaterializationRecord(
      trace.workspaceId,
      trace.workspaceMaterializationRecordId
    );
    const parsedSnapshot = WorkspaceInputSnapshotSchema.safeParse(inputSnapshot);
    const parsedMaterialization = WorkspaceMaterializationRecordSchema.safeParse(materialization);
    const historicalWorkerSessionId = `import-history-worker_${trace.packageSnapshotId}`;
    if (
      !parsedSnapshot.success ||
      !parsedMaterialization.success ||
      parsedMaterialization.data.backendKind !== parsedSnapshot.data.backend.kind ||
      !environmentPackage.backend.allowedKinds.some(
        (allowedKind) => allowedKind === parsedSnapshot.data.backend.kind
      ) ||
      parsedMaterialization.data.workerSessionId !== historicalWorkerSessionId ||
      parsedMaterialization.data.readinessEvidence.some(
        (entry) => entry.kind.startsWith('sandbox.') && entry.ref !== historicalWorkerSessionId
      )
    ) {
      throw new Error('Worker Context Package imported history materialization mismatch.');
    }
    backendKind = parsedSnapshot.data.backend.kind;
    readinessEvidence = parsedMaterialization.data.readinessEvidence;
    workerSessionId = historicalWorkerSessionId;
  } else {
    const handoff = yield* authorities.readBackendHandoff(
      trace.workspaceId,
      trace.packageSnapshotId,
      trace.launchId
    );
    if (
      !handoff ||
      handoff.workspaceHandoffState !== 'complete' ||
      handoff.workspaceId !== trace.workspaceId ||
      handoff.threadId !== trace.threadId ||
      handoff.turnId !== trace.turnId ||
      handoff.launchId !== trace.launchId ||
      handoff.packageSnapshotId !== trace.packageSnapshotId
    ) {
      throw new Error('Worker Context Package backend handoff mismatch.');
    }
    backendKind = handoff.backendKind;
    readinessEvidence = handoff.readinessEvidence;
    workerSessionId = handoff.backendSessionId;
  }
  const expectedSnapshot = {
    backend: {
      capabilitySummary: [...environmentPackage.backend.requiredCapabilities],
      kind: backendKind,
      label: `${backendKind} worker backend`,
    },
    base: { commit: null, contentDigest: packageRootDigest },
    createdAt: turn.startedAt,
    generatedFiles: [],
    id: trace.workspaceInputSnapshotId,
    ignoredPaths: [],
    pathScope: [`context_${trace.turnId}`],
    resourceId: `context_${trace.turnId}`,
    resourceKind: 'filesystem',
    strategy: 'filesystem',
    workspaceId: trace.workspaceId,
    writableRoots: [],
  };
  if (!isDeepStrictEqual(inputSnapshot, expectedSnapshot)) {
    throw new Error('Worker Context Package Workspace Input Snapshot mismatch.');
  }

  if (!importedHistory) {
    materialization = yield* authorities.readWorkspaceMaterializationRecord(
      trace.workspaceId,
      trace.workspaceMaterializationRecordId
    );
  }
  const expectedMaterialization = {
    backendKind,
    base: expectedSnapshot.base,
    createdAt: turn.startedAt,
    id: trace.workspaceMaterializationRecordId,
    inputSnapshotId: trace.workspaceInputSnapshotId,
    materializedRootRef: expectedInput.target,
    packageSnapshotId: trace.packageSnapshotId,
    policyDigest: createWorkerContextPackagePolicyDigest({
      backendKind,
      packageSnapshotId: trace.packageSnapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
    }),
    readinessEvidence,
    strategy: 'filesystem',
    workerSessionId,
    workspaceId: trace.workspaceId,
  };
  if (!isDeepStrictEqual(materialization, expectedMaterialization)) {
    throw new Error(
      importedHistory
        ? 'Worker Context Package imported history materialization mismatch.'
        : 'Worker Context Package backend handoff mismatch.'
    );
  }

  for (const selection of trace.materialSelections) {
    const revision = yield* authorities.readMaterialRevision(
      trace.workspaceId,
      selection.materialId,
      selection.revisionId
    );
    if (
      !revision ||
      revision.workspaceId !== trace.workspaceId ||
      revision.materialId !== selection.materialId ||
      revision.revisionId !== selection.revisionId ||
      revision.parentRevisionId !== selection.parentRevisionId ||
      revision.mediaType !== selection.mediaType ||
      revision.contentDigest !== selection.contentDigest ||
      revision.sensitivity !== selection.sensitivity ||
      sha256(Buffer.from(revision.content, 'utf8')) !== selection.contentDigest
    ) {
      throw new Error(`Worker Context Package Material mismatch: ${selection.materialId}.`);
    }
    if (selection.projection?.representationId === 'original-utf8') {
      const root = workerContextPackageRoot(input.workspaceRoot, trace.threadId, trace.turnId);
      deliveredSelectionBytes({
        content: revision.content,
        contentDigest: revision.contentDigest,
        deliveredContent: readCanonicalPackageFile(
          root,
          selection.packagePath,
          selection.projection.byteLength
        ).toString('utf8'),
        projection: selection.projection,
      });
    }
    yield;
  }
  for (const exclusion of trace.materialExclusions) {
    const revision = yield* authorities.readMaterialRevision(
      trace.workspaceId,
      exclusion.materialId,
      exclusion.revisionId
    );
    if (
      !revision ||
      revision.workspaceId !== trace.workspaceId ||
      revision.materialId !== exclusion.materialId ||
      revision.revisionId !== exclusion.revisionId ||
      revision.sensitivity !== exclusion.sensitivity
    ) {
      throw new Error(
        `Worker Context Package Material exclusion mismatch: ${exclusion.materialId}.`
      );
    }
    yield;
  }
  return trace;
}

/** Verifies all package bytes asynchronously and returns the derived package-root digest. */
async function verifyPackageFilesAsync(
  workspaceRoot: string,
  trace: WorkerContextPackageTrace,
  signal?: AbortSignal
): Promise<string> {
  const startedAt = performance.now();
  try {
    const packageRoot = await workerContextPackageRootAsync(
      workspaceRoot,
      trace.threadId,
      trace.turnId
    );
    const actualPaths = await listPackageFilePathsAsync(
      packageRoot,
      trace.fileInventory.map((entry) => entry.path),
      signal
    );
    if (
      !isDeepStrictEqual(
        actualPaths,
        trace.fileInventory.map((entry) => entry.path)
      )
    ) {
      throw new Error('Worker Context Package file inventory mismatch.');
    }
    for (const entry of trace.fileInventory) {
      await assertContextPackageFileProofAsync(
        join(packageRoot, ...safeRelativePathSegments(entry.path)),
        entry,
        signal
      );
      await yieldToIo(undefined, { signal });
    }
    for (const entry of [
      ...trace.materialSelections,
      ...trace.knowledgeSelections,
      ...(trace.sourceFiles ?? []),
    ]) {
      if (entry.projection) {
        assertProjection(
          entry.projection,
          await readCanonicalPackageFileAsync(
            packageRoot,
            entry.packagePath,
            entry.projection.byteLength,
            signal
          )
        );
      }
      await yieldToIo(undefined, { signal });
    }
    const manifestBytes = await readCanonicalPackageFileAsync(
      packageRoot,
      'package.json',
      16_777_216,
      signal
    );
    const originalManifest = JSON.parse(manifestBytes.toString('utf8'));
    const parsedManifest = WorkerContextPackageManifestSchema.safeParse(originalManifest);
    if (
      !parsedManifest.success ||
      manifestBytes.toString('utf8') !== canonicalJsonText(originalManifest)
    ) {
      throw new Error('Worker Context Package manifest is malformed.');
    }
    const manifest = parsedManifest.data;
    if (
      manifest.contextPackageId !== trace.contextPackageId ||
      manifest.workspaceId !== trace.workspaceId ||
      manifest.threadId !== trace.threadId ||
      manifest.turnId !== trace.turnId ||
      manifest.workerRequestItemId !== trace.workerRequestItemId ||
      manifest.workerRequestDigest !== trace.workerRequestDigest ||
      !isDeepStrictEqual(manifest.includedItemIds, trace.includedItemIds) ||
      !isDeepStrictEqual(manifest.knowledgeSelections, trace.knowledgeSelections) ||
      !isDeepStrictEqual(manifest.materialSelections, trace.materialSelections) ||
      !isDeepStrictEqual(manifest.sourceFiles, trace.sourceFiles) ||
      !isDeepStrictEqual(manifest.reporting, trace.reporting) ||
      !isDeepStrictEqual(
        manifest.fileInventory,
        trace.fileInventory.filter((entry) => entry.path !== 'package.json')
      )
    ) {
      throw new Error('Worker Context Package manifest mismatch.');
    }
    const instructions = await readCanonicalPackageFileAsync(
      packageRoot,
      'instructions.md',
      undefined,
      signal
    );
    if (sha256(instructions) !== trace.workerRequestDigest) {
      throw new Error('Worker Context Package instructions digest mismatch.');
    }
    return sha256(
      Buffer.from(
        canonicalJsonText(
          workerContextPackageDeliveryInventory(trace.fileInventory, trace.sourceFiles)
        ),
        'utf8'
      )
    );
  } finally {
    try {
      const durationMs = performance.now() - startedAt;
      if (durationMs >= 100) {
        console.error(
          JSON.stringify({
            stage: 'context-verify',
            durationMs: Math.round(durationMs),
            timestamp: new Date().toISOString(),
            workspaceId: trace.workspaceId,
            threadId: trace.threadId,
            turnId: trace.turnId,
          })
        );
      }
    } catch {
      // Diagnostics must not change the owning operation.
    }
  }
}

/** Verifies the same complete inventory and byte proofs, yielding only between original contributions. */
function* verifyPackageFilesSteps(
  workspaceRoot: string,
  trace: WorkerContextPackageTrace
): Generator<void, string, void> {
  const startedAt = performance.now();
  try {
    const packageRoot = workerContextPackageRoot(workspaceRoot, trace.threadId, trace.turnId);
    const actualPaths = yield* listPackageFilePathsSteps(
      packageRoot,
      trace.fileInventory.map((entry) => entry.path)
    );
    if (
      !isDeepStrictEqual(
        actualPaths,
        trace.fileInventory.map((entry) => entry.path)
      )
    ) {
      throw new Error('Worker Context Package file inventory mismatch.');
    }
    for (const entry of trace.fileInventory) {
      assertContextPackageFileProof(
        join(packageRoot, ...safeRelativePathSegments(entry.path)),
        entry
      );
      yield;
    }
    for (const entry of [
      ...trace.materialSelections,
      ...trace.knowledgeSelections,
      ...(trace.sourceFiles ?? []),
    ]) {
      if (entry.projection)
        assertProjection(
          entry.projection,
          readCanonicalPackageFile(packageRoot, entry.packagePath, entry.projection.byteLength)
        );
      yield;
    }
    const manifestBytes = readCanonicalPackageFile(packageRoot, 'package.json', 16_777_216);
    const originalManifest = JSON.parse(manifestBytes.toString('utf8'));
    const parsedManifest = WorkerContextPackageManifestSchema.safeParse(originalManifest);
    if (
      !parsedManifest.success ||
      manifestBytes.toString('utf8') !== canonicalJsonText(originalManifest)
    ) {
      throw new Error('Worker Context Package manifest is malformed.');
    }
    const manifest = parsedManifest.data;
    if (
      manifest.contextPackageId !== trace.contextPackageId ||
      manifest.workspaceId !== trace.workspaceId ||
      manifest.threadId !== trace.threadId ||
      manifest.turnId !== trace.turnId ||
      manifest.workerRequestItemId !== trace.workerRequestItemId ||
      manifest.workerRequestDigest !== trace.workerRequestDigest ||
      !isDeepStrictEqual(manifest.includedItemIds, trace.includedItemIds) ||
      !isDeepStrictEqual(manifest.knowledgeSelections, trace.knowledgeSelections) ||
      !isDeepStrictEqual(manifest.materialSelections, trace.materialSelections) ||
      !isDeepStrictEqual(manifest.sourceFiles, trace.sourceFiles) ||
      !isDeepStrictEqual(manifest.reporting, trace.reporting) ||
      !isDeepStrictEqual(
        manifest.fileInventory,
        trace.fileInventory.filter((entry) => entry.path !== 'package.json')
      )
    ) {
      throw new Error('Worker Context Package manifest mismatch.');
    }
    const instructions = readCanonicalPackageFile(packageRoot, 'instructions.md');
    if (sha256(instructions) !== trace.workerRequestDigest) {
      throw new Error('Worker Context Package instructions digest mismatch.');
    }
    return sha256(
      Buffer.from(
        canonicalJsonText(
          workerContextPackageDeliveryInventory(trace.fileInventory, trace.sourceFiles)
        ),
        'utf8'
      )
    );
  } finally {
    try {
      // Elapsed verification includes cooperative scheduling, not a held SQL-cut duration.
      const durationMs = performance.now() - startedAt;
      if (durationMs >= 100) {
        console.error(
          JSON.stringify({
            stage: 'context-verify',
            durationMs: Math.round(durationMs),
            timestamp: new Date().toISOString(),
            workspaceId: trace.workspaceId,
            threadId: trace.threadId,
            turnId: trace.turnId,
          })
        );
      }
    } catch {
      // Diagnostics must not change the owning operation.
    }
  }
}

/**
 * Checks known structural fields, exact inventory and path-safe identity before authority verification.
 *
 * @param value Candidate trace value.
 * @throws Error when the value is malformed or contains an unsafe path identity.
 */
function assertTraceShape(value: unknown): asserts value is WorkerContextPackageTrace {
  const trace = value as WorkerContextPackageTrace;
  if (!WorkerContextPackageTraceSchema.safeParse(trace).success) {
    throw new Error('Worker Context Package trace is malformed.');
  }
  for (const [value, label] of [
    [trace.workspaceId, 'Workspace id'],
    [trace.threadId, 'Thread id'],
    [trace.turnId, 'Turn id'],
    [trace.requestId, 'Request id'],
    [trace.launchId, 'launch ID'],
    [trace.packageSnapshotId, 'AEP snapshot id'],
    [trace.contextPackageId, 'Context Package id'],
    [trace.workerRequestItemId, 'Worker request Item id'],
    [trace.workspaceInputSnapshotId, 'Workspace Input Snapshot id'],
    [trace.workspaceMaterializationRecordId, 'Workspace Materialization Record id'],
  ] as const) {
    assertSafeWorkspacePathSegment(value, label);
  }
  for (const [value, label] of [
    [trace.goalId, 'Goal id'],
    [trace.taskId, 'Goal Task id'],
  ] as const) {
    if (value !== null) {
      assertSafeWorkspacePathSegment(value, label);
    }
  }
  if ((trace.goalId === null) !== (trace.taskId === null)) {
    throw new Error('Worker Context Package Goal and Task lineage is incomplete.');
  }
  const hasKnowledge =
    trace.knowledgeSelectionInput !== null ||
    trace.knowledgeSelections.length > 0 ||
    trace.knowledgeExclusions.length > 0;
  if (trace.goalId !== null && hasKnowledge) {
    throw new Error('Goal worker Context Packages cannot carry Knowledge selection.');
  }
  if (
    trace.knowledgeSelectionInput === null &&
    (trace.knowledgeSelections.length > 0 || trace.knowledgeExclusions.length > 0)
  ) {
    throw new Error('Worker Context Package Knowledge delivery lacks its selection input.');
  }
  if (trace.knowledgeSelectionInput !== null) {
    RetainedRetrievalTraceReferenceSchema.parse(trace.knowledgeSelectionInput.retrievalTraceRef);
  }
  for (const itemId of trace.includedItemIds) {
    assertSafeWorkspacePathSegment(itemId, 'included Item id');
  }
  for (const exclusion of trace.excludedItems) {
    assertSafeWorkspacePathSegment(exclusion.itemId, 'excluded Item id');
  }
  assertUnique(trace.includedItemIds, 'included Item');
  assertStrictlySorted(
    trace.excludedItems,
    (left, right) => compareCodeUnits(left.itemId, right.itemId),
    'excluded Items'
  );
  if (trace.excludedItems.some((entry) => trace.includedItemIds.includes(entry.itemId))) {
    throw new Error('Worker Context Package Item selections overlap exclusions.');
  }

  assertStrictlySorted(trace.knowledgeSelections, compareKnowledgeIdentity, 'Knowledge selections');
  assertStrictlySorted(trace.knowledgeExclusions, compareKnowledgeIdentity, 'Knowledge exclusions');
  assertUnique(trace.knowledgeSelections.map(knowledgeIdentity), 'Knowledge selection');
  assertUnique(trace.knowledgeExclusions.map(knowledgeIdentity), 'Knowledge exclusion');
  const selectedKnowledgePageIds = new Set(trace.knowledgeSelections.map(knowledgeIdentity));
  if (
    trace.knowledgeExclusions.some((entry) =>
      selectedKnowledgePageIds.has(knowledgeIdentity(entry))
    )
  ) {
    throw new Error('Worker Context Package Knowledge selections overlap exclusions.');
  }
  for (const selection of trace.knowledgeSelections) {
    assertKnowledgePageId(selection.knowledgePageId, 'Knowledge page id');
    assertStrictlySorted(selection.sourceRefs, compareBytewise, 'Knowledge source references');
    const expectedPath = `knowledge/pages/${selection.knowledgePageId}.md`;
    const inventoryEntry = trace.fileInventory.find((entry) => entry.path === expectedPath);
    if (
      selection.packagePath !== expectedPath ||
      !inventoryEntry ||
      inventoryEntry.contentDigest !==
        (selection.projection?.deliveredDigest ?? selection.contentDigest)
    ) {
      throw new Error(
        `Worker Context Package Knowledge path mismatch: ${selection.knowledgePageId}.`
      );
    }
  }
  for (const exclusion of trace.knowledgeExclusions) {
    assertKnowledgePageId(exclusion.knowledgePageId, 'excluded Knowledge page id');
  }

  assertStrictlySorted(trace.materialSelections, compareMaterialIdentity, 'Material selections');
  assertStrictlySorted(trace.materialExclusions, compareMaterialIdentity, 'Material exclusions');
  assertUnique(
    trace.materialSelections.map((entry) => entry.materialId),
    'Material selection'
  );
  assertUnique(
    trace.materialExclusions.map((entry) => entry.materialId),
    'Material exclusion'
  );
  const materialIds = new Set(trace.materialSelections.map((entry) => entry.materialId));
  if (trace.materialExclusions.some((entry) => materialIds.has(entry.materialId))) {
    throw new Error('Worker Context Package Material selections overlap exclusions.');
  }

  for (const selection of trace.materialSelections) {
    for (const [value, label] of [
      [selection.materialId, 'Material id'],
      [selection.revisionId, 'Material revision id'],
    ] as const) {
      assertSafeWorkspacePathSegment(value, label);
    }
    for (const [value, label] of [
      [selection.parentRevisionId, 'Parent Material revision id'],
      [selection.bindingMutationRequestId, 'Binding mutation request id'],
    ] as const) {
      if (value !== null) {
        assertSafeWorkspacePathSegment(value, label);
      }
    }
    if (selection.inclusionReason === 'thread_binding' && !selection.bindingMutationRequestId) {
      throw new Error('Thread-bound Material selection lacks its mutation proof.');
    }
    const extension = selection.mediaType === 'text/markdown' ? 'md' : 'txt';
    const expectedPath = `workspace/materials/${selection.materialId}/${selection.revisionId}.${extension}`;
    const inventoryEntry = trace.fileInventory.find((entry) => entry.path === expectedPath);
    if (
      selection.packagePath !== expectedPath ||
      !inventoryEntry ||
      inventoryEntry.contentDigest !==
        (selection.projection?.deliveredDigest ?? selection.contentDigest)
    ) {
      throw new Error(`Worker Context Package Material path mismatch: ${selection.materialId}.`);
    }
  }
  for (const exclusion of trace.materialExclusions) {
    assertSafeWorkspacePathSegment(exclusion.materialId, 'excluded Material id');
    assertSafeWorkspacePathSegment(exclusion.revisionId, 'excluded Material revision id');
    if (
      exclusion.sensitivity === 'restricted' &&
      exclusion.reason !== 'sensitive_content' &&
      exclusion.reason !== 'explicit_scope_excluded'
    ) {
      throw new Error('Restricted Material exclusion reason is invalid.');
    }
  }

  for (const selection of [...trace.knowledgeSelections, ...trace.materialSelections]) {
    if (selection.projection) {
      assertProjection(selection.projection);
      const revision =
        'revisionId' in selection ? selection.revisionId : selection.notebookRevision;
      if ('materialId' in selection) {
        const original = trace.sourceFiles?.find(
          (entry) =>
            entry.source.kind === 'material' &&
            entry.source.reference.objectId === selection.materialId &&
            entry.source.revisionId === selection.revisionId
        );
        if (
          original &&
          (original.originalDigest !== selection.contentDigest ||
            !isDeepStrictEqual(original.projection, selection.projection))
        )
          throw new Error('Worker Context Package selected Material source mismatch.');
      }
      if (!revision || selection.projection.sourceRevision !== revision)
        throw new Error('Worker Context Package selection source revision mismatch.');
    }
  }
  assertStrictlySorted(
    trace.sourceFiles ?? [],
    (a, b) => compareCodeUnits(a.packagePath, b.packagePath),
    'original source inventory'
  );
  assertUnique(
    (trace.sourceFiles ?? []).map((entry) => canonicalJsonText(entry.source)),
    'original source identity'
  );
  const sourcePaths = new Set<string>();
  for (const source of trace.sourceFiles ?? []) {
    assertSourceFile(source, trace.workspaceId, trace.materialSelections);
    if (sourcePaths.has(source.packagePath))
      throw new Error('Worker Context Package duplicate source path.');
    sourcePaths.add(source.packagePath);
    const delivered = trace.fileInventory.find((entry) => entry.path === source.packagePath);
    if (
      delivered?.contentDigest !== source.projection.deliveredDigest ||
      delivered.byteLength !== source.projection.byteLength
    )
      throw new Error('Worker Context Package source inventory mismatch.');
  }
  for (const entry of trace.fileInventory) {
    safeRelativePathSegments(entry.path);
    if (
      (entry.path.startsWith('originals/') ||
        entry.path.startsWith('sources/') ||
        entry.path.startsWith('representations/')) &&
      !sourcePaths.has(entry.path)
    )
      throw new Error('Worker Context Package contains an unselected source file.');
  }
  assertStrictlySorted(
    trace.fileInventory,
    (left, right) => compareCodeUnits(left.path, right.path),
    'package file inventory'
  );
  const knowledgePaths = new Set(trace.knowledgeSelections.map((entry) => entry.packagePath));
  if (
    trace.fileInventory.some(
      (entry) => entry.path.startsWith('knowledge/') && !knowledgePaths.has(entry.path)
    )
  ) {
    throw new Error('Worker Context Package inventory contains an unselected Knowledge file.');
  }
  const materialPaths = new Set(trace.materialSelections.map((entry) => entry.packagePath));
  if (
    trace.fileInventory.some(
      (entry) => entry.path.startsWith('workspace/materials/') && !materialPaths.has(entry.path)
    )
  ) {
    throw new Error('Worker Context Package inventory contains an unselected Material file.');
  }
}

/** Returns one canonical package root beneath the trusted Workspace root. */
function workerContextPackageRoot(
  workspaceRoot: string,
  threadId: string,
  turnId: string,
  create = false
): string {
  return canonicalWorkspaceDirectory(
    workspaceRoot,
    ['threads', threadId, 'turns', turnId, 'context-package'],
    create
  );
}

/** Observes the exact optional trace filename through its original canonical path owner, without decoding it. */
export function workerContextPackageTraceIdentity(
  workspaceRoot: string,
  threadId: string,
  turnId: string
): string | null {
  // Definite absence is meaningful even when a non-Worker Turn has no physical directory yet.
  const candidate = join(
    workspaceRoot,
    'threads',
    threadId,
    'turns',
    turnId,
    'context-package.json'
  );
  if (!existsSync(candidate)) return null;
  const path = workerContextPackageTracePath(workspaceRoot, threadId, turnId);
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile()) throw new Error('Worker Context Package trace is not a canonical file.');
  return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}`;
}

/** Returns one canonical trace path beneath the trusted Workspace root. */
function workerContextPackageTracePath(
  workspaceRoot: string,
  threadId: string,
  turnId: string
): string {
  const parent = canonicalWorkspaceDirectory(
    workspaceRoot,
    ['threads', threadId, 'turns', turnId],
    false
  );
  return join(parent, 'context-package.json');
}

/** Resolves one real directory chain without accepting a redirecting ancestor. */
function canonicalWorkspaceDirectory(
  root: string,
  segments: readonly string[],
  create: boolean
): string {
  assertCanonicalDirectory(root);
  let current = root;
  for (const segment of segments) {
    assertSafeWorkspacePathSegment(segment, 'Workspace path segment');
    current = join(current, segment);
    const metadata = lstatSync(current, { throwIfNoEntry: false });
    if (!metadata) {
      if (!create) {
        throw new Error('Worker Context Package directory is unavailable.');
      }
      createDirectoryExclusive(current, 0o777);
    }
    assertCanonicalDirectory(current);
  }
  return current;
}

async function lstatOrNullAsync(path: string) {
  try {
    return await lstatAsync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
}

async function workerContextPackageRootAsync(
  workspaceRoot: string,
  threadId: string,
  turnId: string,
  create = false
): Promise<string> {
  return await canonicalWorkspaceDirectoryAsync(
    workspaceRoot,
    ['threads', threadId, 'turns', turnId, 'context-package'],
    create
  );
}

async function canonicalWorkspaceDirectoryAsync(
  root: string,
  segments: readonly string[],
  create: boolean
): Promise<string> {
  await assertCanonicalDirectoryAsync(root);
  let current = root;
  for (const segment of segments) {
    assertSafeWorkspacePathSegment(segment, 'Workspace path segment');
    current = join(current, segment);
    const metadata = await lstatOrNullAsync(current);
    if (!metadata) {
      if (!create) {
        throw new Error('Worker Context Package directory is unavailable.');
      }
      await createDirectoryExclusiveAsync(current, 0o777);
    }
    await assertCanonicalDirectoryAsync(current);
  }
  return current;
}

async function readCanonicalPackageFileAsync(
  packageRoot: string,
  relativePath: string,
  maxByteLength?: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const segments = safeRelativePathSegments(relativePath);
  const path = join(packageRoot, ...segments);
  if (maxByteLength !== undefined) {
    const { size } = await lstatAsync(path);
    if (size > maxByteLength) {
      throw new Error('Worker Context Package metadata exceeds its byte bound.');
    }
    return await readCanonicalFileAsync(path, size, signal);
  }
  return await readCanonicalFileAsync(path, undefined, signal);
}

async function listPackageFilePathsAsync(
  packageRoot: string,
  expectedPaths: readonly string[],
  signal?: AbortSignal
): Promise<string[]> {
  for (const path of expectedPaths) {
    safeRelativePathSegments(path);
  }
  const files: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdirAsync(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Worker Context Package contains a symbolic link: ${relativePath}.`);
      }
      if (entry.isDirectory()) {
        if (!expectedPaths.some((expected) => expected.startsWith(`${relativePath}/`))) {
          throw new Error(
            `Worker Context Package contains an unexpected directory: ${relativePath}.`
          );
        }
        await assertCanonicalDirectoryAsync(path);
        await visit(path, relativePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
      } else {
        throw new Error(`Worker Context Package contains an unsupported entry: ${relativePath}.`);
      }
      await yieldToIo(undefined, { signal });
    }
  };
  await visit(packageRoot, '');
  return files.sort((left, right) => compareCodeUnits(left, right));
}

/** Reads exact package bytes through canonical directory and no-link checks, with an independent metadata ceiling. */
function readCanonicalPackageFile(
  packageRoot: string,
  relativePath: string,
  maxByteLength?: number
): Buffer {
  const segments = safeRelativePathSegments(relativePath);
  const path = join(packageRoot, ...segments);
  if (maxByteLength !== undefined && lstatSync(path).size > maxByteLength)
    throw new Error('Worker Context Package metadata exceeds its byte bound.');
  return readCanonicalFile(path);
}

/** Lists the exact regular-file inventory while rejecting links and unexpected directories. */
function* listPackageFilePathsSteps(
  packageRoot: string,
  expectedPaths: readonly string[]
): Generator<void, string[], void> {
  for (const path of expectedPaths) {
    safeRelativePathSegments(path);
    yield;
  }
  const files: string[] = [];
  /** Visits one already verified package directory. */
  const visit = function* (directory: string, prefix: string): Generator<void, void, void> {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Worker Context Package contains a symbolic link: ${relativePath}.`);
      }
      if (entry.isDirectory()) {
        if (!expectedPaths.some((expected) => expected.startsWith(`${relativePath}/`))) {
          throw new Error(
            `Worker Context Package contains an unexpected directory: ${relativePath}.`
          );
        }
        assertCanonicalDirectory(path);
        yield* visit(path, relativePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
      } else {
        throw new Error(`Worker Context Package contains an unsupported entry: ${relativePath}.`);
      }
      yield;
    }
  };
  yield* visit(packageRoot, '');
  return files.sort((left, right) => compareCodeUnits(left, right));
}

/** Checks independent text, range and identity bounds before delivery. */
function assertProjection(value: WorkerContextPackageProjection, bytes?: Uint8Array): void {
  const projection = WorkerContextPackageProjectionSchema.parse(value);
  let previousEnd = 0;
  let total = 0;
  for (const range of projection.ranges) {
    if (
      range.start < previousEnd ||
      range.end < range.start ||
      range.end > projection.representationByteLength
    )
      throw new Error('Worker Context Package representation ranges are invalid.');
    previousEnd = range.end;
    total += range.end - range.start;
  }
  if (projection.pdfTextLayer) {
    const { processor, pages, coverage } = projection.pdfTextLayer;
    if (
      projection.kind === 'descriptor' ||
      projection.representationId !==
        `pdf-text-layer-v1:${sha256(Buffer.from(JSON.stringify(processor)))}` ||
      coverage.processedPages !== pages.length ||
      coverage.processedPages > coverage.totalPages ||
      pages.length > processor.configuration.maxPages ||
      projection.representationByteLength > processor.configuration.maxOutputBytes ||
      coverage.complete !==
        (pages.length === coverage.totalPages && pages.every((page) => page.hasText)) ||
      !isDeepStrictEqual(
        coverage.pagesWithoutText,
        pages.filter((page) => !page.hasText).map((page) => page.page)
      ) ||
      coverage.reason !==
        (pages.length < coverage.totalPages
          ? 'page-limit'
          : coverage.pagesWithoutText.length
            ? 'pages-without-text'
            : 'all-text-layer-pages')
    )
      throw new Error('Worker Context Package PDF coverage or processor identity mismatch.');
    let previousEnd = 0;
    for (const [index, page] of pages.entries()) {
      if (
        page.page !== index + 1 ||
        page.startByte < previousEnd ||
        page.endByte < page.startByte ||
        page.endByte > projection.representationByteLength
      )
        throw new Error('Worker Context Package PDF page locator mismatch.');
      previousEnd = page.endByte;
    }
  }
  if (projection.kind === 'descriptor') {
    if (
      projection.ranges.length ||
      projection.availability !== 'unavailable' ||
      !projection.truncated
    )
      throw new Error('Worker Context Package descriptor cannot claim body coverage.');
  } else {
    if (
      total !== projection.byteLength ||
      projection.truncated !== (total !== projection.representationByteLength) ||
      projection.availability !==
        (projection.truncated || projection.pdfTextLayer?.coverage.complete === false
          ? 'incomplete'
          : 'available')
    )
      throw new Error('Worker Context Package representation coverage mismatch.');
    if (projection.kind === 'body' && projection.truncated)
      throw new Error('Worker Context Package body cannot be truncated.');
    if (!projection.truncated && projection.representationDigest !== projection.deliveredDigest)
      throw new Error('Worker Context Package complete representation digest mismatch.');
  }
  if (bytes) {
    if (bytes.byteLength !== projection.byteLength)
      throw new Error('Worker Context Package delivered text exceeds its byte bound.');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const lines = text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
    if (
      bytes.byteLength !== projection.byteLength ||
      sha256(bytes) !== projection.deliveredDigest ||
      lines > 2000
    )
      throw new Error('Worker Context Package delivered text exceeds its bounds or digest.');
  }
}

/** Returns exact admitted text; retained whole-body callers retain their original bytes. */
function deliveredSelectionBytes(selection: {
  content: string;
  contentDigest: string;
  deliveredContent?: string;
  projection?: WorkerContextPackageProjection | undefined;
}): Buffer {
  const bytes = Buffer.from(selection.deliveredContent ?? selection.content, 'utf8');
  if (bytes.byteLength > 51_200)
    throw new Error('Worker Context Package delivery exceeds its byte or line bound.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const lines = text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
  if (bytes.byteLength > 51_200 || lines > 2000)
    throw new Error('Worker Context Package delivery exceeds its byte or line bound.');
  if (selection.projection) {
    assertProjection(selection.projection, bytes);
    if (selection.projection.representationId === 'original-utf8') {
      const original = Buffer.from(selection.content, 'utf8');
      if (
        selection.projection.representationDigest !== selection.contentDigest ||
        selection.projection.representationByteLength !== original.byteLength
      )
        throw new Error('Worker Context Package original representation mismatch.');
      const pieces = selection.projection.ranges.map((range) =>
        original.subarray(range.start, range.end)
      );
      if (selection.projection.kind !== 'descriptor' && !Buffer.concat(pieces).equals(bytes))
        throw new Error('Worker Context Package excerpt does not match the exact original ranges.');
    }
  } else if (selection.deliveredContent !== undefined)
    throw new Error('Worker Context Package changed delivery lacks a projection proof.');
  return bytes;
}

/** Validates qualified original ownership without a new source registry. */
function assertSourceFile(
  entry: WorkerContextPackageSourceFile,
  workspaceId: string,
  selections: readonly WorkerContextPackageMaterialSelection[]
): void {
  SourceFileSchema.parse(entry);
  const scope = parseReferenceScope(entry.source.reference.scopeId);
  if (!scope || !('workspaceId' in scope) || scope.workspaceId !== workspaceId)
    throw new Error('Worker Context Package source belongs to another Workspace.');
  safeRelativePathSegments(entry.packagePath);
  const selected = selections.find(
    (selection) =>
      entry.source.kind === 'material' &&
      selection.materialId === entry.source.reference.objectId &&
      selection.revisionId === entry.source.revisionId
  );
  const sharedMaterial = selected !== undefined && entry.packagePath === selected.packagePath;
  if (
    sharedMaterial &&
    (!selected.projection ||
      entry.originalDigest !== selected.contentDigest ||
      entry.mediaType !== selected.mediaType ||
      !isDeepStrictEqual(
        WorkerContextPackageProjectionSchema.parse(selected.projection),
        entry.projection
      ))
  )
    throw new Error('Worker Context Package shared Material metadata mismatch.');
  if (!entry.packagePath.startsWith('sources/') && !sharedMaterial)
    throw new Error('Worker Context Package source snapshot path is invalid.');
  const revision =
    entry.source.kind === 'artifact'
      ? String(entry.source.artifactVersion)
      : entry.source.kind === 'material'
        ? entry.source.revisionId
        : entry.source.reference.objectId;
  if (revision !== entry.projection.sourceRevision)
    throw new Error('Worker Context Package source revision mismatch.');
  if (
    entry.projection.representationId === 'original-utf8' &&
    (entry.projection.representationDigest !== entry.originalDigest ||
      entry.projection.representationByteLength !== entry.byteLength)
  )
    throw new Error('Worker Context Package original representation identity mismatch.');
  if (
    entry.projection.pdfTextLayer &&
    (entry.source.kind !== 'artifact' || entry.mediaType !== 'application/pdf')
  )
    throw new Error('Worker Context Package PDF source identity mismatch.');
  assertProjection(entry.projection);
}

/** Writes one immutable file or accepts an exact identical replay. */
function writeImmutableFile(path: string, bytes: Uint8Array, conflictMessage: string): void {
  if (!existsSync(path)) {
    try {
      writeFileAtomic(path, bytes, undefined, 'create');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!lstatSync(path).isFile() || !readFileSync(path).equals(Buffer.from(bytes))) {
    throw new Error(conflictMessage);
  }
  // A prior publication or a racing winner can still need its durability acknowledgement.
  syncCanonicalTree(path);
  syncCanonicalDirectory(dirname(path));
}

/** Builds one exact file inventory entry. */
function inventoryEntry(file: WorkerContextPackageFile): WorkerContextPackageFileInventoryEntry {
  return {
    byteLength: file.bytes.byteLength,
    contentDigest: sha256(file.bytes),
    path: file.path,
  };
}

/** Keys a page within its retained base without depending on its delivered default path. */
function knowledgeIdentity(entry: {
  readonly knowledgeBaseId: string;
  readonly knowledgePageId: string;
}): string {
  return `${entry.knowledgeBaseId}\0${entry.knowledgePageId}`;
}

/** Orders Knowledge tuples by base, page identity and content digest. */
function compareKnowledgeIdentity(
  left: {
    readonly knowledgeBaseId: string;
    readonly knowledgePageId: string;
    readonly contentDigest: string;
  },
  right: {
    readonly knowledgeBaseId: string;
    readonly knowledgePageId: string;
    readonly contentDigest: string;
  }
): number {
  return (
    compareBytewise(left.knowledgeBaseId, right.knowledgeBaseId) ||
    compareBytewise(left.knowledgePageId, right.knowledgePageId) ||
    compareBytewise(left.contentDigest, right.contentDigest)
  );
}

/** Orders Material tuples by their stable identities. */
function compareMaterialIdentity(
  left: { readonly materialId: string; readonly revisionId: string },
  right: { readonly materialId: string; readonly revisionId: string }
): number {
  return (
    compareCodeUnits(left.materialId, right.materialId) ||
    compareCodeUnits(left.revisionId, right.revisionId)
  );
}

/** Orders exact strings by UTF-8 byte value. */
function compareBytewise(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/** Computes a canonical public SHA-256 digest. */
function sha256(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Computes lowercase SHA-256 hexadecimal text. */
function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Requires one canonical public SHA-256 digest. */
function assertSha256(value: string, label: string): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
}

/** Returns the canonical segments of one safe package-relative POSIX path. */
function safeRelativePathSegments(path: string): string[] {
  const segments = path.split('/');
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0') || segments.length === 0) {
    throw new Error('Worker Context Package path is unsafe.');
  }
  for (const segment of segments) {
    assertSafeWorkspacePathSegment(segment, 'Worker Context Package path segment');
  }
  return segments;
}

/** Requires one closed slash-separated S61 Knowledge Page identity. */
function assertKnowledgePageId(value: string, label: string): void {
  if (!KnowledgeProposalPageIdSchema.safeParse(value).success) {
    throw new Error(`${label} is invalid.`);
  }
}

/** Requires all values in one identity list to be unique. */
function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`Worker Context Package has duplicate ${label} identities.`);
  }
}

/** Requires one list to retain its exact strictly increasing canonical order. */
function assertStrictlySorted<T>(
  values: readonly T[],
  compare: (left: T, right: T) => number,
  label: string
): void {
  for (let index = 1; index < values.length; index += 1) {
    if (compare(values[index - 1] as T, values[index] as T) >= 0) {
      throw new Error(`Worker Context Package ${label} are not uniquely sorted.`);
    }
  }
}

/** Checks whether every required identity appears in order within one larger identity list. */
function appearsInOrder(values: readonly string[], required: readonly string[]): boolean {
  let cursor = -1;
  for (const value of required) {
    cursor = values.indexOf(value, cursor + 1);
    if (cursor === -1) {
      return false;
    }
  }
  return true;
}
