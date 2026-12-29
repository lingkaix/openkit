import {
  AgentIdSchema,
  AgentProfileIdSchema,
  ArtifactIdSchema,
  AutomationIdSchema,
  CapabilityCallIdSchema,
  DELEGATED_BY_MAX_ENTRIES,
  DeploymentIdSchema,
  ItemIdSchema,
  KnowledgeSourceIdSchema,
  RETAINED_FORMAT_VERSION,
  RetainedKnowledgeNotebookRevisionSchema,
  RetrievalTraceIdSchema,
  refineDelegatedByEntries,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  UserIdSchema,
  validateDelegatedByRelationship,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

/** Fixed retained authority is shared by the Thread, Turn and Item families. */
export const StoredWorkOwnerV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }).strict(),
  z.object({ kind: z.literal('server'), workspaceId: z.never().optional() }).strict(),
]);

// These payloads fix retained v1 meaning. Current wire objects project from admitted records; they do not select stored fields or vocabularies. Native I/O checks the marker before decoding.
const Sha256DigestV1Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** What a reader of a Turn must know when another Turn keeps the bytes of its `fileInputs`. */
export const GIVEN_TURN_FILES_FEATURE = 'openkit.turn-files.given.v1';

/** What a reader of a Turn must know before it takes a Turn without traces for one without Knowledge. */
export const TURN_KNOWLEDGE_FEATURE = 'openkit.turn-knowledge.v1';

export const StoredCaptureCoverageV1Schema = z
  .object({
    scope: z.enum(['server', 'workspace', 'task']),
    value: z.enum(['off', 'on']),
  })
  .strict();
const ArtifactMediaTypeV1Schema = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/);

/** Historical attribution ignores descriptive additions but requires each branch's accountability. */
const StoredActorV1Schema = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }).strip(),
  z
    .object({
      kind: z.enum(['agent', 'integration', 'system']),
      id: z.string().min(1),
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strip(),
  z
    .object({
      kind: z.literal('automation'),
      id: AutomationIdSchema,
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strip(),
]);

const StoredDelegatedByV1Schema = z
  .array(StoredActorV1Schema)
  .min(1)
  .max(DELEGATED_BY_MAX_ENTRIES)
  .superRefine((entries, context) => refineDelegatedByEntries(entries, context));

const StoredKnowledgeOwnerV1Schema = z.union([
  z.object({ kind: z.literal('user'), userId: UserIdSchema }).strict(),
  z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }).strict(),
  z.object({ kind: z.literal('server') }).strict(),
]);

/** Fixed header-free system fields; event snapshots add their editable and derived projections. */
export const StoredWorkspacePayloadV1Shape = {
  id: WorkspaceIdSchema,
  kind: z.enum([
    'code',
    'content',
    'personal-ops',
    'research',
    'operations',
    'general',
    'personal',
  ]),
  status: z.enum(['active', 'archived']),
  importedFrom: z
    .object({
      sourceDeploymentId: DeploymentIdSchema,
      sourceWorkspaceId: WorkspaceIdSchema,
      exportCreatedAt: TimestampSchema,
      manifestDigest: Sha256DigestV1Schema,
    })
    .strip()
    .optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
};

/**
 * Persisted Workspace metadata row (`control_workspaces.record_json`).
 *
 * Excludes `status` and derived aggregate counts; carries optional trimmed non-empty `name`
 * (owning the Workspace name on S2 SQLite roots while remaining optional for unconverted rows;
 * kept off `StoredWorkspacePayloadV1Shape` so event snapshots retain their own shape).
 */
export const StoredWorkspaceV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    ...StoredWorkspacePayloadV1Shape,
    name: z.string().trim().min(1).optional(),
  })
  .omit({ status: true })
  .strip();

/** Retained fetch observations keep their original classification predicates and descriptive tolerance. */
const StoredGitFailureV1Schema = z
  .object({
    code: z.enum([
      'git_fetch_failed',
      'git_fetch_tls_failed',
      'git_fetch_transport_failed',
      'git_fetch_http_refused',
    ]),
    stage: z.literal('workspace_materialization'),
    operation: z.literal('git.fetch'),
    dependency: z.literal('git_remote'),
    producer: z.literal('worker-shim'),
    observedAt: z.iso.datetime({ precision: 3 }).length(24),
    basis: z.literal('direct_observation'),
    subprocess: z.enum(['exit', 'signal', 'spawn', 'timeout']),
    httpStatus: z.union([z.literal(401), z.literal(403), z.null()]),
    enforcement: z.literal('unavailable'),
    evidence: z
      .object({ availability: z.literal('partial'), outputTruncated: z.boolean() })
      .strip(),
  })
  .strip()
  .superRefine((value, context) => {
    if ((value.code === 'git_fetch_http_refused') !== (value.httpStatus !== null)) {
      context.addIssue({ code: 'custom', message: 'HTTP refusal requires its observed status.' });
    }
    if (value.code !== 'git_fetch_transport_failed' && value.subprocess !== 'exit') {
      context.addIssue({
        code: 'custom',
        message: 'Classification requires a completed failed fetch.',
      });
    }
  });

