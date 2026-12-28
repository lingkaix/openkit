import {
  ArtifactIdSchema,
  compareCodeUnits,
  HOST_OBJECT_BLOB_MAX_BYTES,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkerStorageTargetIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const EmptyBuildContextDigest =
  'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const EmptyBuildContextRef = 'build-context://empty/v1';
/** Retained ceiling for already-stored authored candidate Artifacts (DA-1, DA-2). */
const RetainedDockerfileInputMaxBytes = 268_435_456;
const BuildArgumentNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SecretShapedBuildArgumentPattern =
  /(api.?key|authorization|client.?secret|credential|password|secret|token)/i;

/** Canonical Core-owned retained Worker storage target identity. */
export const WorkerEnvironmentStorageRefSchema = WorkerStorageTargetIdSchema;

/** Explicit retained-storage choice carried by ordinary Task or Goal admission. */
export const WorkerEnvironmentStorageChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fresh') }).strict(),
  z
    .object({
      adjudicatedThreadIds: z.array(ThreadIdSchema).max(1_000).optional(),
      expectedRevision: z.number().int().positive(),
      kind: z.literal('selected'),
      purpose: z.enum(['work', 'independent-review']),
      reuseWorkSlotRef: z
        .string()
        .regex(/^wsl_[a-f0-9]{32}$/)
        .optional(),
      storageRef: WorkerEnvironmentStorageRefSchema,
    })
    .strict()
    .superRefine((value, context) => {
      if (
        value.adjudicatedThreadIds &&
        new Set(value.adjudicatedThreadIds).size !== value.adjudicatedThreadIds.length
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Adjudicated Thread ids must be unique.',
          path: ['adjudicatedThreadIds'],
        });
      }
    }),
]);

/** Exact image-derived persistent storage layout admitted by Core. */
export const WorkerEnvironmentStorageLayoutSchema = z
  .object({
    family: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    uid: z.number().int().nonnegative(),
    gid: z.number().int().nonnegative(),
    workingDirectory: z.string().min(1).startsWith('/'),
    platform: z
      .object({
        architecture: z.string().min(1),
        os: z.string().min(1),
      })
      .strict(),
    targets: z
      .array(
        z
          .object({
            target: z.string().min(1).startsWith('/'),
          })
          .strict()
      )
      .min(1),
  })
  .strict();

/** Authorized Core lineage that contributed bytes to one retained environment. */
export const WorkerEnvironmentContributorSummarySchema = z
  .object({
    attachmentGeneration: z.number().int().positive(),
    createdAt: TimestampSchema,
    goalId: z.string().min(1).nullable(),
    purpose: z.enum(['work', 'independent-review']),
    responsibleUserId: UserIdSchema,
    taskId: z.string().min(1).nullable(),
    threadId: ThreadIdSchema,
  })
  .strict();

