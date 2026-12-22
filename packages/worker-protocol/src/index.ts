import {
  CapabilityCallIdSchema,
  isEntityId,
  LaunchIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';

export { type GitFailureExplanation, GitFailureExplanationSchema } from '@openkit/protocol';
export * from './adapter-supply.js';
export * from './credential-helper.js';
export * from './harness-control.js';
export * from './nanohost-objects.js';
export * from './native-environment.js';
export * from './release-adapter-kinds.js';
export * from './worker-contract.js';

import { z } from 'zod';
import { HarnessSha256HexSchema } from './harness-control.js';

/**
 * Worker protocol schema version accepted by the first canonical contract.
 */
export const WorkerProtocolSchemaVersionSchema = z.literal(1);

/** Direct worker-control envelope version, independent from canonical worker records. */
export const WorkerControlSchemaVersionSchema = z.literal(2);

/** Immutable Turn admission coverage pair carried from Core to Worker. */
export const CaptureCoverageBindingSchema = z
  .object({
    scope: z.enum(['server', 'workspace', 'task']),
    value: z.enum(['off', 'on']),
  })
  .strict();

/** Validated Turn admission coverage pair; collection success is recorded separately. */
export type CaptureCoverageBinding = Readonly<z.infer<typeof CaptureCoverageBindingSchema>>;

/**
 * Opaque worker-facing id.
 */
export const WorkerOpaqueIdSchema = z.string().min(1);

/**
 * Worker lineage that binds every worker-originated record to one package snapshot and turn.
 */
export const WorkerLineageSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    launchId: LaunchIdSchema,
    packageSnapshotId: WorkerOpaqueIdSchema,
    requestId: WorkerOpaqueIdSchema.nullable().optional(),
  })
  .strict();

/** Required feature id for bounded runtime-native provenance capture. */
export const WORKER_RUNTIME_PROVENANCE_FEATURE = 'worker.runtime-provenance.v1' as const;

/** Required feature schema for bounded runtime-native provenance capture. */
export const WorkerRuntimeProvenanceFeatureSchema = z.literal(WORKER_RUNTIME_PROVENANCE_FEATURE);

/** Canonical lowercase SHA-256 digest used by runtime provenance files and frames. */
export const WorkerRuntimeSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Synthetic raw stream reference that cannot expose runtime-native ids or paths. */
export const WorkerRuntimeStreamRefSchema = z.string().regex(/^stream-\d{4}\.jsonl$/);

/** Runtime raw stream source classes understood by the backend-neutral manifest. */
export const WorkerRuntimeStreamSourceKindSchema = z.enum(['primary', 'runtime-thread']);

/** Capture outcomes retained for each raw stream and the complete manifest. */
export const WorkerRuntimeCaptureStatusSchema = z.enum([
  'complete',
  'truncated',
  'unstable',
  'failed',
]);

/** Parse outcomes retained for every physical runtime-native frame. */
export const WorkerRuntimeFrameParseStatusSchema = z.enum([
  'parsed',
  'unattributed',
  'malformed',
  'truncated',
]);

/** One byte-preserved raw stream declared by the restricted runtime manifest. */
export const WorkerRuntimeRawStreamSchema = z
  .object({
    streamRef: WorkerRuntimeStreamRefSchema,
    sourceKind: WorkerRuntimeStreamSourceKindSchema,
    bytes: z.number().int().nonnegative(),
    sha256: WorkerRuntimeSha256Schema,
    frameCount: z.number().int().nonnegative(),
    captureStatus: WorkerRuntimeCaptureStatusSchema,
    stableTerminal: z.boolean(),
  })
  .strict();