const StoredTurnFileInputsV1Schema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(1024),
        mediaType: ArtifactMediaTypeV1Schema,
        sizeBytes: z.number().int().min(0).max(1_000_000_000),
        contentDigest: Sha256DigestV1Schema,
      })
      .strip()
  )
  .max(10_000)
  .superRefine((inputs, context) => {
    if (inputs.reduce((total, input) => total + input.sizeBytes, 0) > 1_000_000_000) {
      context.addIssue({
        code: 'custom',
        message: 'Conversation files exceed the combined byte limit.',
      });
    }
  });

const StoredSkillSelectionsV1Schema = z
  .array(z.object({ skillId: z.string().min(1), digest: Sha256DigestV1Schema }).strict())
  .superRefine((selections, context) => {
    const ids = new Set<string>();
    for (const [index, selection] of selections.entries()) {
      if (ids.has(selection.skillId)) {
        context.addIssue({
          code: 'custom',
          message: 'Run Skill selections must have unique Skill ids.',
          path: [index, 'skillId'],
        });
      }
      ids.add(selection.skillId);
    }
  });

const StoredInternalExecutionV1Schema = z
  .object({
    roleId: z.string().min(1),
    logicalModelId: z.string().min(1),
    profileId: z.string().min(1).nullable().optional(),
    limits: z
      .object({
        maxModelTurns: z.number().int().positive(),
        maxToolCalls: z.number().int().positive(),
        deadlineMs: z.number().int().positive(),
      })
      .strip()
      .optional(),
    contextStrategy: z.enum(['rolling', 'compaction']),
    threshold: z.number().int().positive(),
    knowledge: z
      .object({
        purpose: z.enum(['query', 'maintenance']),
        ownerScope: StoredKnowledgeOwnerV1Schema,
        baseRevision: z.string().min(1),
        trigger: z.enum(['schedule', 'request']),
        instructions: z.string().min(1),
        sourceRange: z.array(
          z
            .object({
              threadId: ThreadIdSchema,
              turnId: TurnIdSchema,
              firstItemId: ItemIdSchema,
              lastItemId: ItemIdSchema,
            })
            .strip()
        ),
        askingThreadId: ThreadIdSchema.optional(),
        askingTurnId: TurnIdSchema.optional(),
        askingCapabilityCallId: CapabilityCallIdSchema.optional(),
      })
      .strip()
      .optional(),
  })
  .strip();

/** Fixed header-free Turn fields; metadata and event snapshots admit Items at separate boundaries. */
export const StoredTurnPayloadV1Shape = {
  id: TurnIdSchema,
  owner: StoredWorkOwnerV1Schema,
  workspaceId: z.never().optional(),
  threadId: ThreadIdSchema,
  triggerActor: StoredActorV1Schema,
  delegatedBy: StoredDelegatedByV1Schema.optional(),
  externallyInfluenced: z.boolean().optional(),
  fileInputs: StoredTurnFileInputsV1Schema.optional(),
  error: z
    .object({
      explanation: StoredGitFailureV1Schema.optional(),
      code: z.string().min(1).nullable(),
      message: z.string().min(1),
    })
    .strip()
    .nullable(),
  agentId: AgentIdSchema.nullable().optional(),
  agentProfileId: AgentProfileIdSchema.nullable().optional(),
  logicalModelId: z.string().min(1).optional(),
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  skillSelections: StoredSkillSelectionsV1Schema.optional(),
  triggerSource: z
    .object({
      kind: z.enum([
        'user-input',
        'system-input',
        'automation',
        'retry',
        'handoff',
        'approval-resolution',
        'running-work-steering',
      ]),
      summary: z.string().min(1).nullable(),
    })
    .strip()
    .nullable()
    .optional(),
  configVersion: z.number().int().positive().nullable(),
  internalExecution: StoredInternalExecutionV1Schema.optional(),
  startedAt: TimestampSchema.nullable(),
  completedAt: TimestampSchema.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  status: z.enum(['pending', 'running', 'completed', 'interrupted', 'cancelled', 'failed']),
  captureCoverage: StoredCaptureCoverageV1Schema.optional(),
  requiredFeatures: z
    .array(
      z.literal(
        [
          'openkit.work-observations.v1',
          'openkit.work-observations.truncation.v1',
          GIVEN_TURN_FILES_FEATURE,
          TURN_KNOWLEDGE_FEATURE,
        ],
        {
          error: ({ input }) => `Unsupported required Turn feature: ${JSON.stringify(input)}.`,
        }
      )
    )
    .optional(),
};