/** Bounded operator projection of one audience-admitted retained Worker environment. */
export const WorkerEnvironmentSummarySchema = z
  .object({
    attachmentGeneration: z.number().int().nonnegative(),
    contributors: z.array(WorkerEnvironmentContributorSummarySchema).max(1_000),
    createdAt: TimestampSchema,
    layout: WorkerEnvironmentStorageLayoutSchema,
    layoutDigest: Sha256DigestSchema,
    revision: z.number().int().positive(),
    state: z.enum(['idle', 'reserved', 'attached', 'unknown', 'purge-pending']),
    storageRef: WorkerEnvironmentStorageRefSchema,
    updatedAt: TimestampSchema,
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

/** Bounded pagination over currently audience-admitted Worker environments. */
export const ListWorkerEnvironmentsQuerySchema = z
  .object({
    after: WorkerEnvironmentStorageRefSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

/** Administrator response listing only currently audience-admitted Worker environments. */
export const ListWorkerEnvironmentsResponseSchema = z
  .object({
    items: z.array(WorkerEnvironmentSummarySchema).max(100),
    nextCursor: WorkerEnvironmentStorageRefSchema.nullable(),
  })
  .strict();

/** Exact new-work context used to recheck one explicit retained-environment selection. */
export const SelectWorkerEnvironmentRequestSchema = z
  .object({
    adjudicatedThreadIds: z.array(ThreadIdSchema).max(1_000).default([]),
    expectedRevision: z.number().int().positive(),
    goalId: z.string().min(1).nullable().default(null),
    layoutDigest: Sha256DigestSchema,
    purpose: z.enum(['work', 'independent-review']),
    storageRef: WorkerEnvironmentStorageRefSchema,
    taskId: z.string().min(1).nullable().default(null),
    threadId: ThreadIdSchema,
  })
  .strict();

/** Read-only result of current retained-environment selection admission. */
export const SelectWorkerEnvironmentResponseSchema = z
  .object({
    selected: WorkerEnvironmentSummarySchema,
  })
  .strict();

/** Host-observed installed image core, discarding inert producer metadata at each boundary. */
export const WorkerEnvironmentImageInspectionSchema = z
  .object({
    digest: Sha256DigestSchema,
    environmentDefaults: z
      .object({
        defaultsDigest: Sha256DigestSchema,
        names: z
          .array(
            z
              .string()
              .max(128)
              .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
          )
          .max(128),
        classification: z.literal('unadmitted'),
      })
      .strip()
      .optional(),
    platform: WorkerEnvironmentStorageLayoutSchema.shape.platform.strip(),
    storageLayout: WorkerEnvironmentStorageLayoutSchema.omit({ platform: true })
      .extend({
        targets: z.array(WorkerEnvironmentStorageLayoutSchema.shape.targets.element.strip()).min(1),
      })
      .strip(),
  })
  .strip();

/** Exact host-observed retained storage facts without host paths, native handles, or credentials. */
export const WorkerEnvironmentStorageInspectionSchema = z
  .object({
    attachment: z
      .object({
        generation: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    capacity: z
      .object({
        availableBytes: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative(),
      })
      .strict(),
    layoutDigest: Sha256DigestSchema.nullable(),
    scopeDigest: Sha256DigestSchema.nullable(),
    state: z.enum([
      'missing',
      'initializing',
      'available',
      'attached',
      'incomplete',
      'conflicted',
      'unknown',
    ]),
    storageRef: WorkerEnvironmentStorageRefSchema,
    targets: z.array(
      z
        .object({
          initialized: z.boolean(),
          target: z.string().min(1).startsWith('/'),
          volumeRef: z.string().min(1),
        })
        .strict()
    ),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.capacity.availableBytes > value.capacity.totalBytes) {
      context.addIssue({
        code: 'custom',
        message: 'Available capacity cannot exceed total capacity.',
        path: ['capacity', 'availableBytes'],
      });
    }
  });

/** Current Core and host observations for one exact retained Worker environment. */
export const GetWorkerEnvironmentStatusResponseSchema = z
  .object({
    environment: WorkerEnvironmentSummarySchema,
    storage: WorkerEnvironmentStorageInspectionSchema,
  })
  .strict();

/** Immutable Artifact version containing one authored Worker environment declaration. */
export const WorkerEnvironmentCandidateRefSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    artifactVersion: z.literal(1),
    contentDigest: Sha256DigestSchema,
  })
  .strict();

function dockerfileTooLargeMessage(input: unknown, maxBytes: number): string {
  if (typeof input === 'string') {
    const byteLength = utf8ByteLength(input);
    if (byteLength !== null && byteLength > maxBytes) {
      return `Dockerfile input is ${byteLength} UTF-8 bytes, exceeding the ${maxBytes}-byte limit.`;
    }
  }
  return `Dockerfile input must contain 1 through ${maxBytes} UTF-8 bytes.`;
}

function createWorkerEnvironmentImageDeclarationSchema(
  maxDockerfileBytes: number,
  publishMaxLength: boolean
) {
  const contentSchema = publishMaxLength
    ? z.string().max(maxDockerfileBytes, {
        error: (issue) => dockerfileTooLargeMessage(issue.input, maxDockerfileBytes),
      })
    : z.string();

  return z
    .discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('reference'),
          pullPolicy: z.enum(['always', 'if-not-present', 'never']),
          ref: z.string().min(1),
        })
        .strict(),
      z
        .object({
          arguments: z.record(z.string().regex(BuildArgumentNamePattern), z.string()).default({}),
          contextDigest: z.literal(EmptyBuildContextDigest),
          contextRef: z.literal(EmptyBuildContextRef),
          egress: z
            .array(
              z
                .object({
                  host: z.union([z.hostname(), z.ipv4(), z.ipv6()]),
                  port: z.number().int().min(1).max(65_535),
                })
                .strict()
            )
            .min(1),
          input: z
            .object({
              content: contentSchema,
              digest: Sha256DigestSchema,
              kind: z.literal('dockerfile'),
            })
            .strict()
            .superRefine((value, context) => {
              const byteLength = utf8ByteLength(value.content);
              if (byteLength === null || byteLength < 1) {
                context.addIssue({
                  code: 'custom',
                  message: `Dockerfile input must contain 1 through ${maxDockerfileBytes} UTF-8 bytes.`,
                  path: ['content'],
                });
                return;
              }
              if (byteLength > maxDockerfileBytes) {
                // When publishMaxLength is true and content.length > maxDockerfileBytes, `.max()` already emitted this exact too_big issue.
                if (publishMaxLength && value.content.length > maxDockerfileBytes) return;
                context.addIssue({
                  code: 'too_big',
                  inclusive: true,
                  maximum: maxDockerfileBytes,
                  message: `Dockerfile input is ${byteLength} UTF-8 bytes, exceeding the ${maxDockerfileBytes}-byte limit.`,
                  origin: 'string',
                  path: ['content'],
                });
              }
            }),
          kind: z.literal('build'),
          layerLimit: z.number().int().min(1).max(128),
          outputLimitBytes: z.number().int().min(1).max(21_474_836_480),
          timeLimitSeconds: z.number().int().min(1).max(1800),
        })
        .strict(),
    ])
    .superRefine((value, context) => {
      if (value.kind !== 'build') return;
      for (const [name, argument] of Object.entries(value.arguments)) {
        if (
          SecretShapedBuildArgumentPattern.test(name) ||
          SecretShapedBuildArgumentPattern.test(argument)
        ) {
          context.addIssue({
            code: 'custom',
            message: 'Build arguments must not contain secret-shaped names or values.',
            path: ['arguments', name],
          });
        }
      }
    });
}

