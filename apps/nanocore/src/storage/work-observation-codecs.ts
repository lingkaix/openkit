import {
  ResourceCatalogDocumentSchema,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema';
import {
  ReasoningEffortSchema,
  SystemPromptDigestSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import { z } from 'zod';
import { workerCollectionLossKind, workerCollectionOperations } from './control-store-input.js';
import type { WorkObservationRecord } from './work-observations.js';

export const ObservationTruncationSchema = z
  .strictObject({
    reason: z.enum(['unresolved-call-bytes', 'row-count', 'metadata-bytes', 'body-bytes']),
    omittedCount: z.int().positive(),
    firstOmittedSequence: z.int().positive(),
    lastOmittedSequence: z.int().positive(),
    tail: z.literal('unknown'),
  })
  .refine(
    (value) => value.lastOmittedSequence - value.firstOmittedSequence + 1 === value.omittedCount,
    { message: 'Observation omission count does not match its intake range' }
  );

export type ObservationTruncation = z.infer<typeof ObservationTruncationSchema>;

/** Minimal historical source admission, never target catalog references or access authority. */
export const AssistantSkillAdmissionSchema = z
  .object({
    catalogRevision: ResourceCatalogDocumentSchema.shape.revision.nullable(),
    skills: z.array(
      z
        .object({
          skillId: ResourceCatalogIdSchema,
          versionId: ResourceDigestSchema,
          contentDigest: ResourceDigestSchema,
        })
        .strict()
    ),
  })
  .strict()
  .superRefine((admission, context) => {
    if ((admission.skills.length === 0) !== (admission.catalogRevision === null)) {
      context.addIssue({
        code: 'custom',
        path: ['catalogRevision'],
        message: 'Only an empty Skill selection has a null catalog revision.',
      });
    }
    for (const [index, skill] of admission.skills.entries()) {
      const previous = admission.skills[index - 1];
      if (previous && previous.skillId >= skill.skillId) {
        context.addIssue({
          code: 'custom',
          path: ['skills', index, 'skillId'],
          message: 'Skill IDs must be unique and ordered by Skill ID.',
        });
      }
      if (skill.versionId !== skill.contentDigest) {
        context.addIssue({
          code: 'custom',
          path: ['skills', index, 'versionId'],
          message: 'The admitted Skill version must equal its content digest.',
        });
      }
    }
  });

export const workObservationReferenceSchema = z
  .object({
    kind: z.string().min(1),
    scope: z.record(z.string(), z.string()),
    locator: z.string().min(1),
    digest: z.string().optional(),
    edge: z.enum(['association', 'publication']),
  })
  .strip();

export const workObservationDraftSchema = z
  .object({
    id: z.string().min(1).max(512),
    type: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/),
    ts: z.string().datetime({ precision: 3 }),
    obs: z.enum(['nanocore', 'llm-gateway', 'worker-shim', 'nanohost']),
    parent: z.string().min(1).optional(),
    corr: z.string().min(1).optional(),
    ret: z
      .enum([
        'ephemeral-diagnostic',
        'turn-evidence',
        'workspace-audit',
        'restricted-raw',
        'legal-hold',
      ])
      .optional(),
    outcome: z.enum(['ok', 'error', 'unknown']).optional(),
    cert: z.literal('inferred').optional(),
    refs: z.array(workObservationReferenceSchema).optional(),
    ext: z.record(z.string(), z.unknown()).optional(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strip();

const workObservationRecordSchema = workObservationDraftSchema.extend({
  v: z.literal(1),
  seq: z.number().int().positive(),
  turnId: TurnIdSchema,
});

export const workObservationBodyDescriptorSchema = z
  .object({
    id: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    mediaType: z.string().min(1),
    boundary: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bundleId: z.string().min(1),
  })
  .strip();

const modelEventSchema = z.enum([
  'request',
  'start',
  'text_start',
  'text_delta',
  'text_end',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'done',
  'error',
  'interrupted',
  'truncated',
  'failed',
]);

const modelContentSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['off', 'expected']) }).strip(),
  z
    .object({
      state: z.literal('unavailable'),
      reason: z.enum(['credential-excluded', 'limit-exceeded', 'capture-failed']),
    })
    .strip(),
]);