const StoredTurnBaseV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    ...StoredTurnPayloadV1Shape,
    items: z.array(z.never()).max(0).optional(),
  })
  .strip();

/** Turn metadata admits no Item payloads; native loading reconstructs and validates Item relationships. */
export const StoredTurnV1Schema = StoredTurnBaseV1Schema.superRefine((turn, context) =>
  validateDelegatedByRelationship(turn.triggerActor, turn.delegatedBy, context)
);

/** The native column is the only lifecycle state. Event snapshots use the public view above. */
export const TurnStateSchema = z.enum([
  'Queued',
  'Running',
  'Waiting',
  'Cancelling',
  'Completed',
  'Failed',
  'Cancelled',
]);
export type TurnState = z.infer<typeof TurnStateSchema>;

/** One retrieval trace of a Turn, with the digest of the file that keeps it. */
export const StoredKnowledgeTraceV1Schema = z
  .object({ id: RetrievalTraceIdSchema, contentDigest: Sha256DigestV1Schema })
  .strip();
export type StoredKnowledgeTrace = z.infer<typeof StoredKnowledgeTraceV1Schema>;

/** Upper bound on running conversation Turns carried across the learning frontier. */
export const MAX_DEFERRED_RUNNING_TURNS = 64;
/** Upper bound on conversation Turns skipped as poison pills in one completed run. */
export const MAX_SKIPPED_TURNS_PER_RUN = 64;
/** Upper bound on tell-channel Sources received as input by one maintenance run. */
export const MAX_TOLD_SOURCES_PER_RUN = 256;
/** Upper bound on tell-channel Sources skipped as poison pills in one completed run. */
export const MAX_SKIPPED_SOURCES_PER_RUN = 256;
/** Upper bound on waiting tell-channel Sources carried across maintenance runs. */
export const MAX_PENDING_TELL_SOURCES = 256;

const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;

/**
 * Core-internal Knowledge maintenance frontier and waiting-tell state stored on `control_turns`.
 * Stripped by `decodeTurnRow` so `turn.read` and `workspace.export` never expose other people's
 * waiting Sources or database-local `admission_order` numbers.
 *
 * Reader rule: `learnedThroughAdmissionOrder`, `deferredRunningTurnIds`, `skippedTurnIds`,
 * `skippedSourceIds`, `settledThroughRevision`, and `pendingTellSourceIds` count ONLY when the
 * Turn ended in state `Completed` (ignored if the Turn crashed or failed after recording them).
 * `toldSourceIds` is a fact of that run regardless of how the Turn ended, so failed runs prove
 * which tell-channel Sources they attempted.
 */