/** Browser-safe authored image shape for already-stored authored candidate Artifacts (DA-1, DA-2). */
export const WorkerEnvironmentImageDeclarationSchema =
  createWorkerEnvironmentImageDeclarationSchema(RetainedDockerfileInputMaxBytes, false);

/** Public preparation input image declaration bounded by the Host build-input blob ceiling. */
const PrepareWorkerEnvironmentImageDeclarationSchema =
  createWorkerEnvironmentImageDeclarationSchema(HOST_OBJECT_BLOB_MAX_BYTES, true);

/** Exact Server Agent manifest whose runtime image is being prepared. */
export const WorkerEnvironmentTargetSchema = z
  .object({
    agentId: z.string().min(1),
    kind: z.literal('agent'),
  })
  .strict();

/** Selected Server Agent configuration revision and installation generation from one authorized read (9007, 9087). */
export const WorkerEnvironmentConfigurationSchema = z
  .object({
    expectedRevision: Sha256DigestSchema,
    targetGeneration: Sha256DigestSchema,
  })
  .strict();

/** Historic file-based Agent configuration shape retained for immutable evidence readers only (9007, DA-1/DA-2). */
export const RetainedLegacyWorkerEnvironmentConfigurationSchema = z
  .object({
    expectedRevision: Sha256DigestSchema,
    fileId: z
      .string()
      .regex(/^agents\/[A-Za-z0-9._-]+\.agent\.jsonc$/)
      .refine((value) => !value.includes('..'), 'Agent configuration file id is invalid.'),
  })
  .strict();