/** Restricted manifest for one bounded set of runtime-native raw streams. */
export const WorkerRuntimeRawStreamManifestSchema = z
  .object({
    schemaVersion: WorkerProtocolSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    runtimeFamily: WorkerOpaqueIdSchema,
    adapterVersion: WorkerOpaqueIdSchema,
    primaryStreamRef: z.literal('stream-0000.jsonl'),
    captureStatus: WorkerRuntimeCaptureStatusSchema,
    streams: z.array(WorkerRuntimeRawStreamSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const refs = new Set<string>();

    for (const [index, stream] of value.streams.entries()) {
      if (refs.has(stream.streamRef)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate runtime stream ref: ${stream.streamRef}.`,
          path: ['streams', index, 'streamRef'],
        });
      }
      refs.add(stream.streamRef);

      const isPrimary = stream.streamRef === value.primaryStreamRef;
      if (isPrimary !== (stream.sourceKind === 'primary')) {
        ctx.addIssue({
          code: 'custom',
          message: 'Exactly the declared primary stream must use sourceKind primary.',
          path: ['streams', index, 'sourceKind'],
        });
      }
      if (
        value.captureStatus === 'complete' &&
        (stream.captureStatus !== 'complete' || !stream.stableTerminal)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'A complete runtime manifest requires complete stable streams.',
          path: ['streams', index],
        });
      }
    }

    if (!refs.has(value.primaryStreamRef)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Runtime stream manifest must contain its declared primary stream.',
        path: ['primaryStreamRef'],
      });
    }
  });

/** Restricted index entry mapping one physical raw frame to runtime-native origin evidence. */
export const WorkerRuntimeNativeOriginIndexEntrySchema = z
  .object({
    schemaVersion: WorkerProtocolSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    runtimeFamily: WorkerOpaqueIdSchema,
    adapterVersion: WorkerOpaqueIdSchema,
    streamRef: WorkerRuntimeStreamRefSchema,
    frameSequence: z.number().int().nonnegative(),
    byteOffset: z.number().int().nonnegative(),
    byteLength: z.number().int().positive(),
    frameSha256: WorkerRuntimeSha256Schema,
    eventKind: z.string().min(1),
    parseStatus: WorkerRuntimeFrameParseStatusSchema,
    nativeSessionId: WorkerOpaqueIdSchema.optional(),
    nativeThreadId: WorkerOpaqueIdSchema.optional(),
    parentNativeThreadId: WorkerOpaqueIdSchema.optional(),
    nativeTurnId: WorkerOpaqueIdSchema.optional(),
    runtimeRole: z.string().min(1).optional(),
    runtimeNickname: z.string().min(1).optional(),
    runtimeDepth: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * Worker-emitted sequence number, monotonic within one package snapshot and channel.
 */
export const WorkerSequenceSchema = z.number().int().nonnegative();

/**
 * Product-safe worker diagnostic.
 */
export const WorkerDiagnosticSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    path: z.string().min(1).optional(),
  })
  .strict();

/**
 * Shared worker record base fields.
 */
export const WorkerRecordBaseSchema = z
  .object({
    schemaVersion: WorkerProtocolSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    sequence: WorkerSequenceSchema,
    emittedAt: z.iso.datetime().optional(),
  })
  .strict();

/** Maximum decoded bytes in one restricted observation transport chunk. */
export const WORKER_OBSERVATION_CHUNK_MAX_BYTES = 48 * 1024;

/** Per-Turn raw model UTF-8 ceiling shared by primary, children and provider attempts; file and observation transport bounds are separate. */
export const MAX_WORKER_RAW_OUTPUT_BYTES = 16_777_216;

/** Single interpretation boundary for native content; raw transcript/log bytes stay unchanged. */
export const NATIVE_CONTENT_CODEC = 'native-content-v1' as const;

/** Maximum admitted bytes in one observation body, independent from the per-Turn log policy. */
export const WORKER_OBSERVATION_CONTENT_MAX_BYTES = 16 * 1024 * 1024;

/** Existing authenticated event request limit, also bounding one retained source line. */
export const WORKER_CONTROL_EVENT_APPEND_MAX_BYTES = 256 * 1024;

/** Finite source-file bound derived from the existing body, chunk and request limits. */
export const WORKER_OBSERVATION_SOURCE_MAX_BYTES =
  (Math.ceil(WORKER_OBSERVATION_CONTENT_MAX_BYTES / WORKER_OBSERVATION_CHUNK_MAX_BYTES) + 1) *
  WORKER_CONTROL_EVENT_APPEND_MAX_BYTES;

/** Returns a restricted emission source beneath its existing Turn capture, keyed by original worker sequence. */
export function workerObservationSourceRelativePath(sequence: number): string {
  return `runtime/observations/${WorkerSequenceSchema.parse(sequence)}.jsonl`;
}

const ObservationRefSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const ObservationIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/);

/** Native source facts, not execution authority or proof that Core published expected bytes. */
const nativeObservationSourceSchema = z
  .object({
    requiredFeatures: z.never().optional(),
    codec: z.never().optional(),
    schemaVersion: z.never().optional(),
    nativeLogMaxBytes: z.never().optional(),
    harness: ObservationIdentifierSchema,
    authoredVersion: z.string().min(1),
    measuredVersion: z.string().min(1).nullable(),
    imageDigest: WorkerRuntimeSha256Schema.nullable(),
    format: z.string().min(1).nullable(),
    preLaunchWatermark: z.number().int().nonnegative().nullable(),
    range: z
      .object({
        requiredFeatures: z.never().optional(),
        kind: z.never().optional(),
        coordinateSpace: z.never().optional(),
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    observedBytes: z.number().int().nonnegative().nullable(),
    retainedBytes: z.number().int().nonnegative(),
    omittedBytes: z.number().int().nonnegative().nullable(),
    sourceEnded: z.boolean(),
    logSource: z.enum(['stderr', 'stdout-log']).optional(),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (
      source.range
        ? source.range.end < source.range.start ||
          source.range.end - source.range.start !== source.retainedBytes ||
          (source.preLaunchWatermark !== null && source.range.start < source.preLaunchWatermark)
        : source.retainedBytes !== 0
    )
      ctx.addIssue({ code: 'custom', path: ['range'], message: 'Invalid native byte interval.' });
    if (
      source.observedBytes !== null &&
      (source.retainedBytes > source.observedBytes ||
        (source.omittedBytes !== null &&
          source.omittedBytes > source.observedBytes - source.retainedBytes))
    )
      ctx.addIssue({ code: 'custom', message: 'Native measured byte counts disagree.' });
  });

/** Strict source-reported facts; opaque refs carry evidence, never execution authority. */
export const WorkerObservationFactEmissionSchema = z
  .object({
    kind: z.enum(['origin', 'tool', 'assistant', 'coverage', 'native-transcript', 'runtime-log']),
    native: nativeObservationSourceSchema.optional(),
    runtimeOriginRef: ObservationRefSchema.nullable(),
    parentRuntimeOriginRef: ObservationRefSchema.optional(),
    phase: z
      .enum([
        'observed',
        'started',
        'updated',
        'running',
        'completed',
        'failed',
        'interrupted',
        'closed',
        'unknown',
      ])
      .optional(),
    callRef: ObservationRefSchema.optional(),
    messageRef: ObservationRefSchema.optional(),
    toolName: ObservationIdentifierSchema.optional(),
    representation: z.enum(['delta', 'snapshot']).optional(),
    family: z.enum(['primary-content', 'child-metadata', 'child-content']).optional(),
    coverage: z.enum(['off', 'collecting', 'unsupported', 'unavailable', 'ended']).optional(),
    reason: z
      .enum([
        'source-missing',
        'source-changed',
        'version-mismatch',
        'malformed-frame',
        'partial-frame',
        'limit-exceeded',
        'credential-excluded',
        'collector-failed',
      ])
      .optional(),
    exitCode: z.number().int().optional(),
  })
  .strict()
  .superRefine((fact, ctx) => {
    const required = {
      origin: ['phase'],
      tool: ['phase', 'callRef'],
      assistant: ['phase', 'messageRef'],
      coverage: ['family', 'coverage'],
      'native-transcript': ['coverage', 'native'],
      'runtime-log': ['coverage', 'native'],
    } as const;
    const allowed: Record<typeof fact.kind, readonly string[]> = {
      origin: ['phase', 'parentRuntimeOriginRef'],
      tool: ['phase', 'callRef', 'toolName', 'exitCode'],
      assistant: ['phase', 'messageRef', 'representation'],
      coverage: ['family', 'coverage', 'reason'],
      'native-transcript': ['coverage', 'reason', 'native'],
      'runtime-log': ['coverage', 'reason', 'native'],
    };
    for (const field of required[fact.kind]) {
      if (fact[field] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `Required for ${fact.kind} facts.`,
        });
      }
    }
    for (const field of Object.keys(fact)) {
      if (field !== 'kind' && field !== 'runtimeOriginRef' && !allowed[fact.kind].includes(field)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `Not permitted for ${fact.kind} facts.`,
        });
      }
    }
    if (
      fact.native &&
      (fact.kind === 'runtime-log'
        ? fact.native.logSource === undefined
        : fact.native.logSource !== undefined)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['native', 'logSource'],
        message: 'Only runtime-log facts require an actual log source class.',
      });
    if (
      fact.parentRuntimeOriginRef !== undefined &&
      (fact.runtimeOriginRef === null || fact.parentRuntimeOriginRef === fact.runtimeOriginRef)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['parentRuntimeOriginRef'],
        message: 'Parent evidence requires a distinct attributed origin.',
      });
    }
    if (
      fact.exitCode !== undefined &&
      !['completed', 'failed', 'interrupted', 'closed'].includes(fact.phase ?? '')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['exitCode'],
        message: 'An exit code requires a terminal tool observation.',
      });
    }
    if (fact.coverage === 'unavailable' && fact.reason === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'Unavailable coverage requires a bounded reason.',
      });
    }
    if (
      fact.reason !== undefined &&
      fact.coverage !== 'unavailable' &&
      fact.coverage !== 'unsupported'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'A coverage reason requires unavailable or unsupported collection.',
      });
    }
  });

/** Content admission and expected byte identity, never proof of successful publication. */
export const WorkerObservationContentSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['off', 'not-applicable']) }).strict(),
  z
    .object({
      state: z.literal('unavailable'),
      reason: z.enum(['unsupported', 'capture-failed', 'truncated', 'credential-excluded']),
      expectedObservationId: ObservationRefSchema.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal('expected'),
      mediaType: z.enum(['text/plain', 'application/json', 'application/octet-stream']),
      boundary: ObservationIdentifierSchema,
      bytes: z.number().int().nonnegative().max(WORKER_OBSERVATION_CONTENT_MAX_BYTES),
      sha256: WorkerRuntimeSha256Schema,
      chunkCount: z.number().int().nonnegative().max(WORKER_OBSERVATION_CONTENT_MAX_BYTES),
    })
    .strict()
    .superRefine((content, ctx) => {
      if (
        content.chunkCount < Math.ceil(content.bytes / WORKER_OBSERVATION_CHUNK_MAX_BYTES) ||
        content.chunkCount > content.bytes
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['chunkCount'],
          message: 'Chunk count must describe nonempty chunks within the decoded byte ceiling.',
        });
      }
    }),
]);

/** Incremental metadata with package-scoped source ordering, independent of transport order. */
export const WorkerObservationDataEmissionSchema = z
  .object({
    observationId: ObservationRefSchema,
    sourceRef: ObservationRefSchema,
    sourceSequence: WorkerSequenceSchema,
    observedAt: z.iso.datetime(),
    sourceTimestamp: z.iso.datetime({ offset: true }).optional(),
    fact: WorkerObservationFactEmissionSchema,
    content: WorkerObservationContentSchema,
  })
  .strict()
  .superRefine((observation, ctx) => {
    const native =
      observation.fact.kind === 'native-transcript' || observation.fact.kind === 'runtime-log';
    if (observation.content.state === 'expected') {
      if (
        native
          ? observation.content.boundary !== NATIVE_CONTENT_CODEC ||
            !observation.fact.native ||
            observation.fact.native.format === null ||
            observation.fact.native.preLaunchWatermark === null ||
            observation.fact.native.range === null ||
            observation.fact.native.observedBytes === null ||
            observation.fact.native.retainedBytes !== observation.content.bytes
          : observation.content.boundary === NATIVE_CONTENT_CODEC ||
            observation.content.mediaType === 'application/octet-stream'
      )
        ctx.addIssue({
          code: 'custom',
          path: ['content'],
          message: 'Content must match its native boundary and measured source interval.',
        });
    }
    if (native && observation.fact.coverage === 'off' && observation.content.state !== 'off')
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Disabled native capture cannot declare retained content.',
      });
    if (
      (observation.fact.kind === 'origin' || observation.fact.kind === 'coverage') &&
      observation.content.state !== 'off' &&
      observation.content.state !== 'not-applicable'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Structural facts cannot carry content bodies.',
      });
    }
    if (
      observation.fact.kind === 'assistant' &&
      observation.content.state === 'expected' &&
      observation.fact.representation === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['fact', 'representation'],
        message: 'Assistant content must declare delta or snapshot representation.',
      });
    }
  });

/** Restricted content transport; Core owns cross-chunk continuity, digest checks and durability. */
export const WorkerObservationContentChunkDataEmissionSchema = z
  .object({
    observationId: ObservationRefSchema,
    chunkIndex: z
      .number()
      .int()
      .nonnegative()
      .max(WORKER_OBSERVATION_CONTENT_MAX_BYTES - 1),
    byteOffset: z
      .number()
      .int()
      .nonnegative()
      .max(WORKER_OBSERVATION_CONTENT_MAX_BYTES - 1),
    encoding: z.literal('base64'),
    data: z
      .string()
      .min(4)
      .max((WORKER_OBSERVATION_CHUNK_MAX_BYTES / 3) * 4)
      .regex(
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/
      ),
  })
  .strict()
  .superRefine((chunk, ctx) => {
    const bytes =
      (chunk.data.length / 4) * 3 -
      (chunk.data.endsWith('==') ? 2 : chunk.data.endsWith('=') ? 1 : 0);
    if (
      chunk.byteOffset + bytes > WORKER_OBSERVATION_CONTENT_MAX_BYTES ||
      chunk.byteOffset < chunk.chunkIndex ||
      chunk.byteOffset > chunk.chunkIndex * WORKER_OBSERVATION_CHUNK_MAX_BYTES
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['byteOffset'],
        message:
          'Chunk coordinates must fit nonempty bounded chunks and the semantic body ceiling.',
      });
    }
  });

/** Source-reported observation fact. */
export type WorkerObservationFact = z.infer<typeof WorkerObservationFactEmissionSchema>;
/** Admitted observation content descriptor or explicit non-collection state. */
export type WorkerObservationContent = z.infer<typeof WorkerObservationContentSchema>;
/** Strict incremental observation metadata. */
export type WorkerObservationData = z.infer<typeof WorkerObservationDataEmissionSchema>;
/** Strict restricted-content chunk, not product-safe transcript data. */
export type WorkerObservationContentChunkData = z.infer<
  typeof WorkerObservationContentChunkDataEmissionSchema
>;

/**
 * Canonical worker event types accepted by the first live append surface.
 */
export const WorkerCanonicalEventTypeSchema = z.enum([
  'worker.ready',
  'input.consumed',
  'worker.heartbeat',
  'item.created',
  'item.delta',
  'item.completed',
  'artifact.created',
  'artifact.updated',
  'observation.recorded',
  'observation.content.chunk',
  'turn.completed',
  'turn.failed',
]);

/** Canonical non-terminal event types accepted through ordinary live append. */
export const WorkerCanonicalNonTerminalEventTypeSchema = z.enum([
  'worker.ready',
  'input.consumed',
  'worker.heartbeat',
  'item.created',
  'item.delta',
  'item.completed',
  'artifact.created',
  'artifact.updated',
  'observation.recorded',
  'observation.content.chunk',
]);

/** Canonical terminal event types accepted only through final status. */
export const WorkerCanonicalTerminalEventTypeSchema = z.enum(['turn.completed', 'turn.failed']);

/**
 * JSON-compatible object payload used for product-safe summaries.
 */
export const WorkerRecordDataSchema = z.record(z.string(), z.unknown());

/** Worker-local bounded-step outcomes represented by canonical terminal events. */
export const WorkerCanonicalTerminalStatusSchema = z.enum([
  'blocked',
  'cancelled',
  'completed',
  'degraded',
  'failed',
  'interrupted',
  'lost',
]);

/** Strict product-safe data shared by terminal transcript and final-status event records. */
export const WorkerCanonicalTerminalEventDataEmissionSchema = z
  .object({
    diagnostics: z.record(z.string().min(1), z.string()).optional(),
    evidenceManifestDigests: z.record(z.string(), z.string().min(1)).default({}),
    status: WorkerCanonicalTerminalStatusSchema,
    stopReason: z.string().trim().min(1),
  })
  .strict();

/** Canonical worker event payload discriminated between ordinary and terminal records. */
/** The receiver reports only the unique submission and the digest of the input it observed. */
const consumedInput = z.strictObject({
  submissionId: HarnessSha256HexSchema,
  inputDigest: HarnessSha256HexSchema,
});

const WorkerCanonicalEventSchema = z
  .discriminatedUnion('type', [
    z
      .object({
        type: WorkerCanonicalNonTerminalEventTypeSchema.exclude([
          'input.consumed',
          'observation.recorded',
          'observation.content.chunk',
        ]),
        data: WorkerRecordDataSchema.default({}),
      })
      .strict(),
    z
      .object({
        type: z.literal('observation.recorded'),
        data: WorkerObservationDataEmissionSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal('observation.content.chunk'),
        data: WorkerObservationContentChunkDataEmissionSchema,
      })
      .strict(),
    z
      .object({
        type: WorkerCanonicalTerminalEventTypeSchema,
        data: WorkerCanonicalTerminalEventDataEmissionSchema,
      })
      .strict(),
    z.strictObject({ type: z.literal('input.consumed'), data: consumedInput }),
  ])
  .superRefine(validateWorkerCanonicalEvent);

/**
 * Canonical event append record emitted by a worker sidecar.
 */
export const WorkerCanonicalEventRecordEmissionSchema = WorkerRecordBaseSchema.extend({
  kind: z.literal('event'),
  event: WorkerCanonicalEventSchema,
}).strict();

/** Descriptive diagnostics discard additions; this family admits no extra required-feature gate. */
export const WorkerDiagnosticReaderSchema = WorkerDiagnosticSchema.safeExtend({
  requiredFeatures: z.never().optional(),
}).strip();

/** Descriptive observation facts keep their closed combinations after stripping additions. */
export const WorkerObservationFactReaderSchema = WorkerObservationFactEmissionSchema.safeExtend({
  requiredFeatures: z.never().optional(),
  native: nativeObservationSourceSchema
    .safeExtend({
      range: nativeObservationSourceSchema.shape.range.unwrap().strip().nullable(),
    })
    .strip()
    .optional(),
}).strip();

/** Descriptive WorkerObservationFact admission; producers use the exact emission schema. */
export const WorkerObservationFactSchema = WorkerObservationFactReaderSchema;

/** Descriptive content states discard additions without relaxing content admission. */
export const WorkerObservationContentReaderSchema = z.discriminatedUnion('state', [
  WorkerObservationContentSchema.options[0]
    .safeExtend({ requiredFeatures: z.never().optional() })
    .strip(),
  WorkerObservationContentSchema.options[1]
    .safeExtend({ requiredFeatures: z.never().optional() })
    .strip(),
  WorkerObservationContentSchema.options[2]
    .safeExtend({ requiredFeatures: z.never().optional() })
    .strip(),
]);

/** Observation metadata uses only parsed facts and content descriptors. */
export const WorkerObservationDataReaderSchema = WorkerObservationDataEmissionSchema.safeExtend({
  requiredFeatures: z.never().optional(),
  fact: WorkerObservationFactReaderSchema,
  content: WorkerObservationContentReaderSchema,
}).strip();

/** Descriptive WorkerObservationData admission; producers use the exact emission schema. */
export const WorkerObservationDataSchema = WorkerObservationDataReaderSchema;

/** Restricted chunks strip additions while retaining byte and coordinate checks. */
export const WorkerObservationContentChunkDataReaderSchema =
  WorkerObservationContentChunkDataEmissionSchema.safeExtend({
    requiredFeatures: z.never().optional(),
  }).strip();

/** Descriptive WorkerObservationContentChunkData admission; producers use the exact emission schema. */
export const WorkerObservationContentChunkDataSchema =
  WorkerObservationContentChunkDataReaderSchema;

/** Descriptive terminal data strips additions while retaining closed status semantics. */
export const WorkerCanonicalTerminalEventDataReaderSchema =
  WorkerCanonicalTerminalEventDataEmissionSchema.safeExtend({
    requiredFeatures: z.never().optional(),
  }).strip();

/** Descriptive WorkerCanonicalTerminalEventData admission; producers use the exact emission schema. */
export const WorkerCanonicalTerminalEventDataSchema = WorkerCanonicalTerminalEventDataReaderSchema;

/** Descriptive event variants use the existing exact core refinements after stripping. */
const WorkerCanonicalEventReaderSchema = z
  .discriminatedUnion('type', [
    WorkerCanonicalEventSchema.options[0]
      .safeExtend({ requiredFeatures: z.never().optional() })
      .strip(),
    WorkerCanonicalEventSchema.options[1]
      .safeExtend({
        requiredFeatures: z.never().optional(),
        data: WorkerObservationDataReaderSchema,
      })
      .strip(),
    WorkerCanonicalEventSchema.options[2]
      .safeExtend({
        requiredFeatures: z.never().optional(),
        data: WorkerObservationContentChunkDataReaderSchema,
      })
      .strip(),
    WorkerCanonicalEventSchema.options[3]
      .safeExtend({
        requiredFeatures: z.never().optional(),
        data: WorkerCanonicalTerminalEventDataReaderSchema,
      })
      .strip(),
    WorkerCanonicalEventSchema.options[4]
      .safeExtend({
        requiredFeatures: z.never().optional(),
        data: consumedInput.safeExtend({ requiredFeatures: z.never().optional() }).strip(),
      })
      .strip(),
  ])
  .superRefine(validateWorkerCanonicalEvent);

/** Live and retained event readers strip additions before fingerprinting or persistence. */
export const WorkerCanonicalEventRecordReaderSchema =
  WorkerCanonicalEventRecordEmissionSchema.safeExtend({
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
    requiredFeatures: z.never().optional(),
    event: WorkerCanonicalEventReaderSchema,
  }).strip();

/** Descriptive WorkerCanonicalEventRecord admission; producers use the exact emission schema. */
export const WorkerCanonicalEventRecordSchema = WorkerCanonicalEventRecordReaderSchema;

/** Input used to build one canonical terminal event record. */
export interface BuildWorkerCanonicalTerminalEventRecordInput {
  /** Strict terminal event data, with empty evidence digests supplied by default. */
  readonly data: z.input<typeof WorkerCanonicalTerminalEventDataEmissionSchema>;
  /** Package-scoped worker lineage. */
  readonly lineage: WorkerLineage;
  /** Final worker transcript sequence. */
  readonly sequence: number;
}

/**
 * Builds the byte-stable terminal event shared by transcript and final-status paths.
 *
 * @param input Terminal data, lineage, and final worker sequence.
 * @returns Strict canonical terminal event record.
 * @throws ZodError when terminal data or lineage is invalid.
 */
export function buildWorkerCanonicalTerminalEventRecord(
  input: BuildWorkerCanonicalTerminalEventRecordInput
): WorkerCanonicalEventRecord {
  const data = WorkerCanonicalTerminalEventDataEmissionSchema.parse(input.data);

  return WorkerCanonicalEventRecordEmissionSchema.parse({
    event: {
      data,
      type: data.status === 'completed' ? 'turn.completed' : 'turn.failed',
    },
    kind: 'event',
    lineage: input.lineage,
    schemaVersion: 1,
    sequence: input.sequence,
  });
}

/**
 * Text part emitted in a worker assistant-message candidate.
 */
export const WorkerTextPartSchema = z
  .object({
    type: z.literal('text'),
    text: z.string(),
  })
  .strict();

/**
 * Exact worker transcript item emitted into the admitted Turn capture's `items.jsonl`.
 */
export const WorkerTranscriptItemRecordEmissionSchema = WorkerRecordBaseSchema.extend({
  kind: z.literal('item'),
  item: z
    .object({
      type: z.literal('assistant-message'),
      status: z.enum(['in_progress', 'completed', 'failed']).default('completed'),
      text: z.string().optional(),
      parts: z.array(WorkerTextPartSchema).optional(),
    })
    .strict(),
}).strict();

/** Retained assistant candidates strip unknown item and text-part metadata before import. */
export const WorkerTranscriptItemRecordSchema = WorkerTranscriptItemRecordEmissionSchema.safeExtend(
  {
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
    requiredFeatures: z.never().optional(),
    item: WorkerTranscriptItemRecordEmissionSchema.shape.item
      .safeExtend({
        requiredFeatures: z.never().optional(),
        parts: z
          .array(
            WorkerTextPartSchema.safeExtend({ requiredFeatures: z.never().optional() }).strip()
          )
          .optional(),
      })
      .strip(),
  }
).strip();

/**
 * Worker transcript event record collected from the admitted Turn capture's `events.jsonl`.
 */
export const WorkerTranscriptEventRecordSchema = WorkerCanonicalEventRecordReaderSchema;

/**
 * Union of canonical worker transcript records collected through the data plane.
 */
export const WorkerTranscriptRecordSchema = z.discriminatedUnion('kind', [
  WorkerTranscriptItemRecordSchema,
  WorkerTranscriptEventRecordSchema,
]);

/**
 * Worker capability families allowed through the governed capability plane.
 */
export const WorkerCapabilityFamilySchema = z.enum([
  'knowledge.search',
  'knowledge.read',
  'knowledge.proposal',
  'worker_mcp.call',
  'artifact.read',
  'diagnostic.read',
]);

/**
 * Worker capability call lifecycle status.
 */
export const WorkerCapabilityStatusSchema = z.enum([
  'requested',
  'running',
  'succeeded',
  'failed',
  'denied',
]);

/**
 * Product-safe capability call summary emitted for audit and coordinator inspection.
 */
export const WorkerCapabilityCallSummarySchema = z
  .object({
    schemaVersion: WorkerProtocolSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    sequence: WorkerSequenceSchema,
    capabilityCallId: CapabilityCallIdSchema,
    family: WorkerCapabilityFamilySchema,
    status: WorkerCapabilityStatusSchema,
    inputSummary: z.string().min(1),
    outputSummary: z.string().min(1).nullable().optional(),
    policyRefId: WorkerOpaqueIdSchema.nullable().optional(),
    startedAt: z.iso.datetime().optional(),
    completedAt: z.iso.datetime().nullable().optional(),
    diagnostics: z.array(WorkerDiagnosticSchema).default([]),
  })
  .strict();

/**
 * Worker control operation names allowed on the control plane.
 */
export const WorkerControlOperationSchema = z.enum([
  'heartbeat',
  'artifact_notice',
  'event_append',
  'final_status',
  'supply_refresh_ack',
  'capability_summary',
]);

/** Canonical 256-bit worker process key or SHA-256 digest encoded as unpadded base64url. */
export const WorkerProcessKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Worker lifecycle states accepted by the heartbeat route. */
export const WorkerControlHeartbeatStatusSchema = z.enum([
  'starting',
  'running',
  'idle',
  'stopping',
  'completed',
  'failed',
]);

/** Canonical heartbeat body persisted and fingerprinted by NanoCore. */
export const WorkerControlHeartbeatBodySchema = z
  .object({
    status: WorkerControlHeartbeatStatusSchema,
    message: z.string().min(1).nullable().optional(),
    processKeyHash: WorkerProcessKeySchema.optional(),
  })
  .strict();

const WorkerControlHeartbeatEnvelopeBaseSchema = z
  .object({
    schemaVersion: WorkerControlSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    sequence: WorkerSequenceSchema,
    operation: z.literal('heartbeat'),
    body: WorkerControlHeartbeatBodySchema,
  })
  .strict();

/** Heartbeat request with an optional memory-only reconnect key outside the canonical envelope. */
export const WorkerControlHeartbeatRequestSchema = WorkerControlHeartbeatEnvelopeBaseSchema.extend({
  reconnectKey: WorkerProcessKeySchema.optional(),
}).superRefine(validateWorkerControlHeartbeat);

/**
 * Bounded worker-control request envelope.
 */
export const WorkerControlRequestEnvelopeSchema = z
  .object({
    schemaVersion: WorkerControlSchemaVersionSchema,
    lineage: WorkerLineageSchema,
    sequence: WorkerSequenceSchema,
    operation: WorkerControlOperationSchema,
    body: WorkerRecordDataSchema.default({}),
  })
  .strict();

/**
 * Bounded worker-control response envelope.
 */
export const WorkerControlResponseEnvelopeSchema = z
  .object({
    schemaVersion: WorkerControlSchemaVersionSchema,
    accepted: z.boolean(),
    nextExpectedSequence: WorkerSequenceSchema.nullable().optional(),
    diagnostics: z.array(WorkerDiagnosticSchema).default([]),
  })
  .strict();

/**
 * Product-safe worker error envelope.
 */
export const WorkerErrorEnvelopeSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean().default(false),
    diagnostics: z.array(WorkerDiagnosticSchema).default([]),
  })
  .strict();

/** Enforces the initial process-key commitment without changing later heartbeat fingerprints. */
function validateWorkerControlHeartbeat(
  value: z.infer<typeof WorkerControlHeartbeatEnvelopeBaseSchema>,
  context: z.RefinementCtx
): void {
  const initial = value.sequence === 0;

  if (initial !== (value.body.status === 'starting')) {
    context.addIssue({
      code: 'custom',
      message: 'Only the sequence-zero heartbeat may use starting status.',
      path: ['sequence'],
    });
  }
  if (initial !== (value.body.processKeyHash !== undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Only the sequence-zero heartbeat must commit the worker process key hash.',
      path: ['body', 'processKeyHash'],
    });
  }
}

/** Worker lineage inferred TypeScript type. */
export type WorkerLineage = z.infer<typeof WorkerLineageSchema>;
/** Runtime raw stream manifest inferred TypeScript type. */
export type WorkerRuntimeRawStreamManifest = z.infer<typeof WorkerRuntimeRawStreamManifestSchema>;
/** Runtime native-origin index entry inferred TypeScript type. */
export type WorkerRuntimeNativeOriginIndexEntry = z.infer<
  typeof WorkerRuntimeNativeOriginIndexEntrySchema
>;
/** Worker text part inferred TypeScript type. */
export type WorkerTextPart = z.infer<typeof WorkerTextPartSchema>;
/** Canonical worker event record inferred TypeScript type. */
export type WorkerCanonicalEventRecord = z.infer<typeof WorkerCanonicalEventRecordEmissionSchema>;
/** Canonical worker event type inferred TypeScript type. */
export type WorkerCanonicalEventType = z.infer<typeof WorkerCanonicalEventTypeSchema>;
/** Canonical non-terminal worker event type inferred TypeScript type. */
export type WorkerCanonicalNonTerminalEventType = z.infer<
  typeof WorkerCanonicalNonTerminalEventTypeSchema
>;
/** Canonical terminal event data inferred TypeScript type. */
export type WorkerCanonicalTerminalEventData = z.infer<
  typeof WorkerCanonicalTerminalEventDataEmissionSchema
>;
/** Canonical terminal event data input inferred TypeScript type. */
export type WorkerCanonicalTerminalEventDataInput = z.input<
  typeof WorkerCanonicalTerminalEventDataEmissionSchema
>;
/** Worker transcript record inferred TypeScript type. */
export type WorkerTranscriptRecord = z.infer<typeof WorkerTranscriptRecordSchema>;
/** Worker capability call summary inferred TypeScript type. */
export type WorkerCapabilityCallSummary = z.infer<typeof WorkerCapabilityCallSummarySchema>;
/** Worker heartbeat lifecycle status inferred TypeScript type. */
export type WorkerControlHeartbeatStatus = z.infer<typeof WorkerControlHeartbeatStatusSchema>;
/** Worker control request envelope inferred TypeScript type. */
export type WorkerControlRequestEnvelope = z.infer<typeof WorkerControlRequestEnvelopeSchema>;
/** Complete worker-control heartbeat request inferred TypeScript type. */
export type WorkerControlHeartbeatRequest = z.infer<typeof WorkerControlHeartbeatRequestSchema>;
/** Worker control response envelope inferred TypeScript type. */
export type WorkerControlResponseEnvelope = z.infer<typeof WorkerControlResponseEnvelopeSchema>;
/** Product-safe worker error envelope inferred TypeScript type. */
export type WorkerErrorEnvelope = z.infer<typeof WorkerErrorEnvelopeSchema>;

/**
 * Derives the closed AEP and Context input slots owned by one admitted AgentSession.
 *
 * @param launchId Exact internal identity, without a lossy path transformation.
 * @returns Stable absolute input paths and file-effect slot-relative paths.
 * @throws Error when the identity is missing or is not a canonical path segment.
 */
export function workerSessionInputPaths(launchId: string | undefined) {
  if (!isEntityId('launch', launchId)) {
    throw new Error('Worker inputs require a canonical launch ID.');
  }
  const root = `/openkit/sessions/${launchId}`;
  return {
    root,
    packagePath: `${root}/config/package.json`,
    contextRoot: `${root}/context`,
    supplyRoot: `${root}/supply/inputs`,
    packageRelativePath: `${launchId}/config/package.json`,
    contextRelativePath: `${launchId}/context`,
    supplyRelativePath: `${launchId}/supply/inputs`,
  };
}

/** Validates an opaque authored adapter segment without URI decoding. */
function runtimePathSegment(value: string): string {
  if (!/^[A-Za-z0-9_:-]+$/.test(value))
    throw new Error('Runtime data requires canonical identity segments.');
  return value;
}

/** Returns the Thread/runtime root; the runtime segment is its stable adapter id, not a process id. */
export function workerThreadRuntimeRoot(threadId: string, harness: string): string {
  return `/openkit/threads/${ThreadIdSchema.parse(threadId)}/${runtimePathSegment(harness)}`;
}

/**
 * Derives the exact per-Turn capture declaration without changing native runtime file structure.
 * @param threadId Core Thread identity.
 * @param harness Stable runtime adapter id.
 * @param turnId Core Turn identity, never a runtime-native Turn id.
 * @returns Paths under the existing collector's runtime subdirectory within the Turn capture.
 */
export function workerTurnCapturePaths(threadId: string, harness: string, turnId: string) {
  const root = `${workerThreadRuntimeRoot(threadId, harness)}/capture/${TurnIdSchema.parse(turnId)}`;
  return {
    root,
    eventsPath: `${root}/events.jsonl`,
    itemsPath: `${root}/items.jsonl`,
    rawStreamsRoot: `${root}/runtime/raw`,
    streamManifestPath: `${root}/runtime/raw-streams.json`,
    nativeOriginIndexPath: `${root}/runtime/native-origin-index.jsonl`,
  };
}

/** Restricted manifest readers preserve source bytes separately from this known-core view. */
export const WorkerRuntimeRawStreamManifestReaderSchema =
  WorkerRuntimeRawStreamManifestSchema.safeExtend({
    requiredFeatures: z.never().optional(),
    streams: z
      .array(
        WorkerRuntimeRawStreamSchema.safeExtend({ requiredFeatures: z.never().optional() }).strip()
      )
      .min(1),
  }).strip();

/** Restricted index readers discard additions without rewriting digest-covered source bytes. */
export const WorkerRuntimeNativeOriginIndexEntryReaderSchema =
  WorkerRuntimeNativeOriginIndexEntrySchema.safeExtend({
    requiredFeatures: z.never().optional(),
  }).strip();

/** Capability reports strip descriptive additions before durable admission. */
export const WorkerCapabilityCallSummaryReaderSchema = WorkerCapabilityCallSummarySchema.safeExtend(
  {
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
    requiredFeatures: z.never().optional(),
    diagnostics: z.array(WorkerDiagnosticReaderSchema).default([]),
  }
).strip();

/** Heartbeat readers retain process-key and sequence validation after stripping descriptive keys. */
export const WorkerControlHeartbeatRequestReaderSchema =
  WorkerControlHeartbeatEnvelopeBaseSchema.safeExtend({
    requiredFeatures: z.never().optional(),
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
    body: WorkerControlHeartbeatBodySchema.safeExtend({
      reconnectKey: z.never().optional(),
      requiredFeatures: z.never().optional(),
    }).strip(),
  })
    .strip()
    .extend({ reconnectKey: WorkerProcessKeySchema.optional() })
    .superRefine(validateWorkerControlHeartbeat);

/** Generic reporting envelopes strip metadata; each route must parse its operation-specific body. */
export const WorkerControlRequestEnvelopeReaderSchema =
  WorkerControlRequestEnvelopeSchema.safeExtend({
    reconnectKey: z.never().optional(),
    requiredFeatures: z.never().optional(),
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
  }).strip();

/** Accepted-response readers return only known envelope and diagnostic fields. */
export const WorkerControlResponseEnvelopeReaderSchema =
  WorkerControlResponseEnvelopeSchema.safeExtend({
    requiredFeatures: z.never().optional(),
    diagnostics: z.array(WorkerDiagnosticReaderSchema).default([]),
  }).strip();

/** Error readers strip descriptive additions before returning diagnostics. */
export const WorkerErrorEnvelopeReaderSchema = WorkerErrorEnvelopeSchema.safeExtend({
  requiredFeatures: z.never().optional(),
  diagnostics: z.array(WorkerDiagnosticReaderSchema).default([]),
}).strip();

/** Retains the terminal type/status invariant for exact emitters and stripping readers. */
function validateWorkerCanonicalEvent(
  event: { type: string; data: Record<string, unknown> },
  ctx: z.RefinementCtx
): void {
  if (event.type === 'turn.completed' && event.data.status !== 'completed') {
    ctx.addIssue({
      code: 'custom',
      message: 'turn.completed requires completed status.',
      path: ['data', 'status'],
    });
  }
  if (event.type === 'turn.failed' && event.data.status === 'completed') {
    ctx.addIssue({
      code: 'custom',
      message: 'turn.failed cannot use completed status.',
      path: ['data', 'status'],
    });
  }
}

/** Exact supply-refresh acknowledgement body emitted by a Worker. */
export const WorkerControlSupplyRefreshAckBodySchema = z
  .object({
    refreshId: z.string().min(1),
    status: z.enum(['applied', 'rejected', 'unsupported']),
    message: z.string().min(1).nullable().optional(),
  })
  .strict();

/** Descriptive refresh acknowledgements discard additions before persistence and replay identity. */
export const WorkerControlSupplyRefreshAckBodyReaderSchema =
  WorkerControlSupplyRefreshAckBodySchema.safeExtend({
    requiredFeatures: z.never().optional(),
  }).strip();