export const StoredKnowledgeMaintenanceV1Schema = z
  .object({
    /**
     * Highest `control_turns.admission_order` in the same SQLite database that this maintenance
     * Turn accounted for. Strictly below this Turn's own `admission_order`; counts only when the
     * Turn ended `Completed`; absent means nothing learned yet.
     */
    learnedThroughAdmissionOrder: z.number().int().nonnegative().optional(),
    /**
     * Conversation Turns at or below `learnedThroughAdmissionOrder` that were still running when
     * the frontier passed them; counts only when the Turn ended `Completed`. When full (64), the
     * frontier stops before the next running Turn instead of dropping one.
     */
    deferredRunningTurnIds: z
      .array(TurnIdSchema)
      .max(MAX_DEFERRED_RUNNING_TURNS)
      .refine(uniqueIds, 'Deferred running Turn IDs must be unique.')
      .optional(),
    /**
     * Conversation Turns skipped visibly as poison pills after repeated message failures; counts
     * only when the Turn ended `Completed`.
     */
    skippedTurnIds: z
      .array(TurnIdSchema)
      .max(MAX_SKIPPED_TURNS_PER_RUN)
      .refine(uniqueIds, 'Skipped Turn IDs must be unique.')
      .optional(),
    /**
     * Tell-channel Sources received as input by this maintenance Turn; counts regardless of how
     * the Turn ended so failed runs record their attempted inputs.
     */
    toldSourceIds: z
      .array(KnowledgeSourceIdSchema)
      .max(MAX_TOLD_SOURCES_PER_RUN)
      .refine(uniqueIds, 'Told Source IDs must be unique.')
      .optional(),
    /**
     * Tell-channel Sources skipped visibly as poison pills after repeated message failures; counts
     * only when the Turn ended `Completed`.
     */
    skippedSourceIds: z
      .array(KnowledgeSourceIdSchema)
      .max(MAX_SKIPPED_SOURCES_PER_RUN)
      .refine(uniqueIds, 'Skipped Source IDs must be unique.')
      .optional(),
    /**
     * Notebook Git revision up to which all tell-channel Sources were accounted for on this run
     * (this run's baseRevision, or an older revision if capped); counts only when the Turn ended
     * `Completed`. If absent from the notebook after restore, conversion, or damage, the next run
     * scans all present tell Sources once without failing or treating them as done.
     */
    settledThroughRevision: RetainedKnowledgeNotebookRevisionSchema.optional(),
    /**
     * Tell-channel Sources at `settledThroughRevision` that still wait (other person, over batch
     * limit, or deferred during a Proposal revision); counts only when the Turn ended `Completed`.
     * Capped at 256; further tells are refused before storage instead of dropping an entry.
     */
    pendingTellSourceIds: z
      .array(KnowledgeSourceIdSchema)
      .max(MAX_PENDING_TELL_SOURCES)
      .refine(uniqueIds, 'Pending tell Source IDs must be unique.')
      .optional(),
  })
  .strip();
export type StoredKnowledgeMaintenance = z.infer<typeof StoredKnowledgeMaintenanceV1Schema>;

export const StoredTurnRowV1Schema = StoredTurnBaseV1Schema.omit({
  status: true,
})
  .extend({
    status: z.never().optional(),
    lifecycleState: z.never().optional(),
    launchId: z.never().optional(),
    agentScope: z.object({ scopeKey: z.string().min(1), scopeThreadId: ThreadIdSchema }).optional(),
    /** The Turn that got the `fileInputs` from the person and keeps their bytes, when it is another one. */
    fileInputsTurn: z.object({ threadId: ThreadIdSchema, id: TurnIdSchema }).optional(),
    /**
     * The retrieval traces that hold what this Turn was given of Knowledge. Each is named here before
     * the Turn gets anything of it, and a Turn starts with none. When the list is absent, nobody knows
     * what the Turn was given: it is from before the list, or it lost it (`losesKnowledge`).
     */
    knowledgeTraces: z.array(StoredKnowledgeTraceV1Schema).optional(),
    /** Core-internal Knowledge maintenance frontier and waiting-tell state, never exposed publicly. */
    knowledgeMaintenance: StoredKnowledgeMaintenanceV1Schema.optional(),
    runOccurrenceId: z.string().min(1).optional(),
    cancel_reason: z.string().min(1).optional(),
    abort_deadline_at: TimestampSchema.optional(),
    effectItemRef: z
      .object({
        itemId: ItemIdSchema,
        effect: z.object({ kind: z.enum(['P3', 'P4']) }).passthrough(),
      })
      .optional(),
    terminalReason: z.string().min(1).optional(),
  })
  .refine(
    ({ fileInputs, fileInputsTurn, requiredFeatures }) =>
      fileInputsTurn
        ? requiredFeatures?.includes(GIVEN_TURN_FILES_FEATURE) && fileInputs?.length
        : !requiredFeatures?.includes(GIVEN_TURN_FILES_FEATURE),
    { message: 'A Turn whose files another Turn keeps names that Turn and requires the feature.' }
  )
  .refine(
    ({ knowledgeTraces, requiredFeatures }) =>
      !knowledgeTraces || requiredFeatures?.includes(TURN_KNOWLEDGE_FEATURE),
    { message: 'A Turn that names its retrieval traces requires the feature.' }
  )
  .refine(
    ({ knowledgeTraces = [] }) =>
      new Set(knowledgeTraces.map(({ id }) => id)).size === knowledgeTraces.length,
    { message: 'A Turn names each retrieval trace once.' }
  )
  .superRefine((turn, context) =>
    validateDelegatedByRelationship(turn.triggerActor, turn.delegatedBy, context)
  );

/** Whether a Turn lost the list of its retrieval traces. The feature stays and says that it had one. */
export const losesKnowledge = ({
  knowledgeTraces,
  requiredFeatures,
}: Pick<z.infer<typeof StoredTurnRowV1Schema>, 'knowledgeTraces' | 'requiredFeatures'>): boolean =>
  !knowledgeTraces && requiredFeatures?.includes(TURN_KNOWLEDGE_FEATURE) === true;