/** Current or historic Agent configuration identity for immutable evidence reading only (never current authorization). */
export const RetainedWorkerEnvironmentConfigurationSchema = z.union([
  WorkerEnvironmentConfigurationSchema,
  RetainedLegacyWorkerEnvironmentConfigurationSchema,
]);

/** True when a retained configuration identity uses the retired pre-9007 file shape. */
export function isLegacyWorkerEnvironmentConfiguration(
  configuration: z.infer<typeof RetainedWorkerEnvironmentConfigurationSchema>
): configuration is z.infer<typeof RetainedLegacyWorkerEnvironmentConfigurationSchema> {
  return 'fileId' in configuration;
}

/** Optional current resident work selected for an immediate ordinary successor Turn. */
export const WorkerEnvironmentReplaceNowSchema = z
  .object({
    prompt: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0),
    threadId: ThreadIdSchema,
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

/** Exact retained association revision affected by one prepared change. */
export const WorkerEnvironmentAffectedStorageSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    storageRef: WorkerEnvironmentStorageRefSchema,
  })
  .strict();

/** Canonical JSON body of one immutable authored candidate Artifact. */
export const WorkerEnvironmentAuthoredCandidateArtifactSchema = z
  .object({
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    configuration: WorkerEnvironmentConfigurationSchema,
    declaration: WorkerEnvironmentImageDeclarationSchema,
    kind: z.literal('worker-environment-authored-candidate'),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    schemaVersion: z.literal(1),
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
  });

/** Read-only retained authored candidate Artifact decoder preserving pre-9007 immutable evidence (DA-1/DA-2). */
export const RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema = z
  .object({
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    configuration: RetainedWorkerEnvironmentConfigurationSchema,
    declaration: WorkerEnvironmentImageDeclarationSchema,
    kind: z.literal('worker-environment-authored-candidate'),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    schemaVersion: z.literal(1),
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
  });

/** Canonical JSON body of one immutable resolved candidate Artifact. */
export const WorkerEnvironmentResolvedCandidateArtifactSchema = z
  .object({
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    authoredCandidate: WorkerEnvironmentCandidateRefSchema,
    configuration: WorkerEnvironmentConfigurationSchema,
    image: WorkerEnvironmentImageInspectionSchema,
    kind: z.literal('worker-environment-resolved-candidate'),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    schemaVersion: z.literal(1),
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
  });

/** Read-only retained resolved candidate Artifact decoder preserving pre-9007 immutable evidence (DA-1/DA-2). */
export const RetainedWorkerEnvironmentResolvedCandidateArtifactSchema = z
  .object({
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    authoredCandidate: WorkerEnvironmentCandidateRefSchema,
    configuration: RetainedWorkerEnvironmentConfigurationSchema,
    image: WorkerEnvironmentImageInspectionSchema,
    kind: z.literal('worker-environment-resolved-candidate'),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    schemaVersion: z.literal(1),
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
  });

/** Canonical internal preparation or recovery command preserving retained receipt normalization. */
export const PrepareWorkerEnvironmentRequestSchema = z.discriminatedUnion('mode', [
  z
    .object({
      administrationThreadId: ThreadIdSchema,
      configuration: WorkerEnvironmentConfigurationSchema,
      declaration: PrepareWorkerEnvironmentImageDeclarationSchema,
      mode: z.literal('prepare'),
      replaceNow: WorkerEnvironmentReplaceNowSchema.nullable().default(null),
      requestId: RequestIdSchema,
      target: WorkerEnvironmentTargetSchema,
    })
    .strict(),
  z
    .object({
      administrationThreadId: ThreadIdSchema,
      mode: z.literal('recover'),
      recoverFrom: WorkerEnvironmentCandidateRefSchema,
      requestId: RequestIdSchema,
    })
    .strict(),
]);