const modelSamplingSchema = z
  .object({
    temperature: z.number().finite().nullable().optional(),
    topP: z.number().finite().nullable().optional(),
    maxOutputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningEffort: ReasoningEffortSchema.nullable().optional(),
    reasoningSummary: z.enum(['auto', 'concise', 'detailed', 'off', 'on']).nullable().optional(),
    reasoningContext: z.literal('all_turns').nullable().optional(),
  })
  .strip();

const modelPayloadFields = {
  attempt: z.number().int().nonnegative(),
  runtimeOriginRef: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
    .nullable(),
  content: modelContentSchema,
  bodies: z
    .array(workObservationBodyDescriptorSchema.extend({ state: z.literal('expected') }))
    .optional(),
};

export const workObservationPayloadSchemas = {
  'worker.collection-lost': z.strictObject({
    kind: z.literal(workerCollectionLossKind),
    uncollected: z
      .array(z.enum(workerCollectionOperations))
      .min(1)
      .max(3)
      .refine((operations) => new Set(operations).size === operations.length),
  }),
  'turn.reap': z
    .object({
      reason: z.string().min(1),
      lastObservedTs: z.string().datetime().nullable(),
      unresolvedCalls: z.array(
        z
          .object({
            corr: z.string().min(1),
            type: z.string().min(1),
            name: z.string().min(1).nullable(),
            ts: z.string().datetime({ precision: 3 }),
          })
          .strip()
      ),
      inferredBy: z.string().min(1),
      truncation: ObservationTruncationSchema.optional(),
    })
    .strip(),
  'env.bound': z
    .object({
      version: z.string().min(1),
      workspaceId: WorkspaceIdSchema.optional(),
      owner: z
        .object({ kind: z.literal('server') })
        .strict()
        .optional(),
      assistantSkillAdmission: AssistantSkillAdmissionSchema.optional(),
      systemPromptDigest: SystemPromptDigestSchema,
      tools: z.array(
        z
          .object({
            name: z.string().min(1),
            inputSchemaDigest: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strip()
      ),
    })
    .strip()
    .superRefine((environment, context) => {
      if ((environment.workspaceId === undefined) === (environment.owner === undefined))
        context.addIssue({
          code: 'custom',
          message: 'Environment binding requires exactly one Workspace or Server owner.',
        });
    }),
  'runtime.observed': WorkerObservationDataSchema,
  'config.model': z
    .object({
      attempt: z.number().int().nonnegative(),
      providerRef: z.string().min(1),
      model: z.string().min(1),
      sampling: modelSamplingSchema,
      cause: z.string().min(1).optional(),
    })
    .strip(),
  'model.observed': z.discriminatedUnion('direction', [
    z
      .object({
        ...modelPayloadFields,
        direction: z.literal('request'),
        event: z.literal('request'),
        providerRef: z.string().min(1),
        model: z.string().min(1),
        systemPromptDigest: SystemPromptDigestSchema,
        sampling: modelSamplingSchema,
      })
      .strip(),
    z
      .object({
        ...modelPayloadFields,
        direction: z.literal('response'),
        event: modelEventSchema.exclude(['request']),
        reportedModel: z.string().min(1).optional(),
      })
      .strip(),
  ]),
  'model.capture-gap': z
    .object({
      direction: z.enum(['request', 'response']),
      event: modelEventSchema,
      attempt: z.number().int().nonnegative(),
      content: z
        .object({
          state: z.literal('unavailable'),
          reason: z.enum(['capture-failed', 'credential-excluded', 'limit-exceeded']),
        })
        .strip(),
    })
    .strip(),
  'content.published': z
    .object({ bodies: z.array(workObservationBodyDescriptorSchema).min(1) })
    .strip(),
  'capture.unavailable': z
    .object({
      family: z.enum(['model-request', 'model-response', 'runtime-content']),
      reason: z.enum(['unsupported', 'capture-failed', 'truncated', 'credential-excluded']),
    })
    .strip(),
};

/** Identifies canonical types whose complete payload semantics this implementation admits. */
export function isSupportedWorkObservationType(type: string): boolean {
  return Object.hasOwn(workObservationPayloadSchemas, type);
}

/** Pure canonical parser shared by storage and portable consumers; unknown semantics fail closed. */
export function parseWorkObservationRecord(value: unknown): WorkObservationRecord {
  const row = workObservationRecordSchema.parse(value);
  if (!isSupportedWorkObservationType(row.type))
    throw new Error(`Unsupported work observation type: ${row.type}`);
  const schema =
    workObservationPayloadSchemas[row.type as keyof typeof workObservationPayloadSchemas];
  for (const key of ['id', 'turnId'] as const) {
    if (row.payload[key] !== undefined && row.payload[key] !== row[key])
      throw new Error('recovery_required: observation header identity mismatch');
  }
  row.payload = schema.parse(row.payload);
  if (row.type === 'turn.reap' && row.payload.truncation !== undefined) {
    const { firstOmittedSequence } = ObservationTruncationSchema.parse(row.payload.truncation);
    if (firstOmittedSequence > row.seq)
      throw new Error('recovery_required: invalid observation truncation boundary');
  }
  if (
    ((row.type.startsWith('model.') || row.type === 'config.model') && row.obs !== 'llm-gateway') ||
    (row.type === 'runtime.observed' && row.obs !== 'worker-shim') ||
    ((row.type === 'env.bound' ||
      row.type === 'turn.reap' ||
      row.type === 'worker.collection-lost') &&
      row.obs !== 'nanocore')
  )
    throw new Error('Observation type has the wrong observer');
  if (row.type !== 'content.published' && row.refs?.some((ref) => ref.edge === 'publication'))
    throw new Error('Only publication observations may carry publication references');
  if (row.type === 'content.published') {
    const bodies = z.array(workObservationBodyDescriptorSchema).parse(row.payload.bodies);
    if (
      !row.parent ||
      row.refs?.length !== bodies.length ||
      new Set(bodies.map((body) => body.id)).size !== bodies.length ||
      bodies.some(
        (body) =>
          !row.refs?.some(
            (ref) =>
              ref.edge === 'publication' &&
              ref.kind === 'evidence-bundle' &&
              ref.locator === body.bundleId &&
              ref.digest === body.sha256 &&
              ref.scope.pathClass === 'backend' &&
              ((typeof ref.scope.workspaceId === 'string' && ref.scope.owner === undefined) ||
                (ref.scope.owner === 'server' && ref.scope.workspaceId === undefined))
          )
      )
    )
      throw new Error('Invalid content publication observation');
  }
  return row;
}

/** Scoped selectors are not paths and cannot select a second owning database. */
export const controlObservationSelectorSchema = z.object({
  threadId: z.string().min(1),
  turnId: TurnIdSchema,
});

/** Closed native transport envelope; the complete SQL body validates retained observation semantics. */
export const ControlWorkObservationInputSchema = controlObservationSelectorSchema
  .extend({
    observation: z.record(z.string(), z.unknown()),
    bodies: z.array(workObservationBodyDescriptorSchema.strict()),
    publishBodies: z.boolean().optional(),
    workerSequence: z.int().nonnegative().optional(),
    originalWorkerReplay: z.boolean().optional(),
  })
  .strict();

/** Trusted chunk carriage; the native owner rechecks it against the original durable declaration. */
export const ControlWorkObservationChunkInputSchema = controlObservationSelectorSchema
  .extend({
    chunk: z
      .object({
        observationId: z.string().min(1),
        totalBytes: z
          .number()
          .int()
          .min(0)
          .max(16 * 1024 * 1024),
        byteLength: z
          .number()
          .int()
          .min(0)
          .max(48 * 1024),
        chunkIndex: z.number().int().nonnegative(),
        byteOffset: z.number().int().nonnegative(),
        replay: z.boolean(),
        workerSequence: z.int().nonnegative().optional(),
      })
      .strict(),
  })
  .strict();