/** Only public snapshots and receipts collapse the three started states. */
export function projectTurnStatus(state: TurnState, reason?: unknown) {
  switch (state) {
    case 'Queued':
      return 'pending';
    case 'Running':
    case 'Waiting':
    case 'Cancelling':
      return 'running';
    case 'Completed':
      return 'completed';
    case 'Failed':
      return 'failed';
    case 'Cancelled':
      if (typeof reason !== 'string' || !reason)
        throw new Error('Cancelled Turn requires a terminal reason.');
      return reason === 'interrupted' ? 'interrupted' : 'cancelled';
  }
}

/** Inline bodies and original file bytes remain outside the retained metadata descriptor. */
const StoredArtifactContentV1Schema = z
  .discriminatedUnion('format', [
    z.object({ format: z.enum(['markdown', 'text', 'json']), body: z.never().optional() }).strip(),
    z
      .object({
        format: z.literal('file'),
        mediaType: ArtifactMediaTypeV1Schema,
        byteLength: z.number().int().min(0).max(1_000_000_000),
        body: z.never().optional(),
      })
      .strip(),
  ])
  .refine((content) => !Object.hasOwn(content, 'body'), {
    message: 'Canonical artifact metadata must not embed content body.',
    path: ['body'],
  });

const StoredArtifactOriginV1Schema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('turn-output'),
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      requestId: z.string().min(1),
    })
    .strip(),
  z
    .object({
      kind: z.literal('imported'),
      sourceKind: z.literal('direct-import'),
      sourceId: z.string().min(1),
      sourceDigest: Sha256DigestV1Schema,
      actor: StoredActorV1Schema,
      requestId: z.string().min(1),
      recordedAt: TimestampSchema,
    })
    .strip(),
]);

/** Fixed header-free Artifact metadata; snapshots replace only its external-content descriptor. */
export const StoredArtifactPayloadV1Shape = {
  id: ArtifactIdSchema,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema.nullable(),
  turnId: TurnIdSchema.nullable(),
  kind: z.enum(['report', 'diff', 'file', 'summary']),
  title: z.string().min(1),
  status: z.enum(['draft', 'ready', 'archived']),
  summary: z.string().nullable(),
  version: z.number().int().positive(),
  content: StoredArtifactContentV1Schema,
  contentDigest: Sha256DigestV1Schema,
  lastMutationRequestId: z.string().min(1),
  origin: StoredArtifactOriginV1Schema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
};

/**
 * Checks immutable Artifact lineage for both disk descriptors and body-bearing event snapshots.
 *
 * @param artifact Fixed v1 identity, origin and version proof fields.
 * @param context Current family decoder's refinement context.
 */
export function refineStoredArtifactV1(
  artifact: {
    threadId: string | null;
    turnId: string | null;
    version: number;
    contentDigest: string;
    lastMutationRequestId: string;
    origin: z.infer<typeof StoredArtifactOriginV1Schema>;
  },
  context: z.RefinementCtx
): void {
  if (artifact.origin.kind === 'turn-output') {
    if (
      artifact.threadId !== artifact.origin.threadId ||
      artifact.turnId !== artifact.origin.turnId
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Turn-output Artifact lineage must match its immutable origin.',
        path: ['origin'],
      });
    }
  } else {
    if (artifact.threadId !== null || artifact.turnId !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Imported Artifacts cannot own Thread or Turn lineage.',
        path: ['origin'],
      });
    }
    if (artifact.origin.sourceId !== artifact.origin.requestId) {
      context.addIssue({
        code: 'custom',
        message: 'Imported Artifact source identity must equal its import request identity.',
        path: ['origin', 'sourceId'],
      });
    }
    if (artifact.version === 1 && artifact.origin.sourceDigest !== artifact.contentDigest) {
      context.addIssue({
        code: 'custom',
        message: 'Imported Artifact version 1 must preserve its accepted source digest.',
        path: ['origin', 'sourceDigest'],
      });
    }
  }
  if (artifact.version === 1 && artifact.lastMutationRequestId !== artifact.origin.requestId) {
    context.addIssue({
      code: 'custom',
      message: 'Artifact version 1 mutation proof must equal its origin request identity.',
      path: ['lastMutationRequestId'],
    });
  }
}

/** Artifact metadata retains immutable origin proofs; native I/O separately verifies original bytes. */
export const StoredArtifactV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    ...StoredArtifactPayloadV1Shape,
  })
  .strip()
  .superRefine(refineStoredArtifactV1);