/** Strict public preparation input; outer optional keeps omission valid in JSON Schema while retaining the owned null default. */
export const WorkerEnvironmentPrepareInputSchema = PrepareWorkerEnvironmentRequestSchema.options[0]
  .omit({ mode: true })
  .extend({
    replaceNow: PrepareWorkerEnvironmentRequestSchema.options[0].shape.replaceNow.optional(),
  });

/** Strict public result-only recovery input derived from the canonical command branch. */
export const WorkerEnvironmentRecoverInputSchema =
  PrepareWorkerEnvironmentRequestSchema.options[1].omit({ mode: true });

/** Prepared candidate and bounded affected-work preview. */
export const PrepareWorkerEnvironmentResponseSchema = z
  .object({
    activationConfirmation: z.string().min(1),
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    authoredCandidate: WorkerEnvironmentCandidateRefSchema,
    configuration: WorkerEnvironmentConfigurationSchema,
    image: WorkerEnvironmentImageInspectionSchema,
    preparedAt: TimestampSchema,
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    requestId: RequestIdSchema,
    resolvedCandidate: WorkerEnvironmentCandidateRefSchema,
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
    if (value.activationConfirmation !== workerEnvironmentActivationConfirmation(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Activation confirmation preview must bind the exact prepared candidate.',
        path: ['activationConfirmation'],
      });
    }
  });

/** Direct preparation receipt. The caller already holds the administration Thread id. */
export const WorkerEnvironmentAcceptedSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  turnId: TurnIdSchema,
});
export type WorkerEnvironmentAccepted = z.infer<typeof WorkerEnvironmentAcceptedSchema>;

/** Current private projection, not an execution or activation authority. */
export const WorkerEnvironmentPreparationViewSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('pending') }),
  z.strictObject({ state: z.literal('resolved'), result: PrepareWorkerEnvironmentResponseSchema }),
  z.strictObject({ state: z.literal('failed') }),
  z.strictObject({
    state: z.literal('recovery-required'),
    authoredCandidate: WorkerEnvironmentCandidateRefSchema,
  }),
]);
export type WorkerEnvironmentPreparationView = z.infer<
  typeof WorkerEnvironmentPreparationViewSchema
>;

/** Human-confirmed activation of one exact prepared environment candidate. */
export const ActivateWorkerEnvironmentRequestSchema = z
  .object({
    affectedStorage: z.array(WorkerEnvironmentAffectedStorageSchema).max(1_000),
    configuration: WorkerEnvironmentConfigurationSchema,
    confirmation: z.string().min(1),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    requestId: RequestIdSchema,
    resolvedCandidate: WorkerEnvironmentCandidateRefSchema,
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(value, context);
    if (!isCanonicalWorkerEnvironmentConfirmation(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Confirmation must bind the exact resolved candidate and affected group.',
        path: ['confirmation'],
      });
    }
  });

/** Builds the exact human confirmation for one resolved candidate activation. */
export function workerEnvironmentActivationConfirmation(input: {
  readonly affectedStorage: readonly {
    readonly expectedRevision: number;
    readonly storageRef: string;
  }[];
  readonly configuration: z.infer<typeof WorkerEnvironmentConfigurationSchema>;
  readonly replaceNow: z.infer<typeof WorkerEnvironmentReplaceNowSchema> | null;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly image: {
    readonly digest: string;
    readonly environmentDefaults?: { readonly defaultsDigest: string } | undefined;
  };
  readonly target: z.infer<typeof WorkerEnvironmentTargetSchema>;
}): string {
  const affectedStorage = [...input.affectedStorage]
    .sort((left, right) => compareCodeUnits(left.storageRef, right.storageRef))
    .map(({ expectedRevision, storageRef }) => ({ expectedRevision, storageRef }));
  return `activate-worker-environment:${JSON.stringify({
    affectedStorage,
    imageDigest: input.image.digest,
    defaultsDigest: input.image.environmentDefaults?.defaultsDigest ?? null,
    configuration: {
      expectedRevision: input.configuration.expectedRevision,
      targetGeneration: input.configuration.targetGeneration,
    },
    replaceNow: input.replaceNow
      ? {
          prompt: input.replaceNow.prompt,
          threadId: input.replaceNow.threadId,
          workspaceId: input.replaceNow.workspaceId,
        }
      : null,
    resolvedCandidate: {
      artifactId: input.resolvedCandidate.artifactId,
      artifactVersion: input.resolvedCandidate.artifactVersion,
      contentDigest: input.resolvedCandidate.contentDigest,
    },
    target: { agentId: input.target.agentId, kind: 'agent' },
  })}`;
}

/** Truthful environment-activation result after writer fencing and replacement. */
export const ActivateWorkerEnvironmentResponseSchema = z
  .object({
    affected: z
      .array(
        WorkerEnvironmentAffectedStorageSchema.extend({
          disposition: z.enum(['fenced', 'reattached', 'unchanged', 'unknown']),
        }).strict()
      )
      .max(1_000),
    configuration: z
      .object({
        revision: Sha256DigestSchema,
      })
      .strict()
      .nullable(),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    requestId: RequestIdSchema,
    resolvedCandidate: WorkerEnvironmentCandidateRefSchema,
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(
      { affectedStorage: value.affected, replaceNow: value.replaceNow },
      context
    );
  });

/** Read-only retained activation result Artifact decoder preserving pre-9007 immutable evidence (DA-1/DA-2). */
export const RetainedActivateWorkerEnvironmentResponseSchema = z
  .object({
    affected: z
      .array(
        WorkerEnvironmentAffectedStorageSchema.extend({
          disposition: z.enum(['fenced', 'reattached', 'unchanged', 'unknown']),
        }).strict()
      )
      .max(1_000),
    configuration: z
      .union([
        z
          .object({
            revision: Sha256DigestSchema,
          })
          .strict(),
        z
          .object({
            fileId: RetainedLegacyWorkerEnvironmentConfigurationSchema.shape.fileId,
            revision: Sha256DigestSchema,
          })
          .strict(),
      ])
      .nullable(),
    replaceNow: WorkerEnvironmentReplaceNowSchema.nullable(),
    requestId: RequestIdSchema,
    resolvedCandidate: WorkerEnvironmentCandidateRefSchema,
    target: WorkerEnvironmentTargetSchema,
  })
  .strict()
  .superRefine((value, context) => {
    addWorkerEnvironmentImpactIssues(
      { affectedStorage: value.affected, replaceNow: value.replaceNow },
      context
    );
  });

/** Enforces config-only impact, exact replacement impact, and unique association revisions. */
function addWorkerEnvironmentImpactIssues(
  value: {
    readonly affectedStorage: readonly { readonly storageRef: string }[];
    readonly replaceNow: z.infer<typeof WorkerEnvironmentReplaceNowSchema> | null;
  },
  context: z.RefinementCtx
): void {
  if (
    (value.replaceNow === null && value.affectedStorage.length !== 0) ||
    (value.replaceNow !== null && value.affectedStorage.length === 0)
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Worker environment replacement does not match its affected group.',
      path: ['replaceNow'],
    });
  }
  if (
    new Set(value.affectedStorage.map((entry) => entry.storageRef)).size !==
    value.affectedStorage.length
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Affected Worker environments must be unique.',
      path: ['affectedStorage'],
    });
  }
}

/** Counts exact UTF-8 bytes while rejecting unpaired UTF-16 surrogates in every JS runtime. */
function utf8ByteLength(value: string): number | null {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const trailing = value.charCodeAt(index + 1);
      if (!(trailing >= 0xdc00 && trailing <= 0xdfff)) return null;
      bytes += 4;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return null;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Explicit whole-environment purge request bound to one exact association revision. */
export const PurgeWorkerEnvironmentRequestSchema = z
  .object({
    confirmation: z.string().min(1),
    expectedRevision: z.number().int().positive(),
    requestId: RequestIdSchema,
    storageRef: WorkerEnvironmentStorageRefSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.confirmation !== workerEnvironmentPurgeConfirmation(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Confirmation must bind a Worker environment and its expected revision.',
        path: ['confirmation'],
      });
    }
  });

/** Builds the exact human confirmation bound to one whole-association purge. */
export function workerEnvironmentPurgeConfirmation(input: {
  readonly expectedRevision: number;
  readonly storageRef: string;
}): string {
  return `purge-worker-environment:${input.storageRef}:${input.expectedRevision}`;
}

/** Definite or uncertain result for one exact whole-environment purge. */
export const PurgeWorkerEnvironmentResponseSchema = z
  .object({
    environment: WorkerEnvironmentSummarySchema.nullable(),
    outcome: z.enum(['purged', 'retained', 'unknown']),
    requestId: RequestIdSchema,
    storageRef: WorkerEnvironmentStorageRefSchema,
  })
  .strict();

/** Exact image-derived persistent storage layout admitted by Core. */
export type WorkerEnvironmentStorageLayout = z.infer<typeof WorkerEnvironmentStorageLayoutSchema>;
/** Explicit retained-storage choice carried by ordinary work admission. */
export type WorkerEnvironmentStorageChoice = z.infer<typeof WorkerEnvironmentStorageChoiceSchema>;
/** Bounded operator projection of one retained Worker environment. */
export type WorkerEnvironmentSummary = z.infer<typeof WorkerEnvironmentSummarySchema>;
/** Bounded Worker environment list query. */
export type ListWorkerEnvironmentsQuery = z.infer<typeof ListWorkerEnvironmentsQuerySchema>;
/** Worker environment list response. */
export type ListWorkerEnvironmentsResponse = z.infer<typeof ListWorkerEnvironmentsResponseSchema>;
/** Explicit retained-environment selection request. */
export type SelectWorkerEnvironmentRequest = z.infer<typeof SelectWorkerEnvironmentRequestSchema>;
/** Explicit retained-environment selection response. */
export type SelectWorkerEnvironmentResponse = z.infer<typeof SelectWorkerEnvironmentResponseSchema>;
/** Host-observed installed image facts. */
export type WorkerEnvironmentImageInspection = z.infer<
  typeof WorkerEnvironmentImageInspectionSchema
>;
/** Host-observed retained storage facts. */
export type WorkerEnvironmentStorageInspection = z.infer<
  typeof WorkerEnvironmentStorageInspectionSchema
>;
/** Exact Worker environment status response. */
export type GetWorkerEnvironmentStatusResponse = z.infer<
  typeof GetWorkerEnvironmentStatusResponseSchema
>;
/** Immutable Worker environment candidate Artifact reference. */
export type WorkerEnvironmentCandidateRef = z.infer<typeof WorkerEnvironmentCandidateRefSchema>;
/** Exact authored Agent image declaration prepared for configuration. */
export type WorkerEnvironmentImageDeclaration = z.infer<
  typeof WorkerEnvironmentImageDeclarationSchema
>;
/** Exact retained association revision affected by one prepared change. */
export type WorkerEnvironmentAffectedStorage = z.infer<
  typeof WorkerEnvironmentAffectedStorageSchema
>;
/** Exact Server Agent environment target. */
export type WorkerEnvironmentTarget = z.infer<typeof WorkerEnvironmentTargetSchema>;
/** Selected Server Agent configuration revision. */
export type WorkerEnvironmentConfiguration = z.infer<typeof WorkerEnvironmentConfigurationSchema>;
/** Historic file-based Agent configuration shape (read-only evidence). */
export type RetainedLegacyWorkerEnvironmentConfiguration = z.infer<
  typeof RetainedLegacyWorkerEnvironmentConfigurationSchema
>;
/** Current or historic Agent configuration shape (read-only evidence). */
export type RetainedWorkerEnvironmentConfiguration = z.infer<
  typeof RetainedWorkerEnvironmentConfigurationSchema
>;
/** Optional resident work selected for immediate replacement. */
export type WorkerEnvironmentReplaceNow = z.infer<typeof WorkerEnvironmentReplaceNowSchema>;
/** Canonical body of one immutable authored candidate Artifact. */
export type WorkerEnvironmentAuthoredCandidateArtifact = z.infer<
  typeof WorkerEnvironmentAuthoredCandidateArtifactSchema
>;
/** Read-only retained authored candidate Artifact (current or pre-9007 historic evidence). */
export type RetainedWorkerEnvironmentAuthoredCandidateArtifact = z.infer<
  typeof RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema
>;
/** Canonical body of one immutable resolved candidate Artifact. */
export type WorkerEnvironmentResolvedCandidateArtifact = z.infer<
  typeof WorkerEnvironmentResolvedCandidateArtifactSchema
>;
/** Read-only retained resolved candidate Artifact (current or pre-9007 historic evidence). */
export type RetainedWorkerEnvironmentResolvedCandidateArtifact = z.infer<
  typeof RetainedWorkerEnvironmentResolvedCandidateArtifactSchema
>;
/** Worker environment preparation request. */
export type PrepareWorkerEnvironmentRequest = z.infer<typeof PrepareWorkerEnvironmentRequestSchema>;
/** Worker environment preparation response. */
export type PrepareWorkerEnvironmentResponse = z.infer<
  typeof PrepareWorkerEnvironmentResponseSchema
>;
/** Worker environment activation request. */
export type ActivateWorkerEnvironmentRequest = z.infer<
  typeof ActivateWorkerEnvironmentRequestSchema
>;
/** Worker environment activation response. */
export type ActivateWorkerEnvironmentResponse = z.infer<
  typeof ActivateWorkerEnvironmentResponseSchema
>;
/** Read-only retained activation result Artifact (current or pre-9007 historic evidence). */
export type RetainedActivateWorkerEnvironmentResponse = z.infer<
  typeof RetainedActivateWorkerEnvironmentResponseSchema
>;
/** Whole-environment purge request. */
export type PurgeWorkerEnvironmentRequest = z.infer<typeof PurgeWorkerEnvironmentRequestSchema>;
/** Whole-environment purge response. */
export type PurgeWorkerEnvironmentResponse = z.infer<typeof PurgeWorkerEnvironmentResponseSchema>;

/** Checks canonical payload identity; the server additionally binds image facts to the exact Artifact. */
function isCanonicalWorkerEnvironmentConfirmation(
  value: Omit<Parameters<typeof workerEnvironmentActivationConfirmation>[0], 'image'> & {
    readonly confirmation: string;
  }
): boolean {
  try {
    const prefix = 'activate-worker-environment:';
    if (!value.confirmation.startsWith(prefix)) return false;
    const payload = JSON.parse(value.confirmation.slice(prefix.length)) as Record<string, unknown>;
    const image = {
      digest: Sha256DigestSchema.parse(payload.imageDigest),
      environmentDefaults: { defaultsDigest: Sha256DigestSchema.parse(payload.defaultsDigest) },
    };
    return value.confirmation === workerEnvironmentActivationConfirmation({ ...value, image });
  } catch {
    return false;
  }
}
